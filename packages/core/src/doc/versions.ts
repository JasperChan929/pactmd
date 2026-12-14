import path from 'node:path';
import picomatch from 'picomatch';
import type { PactmdConfig } from '../schema/config.js';
import type { VersionGroup } from '../schema/radar.js';
import { resolvePosixRelative } from '../utils/paths.js';
import { isAgentEntryDoc } from './filters.js';
import { activeGuidance, historicalSection } from './guidance.js';
import type { ParsedDocument } from './types.js';

// A suffix groups candidates. It never decides which edition is authoritative.
const VERSION = /^(.+?)[ ._-]+v(\d+(?:\.\d+){1,3})\.(mdx?|mdc)$/i;
const DESIGNATION = /(?:产品依据|实施依据|设计依据|以此为准|现行(?:规范|版本|设计)|当前(?:规范|版本|设计|实施方案)|权威(?:文档|版本|规范)|\b(?:canonical|source of truth|current (?:spec|plan|version|design|guide)|authoritative)\b)/i;
const NON_CURRENT = /(?:旧版|过往|历史|归档|示例|仅供参考|不再|草案|候选|此前|\b(?:previous|examples?|history|archived?|draft|superseded|not current)\b)/i;

// Pair explicit changes of phase priority with the corresponding earlier
// statement. These are quotes for human review, not semantic verdicts.
function priorities(doc: ParsedDocument) {
  const claims = new Map<string, { line: number; quote: string; docPath: string; revised: boolean }>();
  for (const section of doc.sections) {
    if (section.inlineIgnore || historicalSection(section)) continue;
    for (const { line, text } of section.proseLines) {
      if (section.ignoredLines.includes(line) || /^\s*(?:#|\|)/.test(text)) continue;
      const match = text.match(/(第[一二三四五六七八九十\d]+阶段|\b(?:phase|stage)\s+\d+\b).{0,24}?(?:只做|优先级|首要目标|优先验证|\bonly\b|\bpriority\b|\bprioriti[sz]e)/i);
      if (!match) continue;
      const phase = match[1]!.toLowerCase();
      const revised = /调整|改为|不再|\b(?:now|changed?|revised|instead)\b/i.test(text);
      if (revised || !claims.has(phase)) claims.set(phase, { docPath: doc.docPath, line, quote: text.trim(), revised });
    }
  }
  return claims;
}

function priorityReview(current: ParsedDocument, alternatives: ParsedDocument[]): VersionGroup['priorityReview'] {
  const currentClaims = priorities(current);
  const pairs: VersionGroup['priorityReview'] = [];
  for (const other of alternatives) {
    const previous = priorities(other);
    for (const [phase, { revised, ...claim }] of currentClaims) {
      const prior = previous.get(phase);
      if (!prior || !revised || prior.quote === claim.quote) continue;
      const { docPath, line, quote } = prior;
      pairs.push({ phase, current: claim, alternative: { docPath, line, quote } });
      if (pairs.length === 3) return pairs;
    }
  }
  return pairs;
}

function nominations(docs: ParsedDocument[]) {
  const byPath = new Map<string, { docPath: string; line: number }>();
  for (const doc of docs) {
    if (!activeGuidance(doc) || doc.lifecycle !== 'evergreen' ||
        !(isAgentEntryDoc(doc.docPath) || /^readme\.md$/i.test(doc.docPath))) continue;
    for (const sec of doc.sections) {
      if (sec.inlineIgnore || historicalSection(sec) || NON_CURRENT.test(sec.headingPath.join(' '))) continue;
      for (const link of sec.links) {
        if (link.imageOnly || sec.ignoredLines.includes(link.line)) continue;
        const text = sec.proseLines.find((p) => p.line === link.line)?.text ?? '';
        if ((!DESIGNATION.test(text) && !DESIGNATION.test(sec.headingPath.at(-1) ?? '')) ||
            NON_CURRENT.test(text)) continue;
        const target = link.url.split(/[?#]/)[0]!;
        if (!target || /^(?:\/|[a-z]+:)/i.test(target)) continue;
        try {
          byPath.set(resolvePosixRelative(doc.docPath, decodeURIComponent(target)),
            { docPath: doc.docPath, line: link.line });
        } catch {
          // A malformed link cannot confer authority.
        }
      }
    }
  }
  return byPath;
}

export function resolveVersions(docs: ParsedDocument[], config: PactmdConfig): VersionGroup[] {
  const families = new Map<string, ParsedDocument[]>();
  for (const doc of docs) {
    if (!activeGuidance(doc)) continue;
    const match = path.posix.basename(doc.docPath).match(VERSION);
    if (!match) continue;
    const key = path.posix.join(path.posix.dirname(doc.docPath), match[1]! + '.' + match[3]);
    const list = families.get(key) ?? [];
    list.push(doc);
    families.set(key, list);
  }
  const pins = nominations(docs);
  const result: VersionGroup[] = [];
  for (const family of families.values()) {
    if (family.length < 2) continue;
    const members = family.map((d) => d.docPath).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    const nominated = family.filter((doc) => pins.has(doc.docPath));
    const current = nominated.length === 1 ? nominated[0]!.docPath : null;
    const excluded: string[] = [];
    if (current) {
      for (const doc of family) {
        if (doc.docPath === current) {
          doc.guidanceRole = 'current';
          continue;
        }
        // A module-scoped contract or a deliberately active version can coexist.
        const fm = doc.frontmatter;
        if (fm.pactmd || fm.authority || fm.scope.length || fm.owner_of.length ||
            /^(?:current|active|supported)$/i.test(fm.status ?? '') ||
            config.lifecycleRules.some((r) => picomatch(r.pattern, { dot: true })(doc.docPath))) continue;
        doc.guidanceRole = 'alternative';
        excluded.push(doc.docPath);
      }
    }
    result.push({
      members, current, excluded, evidence: current ? pins.get(current) : undefined,
      priorityReview: current ? priorityReview(nominated[0]!, family.filter((d) => excluded.includes(d.docPath))) : [],
    });
  }
  return result;
}
