import path from 'node:path';
import picomatch from 'picomatch';
import { activeGuidance, historicalSection } from '../doc/guidance.js';
import type { DocSection, ParsedDocument } from '../doc/types.js';
import type { RepoFileTree } from './file-tree.js';
import type { CodeEvidence, EvidenceRef } from '../schema/pack.js';
import { definitions, registrations, type Registration } from './registrations.js';
import { readSources, SCRIPT, type Source } from './source-tokens.js';

interface Claim {
  doc: ParsedDocument;
  section: DocSection;
  line: number;
  text: string;
  name: string;
  fields: string[];
}

/** Only a column explicitly labelled as inputs supports field comparisons.
 * Backticks in descriptions, examples or output columns do not declare inputs. */
function inputClaims(docs: ParsedDocument[], paths: string[]) {
  const claims: Claim[] = [];
  for (const doc of docs) {
    if (!activeGuidance(doc) || doc.lifecycle !== 'evergreen') continue;
    if (doc.frontmatter.scope.length && !paths.some((p) => picomatch(doc.frontmatter.scope, { dot: true })(p))) continue;
    for (const section of doc.sections) {
      if (section.inlineIgnore || historicalSection(section) ||
          /examples?|示例|历史|deprecated/i.test(section.headingPath.join(' '))) continue;
      let column = -1;
      let previous = 0;
      for (const { text, line } of section.proseLines) {
        if (line !== previous + 1) column = -1;
        previous = line;
        if (!text.trim().startsWith('|') || section.ignoredLines.includes(line)) {
          column = -1;
          continue;
        }
        const cells = text.trim().slice(1).split(/(?<!\\)\|/).map((v) => v.trim());
        const input = cells.findIndex((v) => /^(?:关键|请求|输入)?(?:入参|参数)|^(?:inputs?|parameters?|arguments?|options?|flags?)\b/i.test(v));
        if (input > 0) { column = input; continue; }
        if (column < 1) continue;
        const name = cells[0]?.match(/^`([\w$][\w$.-]*)`$/)?.[1];
        if (!name) continue;
        const fields = Array.from((cells[column] ?? '').matchAll(/`([a-zA-Z_$][\w$]*)(?:\[\])?\??(?:\s+\([^`]*\))?`/g), (m) => m[1]!);
        if (fields.length) claims.push({ doc, section, line, text, name, fields });
      }
    }
  }
  return claims;
}

function difference(reg: Registration, claim: Claim): string[] {
  if (!reg.inputs || reg.kind !== 'tool') return [];
  return claim.fields.filter((field) => !reg.inputs!.includes(field));
}

export interface ScanCoverageGap {
  ruleId: 'l1/interface-drift';
  reason: 'source-limit-or-unreadable';
  checkedFiles: number;
  skippedFiles: number;
}

export function checkPublicInputs(tree: RepoFileTree, docs: ParsedDocument[], gaps: ScanCoverageGap[] = []) {
  const claims = inputClaims(docs, []);
  if (!claims.length) return [];
  const { sources, incomplete, checkedFiles, skippedFiles } = readSources(tree, [], true);
  if (incomplete) {
    gaps.push({ ruleId: 'l1/interface-drift', reason: 'source-limit-or-unreadable', checkedFiles, skippedFiles });
    // A second registration might exist outside the inspected subset.
    return [];
  }
  const tools = sources.flatMap(registrations).filter((r) => r.kind === 'tool');
  return claims.flatMap((claim) => {
    const found = tools.filter((r) => r.name === claim.name);
    if (found.length !== 1) return [];
    const reg = found[0]!;
    const missing = difference(reg, claim);
    return missing.length ? [{ claim, missing, ref: reg.ref }] : [];
  });
}

function linkedRefs(sources: Source[], reg: Pick<Registration, 'name' | 'handler' | 'constants' | 'inputs'>, refs: EvidenceRef[], warnings: string[]) {
  const names = new Set(reg.constants);
  const code = sources.filter((s) => !s.test);
  if (reg.handler) names.add(reg.handler);
  const seen = new Set<string>();
  for (let hop = 0; hop < 4 && names.size; hop++) {
    const hits = code.flatMap((s) => definitions(s, names));
    const pending = [...names];
    names.clear();
    for (const name of pending) {
      seen.add(name);
      const choices = hits.filter((d) => d.name === name);
      if (choices.length > 1) warnings.push('Ambiguous definition for ' + name);
      if (choices.length !== 1) continue;
      const { ref, parent, inputs } = choices[0]!;
      if (inputs?.length && reg.inputs) {
        const internal = inputs.filter((p) => !reg.inputs!.includes(p));
        if (internal.length) warnings.push('Schema fields outside registration: ' + internal.join(', '));
      } else if (inputs?.length) {
        ref.detail += ' [' + inputs.join(', ') + ']';
      }
      refs.push(ref);
      if (parent && !seen.has(parent)) names.add(parent);
    }
  }
  // A test is a navigation hint, never proof that it ran or passed.
  let best = 0;
  let test: EvidenceRef | undefined;
  for (const { tokens, path, test: isTest } of sources) {
    if (!isTest) continue;
    for (const [i, t] of tokens.entries()) {
      const score = t.literal && t.value === reg.name ? (tokens[i - 2]?.value === 'name' ? 4 : 2)
        : !t.literal && ((reg.handler && t.value === reg.handler) || t.value === reg.name) && tokens[i + 1]?.value === '(' ? 3 : 0;
      if (score > best) {
        best = score;
        test = { role: 'test', path, line: t.line };
      }
    }
  }
  if (test) refs.push(test);
}

const ENTRY = /^(?:index|server|handlers?|cli|commands?|routes?|api|tools?|main|app)\.[^.]+$/i;

export function collectCodeEvidence(
  tree: RepoFileTree, docs: ParsedDocument[], paths: string[], symbol?: string,
): CodeEvidence | undefined {
  if (!paths.length) return;
  const targets = paths.filter((p) => SCRIPT.test(p) || tree.hasDir(p) || p === '.');
  if (!symbol && !targets.some((p) => ENTRY.test(path.posix.basename(p)) || tree.hasDir(p))) return;
  const { sources, incomplete, local, skippedFiles } = readSources(tree, targets.length ? targets : paths);
  const claims = inputClaims(docs, paths);
  const relevant = (p: string) => paths.some((f) => p === f || p.startsWith(f + '/') || f === '.');
  const regs = sources.filter((s) => local(s.path)).flatMap(registrations)
    .filter((r) => symbol ? r.name === symbol : relevant(r.ref.path) ||
      (claims.some((c) => c.name === r.name) && sources.some((s) => relevant(s.path) &&
        s.tokens.some((t) => !t.literal && r.handler && t.value.startsWith(r.handler[0]!.toUpperCase() + r.handler.slice(1))))));
  const score = (r: Registration) => {
    const claim = claims.find((c) => c.name === r.name);
    return (claim ? difference(r, claim).length ? 4 : 2 : 0) + Number(relevant(r.ref.path));
  };
  regs.sort((a, b) => score(b) - score(a));
  if (!symbol && !regs.length) return;
  const name = symbol ?? regs[0]!.name;
  const choices = regs.filter((r) => r.name === name);
  const refs: EvidenceRef[] = [];
  const warnings: string[] = [];
  if (incomplete) warnings.push(`Source search limited. ${skippedFiles} file(s) were not checked.`);
  if (choices.length > 1) return {
    symbol: name, kind: 'unknown', refs: choices.slice(0, 3).map((r) => r.ref),
    warnings: [...warnings, 'Multiple registrations. Narrow the target path.'],
  };
  const reg = choices[0];
  const claim = claims.find((c) => c.name === name);
  if (claim) refs.push({ role: 'spec', path: claim.doc.docPath, line: claim.line, detail: claim.fields.join(', ') });
  if (reg) {
    refs.push(reg.ref);
    if (reg.kind === 'tool' && !reg.inputs) warnings.push('Registration inputs unresolved. Inspect the schema manually.');
    if (claim) {
      const missing = difference(reg, claim);
      if (missing.length) warnings.push('Documented but not declared in registration: ' + missing.join(', '));
    }
  }
  linkedRefs(sources, reg ?? { name, handler: name, constants: [] }, refs, warnings);
  const kind = reg?.kind ?? (refs.some((r) => r.role === 'handler') ? 'function'
    : refs.some((r) => r.role === 'schema') ? 'schema' : 'unknown');
  const expected: EvidenceRef['role'][] = ['handler', 'test'];
  if (kind === 'tool' || kind === 'unknown') expected.unshift('spec', 'registration', 'schema');
  if (kind === 'command' || kind === 'route') expected.unshift('spec');
  const missing = expected.filter((role) => !refs.some((ref) => ref.role === role));
  if (missing.length) warnings.push('Not located: ' + missing.join(', '));
  if (!symbol && regs.length > 1) warnings.push('Showing one of ' + regs.length + ' entries. Use --symbol to focus.');
  return { symbol: name, kind, refs, warnings };
}
