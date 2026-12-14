import path from 'node:path';
import { isAgentEntryDoc } from '../doc/filters.js';
import { activeGuidance, historicalSection, moduleAnnotations } from '../doc/guidance.js';
import type { DocSection, ParsedDocument } from '../doc/types.js';
import { computeFingerprint } from '../ignore/fingerprint.js';
import { checkPublicInputs, type ScanCoverageGap } from '../repo/interface-evidence.js';
import type { Finding } from '../schema/finding.js';
import type { L1RuleContext } from './context.js';

type ContractCategory = 'progress_drift' | 'dependency_drift' | 'cli_coverage' | 'interface_drift';
interface Claim {
  doc: ParsedDocument;
  section: DocSection;
  line: number;
  text: string;
}

function report(claim: Claim, category: ContractCategory, evidence: string, reason: string): Finding {
  const { doc, section, line, text } = claim;
  const ruleId = 'l1/' + category.replaceAll('_', '-');
  const fingerprint = computeFingerprint({
    ruleId, docPath: doc.docPath, headingPath: section.headingPath, anchorOrQuote: text,
  });
  return {
    id: ruleId + ':' + fingerprint.slice(7), fingerprint, ruleId, category,
    source: 'deterministic', severity: category === 'cli_coverage' ? 'P3' : 'P2', confidence: 1,
    docPath: doc.docPath, docLifecycle: doc.lifecycle, headingPath: section.headingPath,
    lineRange: [line, line], docQuote: text, codeEvidence: evidence, reason,
    suggestedAction: { type: 'manual_review', summary: reason },
  };
}

const TASK = /^(?:[-*+]\s+\[[ xX]\]\s+)[*`_]*([A-Z]{1,8}[-.]?\d+(?:\.\d+)*[a-z]?)\b/;
const NEXT = /(?:下一个目标子任务|下一个任务|下一步|当前任务|next (?:task|step|milestone))[\s:：(*（`_-]{0,12}([A-Z]{1,8}[-.]?\d+(?:\.\d+)*[a-z]?)\b/i;

function progressClaims(docs: ParsedDocument[], guidance: Claim[]): Finding[] {
  const tasks = new Map<string, { path: string; line: number; checked: boolean }[]>();
  for (const doc of docs) {
    for (const section of doc.sections) {
      if (historicalSection(section) || section.inlineIgnore) continue;
      for (const task of section.taskItems) {
        const id = task.rawLine.trim().match(TASK)?.[1];
        if (!id || section.ignoredLines.includes(task.line)) continue;
        const records = tasks.get(id) ?? [];
        records.push({ path: doc.docPath, line: task.line, checked: task.checked });
        tasks.set(id, records);
      }
    }
  }

  const findings: Finding[] = [];
  for (const claim of guidance) {
    const pointer = claim.text.match(NEXT);
    if (!pointer) continue;
    const id = pointer[1]!;
    const records = tasks.get(id) ?? [];
    // Reject ambiguous IDs and references to past plans.
    const record = records[0];
    if (records.length !== 1 || !record?.checked || record.path === claim.doc.docPath ||
        /原计划|曾经|previously|formerly|\bwas\b/i.test(claim.text.slice(0, pointer.index))) continue;
    findings.push(report(claim, 'progress_drift',
      `${record.path}:${record.line} marks ${id} complete.`,
      `The next-task pointer still names ${id}. Check the current plan before scheduling it again.`));
  }
  return findings;
}

interface PackageFacts {
  dir: string;
  name: string;
  manifest: string;
  dependencies: string[];
  bins: string[];
}

function manifests(ctx: L1RuleContext): PackageFacts[] {
  const facts: PackageFacts[] = [];
  for (const dir of ['', ...ctx.fileTree.workspaceRoots]) {
    const manifest = path.posix.join(dir, 'package.json');
    const raw = ctx.fileTree.readTextFile(manifest);
    if (!raw) continue;
    try {
      const pkg = JSON.parse(raw);
      if (typeof pkg?.name !== 'string') continue;
      const bins = typeof pkg.bin === 'string' ? [path.posix.basename(pkg.name)] : Object.keys(pkg.bin ?? {});
      facts.push({ dir, name: pkg.name, manifest, bins, dependencies: Object.keys(pkg.dependencies ?? {}) });
    } catch {
      // Invalid or partial manifests are not reliable evidence.
    }
  }
  return facts;
}

function checkDependencies(claim: Claim & { name: string }, packages: PackageFacts[]): Finding | undefined {
  if (/(?:严禁|禁止|不得|不能)依赖|(?:must not|never|does not) depend/i.test(claim.text)) return;
  const list = claim.text.match(/(?:依赖|depends on)\s+([\w.-]+(?:\s*\+\s*[\w.-]+)+)\s*(?:[（(]|$)/i);
  if (!list) return;
  const matches = (name: string) => packages.filter((p) => path.posix.basename(p.name) === name);
  const owners = matches(claim.name);
  const owner = owners[0];
  if (!owner || owners.length !== 1) return;
  const listed = list[1]!.split(/\s*\+\s*/);
  if (listed.some((name) => matches(name).length !== 1)) return;
  const internal = owner.dependencies.filter((dep) => packages.some((p) => p.name === dep));
  const extra = internal.filter((dep) => !listed.includes(path.posix.basename(dep)));
  const absent = listed.filter((name) => !internal.includes(matches(name)[0]!.name));
  if (!extra.length && !absent.length) return;
  return report(claim, 'dependency_drift',
    `${owner.manifest} runtime dependencies: ${internal.join(', ') || '(none)'}.`,
    [
      ...(extra.length ? [`Unlisted workspace dependencies: ${extra.join(', ')}.`] : []),
      ...(absent.length ? [`Absent from runtime dependencies: ${absent.join(', ')}.`] : []),
    ].join(' '));
}

function commands(lines: string[], bin: string): string[] {
  const result = new Set<string>();
  for (const line of lines) {
    const [program, command] = line.trim().split(/\s+/);
    if (program === bin && command && /^[a-z][\w-]*$/.test(command)) result.add(command);
  }
  return [...result];
}

function checkCli(ctx: L1RuleContext, doc: ParsedDocument, section: DocSection, packages: PackageFacts[]) {
  const findings: Finding[] = [];
  for (const pkg of packages) {
    for (const bin of pkg.bins) {
      const lines = section.codeBlocks.flatMap((block) => block.value.split('\n'));
      const listed = commands(lines, bin);
      if (listed.length < 2) continue;
      // Read source help literally. Never run the target program or package scripts.
      for (const ext of ['ts', 'js', 'mjs', 'cjs']) {
        const file = path.posix.join(pkg.dir, 'src', 'cli.' + ext);
        const source = ctx.fileTree.readTextFile(file);
        if (!source) continue;
        const start = source.search(/^[ \t]*Usage:\s*$/im);
        if (start < 0) continue;
        const usage = source.slice(start).split(/^(?:Options|Flags|Arguments|Examples):|^`/im)[0]!;
        const available = commands(usage.split('\n'), bin);
        if (!listed.every((name) => available.includes(name))) continue;
        const missing = available.filter((name) => !listed.includes(name));
        if (!missing.length) continue;
        const title = section.proseLines[0]!;
        findings.push(report(
          { doc, section, line: title.line, text: title.text }, 'cli_coverage',
          `${file} usage includes: ${missing.join(', ')}.`,
          'Review whether the command overview should mention these additional commands.',
        ));
        break;
      }
    }
  }
  return findings;
}

export function runContractRules(ctx: L1RuleContext, gaps: ScanCoverageGap[] = []): Finding[] {
  const docs = ctx.docs.filter(activeGuidance);
  const pointers: Claim[] = [];
  const findings: Finding[] = [];
  let packages: PackageFacts[] | undefined;
  for (const doc of docs) {
    if (doc.lifecycle !== 'evergreen') continue;
    for (const section of doc.sections) {
      if (section.inlineIgnore || historicalSection(section)) continue;
      for (const line of section.proseLines) {
        if (!section.ignoredLines.includes(line.line) && NEXT.test(line.text)) {
          pointers.push({ doc, section, ...line });
        }
      }
      if (isAgentEntryDoc(doc.docPath) || doc.authority === 'spec') {
        for (const row of moduleAnnotations(section)) {
          if (!/(?:依赖|depends on).*\+/i.test(row.text)) continue;
          const finding = checkDependencies({ doc, section, ...row }, packages ??= manifests(ctx));
          if (finding) findings.push(finding);
        }
      }
      if (/^README\.md$/i.test(doc.docPath) && section.codeBlocks.length &&
          /(?:CLI|命令行).*(?:命令|commands)|command reference/i.test(section.headingPath.at(-1) ?? '')) {
        findings.push(...checkCli(ctx, doc, section, packages ??= manifests(ctx)));
      }
    }
  }
  for (const { claim, ref, missing } of checkPublicInputs(ctx.fileTree, docs, gaps)) {
    findings.push(report(claim, 'interface_drift',
      `${ref.path}:${ref.line} registers ${claim.name} with ${ref.detail}.`,
      `Documented inputs not declared by the public registration: ${missing.join(', ')}. Check the intended contract.`,
    ));
  }
  if (pointers.length) findings.push(...progressClaims(docs, pointers));
  return findings;
}
