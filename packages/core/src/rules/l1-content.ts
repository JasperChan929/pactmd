import { isAgentEntryDoc } from '../doc/filters.js';
import { activeGuidance, historicalSection } from '../doc/guidance.js';
import type { DocSection, ParsedDocument, ProseLine } from '../doc/types.js';
import { computeFingerprint } from '../ignore/fingerprint.js';
import type { Finding } from '../schema/finding.js';
import { dirnamePosix } from '../utils/paths.js';
import type { L1RuleContext } from './context.js';

type ContentIssue = 'empty_content' | 'repeated_content' | 'unregistered_doc' | 'duplicate_file';

function issue(doc: ParsedDocument, category: ContentIssue, evidence: string, summary: string,
  section?: DocSection, lines?: ProseLine[], anchor?: string): Finding {
  const ruleId = 'l1/' + category.replaceAll('_', '-');
  const headingPath = section?.headingPath ?? [];
  const docQuote = lines?.map(l => l.text).join('\n').trim() || section?.headingPath.at(-1) || doc.docPath;
  const fingerprint = computeFingerprint({
    ruleId, docPath: doc.docPath, headingPath, anchorOrQuote: anchor ?? docQuote,
  });
  const start = lines?.[0]?.line ?? section?.lineRange[0] ?? 1;
  return {
    id: ruleId + ':' + fingerprint.slice(7), ruleId, fingerprint, category,
    source: 'deterministic', severity: 'P3', confidence: 1,
    docPath: doc.docPath, docLifecycle: doc.lifecycle, headingPath,
    lineRange: [start, lines?.at(-1)?.line ?? start], docQuote,
    codeEvidence: evidence, reason: evidence, suggestedAction: { type: 'manual_review', summary },
  };
}

export function checkRootDocs(ctx: L1RuleContext): Finding[] {
  const allowed = new Set(ctx.config.rules.allowedRootDocs);
  return ctx.docs.filter(d => activeGuidance(d) && !d.docPath.includes('/') && !allowed.has(d.docPath))
    .map(d => issue(d, 'unregistered_doc', 'Root document missing from rules.allowedRootDocs.',
      'Register this file if intentional, or move it to the appropriate project directory.'));
}

const EXAMPLE = /(?:^|\/)_?(?:templates?(?:-[\w-]+)?|examples?|samples?|i18n|locales?)(?:\/|$)/i;
const SKIP = /(?:\b(?:examples?|samples?|templates?|history)\b|示例|样例|模板|历史)/i;
const PLACEHOLDER = /^(?:TBD|TODO|FIXME|待补充|待填写|待定|未完待续)[.。:：…]*$/i;
const RULE = /\b(?:must|shall|never|forbidden|required|do not|only if|default)\b|必须|不得|严禁|禁止|仅限|最多|至少|上限|最大|默认/i;
const STRUCTURE = /^(?:[|>#<]|:::|\*\*[\p{L} -]+[:：]\*\*|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]|[*_]{0,2}(?:given|when|then|and|but)\b|[*_]{0,2}[\p{L} -]{1,24}(?:\*\*)?[:：])|(?:[-*+]\s+)?!?\[[^\]]+\]\()/iu;

function significant(text: string) {
  return !STRUCTURE.test(text) && !/(?:[:：]|:::)$/.test(text) &&
    (text.length >= 40 || /[\u3400-\u9fff]/u.test(text) && text.length >= 20 ||
      text.length >= 8 && RULE.test(text) && /\d/.test(text));
}
const label = (p: string, n: number) => p + ':' + n;

/** Whole-tree, explicit audit. Compare complete prose blocks, never every pair. */
export function runContentAudit(ctx: L1RuleContext): Finding[] {
  const issues: Finding[] = [];
  const files = new Map<string, ParsedDocument>();
  const paragraphs = new Map<string, string>();
  const shared = new Set<string>();
  for (const doc of ctx.docs) {
    if (!activeGuidance(doc) || EXAMPLE.test(doc.docPath) ||
        /<!--\s*(?:parked|shelved)\b/i.test(doc.rawContent.slice(0, 512))) continue;
    const cross = !doc.frontmatter.scope.length && !doc.frontmatter.owner_of.length &&
      !isAgentEntryDoc(doc.docPath) && !/(?:^|\/)(?:README|SKILL|AGENTS|CLAUDE)\./i.test(doc.docPath);
    if (cross && doc.estimatedTokens >= 12 && doc.sections.every(s =>
        !s.ignoredLines.length && !s.inlineIgnore && !historicalSection(s) && !SKIP.test(s.headingPath.join(' ')))) {
      const id = doc.authority + '|' + doc.contentHash;
      const original = files.get(id);
      if (!original) files.set(id, doc);
      else if (original.rawContent === doc.rawContent) {
        // Existing same-directory detection already covers substantial files.
        if (doc.estimatedTokens < 100 || dirnamePosix(doc.docPath) !== dirnamePosix(original.docPath)) {
          issues.push(issue(doc, 'duplicate_file', 'Identical document content in ' + original.docPath,
            'Check whether both copies are needed.', undefined, undefined, doc.contentHash));
        }
        continue;
      }
    }
    const local = new Map<string, string>();
    const reported = new Set<string>();
    const sectionBodies = new Map<string, string>();
    for (const [index, section] of doc.sections.entries()) {
      if (section.inlineIgnore || historicalSection(section) || SKIP.test(section.headingPath.join(' '))) continue;
      const ignored = new Set(section.ignoredLines);
      const rows = section.proseLines.filter(l =>
        !(section.headingLevel && l.line === section.lineRange[0]) && !ignored.has(l.line) && l.text.trim());
      const leaf = (doc.sections[index + 1]?.headingLevel ?? 0) <= section.headingLevel;
      if (!section.codeBlocks.length && !ignored.size && leaf &&
          (!rows.length || (rows.length === 1 && PLACEHOLDER.test(rows[0]!.text.trim())))) {
        issues.push(issue(doc, 'empty_content', rows.length ? 'Only a placeholder remains.' : 'No content in document or leaf section.',
          'Add the missing rule or confirm this space is intentional.', section, rows));
        continue;
      }
      // Several small paragraphs can form one repeated section. Emit one
      // location pair instead of repeating the warning for every paragraph.
      if (rows.length > 1 && !ignored.size && !section.codeBlocks.length &&
          rows.every(l => !STRUCTURE.test(l.text.trim()))) {
        const body = rows.map(l => l.text.trim()).join('\n');
        const previous = sectionBodies.get(body);
        if (previous && significant(body)) {
          if (!reported.has(body)) {
            reported.add(body);
            issues.push(issue(doc, 'repeated_content', 'Same section body at ' + previous + ' and ' +
              label(doc.docPath, rows[0]!.line) + '.', 'Check whether both sections are needed.',
              section, rows.slice(0,1), body));
          }
          continue;
        }
        sectionBodies.set(body, label(doc.docPath, rows[0]!.line));
      }
      const blocks: ProseLine[][] = [];
      for (const row of rows) {
        const previous = blocks.at(-1);
        if (!previous || row.line !== previous.at(-1)!.line + 1 || /^\s*[-*+]\s/.test(row.text)) blocks.push([row]);
        else previous.push(row);
      }
      for (const block of blocks) {
        const text = block.map(r => r.text.trim()).join(' ');
        if (!significant(text)) continue;
        const key = doc.authority + '|' + text;
        const canShare = cross && RULE.test(text);
        const own = local.get(text);
        const prior = own ?? (canShare ? paragraphs.get(key) : undefined);
        const here = label(doc.docPath, block[0]!.line);
        if (!own) local.set(text, here);
        if (canShare && !paragraphs.has(key)) paragraphs.set(key, here);
        if (!prior || reported.has(text) || (!own && shared.has(key))) continue;
        if (!own) shared.add(key);
        reported.add(text);
        issues.push(issue(doc, 'repeated_content', 'Same passage at ' + prior + ' and ' + here + '.',
          'Check the scope of both passages before consolidating.', section, block));
      }
    }
  }
  return issues;
}
