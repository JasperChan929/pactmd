import type { DocSection, ParsedDocument } from './types.js';

/** A handoff log can live inside an otherwise active plan. Keep its sibling tasks. */
export function historicalSection(section: DocSection): boolean {
  return section.headingPath.some((heading) =>
    /(?:会话交接日志|历史会话|历史交接|历史执行记录|已归档日志|\b(?:session handoff log|handoff history|session history|archived sessions)\b|^(?:session|会话)\s*#\s*\d+\b)/i.test(heading));
}

export function activeGuidance(doc: ParsedDocument): boolean {
  return doc.lifecycle !== 'immutable' && doc.lifecycle !== 'ignore' &&
    doc.guidanceRole !== 'alternative' && doc.guidanceRole !== 'evidence' &&
    doc.authority !== 'derived' && doc.authority !== 'history';
}

export function archivedRecord(doc: ParsedDocument): boolean {
  const title = doc.sections.find((s) => s.headingLevel === 1)?.headingPath[0] ?? '';
  const intro = doc.sections[0]?.proseText.slice(0, 900) ?? '';
  return /(?:历史.*(?:日志|记录).*归档|(?:归档|封存).*(?:历史会话|交接记录)|\b(?:session|handoff|progress|meeting notes?) archive\b|\barchived (?:sessions|handoffs|meeting notes|progress logs)\b)/i.test(title) ||
    (/(?:^|[-_.])archive(?:d)?[-_.]/i.test(doc.docPath) &&
      /无损归档自|历史(?:会话|日志)|archived (?:from|on)|historical (?:log|record)/i.test(intro));
}

export function deferredDraft(doc: ParsedDocument): boolean {
  const intro = doc.sections[0]?.proseText.slice(0, 900) ?? '';
  return /(?:远期|草案|RFC|deferred|future (?:design|draft))/i.test(intro) &&
    /(?:不(?:纳入|加载|引入|进入).{0,18}(?:上下文|当前迭代|本期开发)|(?:exclude|do not load|keep out of).{0,32}(?:current|active) (?:context|sprint|development))/i.test(intro);
}

/** Annotated directory trees in architecture docs are an explicit module map.
 * Do not treat arbitrary fenced examples as path assertions. */
export function moduleAnnotations(section: DocSection) {
  const rows: Array<{ name: string; line: number; text: string }> = [];
  for (const block of section.codeBlocks) {
    if (block.lang && !/^(?:text|plain|plaintext|tree)$/i.test(block.lang)) continue;
    for (const [offset, text] of block.value.split('\n').entries()) {
      const name = text.match(/[├└]─+\s*([\w.-]+)\/\s+(?:#|\/\/)\s*\S/)?.[1];
      const line = block.lineRange[0] + offset + 1;
      if (name && !section.ignoredLines.includes(line)) rows.push({ name, line, text });
    }
  }
  return rows;
}
