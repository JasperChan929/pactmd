import type { PackedInvariant } from '../schema/pack.js';
import type { ParsedDocument, ProseLine } from './types.js';
import { estimateTokens, isAgentEntryDoc } from './filters.js';
import { activeGuidance, historicalSection } from './guidance.js';
import { sha256Hex } from '../utils/hash.js';
import { basenamePosix } from '../utils/paths.js';

// An ID in a cross-reference ("see INV-01") does not define a rule.
const DECLARATION = /^\s*(?:(?:[-+*]|\d+[.)]|#{1,6})\s+)?[*_`]*(INV-\d{1,4})[*_`]*(?=[\s:：—–-]|$)/;
const TASK_POINTER = /(?:下一个目标|下一个任务|下一步|当前任务|next (?:step|task|milestone))/i;

export function invariantDeclarations(
  docPath: string, prose: ProseLine[], ignored: ReadonlySet<number>,
): PackedInvariant[] {
  const declarations: PackedInvariant[] = [];
  for (let i = 0; i < prose.length; i++) {
    const first = prose[i]!;
    const match = first.text.match(DECLARATION);
    if (!match || ignored.has(first.line)) continue;
    const heading = /^\s*#/.test(first.text);
    const lines = [first.text.trim()];
    let end = first.line;
    // Preserve wrapped instructions. Never bridge an ignored line or a code fence.
    while (i + 1 < prose.length) {
      const next = prose[i + 1]!;
      if (next.line !== end + 1 || ignored.has(next.line) || DECLARATION.test(next.text) ||
          TASK_POINTER.test(next.text)) break;
      if (/^\s*#/.test(next.text) || (!heading && (!next.text.trim() ||
          /^\s*(?:[-+*]|\d+[.)])\s+/.test(next.text)))) break;
      end = next.line;
      lines.push(next.text);
      i++;
    }
    declarations.push({
      id: match[1]!, docPath, lineRange: [first.line, end], content: lines.join('\n').trim(),
    });
  }
  return declarations;
}

export function nestedEntry(doc: ParsedDocument): boolean {
  return !isAgentEntryDoc(doc.docPath) && isAgentEntryDoc(basenamePosix(doc.docPath));
}

const MANDATE = /\b(?:must(?: not)?|shall(?: not)?|never|do not|forbidden|required to)\b|严禁|禁止|不得|必须|绝不|始终保持|不可违反|不能将|不写入|不允许/i;
const BOUNDARY = /依赖边界|分层|铁律|红线|硬冻结|底线|\b(?:boundaries|invariants|hard rules|hard constraints)\b/i;
const NON_RULE = /(?:示例|举例|假设|例如|未来规划|\b(?:examples?|e\.g\.|for example|hypothetical|roadmap)\b)/i;

/** Quote only actual instructions. An inferred rule never acquires a fabricated INV number. */
export function globalDeclarations(docs: ParsedDocument[], paths: string[] = [], focused = false): PackedInvariant[] {
  const result: PackedInvariant[] = [];
  const inferred: Array<{ rule: PackedInvariant; priority: number; specific: boolean; section: string }> = [];
  const modules = new Set(paths.flatMap((p) => p.split('/')).filter((p) => p.length > 2));
  // Entrypoints win identical copies. Keep differing definitions visible.
  const ordered = [...docs].sort((a, b) =>
    Number(isAgentEntryDoc(b.docPath)) - Number(isAgentEntryDoc(a.docPath)));
  for (const doc of ordered) {
    if (!activeGuidance(doc) || doc.lifecycle !== 'evergreen' || !['norm', 'spec'].includes(doc.authority) ||
        doc.frontmatter.scope.length || nestedEntry(doc)) continue;
    for (const section of doc.sections) {
      if (section.inlineIgnore || historicalSection(section)) continue;
      const ignored = new Set(section.ignoredLines);
      const explicit = invariantDeclarations(doc.docPath, section.proseLines, ignored);
      result.push(...explicit);
      const heading = section.headingPath.join(' ');
      if (NON_RULE.test(heading) || (!isAgentEntryDoc(doc.docPath) &&
          !/全局(?:约束|不变量|红线)|\bglobal (?:constraints|invariants|rules)\b/i.test(heading))) continue;
      for (const { line, text } of section.proseLines) {
        if (ignored.has(line) || explicit.some((r) => r.lineRange[0] <= line && r.lineRange[1] >= line)) continue;
        // Do not promote a moving "next task" pointer to a permanent rule.
        const content = TASK_POINTER.test(text)
          ? text.split(/(?<=。)|(?<=\.)\s+/).find((part) =>
              MANDATE.test(part) && !TASK_POINTER.test(part))?.trim()
          : text.trim();
        if (!content || /^(?:#|<|\||[-*+] \[[ xX]\])|[:：]$/.test(content) ||
            NON_RULE.test(content) || !MANDATE.test(content.replace(/`[^`]*`/g, ''))) continue;
        // Do not cut off conditions or turn a fragment of a long list into a universal rule.
        if (estimateTokens(content) > 175) continue;
        const specific = Array.from(modules).some((name) => content.includes('`' + name + '`')) ||
          Array.from(content.matchAll(/`([^`\s]+\/[^`\s]+)`/g)).some((m) => {
            const prefix = m[1]!.replace(/^\.\//, '').replace(/\/$/, '');
            return paths.some((file) => file === prefix || file.startsWith(prefix + '/'));
          });
        const priority = (specific ? 12 : 0) + (BOUNDARY.test(content) ? 6 : 0) +
          (BOUNDARY.test(heading) ? 4 : 0) + (/严禁|禁止|不得|\b(?:never|must not)\b/i.test(content) ? 2 : 0);
        inferred.push({
          priority, specific, section: section.sectionKey,
          rule: { id: 'rule:' + sha256Hex(content), docPath: doc.docPath, lineRange: [line, line], content },
        });
      }
    }
  }
  // Numbered declarations are unconditional. Unnumbered evidence shares the
  // entrypoint's 300-token reserve and is ranked by the task at hand.
  // A package-specific mandate often has adjacent conditions under the same
  // heading. Prefer those over unrelated high-priority rules elsewhere.
  const targeted = focused ? inferred.filter((i) => i.specific) : [];
  let remaining = 300 - result.reduce((sum, r) => sum + estimateTokens(r.content), 0);
  const seen = new Set(result.map((r) => r.content));
  for (const { rule, section } of inferred.sort((a, b) => b.priority - a.priority)) {
    if (targeted.length && !targeted.some((t) => t.section === section)) continue;
    const cost = estimateTokens(rule.content);
    if (seen.has(rule.content) || cost > remaining) continue;
    result.push(rule);
    seen.add(rule.content);
    remaining -= cost;
  }
  return result;
}
