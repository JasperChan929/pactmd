import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import picomatch from 'picomatch';
import type { GitSnapshot } from './git-snapshot.js';
import { createExclusionMatcher, createGitignoreMatcher, walkRepoFiles, type DiscoveredFile } from '../doc/discover.js';
import { dirnamePosix, resolvePosixRelative, toPosixPath } from '../utils/paths.js';

export class RepoFileTree {
  public readonly repoRoot: string;
  public readonly allFiles: DiscoveredFile[];
  public readonly fileSet: Set<string>;
  public readonly dirSet: Set<string>;
  public readonly workspaceRoots: string[];
  public readonly isExcluded: (file: string, directory?: boolean) => boolean;
  public readonly isGitignored: (file: string) => boolean;
  private readonly resolutions = new Map<string, string | null>();
  private readonly diskPresence = new Map<string, boolean>();
  private readonly suffixes = new Map<string, string | null>();

  constructor(repoRoot: string, excludePatterns: string[], private readonly git?: GitSnapshot) {
    this.repoRoot = path.resolve(repoRoot);
    this.isGitignored = createGitignoreMatcher(this.repoRoot, git);
    this.isExcluded = createExclusionMatcher(this.repoRoot, excludePatterns, git, this.isGitignored);
    this.allFiles = walkRepoFiles(this.repoRoot, excludePatterns, git, this.isExcluded);
    this.fileSet = new Set<string>();
    this.dirSet = new Set<string>();

    for (const file of this.allFiles) {
      this.fileSet.add(file.relPath);
      let dir = dirnamePosix(file.relPath);
      while (dir) {
        this.dirSet.add(dir);
        dir = dirnamePosix(dir);
      }
    }

    this.workspaceRoots = this.detectWorkspaceRoots();
  }

  private detectWorkspaceRoots(): string[] {
    const roots = new Set<string>();

    // Check pnpm-workspace.yaml patterns
    const pnpmWsPath = path.join(this.repoRoot, 'pnpm-workspace.yaml');
    const patterns: string[] = [];
    if (this.git ? this.git.has('pnpm-workspace.yaml') : existsSync(pnpmWsPath)) {
      try {
        const parsed = parseYaml(this.git ? this.git.read('pnpm-workspace.yaml')! : readFileSync(pnpmWsPath, 'utf8')) as {
          packages?: unknown;
        };
        if (Array.isArray(parsed?.packages)) {
          for (const p of parsed.packages) {
            if (typeof p === 'string' && !p.startsWith('!')) {
              patterns.push(p.replace(/\/+$/, ''));
            }
          }
        }
      } catch {
        // ignore malformed workspace yaml
      }
    }

    // Fallback: look for package.json / pyproject.toml / Cargo.toml / go.mod in subdirs
    for (const file of this.allFiles) {
      const base = path.posix.basename(file.relPath);
      if (
        base === 'package.json' ||
        base === 'pyproject.toml' ||
        base === 'Cargo.toml' ||
        base === 'go.mod'
      ) {
        const dir = dirnamePosix(file.relPath);
        if (dir) roots.add(dir);
      }
    }

    if (patterns.length > 0) {
      const matchers = patterns.map((p) => picomatch(p, { dot: true }));
      for (const dir of this.dirSet) {
        if (matchers.some((m) => m(dir))) {
          roots.add(dir);
        }
      }
    }

    return Array.from(roots).sort();
  }

  public hasFile(relPath: string): boolean {
    return this.fileSet.has(toPosixPath(relPath));
  }

  public hasDir(relPath: string): boolean {
    const cleaned = toPosixPath(relPath).replace(/\/+$/, '');
    return this.dirSet.has(cleaned);
  }

  public exists(relPath: string): boolean {
    const cleaned = toPosixPath(relPath).replace(/\/+$/, '');
    return this.fileSet.has(cleaned) || this.dirSet.has(cleaned);
  }

  /**
   * Resolves a path reference against:
   * 1. Repository root
   * 2. Document-relative directory
   * 3. Workspace sub-package roots
   */
  public resolvePath(candidatePath: string, fromDocPath: string): string | null {
    const key = `${dirnamePosix(fromDocPath)}\0${candidatePath}`;
    if (this.resolutions.has(key)) return this.resolutions.get(key)!;
    const resolved = this.resolveUncached(candidatePath, fromDocPath);
    this.resolutions.set(key, resolved);
    return resolved;
  }

  /** Allow module shorthand in prose only. Never repair a link or validate
   * a model's evidence by guessing a basename elsewhere in the repository. */
  public resolveProsePath(candidatePath: string, fromDocPath: string): string | null {
    const exact = this.resolvePath(candidatePath, fromDocPath);
    if (exact || candidatePath.startsWith('.') || candidatePath.startsWith('/')) return exact;
    const skill = fromDocPath.match(/^(.*?skills\/[^/]+)\//)?.[1];
    if (skill && this.hasFile(skill + '/SKILL.md')) {
      const local = skill + '/' + candidatePath;
      if (this.exists(local)) return toPosixPath(local).replace(/\/$/, '');
    }
    if (!/^[^/]+\/[^/]+\.[a-z0-9]+$/i.test(candidatePath)) return null;
    const [dir] = candidatePath.split('/');
    if (this.hasDir(dir!) || /^(?:src|lib|docs|test|tests|app|packages)$/i.test(dir!)) return null;
    if (!this.suffixes.size) {
      for (const file of this.fileSet) {
        if (/^(?:\.|node_modules\/)/.test(file)) continue;
        const suffix = file.split('/').slice(-2).join('/');
        this.suffixes.set(suffix, this.suffixes.has(suffix) ? null : file);
      }
    }
    return this.suffixes.get(candidatePath) ?? null;
  }

  private resolveUncached(candidatePath: string, fromDocPath: string): string | null {
    const raw = toPosixPath(candidatePath.trim());
    if (!raw) return null;
    const withoutTrailingSlash = raw.replace(/\/+$/, '');

    // 1. Repo root relative
    if (!candidatePath.startsWith('./') && !candidatePath.startsWith('../')) {
      if (this.fileSet.has(withoutTrailingSlash)) return withoutTrailingSlash;
      if (this.dirSet.has(withoutTrailingSlash)) return withoutTrailingSlash;
    }

    // 2. Document relative
    const docRelative = resolvePosixRelative(fromDocPath, withoutTrailingSlash);
    if (this.fileSet.has(docRelative)) return docRelative;
    if (this.dirSet.has(docRelative)) return docRelative;

    // Also try repo root even if prefixed with ./
    if (this.fileSet.has(withoutTrailingSlash)) return withoutTrailingSlash;
    if (this.dirSet.has(withoutTrailingSlash)) return withoutTrailingSlash;

    // 3. Workspace sub-package relative
    for (const wsRoot of this.workspaceRoots) {
      const wsCandidate = `${wsRoot}/${withoutTrailingSlash}`;
      if (this.fileSet.has(wsCandidate)) return wsCandidate;
      if (this.dirSet.has(wsCandidate)) return wsCandidate;
    }

    // 4. Fallback existence check for real repo paths excluded from doc scanning (e.g. fixtures/)
    // Only probe excluded paths named directly. Guessing every package on disk
    // causes thousands of filesystem calls per missing link in large workspaces.
    const diskCandidates = [withoutTrailingSlash, docRelative];
    for (const rel of diskCandidates) {
      if (!rel || rel.startsWith('..') || rel.startsWith('.git') || rel.startsWith('.pactmd')) {
        continue;
      }
      if (this.git) {
        if (this.git.exists(rel)) return rel;
        continue;
      }
      const abs = path.resolve(this.repoRoot, rel);
      const insideRoot =
        abs === this.repoRoot || abs.startsWith(`${this.repoRoot}${path.sep}`);
      if (!insideRoot) continue;
      // Many documents cite the same absent root path. Cache the filesystem
      // answer for this tree only, never across requests or snapshots.
      let present = this.diskPresence.get(abs);
      if (present === undefined) {
        present = existsSync(abs);
        this.diskPresence.set(abs, present);
      }
      if (present) return rel;
    }

    return null;
  }

  public preloadSources(files: string[], perFile: number, total: number): string[] {
    return this.git?.preloadSources(files.filter((f) => this.fileSet.has(f)), perFile, total) ?? files;
  }

  public readTextFile(relPath: string, maxBytes = Infinity): string | null {
    const normalized = toPosixPath(relPath);
    if (!this.fileSet.has(normalized)) return null;
    if (this.git) {
      const text = this.git.read(normalized);
      return text !== null && Buffer.byteLength(text) <= maxBytes ? text : null;
    }
    try {
      const file = path.join(this.repoRoot, normalized);
      if (Number.isFinite(maxBytes) && statSync(file).size > maxBytes) return null;
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }
}
