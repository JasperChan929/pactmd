import type { GitFileDiff } from './git.js';
import type { RepoFileTree } from './file-tree.js';

// An opt-in to include new source files is not an opt-in to read arbitrary
// local data. The caller already filtered names using Git and the repo rules.
const TEXT = /\.(?:[cm]?[jt]sx?|pyi?|go|rs|java|kt|swift|rb|php|c|cc|cpp|h|hpp|cs|scala|dart|sh|ps1|lua|sql|css|html|vue|svelte|mdx?|mdc|rst)$/i;
const PRIVATE = /(?:^|\/)(?:\.|credentials?(?:[./_-]|$)|secrets?(?:[./_-]|$)|id_rsa|private[_-]key)|[\r\n\0]/i;

export interface UntrackedSummary {
  total: number;
  included: number;
  omitted: number;
}

export function untrackedChanges(tree: RepoFileTree, names: string[], include: boolean) {
  const files: GitFileDiff[] = [];
  const contents = new Map<string, string>();
  let remaining = 4 * 1024 * 1024;
  let total = 0;
  for (const name of names) {
    if (!tree.hasFile(name) || tree.isExcluded(name)) continue;
    total++;
    if (!include || !remaining || !TEXT.test(name) || PRIVATE.test(name)) continue;
    const text = tree.readTextFile(name, Math.min(remaining, 512 * 1024));
    if (text === null) continue;
    remaining -= Buffer.byteLength(text);
    if (text.includes('\0') || text.includes('\uFFFD')) continue;
    contents.set(name, text);
    const addedLines = text ? text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : [];
    const rawDiff = [
      `diff --git a/${name} b/${name}`, 'new file mode 100644', '--- /dev/null', `+++ b/${name}`,
      `@@ -0,0 +1,${addedLines.length} @@`, ...addedLines.map((line) => '+' + line),
    ].join('\n');
    files.push({ path: name, status: 'A', rawDiff, addedLines, removedLines: [] });
  }
  return { total, files, contents };
}

export function untrackedNotice(summary: UntrackedSummary | undefined, optedIn: boolean) {
  if (!summary?.omitted) return undefined;
  return `Partial review. ${summary.omitted} untracked file(s) omitted. ` + (optedIn
    ? 'Inspect unsupported, protected, binary or oversized files locally.'
    : 'Use --include-untracked to consider supported new text files.');
}
