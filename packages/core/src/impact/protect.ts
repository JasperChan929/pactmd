import { invariantDeclarations } from '../doc/invariants.js';
import type { DocSection } from '../doc/types.js';
import type { WorkspaceSnapshot } from '../pipeline.js';
import { identity, statements } from './graph.js';
import { loadImpacts, snapshotId } from './state.js';

/** Normal packing never constructs the graph. Revalidate saved marks only
 * in the currently visible docs. Never mutate a shared parse or its index. */
export function protectPack(snapshot: WorkspaceSnapshot) {
  const { cases } = loadImpacts(snapshot.repoRoot);
  if (!cases.length) return;
  const confirmed = new Set(cases.map(c => c.source.id));
  const pending = new Set<string>();
  const paths = new Set<string>();
  for (const record of cases) {
    paths.add(record.source.docPath);
    for (const mark of record.downstream) {
      paths.add(mark.docPath);
      pending.add(mark.id);
    }
  }
  const hidden = new Map<DocSection, Set<number>>();
  const conflicts: string[] = [];
  const blocked: string[] = [];
  const review: string[] = [];
  for (const file of paths) {
    const doc = snapshot.docMap.get(file);
    if (!doc) continue;
    for (const row of statements(doc)) {
      const key = identity(row);
      const location = file + ':' + row.line;
      if (confirmed.has(key)) {
        const section = row.section;
        const pins = invariantDeclarations(file, section.proseLines, new Set(section.ignoredLines));
        if (pins.some(p => p.lineRange[0] <= row.line && row.line <= p.lineRange[1])) {
          conflicts.push(location);
          continue;
        }
        const lines = hidden.get(section) ?? new Set(section.ignoredLines);
        lines.add(row.line);
        hidden.set(section, lines);
        blocked.push(location);
      } else if (pending.has(key)) review.push(location);
    }
  }
  const warnings: string[] = [];
  function note(label: string, items: string[]) {
    if (items.length) warnings.push(label + items.slice(0, 4).join(', ') +
      (items.length > 4 ? ' and ' + (items.length - 4) + ' more' : ''));
  }
  note('Invariant conflict. Resolve before acting on ', conflicts);
  note('Confirmed error withheld at ', blocked);
  note('Possible downstream impact. Review before using ', review);
  const current = snapshotId(snapshot.docs);
  if (cases.some(c => c.snapshot !== current)) {
    warnings.push('Guidance changed. Run pactmd impact to review open cases and new references.');
  }
  const docs = snapshot.docs.map(doc => {
    if (!paths.has(doc.docPath)) return doc;
    return { ...doc, sections: doc.sections.map(section => {
      const lines = hidden.get(section);
      return lines ? { ...section, ignoredLines: [...lines].sort((a,b) => a - b) } : section;
    }) };
  });
  return { docs, warnings };
}
