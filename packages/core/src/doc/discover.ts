import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ignoreModule from 'ignore';
import picomatch from 'picomatch';
import type { PactmdConfig } from '../schema/config.js';
import { dirnamePosix, toPosixPath } from '../utils/paths.js';
import type { GitSnapshot } from '../repo/git-snapshot.js';

const createIgnore =
  typeof ignoreModule === 'function'
    ? ignoreModule
    : (ignoreModule as unknown as { default: typeof ignoreModule }).default;

export interface DiscoveredFile {
  relPath: string;
  absolutePath: string;
}

/** Compile child patterns in repo-relative coordinates. This lets the ignore
 * engine handle negation and parent pruning across all applicable rule files. */
function scopedPatterns(dir: string, text: string): string[] {
  const prefix = '/' + dir.replace(/[\\*?[\]]/g, '\\$&') + '/';
  const rules: string[] = [];
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const negative = line.startsWith('!');
    const raw = negative ? line.slice(1) : line;
    if (!raw || raw === '/') continue;
    // A trailing slash only designates a directory. A leading or internal
    // slash anchors the rule to the folder containing this .gitignore.
    const anchored = raw.replace(/\/$/, '').includes('/');
    rules.push((negative ? '!' : '') + prefix + (anchored ? '' : '**/') + raw.replace(/^\//, ''));
  }
  return rules;
}

export function createGitignoreMatcher(repoRoot: string, git?: GitSnapshot): (relPath: string) => boolean {
  const cache = new Map<string, ReturnType<typeof createIgnore> | null>();
  const make = () => createIgnore({ ignorecase: process.platform === 'win32' });
  const rulesFor = (dir: string): ReturnType<typeof createIgnore> | null => {
    const cached = cache.get(dir);
    if (cached !== undefined) return cached;
    const parent = dir ? rulesFor(dirnamePosix(dir)) : make();
    if (!parent || (dir && parent.ignores(dir + '/')) ||
        (dir && !git && lstatSync(path.join(repoRoot, dir), { throwIfNoEntry: false })?.isSymbolicLink())) {
      cache.set(dir, null);
      return null;
    }
    const file = dir ? dir + '/.gitignore' : '.gitignore';
    const abs = path.join(repoRoot, file);
    const text = git ? git.read(file)
      : lstatSync(abs, { throwIfNoEntry: false })?.isFile() ? readFileSync(abs, 'utf8') : null;
    const rules = !text ? parent : make().add(parent).add(dir ? scopedPatterns(dir, text) : text.replace(/^\uFEFF/, ''));
    cache.set(dir, rules);
    return rules;
  };
  return (relPath: string) => {
    if (!relPath || relPath === '.') return false;
    if (path.win32.isAbsolute(relPath) || relPath.includes('\\') || /(?:^|\/)\.\.?(?:\/|$)/.test(relPath)) return true;
    const rules = rulesFor(dirnamePosix(relPath));
    return !rules || rules.ignores(relPath);
  };
}

export function createExclusionMatcher(
  repoRoot: string, excludePatterns: string[], git?: GitSnapshot,
  isGitignored = createGitignoreMatcher(repoRoot, git),
) {
  const matchers = excludePatterns.map((p) => picomatch(p, { dot: true }));
  const directories = new Map<string, boolean>();
  // Direct paths from Git, pack or a rename must respect a pruned parent
  // just like a recursive walk. Do not probe rules inside excluded folders.
  const excluded = (file: string, isDir = false): boolean => {
    if (!file || file === '.') return false;
    if (path.win32.isAbsolute(file) || file.includes('\\') || /(?:^|\/)\.\.?(?:\/|$)/.test(file)) return true;
    if (isDir && directories.has(file)) return directories.get(file)!;
    const parent = dirnamePosix(file);
    const candidate = isDir ? file + '/' : file;
    const result = /(?:^|\/)(?:\.git|\.pactmd|node_modules)(?:\/|$)/.test(file) ||
      (parent !== '' && excluded(parent, true)) ||
      matchers.some((m) => m(file) || (isDir && m(candidate))) || isGitignored(candidate);
    if (isDir) directories.set(file, result);
    return result;
  };
  return excluded;
}

export function walkRepoFiles(
  repoRoot: string, excludePatterns: string[], git?: GitSnapshot,
  isExcluded = createExclusionMatcher(repoRoot, excludePatterns, git),
): DiscoveredFile[] {
  if (git) {
    return git.paths().filter((file) => !isExcluded(file, false))
      .map((relPath) => ({ relPath, absolutePath: path.join(repoRoot, relPath) }));
  }
  const results: DiscoveredFile[] = [];

  const visit = (currentDir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const relPath = prefix + toPosixPath(entry.name);

      if (entry.isDirectory()) {
        if (isExcluded(relPath, true)) continue;
        visit(path.join(currentDir, entry.name), relPath + '/');
      } else if (entry.isFile()) {
        if (isExcluded(relPath, false)) continue;
        results.push({ relPath, absolutePath: path.join(currentDir, entry.name) });
      }
    }
  };

  visit(repoRoot, '');
  return results;
}

export function discoverDocuments(
  repoRoot: string,
  config: PactmdConfig,
  allRepoFiles?: DiscoveredFile[],
): DiscoveredFile[] {
  const files = allRepoFiles ?? walkRepoFiles(repoRoot, config.exclude);
  const docMatchers = config.docPatterns.map((pattern) =>
    picomatch(pattern, { dot: true }),
  );

  return files.filter((file) => docMatchers.some((m) => m(file.relPath)));
}
