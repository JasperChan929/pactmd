import { protectPack } from '../impact/protect.js';
import { estimateTokens } from '../doc/filters.js';
import { globalDeclarations } from '../doc/invariants.js';
import type { ParseCache } from '../doc/parse-cache.js';
import type { DocumentProgress, WorkspaceSnapshot } from '../pipeline.js';
import { collectCodeEvidence } from '../repo/interface-evidence.js';
import { getChangedPaths } from '../repo/git.js';
import {
  InterfaceNameSchema, PackBudgetSchema, PackResultSchema, type PackResult, type PackedSection,
} from '../schema/pack.js';
import { measurePack, type PackFormat } from './render.js';
import { decidePack } from './decision.js';
import { excerpts, focusTokens, selectSections, taskPaths } from './select.js';

export { renderPack, type PackFormat } from './render.js';

export interface PackOptions {
  repoRoot: string;
  parseCache?: ParseCache;
  onProgress?: DocumentProgress;
  paths?: string[];
  symbol?: string;
  maxTokens?: number;
  auto?: boolean;
  format?: PackFormat;
}

export function buildPack(
  snapshot: WorkspaceSnapshot,
  options: Omit<PackOptions, 'repoRoot' | 'parseCache' | 'onProgress'> = {},
): PackResult {
  const format = options.format ?? 'text';
  const maxTokens = PackBudgetSchema.parse(options.maxTokens ?? snapshot.config.packMaxTokens);
  const symbol = options.symbol === undefined ? undefined : InterfaceNameSchema.parse(options.symbol);
  const explicit = options.paths?.length ? options.paths : symbol ? ['.'] : undefined;
  const paths = taskPaths(snapshot, explicit ?? getChangedPaths(snapshot.repoRoot));
  const protection = protectPack(snapshot);
  if (protection) snapshot = { ...snapshot, docs: protection.docs };
  const declarations = globalDeclarations(snapshot.docs, paths, true);
  const seen = new Set<string>();
  const invariants = declarations.filter(({ content }) => {
    if (seen.has(content)) return false;
    seen.add(content);
    return true;
  });
  const keywords = new Set(paths.flatMap(focusTokens));
  const candidates = selectSections(snapshot, paths, declarations, keywords, options.auto);
  const inferred = invariants.filter((rule) => rule.id.startsWith('rule:'));
  // Explicit symbol requests are never silently discarded by auto routing.
  const evidence = collectCodeEvidence(snapshot.fileTree, snapshot.docs, paths, symbol);
  const decision = options.auto ? decidePack(paths, invariants, candidates, evidence) : undefined;
  const compact = decision?.mode === 'compact';
  const pack: PackResult = {
    ...(decision && { decision }),
    ...(protection?.warnings.length && { riskWarnings: protection.warnings }),
    invariants: invariants.filter((rule) => !rule.id.startsWith('rule:')), sections: [],
    source: explicit ? 'paths' : paths.length ? 'git' : 'none',
    targetCount: paths.length, maxTokens, estimatedTokens: 0, overBudget: false,
    omittedSections: candidates.length,
  };

  pack.estimatedTokens = measurePack(pack, format);
  if (pack.estimatedTokens > maxTokens) {
    pack.overBudget = true;
    pack.estimatedTokens = measurePack(pack, format);
    return PackResultSchema.parse(pack);
  }

  if (decision?.mode === 'skip') return PackResultSchema.parse(pack);
  // Only optional material is compressed. The caller's ceiling still applies to
  // the serialized response and explicit INV declarations are never discarded.
  const budget = compact ? Math.min(maxTokens, format === 'json' ? 500 : 360) : maxTokens;
  if (evidence) {
    // Reduce optional details before omitting a registration or its warning.
    const trimmed = { ...evidence, warnings: [...evidence.warnings, 'Evidence shortened to fit the budget.'] };
    const variants = [
      evidence,
      { ...trimmed, refs: evidence.refs.map(({ detail, ...ref }) => ref) },
      { ...trimmed, refs: evidence.refs.filter((ref) => ref.role === 'registration') },
      { ...trimmed, refs: [], warnings: ['Evidence omitted. Increase the token budget.'] },
    ];
    for (const variant of variants) {
      const cost = measurePack({ ...pack, evidence: variant }, format);
      if (cost > maxTokens) continue;
      pack.evidence = variant;
      pack.estimatedTokens = cost;
      break;
    }
  }

  const pinnedCost = pack.estimatedTokens;
  const inferredBudget = compact
    ? decision.reason === 'global-rules' ? budget : budget * 0.60
    : Math.max(maxTokens * 0.45, pinnedCost + (maxTokens - pinnedCost) * 0.30);
  for (const rule of inferred) {
    // An inferred constraint is quoted evidence, not an explicit INV. Leave
    // room for the requested module and its contract whenever they exist.
    const next = [...pack.invariants, rule];
    const cost = measurePack({ ...pack, invariants: next }, format);
    if (cost <= budget && (!candidates.length || cost <= inferredBudget)) {
      pack.invariants = next;
      pack.estimatedTokens = cost;
    }
  }
  const tryAdd = (item: PackedSection, limit = budget): boolean => {
    if (seen.has(item.content) || estimateTokens(item.content) > limit) {
      return false;
    }
    const sections = [...pack.sections, item];
    const omittedSections = pack.omittedSections - 1;
    const estimatedTokens = measurePack({ ...pack, sections, omittedSections }, format);
    if (estimatedTokens > limit) return false;
    seen.add(item.content);
    pack.sections = sections;
    pack.omittedSections = omittedSections;
    pack.estimatedTokens = estimatedTokens;
    return true;
  };

  // Prefer the exact contract row over copying the entire neighbouring tool catalogue.
  const spec = evidence?.refs.find((ref) => ref.role === 'spec');
  const direct = paths.length === 1 && snapshot.docMap.has(paths[0]!);
  const hasStrong = candidates.some(({ item }) => item.tier === 1 || paths.includes(item.docPath) ||
    item.matchReasons.some((reason) => /^(?:exact-path|directory-guide):/.test(reason)));
  let related = 0;
  for (const candidate of candidates) {
    if (related >= (compact ? 2 : 5) || pack.estimatedTokens >= budget) break;
    const { item, lines } = candidate;
    const row = spec && item.docPath === spec.path ? lines.find((l) => l.line === spec.line) : undefined;
    if (decision && !row && candidate.weak && !candidate.versioned) continue;
    const exact = paths.includes(item.docPath) || item.matchReasons.some((r) =>
      /^(?:directory-guide|exact-path|doc-edited|module|scope-match):/.test(r));
    // The cap is a ceiling. A focused task need not fill it with weak keyword hits.
    if (!row && !exact && item.tier === 2 && decision?.reason === 'scoped-rules' &&
        !candidate.versioned && item.matchReasons.length === 1 && item.matchReasons[0]?.startsWith('token:')) continue;
    if (!row && !exact && item.tier === 2 && hasStrong && (evidence || (direct && related >= 1) || related >= 2) &&
        item.matchReasons.every((r) => r.startsWith('token:'))) continue;
    const added = row ? tryAdd({ ...item, content: row.text.trim(), lineRange: [row.line, row.line], excerpt: true })
      : tryAdd(item) || excerpts(candidate, keywords).some((part) => tryAdd(part));
    if (added) {
      if (candidate.item.tier === 2) related++;
    }
  }
  // If no related passage fits the compact allowance, try a single intact
  // passage at the caller's limit before giving up. Never cut a rule mid-line.
  if (compact && decision.reason === 'related-document' && !pack.sections.length && budget < maxTokens) {
    pack.decision = { mode: 'full', reason: 'compact-overflow' };
    const added = candidates.some((candidate) => !candidate.weak && (
      excerpts(candidate, keywords).some((part) => tryAdd(part, maxTokens)) || tryAdd(candidate.item, maxTokens)
    ));
    if (!added) pack.decision = decision;
  }
  return PackResultSchema.parse(pack);
}
