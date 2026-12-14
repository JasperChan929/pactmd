import type { ParsedDocument } from '../doc/types.js';
import { toPosixPath } from '../utils/paths.js';
import { canMatchText, identity, impactGraph, type Statement } from './graph.js';
import { digest, loadImpacts, saveImpacts, snapshotId, type ImpactCase } from './state.js';

interface Workspace { repoRoot: string; docs: ParsedDocument[] }
const mark = (row: Statement) => ({ docPath: row.docPath, id: identity(row) });

export function trace(work: Workspace, docPath: string, line: number, confirm?: string) {
  const graph = impactGraph(work.docs);
  const rows = graph.locations.get(toPosixPath(docPath));
  const source = rows?.get(line);
  if (!source || !rows) throw new Error('Choose a visible, active prose line in a repository-relative document.');
  const visits = graph.walk([source]);
  const record: ImpactCase = {
    source: mark(source), textHash: digest(source.text),
    downstream: visits.map(v => mark(v.row)), snapshot: snapshotId(work.docs),
  };
  const token = digest(['confirm', record]);
  const report = graph.explain(source, visits);
  const ambiguous = [...rows.values()].some(row => row !== source && row.text === source.text &&
    identity(row) === record.source.id);
  if (confirm !== undefined) {
    if (ambiguous) throw new Error('Ambiguous repeated source. Distinguish the statements before confirming.');
    if (confirm !== token) throw new Error('Stale confirmation. Review the changed impact report.');
    const { cases, before } = loadImpacts(work.repoRoot);
    const existing = cases.find(c => c.source.id === record.source.id);
    if (existing) {
      // Refreshing an open case must not erase previously exposed statements.
      const union = new Map([...existing.downstream, ...record.downstream].map(m => [m.id, m]));
      record.downstream = [...union.values()];
    }
    saveImpacts(work.repoRoot, before, [...cases.filter(c => c !== existing), record]);
  }
  return { ...report, ambiguous, token, confirmed: confirm !== undefined };
}

export function recheck(root: string, read: () => Workspace, resolve?: string) {
  const store = loadImpacts(root);
  if (!store.cases.length && resolve === undefined) return { cases: [], resolved: false };
  const work = read();
  const graph = impactGraph(work.docs);
  const snapshot = snapshotId(work.docs);
  const active = new Map<string, Statement>();
  const copies = new Map<string, Statement[]>();
  const oldTexts = new Set(store.cases.map(c => c.textHash));
  for (const lines of graph.locations.values()) {
    for (const row of lines.values()) {
      active.set(identity(row), row);
      const hash = digest(row.text);
      if (!canMatchText(row.text) || !oldTexts.has(hash)) continue;
      const list = copies.get(hash) ?? [];
      list.push(row);
      copies.set(hash, list);
    }
  }
  const cases = store.cases.map(record => {
    const source = active.get(record.source.id);
    const retained = record.downstream.flatMap(m => active.get(m.id) ?? []);
    // A corrected source may no longer be reachable, while a copy can
    // continue spreading. Keep old matches as independent traversal seeds.
    const seeds = new Set([...retained, ...(copies.get(record.textHash) ?? [])]);
    if (source) seeds.add(source);
    const next = graph.walk([...seeds]);
    for (const visit of next) seeds.add(visit.row);
    if (source) seeds.delete(source);
    const pending = [...seeds].map(row => ({ docPath: row.docPath, line: row.line }));
    const removedOrChanged = record.downstream.length - retained.length;
    return {
      id: record.source.id, sourcePresent: !!source,
      ...(source && { source: { docPath: source.docPath, line: source.line } }),
      removedOrChanged, pending,
      resolveToken: digest(['resolve', snapshot, record]),
    };
  });
  if (resolve !== undefined) {
    const index = cases.findIndex(c => c.resolveToken === resolve);
    if (index < 0) throw new Error('Stale resolution. Review the changed impact report.');
    saveImpacts(work.repoRoot, store.before, store.cases.filter((_,i) => i !== index));
    cases.splice(index, 1);
  }
  return { cases, resolved: resolve !== undefined };
}
