import type { ParsedDocument } from '../doc/types.js';
import type { RepoFileTree } from '../repo/file-tree.js';
import type { AdjustmentEdit, AdjustmentReport } from '../schema/adjustment.js';
import type { Finding } from '../schema/finding.js';

/** Only consume fresh Layer 1 diagnostics from this very scan, never an imported report. */
export function planRenameFixes(
  findings: Finding[],
  docs: Map<string, ParsedDocument>,
  tree: RepoFileTree,
  renames: Map<string, string>,
): AdjustmentReport {
  const edits: AdjustmentEdit[] = [];
  const skipped: AdjustmentReport['skipped'] = [];
  const destinations = new Set(renames.values());
  for (const finding of findings) {
    const { fingerprint, docPath, docQuote, lineRange, suggestedAction: action } = finding;
    if (finding.source !== 'deterministic' || action.type !== 'replace' ||
        !['l1/missing-path', 'l1/broken-link'].includes(finding.ruleId)) continue;
    const skip = (reason: string) => skipped.push({ docPath, fingerprint, reason });
    const doc = docs.get(docPath);
    const target = action.targetPath;
    const after = action.replacementText;
    if (!doc || doc.lifecycle === 'immutable' || doc.lifecycle === 'ignore' ||
        !target || !destinations.has(target) || !tree.hasFile(target) ||
        !after || after === docQuote || /[\r\n]/.test(after) || /[`<>()\[\]#?]/.test(target)) {
      skip('No unambiguous live rename target.');
      continue;
    }

    const [line, end] = lineRange;
    const section = doc.sections.find((s) => s.lineRange[0] <= line && line <= s.lineRange[1]);
    const raw = section?.proseLines.find((pl) => pl.line === line)?.text;
    const start = raw?.indexOf(docQuote) ?? -1;
    if (!section || section.inlineIgnore || section.ignoredLines.includes(line) ||
        start < 0 || line !== end || section.rawText.split(docQuote).length !== 2) {
      skip('Quote is missing, ignored or repeated in its section.');
      continue;
    }
    const column = start + 1;
    if (edits.some((e) => e.docPath === docPath && e.line === line &&
        e.column < column + docQuote.length && column < e.column + e.before.length)) {
      skip('Conflicting edits on the same text.');
      continue;
    }
    edits.push({ docPath, fingerprint, line, column, before: docQuote, after });
  }
  return { mode: 'preview', edits, skipped };
}
