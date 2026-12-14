import { estimateTokens } from '../doc/filters.js';
import type { PackResult, PackedSection } from '../schema/pack.js';

export type PackFormat = 'text' | 'md' | 'json';

function location(item: Pick<PackedSection, 'docPath' | 'lineRange'>): string {
  const [start, end] = item.lineRange;
  return `${item.docPath}:${start}${end === start ? '' : '-' + end}`;
}

/** The exact payload used for budget checks and for delivery to the agent. */
export function renderPack(pack: PackResult, format: PackFormat = 'text'): string {
  if (format === 'json') return JSON.stringify(pack);
  const warnings = (pack.riskWarnings ?? []).map(warning => 'Review · ' + warning);
  if (pack.decision?.mode === 'skip') return [...warnings, `Pack skipped (${pack.decision.reason}).`].join('\n');
  const md = format === 'md';
  const parts: string[] = [...warnings];
  if (pack.invariants.length) {
    parts.push(md ? '## Global invariants' : 'Global invariants');
    parts.push(pack.invariants.map((inv) => `${inv.content}  (${location(inv)})`).join('\n'));
  }
  for (const tier of [1, 2]) {
    const items = pack.sections.filter((item) => item.tier === tier);
    if (!items.length) continue;
    const title = tier === 1 ? 'Module rules' : 'Related sections';
    parts.push((md ? '## ' : '') + title);
    for (const item of items) {
      const heading = item.headingPath.join(' > ');
      const source = [heading, location(item), item.excerpt ? 'excerpt' : ''].filter(Boolean).join(' · ');
      parts.push(`${md ? '### ' : ''}${source}\n${item.content}`);
    }
  }
  if (pack.evidence) {
    const { symbol, kind, refs, warnings } = pack.evidence;
    parts.push((md ? '## ' : '') + `Code evidence · ${symbol} (${kind})`);
    const lines = refs.map(({ role, path, line, end, detail }) =>
      `- ${role} ${path}:${line}${end ? '-' + end : ''}${detail ? ' · ' + detail : ''}`);
    for (const warning of warnings) lines.push('- Review: ' + warning);
    parts.push(lines.join('\n'));
  }
  if (!parts.length) {
    parts.push(pack.omittedSections ? 'No matching section fits the budget.' : 'No applicable constraints found.');
  }
  parts.push([
    ...(pack.decision ? [`Auto ${pack.decision.mode} (${pack.decision.reason})`] : []),
    `Estimated tokens ${pack.estimatedTokens}/${pack.maxTokens}`,
    `${pack.targetCount} target${pack.targetCount === 1 ? '' : 's'}`,
    `${pack.omittedSections} section${pack.omittedSections === 1 ? '' : 's'} omitted`,
    ...(pack.overBudget ? ['Budget exceeded. Mandatory content retained.'] : []),
  ].join(' · '));
  return parts.join('\n\n');
}

// The displayed count is part of the payload. Its width only increases at powers of ten.
export function measurePack(pack: PackResult, format: PackFormat): number {
  let count = 0;
  let next = estimateTokens(renderPack({ ...pack, estimatedTokens: count }, format));
  while (count !== next) {
    count = next;
    next = estimateTokens(renderPack({ ...pack, estimatedTokens: count }, format));
  }
  return count;
}
