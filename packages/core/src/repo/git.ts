import { execFileSync } from 'node:child_process';
import { sha256Hex } from '../utils/hash.js';
import { toPosixPath } from '../utils/paths.js';

export type GitFileStatus = 'A' | 'M' | 'D' | 'R';

export interface GitFileDiff {
  path: string;
  oldPath?: string;
  status: GitFileStatus;
  addedLines: string[];
  removedLines: string[];
  rawDiff: string;
}

export interface GitDiffResult {
  available: boolean;
  files: GitFileDiff[];
  rawDiff: string;
  diffHash: string;
  /** Pinned endpoints used for visibility checks. Undefined for a working tree or unborn HEAD. */
  beforeRevision?: string;
  afterRevision?: string;
}

export interface GitDiffOptions {
  base?: string;
  since?: string;
  staged?: boolean;
}

function runGit(repoRoot: string, args: string[], maxBuffer = 10 * 1024 * 1024): string | null {
  try {
    return execFileSync('git', ['--no-optional-locks', '-c', 'core.quotePath=false', ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer,
    });
  } catch {
    return null;
  }
}

export function isGitRepository(repoRoot: string): boolean {
  const out = runGit(repoRoot, ['rev-parse', '--is-inside-work-tree']);
  return out !== null && out.trim() === 'true';
}

export function hasGitHead(repoRoot: string): boolean {
  return runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']) !== null;
}

/** Only score pinned labels against a clean, full checkout of that revision. */
export function getRepositoryRevision(repoRoot: string) {
  const revision = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])?.trim() || null;
  const clean = !!revision && runGit(repoRoot, ['rev-parse', '--show-prefix'])?.trim() === '' &&
    runGit(repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']) === '';
  return { revision, clean };
}

/** Enumerate names only. Reading eligible new files is a separate, explicit decision. */
export function getWorktreePaths(repoRoot: string) {
  // Git alone knows about .git/info/exclude and global ignore rules.
  const output = runGit(repoRoot, [
    'ls-files', '-t', '--cached', '--others', '--exclude-standard', '-z', '--', '.',
  ], 64 * 1024 * 1024);
  if (output === null) throw new Error('Cannot determine tracked and untracked files for verify.');
  const tracked = new Set<string>();
  const names: string[] = [];
  for (const item of output.split('\0')) {
    if (!item) continue;
    if (item.startsWith('? ')) names.push(item.slice(2));
    else tracked.add(item.slice(2));
  }
  return { tracked, names: names.sort() };
}

/** Only names are needed for task routing, even for large/binary changes. */
export function getChangedPaths(repoRoot: string): string[] {
  if (!isGitRepository(repoRoot)) return [];
  const staged = runGit(repoRoot, [
    'diff', '--cached', '--relative', '--no-renames', '--name-only', '-z', '--', '.',
  ]);
  const local = runGit(repoRoot, [
    'ls-files', '--modified', '--others', '--exclude-standard', '-z', '--', '.',
  ]);
  if (staged === null || local === null) throw new Error('Cannot read Git changes for pack.');
  return Array.from(new Set((staged + local).split('\0').filter(Boolean))).sort();
}

function renameEdges(output: string): Array<{ from: string; to: string }> {
  const edges: Array<{ from: string; to: string }> = [];
  const fields = output.split('\0');
  for (let i = 0; i < fields.length; i++) {
    if (!/^R\d+$/.test(fields[i]!.trim())) continue;
    const from = fields[++i];
    const to = fields[++i];
    if (from && to) edges.push({ from: toPosixPath(from), to: toPosixPath(to) });
  }
  return edges;
}

/**
 * Tracks renamed files using `git log --diff-filter=R -M`, chaining multi-hop renames.
 * Gracefully degrades to an empty map if git or commit history is unavailable.
 */
export function getGitRenameMap(
  repoRoot: string, maxCommits = 200, includePending?: 'staged' | 'working',
): Map<string, string> {
  const renameMap = new Map<string, string>();
  if (!isGitRepository(repoRoot)) return renameMap;

  const output = runGit(repoRoot, [
    'log',
    `--max-count=${maxCommits}`,
    '--diff-filter=R',
    '-M',
    '--name-status',
    '--relative',
    '-z',
    '--format=',
    '--', '.',
  ]);

  // git log outputs newest commits first; collect chronological order (oldest -> newest)
  const edges = renameEdges(output ?? '').reverse();
  if (includePending && hasGitHead(repoRoot)) {
    // Index-only metadata keeps a large unrelated patch out of scan and triage.
    const pending = runGit(repoRoot, [
      'diff', '--relative', '--no-ext-diff', '--no-textconv', '--name-status', '-z',
      '--diff-filter=R', '-M', ...(includePending === 'staged' ? ['--cached'] : []), 'HEAD', '--', '.',
    ]);
    if (pending) edges.push(...renameEdges(pending));
  }

  const ambiguous = new Set<string>();
  for (const { from, to } of edges) {
    // A retired name may have been reused for a different file. Without a
    // document baseline we cannot tell which lifetime the author referenced.
    if (renameMap.has(from)) ambiguous.add(from);
    // Update any earlier path that previously pointed to `from`
    for (const [orig, target] of renameMap.entries()) {
      if (target === from) {
        renameMap.set(orig, to);
      }
    }
    renameMap.set(from, to);
  }
  for (const name of ambiguous) renameMap.delete(name);

  return renameMap;
}

export function parseUnifiedDiff(rawDiff: string): GitFileDiff[] {
  if (!rawDiff.trim()) return [];
  const normalized = rawDiff.replace(/\r\n/g, '\n');
  const chunks = normalized.split(/^diff --git /m).filter((c) => c.trim().length > 0);
  const results: GitFileDiff[] = [];

  for (const chunk of chunks) {
    const fullChunk = `diff --git ${chunk}`;
    const lines = fullChunk.split('\n');
    const header = lines[0] ?? '';
    const headerMatch = header.match(/^diff --git a\/(.+?) b\/(.+)$/);

    let oldPath: string | undefined;
    let filePath = headerMatch?.[2] ? toPosixPath(headerMatch[2]) : '';
    let status: GitFileStatus = 'M';

    const addedLines: string[] = [];
    const removedLines: string[] = [];

    for (const line of lines.slice(1)) {
      if (line.startsWith('new file mode')) {
        status = 'A';
      } else if (line.startsWith('deleted file mode')) {
        status = 'D';
      } else if (line.startsWith('rename from ')) {
        status = 'R';
        oldPath = toPosixPath(line.slice('rename from '.length).trim());
      } else if (line.startsWith('rename to ')) {
        status = 'R';
        filePath = toPosixPath(line.slice('rename to '.length).trim());
      } else if (line.startsWith('+++ b/')) {
        filePath = toPosixPath(line.slice('+++ b/'.length).trim());
      } else if (line.startsWith('--- a/') && status === 'D' && !filePath) {
        filePath = toPosixPath(line.slice('--- a/'.length).trim());
      } else if (line.startsWith('+') && !line.startsWith('+++')) {
        addedLines.push(line.slice(1));
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        removedLines.push(line.slice(1));
      }
    }

    if (!filePath && headerMatch?.[1]) {
      filePath = toPosixPath(headerMatch[1]);
    }
    if (!filePath) continue;

    results.push({
      path: filePath,
      oldPath,
      status,
      addedLines,
      removedLines,
      rawDiff: fullChunk,
    });
  }

  return results;
}

export function getGitDiff(repoRoot: string, options: GitDiffOptions = {}): GitDiffResult {
  if (!isGitRepository(repoRoot)) {
    if (options.staged || options.base || options.since) {
      throw new Error('A staged or baseline comparison requires a Git repository.');
    }
    return {
      available: false,
      files: [],
      rawDiff: '',
      diffHash: sha256Hex('', 16),
    };
  }

  // Scope even a nested project to its own directory. Do not invoke external diff drivers.
  const diff = (...revisions: string[]) => runGit(repoRoot, [
    'diff', '--no-ext-diff', '--no-textconv', '--relative', '-M', '--unified=3', ...revisions, '--', '.',
  ]);
  let rawDiff: string | null;
  const ref = options.since ?? options.base;
  const head = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}'])?.trim() || undefined;
  let beforeRevision = head;
  let afterRevision: string | undefined;

  if (options.staged) {
    rawDiff = head ? diff('--cached', head) : diff('--cached');
  } else if (ref !== undefined) {
    // Never interpret a tool-supplied revision as a git diff option or a path.
    const oid = runGit(repoRoot, [
      'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`,
    ])?.trim();
    if (!oid || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) {
      throw new Error('Unknown Git revision. Supply a branch, tag or commit.');
    }
    if (!head) throw new Error('A baseline comparison requires a committed HEAD.');
    // Pin the merge base and the tip once. Visibility and diff must refer
    // to those same objects, even with a dirty checkout.
    beforeRevision = runGit(repoRoot, ['merge-base', oid, head])?.trim() || oid;
    afterRevision = head;
    rawDiff = diff(beforeRevision, afterRevision);
  } else {
    // Before the first commit, compare tracked working files against the
    // empty tree. A staged diff paired with working snippets mixes versions.
    const base = head ?? runGit(repoRoot, ['hash-object', '-t', 'tree', '--stdin'])?.trim();
    if (!base) throw new Error('Unable to determine the comparison baseline.');
    rawDiff = diff(base);
  }

  if (rawDiff === null) throw new Error('Git diff failed or exceeded the output limit.');
  const files = parseUnifiedDiff(rawDiff);
  return {
    available: true,
    files,
    rawDiff,
    diffHash: sha256Hex(rawDiff, 16),
    beforeRevision, afterRevision,
  };
}
