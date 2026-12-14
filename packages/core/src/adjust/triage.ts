import { existsSync, lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { IGNORE_FILENAME, loadIgnoreFile, serializeIgnoreFile } from '../ignore/store.js';
import { loadWorkspaceSnapshot, rebuildReview, runScan, type ScanResult, type WorkspaceSnapshot } from '../pipeline.js';
import { deduplicateAndSortFindings } from '../rules/run-l1.js';
import type { AdjustmentEdit } from '../schema/adjustment.js';
import { FindingSchema, type Finding } from '../schema/finding.js';
import { IgnoreFileSchema } from '../schema/ignore.js';
import { SemanticJudgeIdSchema } from '../schema/semantic.js';
import { activeGuidance } from '../doc/guidance.js';
import { bindEvidence, intact } from '../semantic/evidence.js';
import { verifySemanticFindings } from '../semantic/hallucination-guard.js';
import { sha256Hex } from '../utils/hash.js';
import { applyEdits, createAlongside, updateExisting } from './write.js';

export type Decision =
  | { type: 'accept' | 'delete' | 'archive' | 'fix_code' }
  | { type: 'merge'; canonicalDoc: string }
  | { type: 'ignore'; reason: string; expiresAt?: string };

export interface PreparedDecision {
  preview: string;
  /** Only call after presenting this exact preview and receiving confirmation. */
  apply?: () => void;
}

const ReportSchema = z.union([
  z.array(FindingSchema),
  z.object({ findings: z.array(FindingSchema) }).transform((report) => report.findings),
]);

const isDeep = (f: Finding) => ['l1/repeated-content', 'l1/empty-content', 'l1/duplicate-file'].includes(f.ruleId);

export function loadTriage(repoRoot: string, report?: unknown) {
  const deep = report !== undefined && ReportSchema.parse(report).some(isDeep);
  const scan = runScan({ repoRoot, dryRun: true, deep });
  if (report === undefined) return { findings: scan.findings, readOnly: [] as Finding[], rejected: 0 };
  return validateReport(report, scan, loadWorkspaceSnapshot(repoRoot, { persistIndex: false }));
}

function validateReport(report: unknown, scan: ScanResult, snapshot: WorkspaceSnapshot) {
  const { docs, config, fileTree, repoRoot } = snapshot;
  const ignoreEntries = loadIgnoreFile(repoRoot);
  const selected: Finding[] = [];
  const readOnly: Finding[] = [];
  const scopes = new Map<string, ReturnType<typeof rebuildReview>>();
  const candidates = ReportSchema.parse(report);
  for (const f of candidates) {
    if (f.source === 'deterministic') {
      const current = scan.findings.find((item) => item.fingerprint === f.fingerprint);
      if (current) selected.push(current);
      continue;
    }
    const id = SemanticJudgeIdSchema.safeParse(f.ruleId.replace(/^l2\//, ''));
    if (!id.success || f.ruleId !== 'l2/' + id.data) continue;
    let allowedSections: Set<string> | undefined;
    let diffPaths = new Set<string>();
    const proof = f.reviewEvidence;
    if (proof && !intact(f)) continue;
    if (proof && !(proof.scope.command === 'verify' && proof.scope.custom)) {
      const key = JSON.stringify(proof.scope);
      if (!scopes.has(key)) {
        // A removed branch, target, or inaccessible baseline cannot authorize edits.
        try { scopes.set(key, rebuildReview(snapshot, proof.scope)); }
        catch { scopes.set(key, undefined); }
      }
      const material = scopes.get(key);
      if (!material || material.bundle.responseTemplate.reviewId !== proof.reviewId) continue;
      const judge = material.plan.reviews.find((job) => job.judgeId === id.data);
      if (!judge) continue;
      allowedSections = new Set(judge.sections.map(({ section }) => section.sectionKey));
      diffPaths = new Set(material.plan.changedFiles);
    }
    const { verified } = verifySemanticFindings({
      judgeId: id.data, rawFindings: [{ ...f, evidencePaths: f.evidencePaths ?? [] }],
      docs, fileTree, allowedSections, diffPaths, ignoreEntries, confidenceThreshold: config.confidenceThreshold,
    });
    const checked = verified[0];
    if (!checked || checked.fingerprint !== f.fingerprint) continue;
    if (!proof || !allowedSections) {
      // Legacy and simulated reports have no reproducible live review. Keep
      // them separate even when the quote and evidence path still exist.
      readOnly.push(checked);
      continue;
    }
    const bound = bindEvidence(checked, proof.scope, proof.reviewId);
    if (bound.reviewEvidence?.findingHash === proof.findingHash) selected.push(bound);
  }
  return {
    findings: deduplicateAndSortFindings(selected), readOnly: deduplicateAndSortFindings(readOnly),
    rejected: candidates.length - selected.length - readOnly.length,
  };
}

function prepareIgnore(root: string, f: Finding, decision: Extract<Decision, { type: 'ignore' }>): PreparedDecision {
  const reason = decision.reason.trim();
  if (!reason) throw new Error('An ignore reason is required.');
  const expiresAt = decision.expiresAt;
  if (expiresAt && !(Date.parse(expiresAt) > Date.now())) throw new Error('Expected a future expiration date.');
  const file = path.join(root, IGNORE_FILENAME);
  const before = existsSync(file) ? readFileSync(file) : null;
  // Never replace a corrupt store with an empty list.
  const entries = before ? IgnoreFileSchema.parse(JSON.parse(before.toString('utf8'))).entries : [];
  const { docPath, fingerprint, ruleId } = f;
  const after = serializeIgnoreFile([
    ...entries.filter((entry) => entry.fingerprint !== fingerprint),
    { docPath, fingerprint, ruleId, reason, createdAt: new Date().toISOString(), expiresAt },
  ]);
  return {
    preview: `${IGNORE_FILENAME}\n+ ${fingerprint} ${docPath} · ${reason} (${expiresAt ?? 'no expiry'})`,
    apply() {
      if (before) updateExisting(file, before, Buffer.from(after));
      else createAlongside(root, IGNORE_FILENAME, after, () => {});
    },
  };
}

function showEdit(edit: AdjustmentEdit): string {
  return `@@ ${edit.docPath}:${edit.line}:${edit.column} @@\n- ${edit.before.replaceAll('\n', '\n- ')}\n+ ${edit.after.replaceAll('\n', '\n+ ')}`;
}

export function prepareDecision(repoRoot: string, finding: Finding, decision: Decision): PreparedDecision {
  const root = realpathSync(repoRoot);
  // Capture immutable inputs. A caller may reuse and mutate its original objects
  // during an interactive confirmation.
  const item = FindingSchema.parse(finding);
  const intent = { ...decision };
  const prepared = prepareOnce(root, item, intent);
  const commit = prepared.apply;
  if (!commit) return { preview: prepared.preview };
  return {
    preview: prepared.preview,
    apply() {
      const fresh = prepareOnce(root, item, intent);
      if (!fresh.apply || fresh.preview !== prepared.preview || fresh.canonicalHash !== prepared.canonicalHash) {
        throw new Error('Evidence or preview changed. Review again before writing.');
      }
      // Use the original closure so byte-level preconditions still guard
      // against changes to the destination between preview and confirmation.
      commit();
    },
  };
}

function prepareOnce(root: string, finding: Finding, decision: Decision): PreparedDecision & { canonicalHash?: string } {
  const snapshot = loadWorkspaceSnapshot(root, { persistIndex: false });
  const baseline = runScan({ repoRoot: root, dryRun: true, deep: isDeep(finding) });
  const { findings, readOnly } = validateReport([finding], baseline, snapshot);
  if (readOnly.length) throw new Error('Read-only report. Run a fresh verify or challenge before applying changes.');
  const f = findings[0];
  if (!f) throw new Error('Evidence changed or finding is stale, ignored or no longer verifiable.');
  if (decision.type === 'ignore') return prepareIgnore(root, f, decision);
  if (decision.type === 'fix_code') {
    return { preview: [
      `Correct the implementation to honor ${f.docPath} at ${f.headingPath.join(' > ')}.`,
      f.docQuote, f.codeEvidence, f.reason, 'Preserve the requirement and add a regression test.',
    ].join('\n') };
  }

  const { docMap } = snapshot;
  const doc = docMap.get(f.docPath);
  if (!doc || doc.lifecycle === 'immutable' || doc.lifecycle === 'ignore') throw new Error('Inactive document.');
  const known = new Set(baseline.findings.map((item) => item.fingerprint));
  const validate = () => {
    const after = runScan({ repoRoot: root, persistIndex: false });
    if (after.findings.some((item) => item.severity === 'P0' && !known.has(item.fingerprint))) {
      throw new Error('The change introduced a broken reference.');
    }
  };
  const apply = (edits: AdjustmentEdit[]) => applyEdits(root, docMap, edits, validate);
  const { docPath, fingerprint, docQuote, suggestedAction: action } = f;

  if (decision.type === 'archive') {
    if (f.ruleId === 'l1/duplicate-draft' && /[-_](?:v(?:[2-9]|\d{2,})|new|final|copy|draft|backup)\.(?:md|mdx|mdc)$/i.test(docPath)) {
      const destination = '.pactmd/scratch/' + docPath;
      const file = doc.absolutePath;
      const raw = readFileSync(file, 'utf8');
      if (sha256Hex(raw.replace(/\r\n/g, '\n')) !== doc.contentHash || !Buffer.from(raw).equals(readFileSync(file))) {
        throw new Error('Draft changed or is not UTF-8.');
      }
      return {
        preview: `Move ${docPath} → ${destination}`,
        apply: () => createAlongside(root, destination, raw, () => {
          if (!lstatSync(file).isFile() || path.relative(file, realpathSync(file)) ||
              readFileSync(file, 'utf8') !== raw) throw new Error('Draft changed.');
          unlinkSync(file);
          try {
            validate();
          } catch (error) {
            writeFileSync(file, raw, { flag: 'wx' });
            throw error;
          }
        }, file),
      };
    }
    if (doc.lifecycle !== 'ephemeral' || f.ruleId !== 'l1/stale-or-bloat') {
      throw new Error('Only draft copies and completed plan items can be archived.');
    }
    const done = doc.sections.flatMap((section) =>
      section.taskItems.filter((task) => task.checked && !section.ignoredLines.includes(task.line)));
    if (!done.length || done.some((t) => !/^[-*+] \[[xX]\]/.test(t.rawLine) || t.endLine !== t.line)) {
      throw new Error('No safely separable completed checklist items.');
    }
    const destination = 'docs/archive/' + docPath.replace(/^docs\//, '');
    const content = ['---', 'pactmd: immutable', '---', '', '# Completed tasks', '',
      ...done.map((task) => task.rawLine), ''].join('\n');
    const edits = done.map((task) => ({
      docPath, fingerprint, line: task.line, column: 1, before: task.rawLine, after: '',
    }));
    return {
      preview: `Archive ${done.length} completed items from ${docPath} → ${destination}\n${content}`,
      apply: () => createAlongside(root, destination, content, () => apply(edits)),
    };
  }

  if (decision.type === 'accept' && f.source === 'deterministic') {
    const edit = baseline.adjustments?.edits.find((item) => item.fingerprint === fingerprint);
    if (!edit) throw new Error('No safe rename available. Choose another action.');
    return { preview: showEdit(edit), apply: () => apply([edit]) };
  }

  if (f.source !== 'llm' || f.verdict === 'code_drift' || f.verdict === 'needs_decision') {
    throw new Error('This finding cannot change the quoted requirement.');
  }
  const section = doc.sections.find((s) => s.lineRange[0] <= f.lineRange[0] && s.lineRange[1] >= f.lineRange[1]);
  if (!section || section.rawText.split(docQuote).length !== 2) throw new Error('Ambiguous quote.');
  const line = f.lineRange[0];
  const column = section.rawText.slice(0, section.rawText.indexOf(docQuote)).split('\n').at(-1)!.length + 1;
  let after: string;
  let canonicalHash: string | undefined;
  if (decision.type === 'delete') {
    after = '';
  } else if (decision.type === 'merge') {
    const canonical = docMap.get(decision.canonicalDoc);
    if (f.category !== 'semantic_duplicate' || !canonical || canonical === doc ||
        canonical.lifecycle !== 'evergreen' || !activeGuidance(canonical)) {
      throw new Error('Choose a different, authoritative document for a semantic duplicate.');
    }
    canonicalHash = canonical.contentHash;
    const link = path.posix.relative(path.posix.dirname(docPath), canonical.docPath);
    after = `[See canonical rule](${link.split('/').map(encodeURIComponent).join('/')})`;
  } else if (action.type === 'check_task') {
    const task = section.taskItems.find((t) => t.line === line && !t.checked && t.rawLine.trim() === docQuote);
    if (!task || f.category !== 'plan_already_done') throw new Error('Expected an unchecked task.');
    after = docQuote.replace('[ ]', '[x]');
  } else if (action.type === 'replace' && action.replacementText) {
    after = action.replacementText;
  } else {
    throw new Error('There is no exact replacement for this finding.');
  }
  const edit = { docPath, fingerprint, line, column, before: docQuote, after };
  return { preview: showEdit(edit), apply: () => apply([edit]), canonicalHash };
}
