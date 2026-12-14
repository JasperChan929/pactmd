import { trace, recheck } from './impact/index.js';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { planRenameFixes } from './adjust/plan.js';
import { applyEdits } from './adjust/write.js';
import type { AdjustmentReport } from './schema/adjustment.js';
import path from 'node:path';
import { loadConfig } from './config/load-config.js';
import { readLocalDocuments, type ParseJob } from './doc/parallel.js';
import { classifyDocument, inactiveForPack } from './doc/classifier.js';
import { readCodeSnippets, selectReviewMaterial, visibleDiffs } from './semantic/material.js';
import { discoverDocuments, type DiscoveredFile } from './doc/discover.js';
import { isAgentEntryDoc } from './doc/filters.js';
import { activeGuidance, historicalSection } from './doc/guidance.js';
import { parseMarkdownDocument } from './doc/parser.js';
import type { ParseCache } from './doc/parse-cache.js';
import { runNewDocRadar } from './doc/radar.js';
import { resolveVersions } from './doc/versions.js';
import { markGuidanceRoles, referenceFilter } from './doc/provenance.js';
import type { DocSection, ParsedDocument } from './doc/types.js';
import { loadIgnoreFile } from './ignore/store.js';
import { buildPack, type PackOptions } from './pack/index.js';
import type { PackResult } from './schema/pack.js';
import { selectVerificationSections, checkVerificationCache, type GateDecision } from './index/gate.js';
import { buildReverseIndex, queryRelevantSections } from './index/reverse-index.js';
import {
  createCacheEntry,
  loadReverseIndex,
  putCachedVerification,
  saveReverseIndex,
} from './index/store.js';
import { RepoFileTree } from './repo/file-tree.js';
import { GitSnapshot } from './repo/git-snapshot.js';
import {
  getGitDiff, getWorktreePaths,
  getGitRenameMap,
  hasGitHead,
  type GitDiffResult,
  type GitFileDiff,
} from './repo/git.js';
import { untrackedChanges, untrackedNotice, type UntrackedSummary } from './repo/untracked.js';
import { runLayer1Rules, type ScanCoverageGap } from './rules/run-l1.js';
import { runBrokenLinkRule } from './rules/l1-broken-link.js';
import type { PactmdConfig } from './schema/config.js';
import type { Finding, ReviewScope } from './schema/finding.js';
import type { RadarReport, VersionGroup } from './schema/radar.js';
import type { ReverseIndex } from './schema/reverse-index.js';
import { validateReview } from './semantic/review.js';
import type { ContextBundle, Truncation } from './schema/semantic.js';
import {
  buildContextBundle,
  extractGlobalInvariants,
  extractProjectNonGoals,
} from './semantic/context-export.js';
import { modelRequests, planVerify, planChallenge, runReviewPlan, type ReviewPlan } from './semantic/engine.js';
import { bindEvidence } from './semantic/evidence.js';
import type { GuardRejection } from './semantic/hallucination-guard.js';
import type { SemanticProvider, SemanticProviderFactory, TokenUsage } from './semantic/provider.js';
import { sha256Hex } from './utils/hash.js';
import { toPosixPath } from './utils/paths.js';

interface WorkspaceDocuments {
  newFiles?: ReturnType<typeof untrackedChanges>;
  references: Set<string>;
  referenceCopies: number;
  versionGroups: VersionGroup[];
  repoRoot: string;
  config: PactmdConfig;
  fileTree: RepoFileTree;
  docs: ParsedDocument[];
  docMap: Map<string, ParsedDocument>;
  previousIndex: ReverseIndex | null;
  radar: RadarReport;
}

export interface WorkspaceSnapshot extends WorkspaceDocuments {
  index: ReverseIndex;
}

export type DocumentProgress = (processed: number, total: number) => void;

interface ReadOptions {
  git?: GitSnapshot;
  parseCache?: ParseCache;
  artifact?: boolean;
  priorChanges?: GitFileDiff[];
  taskContext?: boolean;
  onProgress?: DocumentProgress;
  untracked?: ReturnType<typeof getWorktreePaths> & { include: boolean };
}

function prepareWorkspace(repoRoot: string, options: ReadOptions, reuse?: Map<string, ParsedDocument>) {
  const absRoot = path.resolve(repoRoot);
  const config = loadConfig(absRoot, options.git);
  const fileTree = new RepoFileTree(absRoot, config.exclude, options.git);
  // A source-only change needs previous path visibility, but not a second
  // copy of every Markdown blob. Reclassify the prior docs when a document
  // or policy was touched, including renames and deletions.
  const changed = options.priorChanges?.flatMap(({ path, oldPath }) => oldPath ? [path, oldPath] : [path]);
  const onlyCode = changed && !changed.some((f) => /(?:^|\/)(?:\.gitignore|pactmd\.config\.(?:ya?ml|json))$/i.test(f)) &&
    !discoverDocuments(absRoot, config, changed.map((relPath) => ({ relPath, absolutePath: '' }))).length;
  const newFiles = options.untracked && untrackedChanges(fileTree, options.untracked.names, options.untracked.include);
  const tracked = options.untracked?.tracked;
  const discoveredDocs = onlyCode ? [] : discoverDocuments(absRoot, config, fileTree.allFiles)
    .filter((doc) => !tracked || tracked.has(doc.relPath) || newFiles?.contents.has(doc.relPath));
  options.git?.preload(discoveredDocs.map((d) => d.relPath));

  const references = new Set<string>();
  const priorArchives: ParsedDocument[] = [];
  const referenceHashes = new Set<string>();
  const isReference = referenceFilter(config, fileTree);
  function prepare(file: DiscoveredFile, raw: string): ParsedDocument | ParseJob | undefined {
    if (!options.artifact && isReference(file.relPath, raw)) {
      references.add(file.relPath);
      referenceHashes.add(sha256Hex(raw, 64));
      return;
    }
    if (options.taskContext && inactiveForPack(file.relPath, raw, config)) {
      // A pack between two scans must not evict unchanged anchor tables.
      const cached = options.parseCache?.get(file.absolutePath, raw);
      if (cached) priorArchives.push(cached);
      references.add(file.relPath);
      return;
    }
    const prior = reuse?.get(file.relPath);
    if (prior && prior.rawContent === raw.replace(/\r\n/g, '\n')) return { ...prior };
    const cached = options.parseCache?.get(file.absolutePath, raw);
    // One host may switch between a repository and a nested project.
    // Section IDs and path resolution must use the caller's current root.
    return cached?.docPath === file.relPath ? cached : { ...file, raw };
  }

  function finish(docs: ParsedDocument[]): WorkspaceDocuments {
    // Reclassify even cached parses. Rules, files and project roots may change.
    for (const parsed of docs) {
      Object.assign(parsed, classifyDocument(parsed, {
        config,
        codePathResolver: (candidate, fromDoc) => fileTree.resolvePath(candidate, fromDoc),
      }));
      delete parsed.guidanceRole;
    }
    options.onProgress?.(discoveredDocs.length, discoveredDocs.length);
    const versionGroups = resolveVersions(docs, config);
    markGuidanceRoles(docs, config);
    options.parseCache?.refresh(priorArchives.length ? docs.concat(priorArchives) : docs);
    const docMap = new Map(docs.map((d) => [d.docPath, d]));
    const previousIndex = options.git || options.taskContext ? null : loadReverseIndex(absRoot);
    const radar = runNewDocRadar(docs.filter(activeGuidance), previousIndex);
    return {
      repoRoot: absRoot, config, fileTree, docs, docMap, previousIndex, radar, references, versionGroups, newFiles,
      referenceCopies: references.size - referenceHashes.size,
    };
  }
  return { discoveredDocs, newFiles, prepare, finish };
}

function readWorkspace(repoRoot: string, options: ReadOptions, reuse?: Map<string, ParsedDocument>) {
  const { discoveredDocs, newFiles, prepare, finish } = prepareWorkspace(repoRoot, options, reuse);
  const docs: ParsedDocument[] = [];
  for (const [i, file] of discoveredDocs.entries()) {
    options.onProgress?.(i, discoveredDocs.length);
    const raw = options.git ? options.git.read(file.relPath)!
      : newFiles?.contents.get(file.relPath) ?? readFileSync(file.absolutePath, 'utf8');
    const item = prepare(file, raw);
    if (item) docs.push('raw' in item ? parseMarkdownDocument(file.relPath, file.absolutePath, raw) : item);
  }
  return finish(docs);
}

async function readLocalWorkspace(repoRoot: string, options: Pick<ReadOptions, 'taskContext' | 'parseCache' | 'onProgress'>) {
  const { discoveredDocs, prepare, finish } = prepareWorkspace(repoRoot, options);
  return finish(await readLocalDocuments(discoveredDocs, prepare, options.onProgress));
}

export function loadWorkspaceSnapshot(
  repoRoot: string,
  options: { persistIndex?: boolean; git?: GitSnapshot; parseCache?: ParseCache; onProgress?: DocumentProgress } = {},
): WorkspaceSnapshot {
  return indexWorkspace(readWorkspace(repoRoot, options), !options.git && options.persistIndex === true);
}

function indexWorkspace(workspace: WorkspaceDocuments, persist: boolean): WorkspaceSnapshot {
  const { docs, fileTree, docMap, previousIndex, radar } = workspace;
  const index = buildReverseIndex(
    docs,
    fileTree,
    previousIndex?.verificationCache ?? {},
  );

  index.pendingReview = Array.from(new Set([
    ...(previousIndex?.pendingReview ?? []),
    ...radar.discoveries.map((d) => d.docPath),
  ])).filter((file) => {
    const doc = docMap.get(file);
    return doc && activeGuidance(doc);
  });

  if (persist) {
    saveReverseIndex(workspace.repoRoot, index);
  }

  return { ...workspace, index };
}

export function runPack(options: PackOptions): PackResult {
  const workspace = readWorkspace(options.repoRoot, { taskContext: true, parseCache: options.parseCache, onProgress: options.onProgress });
  return buildPack(indexWorkspace(workspace, false), options);
}

/** Working tree only. Shares selection, budgets and confirmation handling with runPack. */
export async function runPackAsync(options: PackOptions): Promise<PackResult> {
  const workspace = await readLocalWorkspace(options.repoRoot, {
    taskContext: true, parseCache: options.parseCache, onProgress: options.onProgress,
  });
  return buildPack(indexWorkspace(workspace, false), options);
}

export function traceImpact(options: { repoRoot: string; docPath: string; line: number; confirm?: string; onProgress?: DocumentProgress }) {
  const work = readWorkspace(options.repoRoot, { taskContext: true, onProgress: options.onProgress });
  return trace(work, options.docPath, options.line, options.confirm);
}

export function checkImpacts(options: { repoRoot: string; resolve?: string; onProgress?: DocumentProgress }) {
  return recheck(path.resolve(options.repoRoot),
    () => readWorkspace(options.repoRoot, { taskContext: true, onProgress: options.onProgress }), options.resolve);
}

export interface ScanOptions {
  repoRoot: string;
  /** Opt-in isolated link check of an unpacked distribution under repoRoot. */
  artifact?: string;
  /** Explicit working-tree quality audit. Never invoked by pre-commit. */
  deep?: boolean;
  onProgress?: DocumentProgress;
  parseCache?: ParseCache;
  staged?: boolean;
  fix?: boolean;
  dryRun?: boolean;
  persistIndex?: boolean;
  now?: Date;
}

export interface ScanResult {
  repoRoot: string;
  coverageGaps?: ScanCoverageGap[];
  referenceDocs?: number;
  referenceCopies?: number;
  versionGroups?: VersionGroup[];
  adjustments?: AdjustmentReport;
  scannedDocs: number;
  findings: Finding[];
  ignoredCount: number;
  radar: RadarReport;
  durationMs: number;
}

export function runScan(options: ScanOptions): ScanResult {
  return scanWorkspace(options, Date.now());
}

/** Keep staged, artifact, persisted and mutating paths on their existing snapshots. */
export async function runScanAsync(options: ScanOptions): Promise<ScanResult> {
  if (options.staged || options.artifact !== undefined || options.persistIndex || options.fix) return runScan(options);
  const start = Date.now();
  const workspace = await readLocalWorkspace(options.repoRoot, {
    parseCache: options.parseCache, onProgress: options.onProgress,
  });
  return scanWorkspace(options, start, workspace);
}

function scanWorkspace(options: ScanOptions, start: number, local?: WorkspaceDocuments): ScanResult {
  if (options.deep && (options.staged || options.fix || options.persistIndex || options.artifact !== undefined)) {
    throw new Error('--deep requires a read-only working-tree scan.');
  }
  if (options.artifact !== undefined) {
    if (options.fix || options.staged) throw new Error('Artifact scans are read-only and require an unpacked directory.');
    const root = realpathSync(options.repoRoot);
    const dir = realpathSync(path.resolve(root, options.artifact));
    const relative = path.relative(root, dir);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) ||
        path.isAbsolute(relative) || !statSync(dir).isDirectory()) {
      throw new Error('Expected an artifact directory inside the repository.');
    }
    // Use only files that shipped. A path in the parent checkout does not
    // satisfy a relative link in a package README.
    const { config, docs, docMap, fileTree } = readWorkspace(dir, { artifact: true, onProgress: options.onProgress });
    const findings = runBrokenLinkRule({
      repoRoot: dir, config, docs, docMap, fileTree, renameMap: new Map(), now: options.now ?? new Date(),
    });
    return {
      repoRoot: dir, scannedDocs: docs.length, findings, ignoredCount: 0,
      radar: { baselineInitialized: false, discoveries: [] }, durationMs: Date.now() - start,
    };
  }
  const preview = options.dryRun === true;
  const apply = options.fix === true && !preview;
  if (apply && options.staged) throw new Error('Cannot apply fixes to the Git index. Use --staged --dry-run.');
  const git = options.staged ? new GitSnapshot(options.repoRoot, 'index') : undefined;
  const head = git && hasGitHead(options.repoRoot) ? new GitSnapshot(options.repoRoot, 'HEAD') : undefined;
  const changed = git?.changedFrom(head);
  if (git && head && changed && !hasDocumentImpact(git, changed, options.repoRoot)) {
    return {
      repoRoot: path.resolve(options.repoRoot), scannedDocs: 0, findings: [],
      ...(preview ? { adjustments: { mode: 'preview' as const, edits: [], skipped: [] } } : {}),
      ignoredCount: 0, radar: { baselineInitialized: false, discoveries: [] },
      durationMs: Date.now() - start,
    };
  }
  // Layer 1 needs the tree and document map. Build the semantic index only
  // when a working-tree scan is actually going to persist it.
  const readOptions = { parseCache: options.parseCache, onProgress: options.onProgress };
  const snapshot = local ?? (git || preview || apply || options.persistIndex !== true
    ? readWorkspace(options.repoRoot, { git, ...readOptions })
    : loadWorkspaceSnapshot(options.repoRoot, { persistIndex: true, ...readOptions }));

  const pending = git ? 'staged' : preview || apply ? 'working' : undefined;
  // Most clean scans never need Git history. Resolve it once, only for a
  // broken reference, and never probe history on an unborn staged branch.
  let renameMap: Map<string, string> | undefined = git && !head ? new Map() : undefined;
  const now = options.now ?? new Date();
  const evaluate = (workspace: WorkspaceDocuments, source?: GitSnapshot) => runLayer1Rules(
    {
      repoRoot: workspace.repoRoot,
      config: workspace.config,
      // A non-current edition can still contain a broken link. Restrict
      // normative recall independently of structural diagnostics.
      docs: workspace.docs,
      docMap: workspace.docMap,
      fileTree: workspace.fileTree,
      get renameMap() { return renameMap ??= getGitRenameMap(snapshot.repoRoot, 200, pending); },
      deep: options.deep,
      now,
    },
    loadIgnoreFile(workspace.repoRoot, source),
  );
  const l1 = evaluate(snapshot, git);
  let radar = snapshot.radar;
  if (git && changed) {
    // Keep the full graph for incoming references and cross-document ownership.
    // An untouched document should only block a commit for a newly introduced issue.
    radar = runNewDocRadar(snapshot.docs.filter(activeGuidance), { managedDocs: head?.paths() ?? [] });
    if (head && l1.findings.some((f) => !changed.has(f.docPath))) {
      const previous = readWorkspace(options.repoRoot, { git: head }, snapshot.docMap);
      const existing = new Set(evaluate(previous, head).findings.map((f) => f.fingerprint));
      l1.findings = l1.findings.filter((f) => changed.has(f.docPath) || !existing.has(f.fingerprint));
    }
  }

  const adjustments = preview || apply
    ? planRenameFixes(l1.findings, snapshot.docMap, snapshot.fileTree, renameMap ?? new Map())
    : undefined;
  if (apply && adjustments) {
    if (adjustments.edits.length) {
      const original = new Set(l1.findings.map((f) => f.fingerprint));
      const fixed = new Set(adjustments.edits.map((e) => e.fingerprint));
      const after = applyEdits(snapshot.repoRoot, snapshot.docMap, adjustments.edits, () => {
        const check = runScan({ repoRoot: snapshot.repoRoot, persistIndex: false, now });
        const issue = check.findings.find((f) => !original.has(f.fingerprint) || fixed.has(f.fingerprint));
        if (issue) throw new Error(`Fix failed validation at ${issue.docPath}:${issue.lineRange[0]} (${issue.ruleId}).`);
        return check;
      });
      return { ...after, adjustments: { ...adjustments, mode: 'applied' }, durationMs: Date.now() - start };
    }
    adjustments.mode = 'applied';
  }

  return {
    repoRoot: snapshot.repoRoot,
    referenceDocs: snapshot.references.size,
    referenceCopies: snapshot.referenceCopies,
    versionGroups: snapshot.versionGroups,
    adjustments,
    scannedDocs: changed
      ? snapshot.docs.filter((d) => changed.has(d.docPath) || l1.findings.some((f) => f.docPath === d.docPath)).length
      : snapshot.docs.length,
    findings: l1.findings,
    ignoredCount: l1.ignoredCount,
    ...(l1.coverageGaps.length && { coverageGaps: l1.coverageGaps }),
    radar,
    durationMs: Date.now() - start,
  };
}

function hasDocumentImpact(git: GitSnapshot, changed: Set<string>, root: string): boolean {
  if (!changed.size) return false;
  // Removals, registration changes and CLI help edits can invalidate unchanged docs.
  const files = Array.from(changed);
  const scripts = files.filter((f) => git.has(f) && /\.[cm]?[jt]sx?$/.test(f));
  if (scripts.length > 160) return true;
  const checked = git.preloadSources(scripts, 512 * 1024, 4 * 1024 * 1024);
  if (checked.length !== scripts.length || checked.some((file) => git.read(file)?.includes('registerTool'))) return true;
  if (files.some((file) => /(?:^|\/)src\/cli\.(?:ts|js|mjs|cjs)$/.test(file))) return true;
  if (files.some((file) => !git.has(file) ||
      /(?:^|\/)(?:\.gitignore|\.pactmd-ignore\.json|pactmd\.config\.(?:ya?ml|json)|pnpm-workspace\.yaml|package\.json|Cargo\.toml|go\.mod|pyproject\.toml)$/.test(file))) {
    return true;
  }
  return discoverDocuments(root, loadConfig(root, git),
    files.map((relPath) => ({ relPath, absolutePath: path.join(root, relPath) }))).length > 0;
}

interface ReviewOptions {
  context?: boolean;
  /** Untrusted pactmd.review/v1 response. Always revalidated against a fresh snapshot. */
  review?: unknown;
  provider?: SemanticProvider;
  providerFactory?: SemanticProviderFactory;
}

function resolveProvider(options: ReviewOptions, config: PactmdConfig) {
  if ([options.context, options.review !== undefined, options.provider, options.providerFactory].filter(Boolean).length > 1) {
    throw new Error('Choose only one of --context, --review or --llm.');
  }
  if ('llm' in options && options.llm && !options.provider && !options.providerFactory) {
    throw new Error('Core requires an injected provider or providerFactory for model calls.');
  }
  return options.provider ?? options.providerFactory?.(config.llm);
}

export interface VerifyOptions extends ReviewOptions {
  repoRoot: string;
  parseCache?: ParseCache;
  base?: string;
  since?: string;
  staged?: boolean;
  customDiffs?: GitFileDiff[];
  includeUntracked?: boolean;
  bypassCache?: boolean;
  persistIndex?: boolean;
}

export interface VerifyResult {
  repoRoot: string;
  mode: 'llm' | 'review' | 'context' | 'gate-only';
  untracked?: UntrackedSummary;
  truncations?: Truncation[];
  gate: GateDecision;
  radar: RadarReport;
  findings: Finding[];
  rejections: GuardRejection[];
  contextBundle?: ContextBundle;
  tokenUsage?: TokenUsage;
  note?: string;
}

interface ReviewMaterial {
  scope: ReviewScope;
  bundle: ContextBundle;
  plan: ReviewPlan;
  snapshot: WorkspaceSnapshot;
}

function projectDigest(snapshot: WorkspaceSnapshot, ...inputs: unknown[]) {
  return sha256Hex(JSON.stringify([realpathSync(snapshot.repoRoot), ...inputs]), 64);
}

/** Select once, then use the same sections and bytes for the context,
 * provider, cache key and report. No network or persistence on replay. */
function selectVerify(options: VerifyOptions, reviewPending?: string[]) {
  if ([options.staged, options.base !== undefined, options.since !== undefined,
    options.customDiffs !== undefined].filter(Boolean).length > 1) {
    throw new Error('Choose only one verification scope (base, since, staged or custom diffs).');
  }
  const working = !options.staged && options.base === undefined && options.since === undefined && !options.customDiffs;
  if (options.includeUntracked && !working) throw new Error('--include-untracked requires a working-tree comparison.');
  const gitDiff: GitDiffResult = options.customDiffs
    ? {
        available: true,
        files: options.customDiffs,
        rawDiff: options.customDiffs.map((f) => f.rawDiff).join('\n'),
        diffHash: sha256Hex(
          options.customDiffs.map((f) => `${f.path}:${f.status}:${f.rawDiff}`).join('\n'),
          16,
        ),
      }
    : getGitDiff(options.repoRoot, {
        base: options.base,
        since: options.since,
        staged: options.staged,
      });

  // Pin both sides of the comparison before choosing review material. A
  // historical comparison must never pull in uncommitted documents or code.
  const target = options.staged ? 'index' : gitDiff.afterRevision;
  const git = target ? new GitSnapshot(options.repoRoot, target) : undefined;
  if (options.includeUntracked && !gitDiff.available) throw new Error('--include-untracked requires a Git worktree.');
  const workspace = readWorkspace(options.repoRoot, {
    git, parseCache: options.parseCache,
    untracked: working && gitDiff.available
      ? { ...getWorktreePaths(options.repoRoot), include: !!options.includeUntracked } : undefined,
  });
  const extra = workspace.newFiles;
  if (extra?.files.length) {
    gitDiff.files.push(...extra.files);
    gitDiff.diffHash = sha256Hex(JSON.stringify([gitDiff.diffHash, extra.files.map((f) => [f.path, f.rawDiff])]));
  }
  const prior = gitDiff.beforeRevision && gitDiff.files.length
    ? new GitSnapshot(options.repoRoot, gitDiff.beforeRevision) : undefined;
  const previous = prior ? {
    git: prior, snapshot: readWorkspace(options.repoRoot, { git: prior, priorChanges: gitDiff.files }, workspace.docMap),
  } : undefined;
  const { review: reviewFiles, withheld, omitted } = selectReviewMaterial(workspace, gitDiff.files, previous);
  if (withheld.size) {
    workspace.docs = workspace.docs.filter((doc) => !withheld.has(doc.docPath));
    for (const file of withheld) workspace.docMap.delete(file);
    workspace.radar = runNewDocRadar(workspace.docs.filter(activeGuidance), workspace.previousIndex);
  }
  const included = extra ? reviewFiles.filter((f) => extra.contents.has(f.path)).length : 0;
  const untracked = extra && extra.total > 0
    ? { total: extra.total, included, omitted: extra.total - included } : undefined;
  const notice = untrackedNotice(untracked, !!options.includeUntracked);
  const snapshot = indexWorkspace(workspace, false);
  const privacy = omitted || withheld.size
    ? 'Partial review. Excluded or protected material was withheld. Check remaining changes locally.'
    : undefined;
  const invariants = extractGlobalInvariants(snapshot.docs, reviewFiles.map((file) => file.path));
  const pending = new Set(reviewPending ?? snapshot.index.pendingReview);
  const radar = runNewDocRadar(snapshot.docs.filter(activeGuidance), {
    managedDocs: snapshot.index.managedDocs.filter((file) => !pending.has(file)),
  });
  const gate = selectVerificationSections({
    diffs: reviewFiles, diffHash: gitDiff.diffHash, docs: snapshot.docs, index: snapshot.index,
    radar, maxSections: snapshot.config.maxSectionsPerVerify,
  });
  if (gate.blockedBy === 'gate_a_trivial_change' && !reviewFiles.length && untracked?.omitted) {
    gate.blockedBy = 'gate_a_untracked_only';
  }
  const prepare = (): ReviewMaterial => {
    const diffs = visibleDiffs(snapshot, reviewFiles.filter((f) =>
      gate.significance.significantFiles.includes(f.path)));
    const sections = gate.matchedSections.map(({ section, doc }) => ({
      section, docLifecycle: doc.lifecycle, authority: doc.authority,
    }));
    // New files are already present in their added diff. Do not reread them.
    const codeSnippets = readCodeSnippets(snapshot, diffs.map((f) => f.path).filter((p) => !extra?.contents.has(p)), git);
    const plan = planVerify({ invariants, matchedSections: sections, diffs, codeSnippets, compareDocs: gate.compareDocs });
    const scope: ReviewScope = {
      command: 'verify', staged: Boolean(options.staged), base: options.base, since: options.since,
      ...(options.includeUntracked && { includeUntracked: true as const }),
      ...(options.customDiffs && { custom: true as const }),
      ...(pending.size && { pending: [...pending].sort() }),
    };
    const sourceDigest = projectDigest(snapshot, scope, gitDiff.beforeRevision, gitDiff.afterRevision,
      codeSnippets.map((s) => [s.path, sha256Hex(s.content, 64)]),
      sections.map((s) => [s.section.sectionKey, s.authority]));
    const bundle = buildContextBundle({
      command: 'verify', scope, sourceDigest, privacy, notice,
      judges: plan.reviews.map((job) => job.judgeId), invariants, nonGoals: extractProjectNonGoals(snapshot.docs),
      changedFiles: gate.significance.significantFiles, diffs, sections, fullRepoDocTokens: gate.fullRepoDocTokens,
    });
    return { scope, bundle, plan, snapshot };
  };
  return { snapshot, git, gate, prepare, privacy, notice, untracked, available: gitDiff.available };
}

function bindFindings(material: ReviewMaterial, findings: Finding[]): Finding[] {
  const { scope, bundle } = material;
  return findings.map((f) => bindEvidence(f, scope, bundle.responseTemplate.reviewId));
}

function checkAfterInference(
  original: ReviewMaterial, current: ReviewMaterial | undefined,
  ignores: ReturnType<typeof loadIgnoreFile>, git?: GitSnapshot,
) {
  if (!current || current.bundle.responseTemplate.reviewId !== original.bundle.responseTemplate.reviewId ||
      JSON.stringify(current.snapshot.config) !== JSON.stringify(original.snapshot.config) ||
      JSON.stringify(loadIgnoreFile(current.snapshot.repoRoot, git)) !== JSON.stringify(ignores)) {
    throw new Error('Review inputs changed during inference. Rerun the review. No result was cached.');
  }
}

export async function runVerify(options: VerifyOptions): Promise<VerifyResult> {
  const selected = selectVerify(options);
  const { snapshot, git, privacy, untracked, notice } = selected;
  const coverageNote = [privacy, notice].filter(Boolean).join(' ') || undefined;
  const { repoRoot, config, index, radar } = snapshot;
  const reviewing = options.review !== undefined;
  const provider = resolveProvider(options, config);
  const persist = !git && !reviewing && !options.context && options.persistIndex === true;
  const mode: VerifyResult['mode'] = reviewing ? 'review'
    : options.context ? 'context' : provider ? 'llm' : 'gate-only';
  let gate = selected.gate;
  if (!gate.passed || mode === 'gate-only') {
    if (reviewing) throw new Error('Stale review. No current diff and document selection to validate.');
    if (persist) saveReverseIndex(repoRoot, index);
    const note = !selected.available
      ? 'No Git worktree available. Cannot determine changed files.'
      : !gate.passed
        ? gate.blockedBy === 'gate_a_trivial_change'
          ? 'Skipped semantic verification: no significant code or doc changes (Gate A, 0 tokens).'
          : 'Skipped semantic verification: no non-immutable doc sections matched changed files (Gate B, 0 tokens).'
        : `3-stage gate passed (${gate.matchedSections.length} sections selected, ~${Math.round(gate.tokenReductionRatio * 100)}% document token reduction). Pass --llm or --context to run semantic verification.`;
    return { repoRoot, mode, gate, radar, untracked, findings: [], rejections: [], note: coverageNote ?? note };
  }

  const material = selected.prepare();
  const { plan, bundle } = material;
  const truncations = provider ? plan.truncations : bundle.truncations;
  const partial = truncations?.length ? {
    truncations, note: [coverageNote, `Partial review. ${truncations.length} truncated excerpt(s). Inspect omitted lines locally.`]
      .filter(Boolean).join(' '),
  } : undefined;
  if (options.context) {
    return { repoRoot, mode: 'context', gate, radar, untracked, findings: [], rejections: [],
      note: coverageNote, ...partial, contextBundle: bundle };
  }
  const submitted = reviewing ? validateReview(bundle, options.review) : undefined;
  const requests = provider ? modelRequests(plan, privacy) : undefined;
  if (provider) {
    // Ignore rules and threshold are post-filters, always reapplied on hits.
    // Hash what we actually send, including order, prompts, snippets and provider.
    gate = checkVerificationCache(gate, {
      index, judgeIds: bundle.judges, bypassCache: options.bypassCache,
      cacheContext: sha256Hex(JSON.stringify([
        bundle.responseTemplate.reviewId, provider.name, config.llm, requests,
      ]), 64),
    });
  }
  const cached = gate.blockedBy === 'gate_c_cache_hit'
    ? index.verificationCache[gate.cacheKey]?.candidates : undefined;
  const ignoreEntries = loadIgnoreFile(repoRoot, git);
  const result = await runReviewPlan({
    provider, submitted, config, docs: snapshot.docs, fileTree: snapshot.fileTree, ignoreEntries,
  }, plan, requests, cached);
  if (provider && !cached) {
    const fresh = selectVerify(options);
    checkAfterInference(material, fresh.gate.passed ? fresh.prepare() : undefined, ignoreEntries, fresh.git);
  }

  if (persist) {
    if (!cached) putCachedVerification(index, createCacheEntry(
      gate.cacheKey, gate.diffHash, gate.sectionHash, result.candidates,
    ));
    index.pendingReview = index.pendingReview?.filter((file) =>
      !gate.matchedSections.some((m) => m.doc.docPath === file));
    saveReverseIndex(repoRoot, index);
  }
  return {
    repoRoot, mode, gate, radar, untracked, findings: bindFindings(material, result.findings),
    rejections: result.rejections, tokenUsage: result.tokenUsage,
    note: coverageNote ?? (cached ? 'Revalidated cached candidates (Gate C hit, 0 tokens).' : undefined),
    ...partial,
  };
}

export interface ChallengeOptions extends ReviewOptions {
  repoRoot: string;
  parseCache?: ParseCache;
  targetDoc?: string;
  /** Keep the entire target and rank a bounded number of supporting sections. */
  relatedSectionLimit?: number;
  persistIndex?: boolean;
}

export interface ChallengeResult {
  repoRoot: string;
  mode: 'llm' | 'review' | 'context' | 'preview-only';
  targetDocs: string[];
  findings: Finding[];
  rejections: GuardRejection[];
  contextBundle?: ContextBundle;
  tokenUsage?: TokenUsage;
  note?: string;
}

function selectChallenge(snapshot: WorkspaceSnapshot, options: Pick<ChallengeOptions, 'targetDoc' | 'relatedSectionLimit'>) {
  const activeDocs = snapshot.docs.filter(activeGuidance);

  let selectedDocs = activeDocs;
  let supportingSections: Set<string> | undefined;
  if (options.targetDoc) {
    const normalizedTarget = toPosixPath(options.targetDoc);
    const exact = activeDocs.find((d) => d.docPath === normalizedTarget);
    if (!exact) {
      throw new Error(`Target document '${normalizedTarget}' not found among active docs.`);
    }
    if (options.relatedSectionLimit !== undefined) {
      const refs = exact.sections.flatMap((section) => {
        const ref = snapshot.index.sections[section.sectionKey];
        return ref ? [ref] : [];
      });
      const paths = new Set([exact.docPath, ...refs.flatMap((ref) => ref.paths)]);
      const tokens = new Set(refs.flatMap((ref) => ref.tokens));
      const related = queryRelevantSections(
        snapshot.index, Array.from(paths),
        activeDocs.filter((d) => d !== exact && d.authority !== 'derived' && d.authority !== 'history'),
        options.relatedSectionLimit, Array.from(tokens),
      );
      supportingSections = new Set(related.map((m) => m.section.sectionKey));
      selectedDocs = [exact, ...new Set(related.map((m) => m.doc))];
    } else {
      selectedDocs = activeDocs.filter(
        (d) =>
          d.docPath === exact.docPath ||
          isAgentEntryDoc(d.docPath) ||
          /^README\.md$/i.test(d.docPath) ||
          d.linkedModules.some((m) => exact.linkedModules.includes(m)),
      );
    }
  }

  const targetSections: Array<{ section: DocSection; docLifecycle: string }> = [];
  for (const doc of selectedDocs) {
    for (const sec of doc.sections) {
      if (sec.inlineIgnore || historicalSection(sec)) continue;
      if (supportingSections && doc !== selectedDocs[0] && !supportingSections.has(sec.sectionKey)) continue;
      targetSections.push({ section: sec, docLifecycle: doc.lifecycle });
    }
  }

  const invariants = extractGlobalInvariants(snapshot.docs);
  const nonGoals = extractProjectNonGoals(snapshot.docs);
  const fullRepoDocTokens = activeDocs.reduce((sum, d) => sum + d.estimatedTokens, 0);
  const targetDocPaths = selectedDocs.map((d) => d.docPath);

  const scope: ReviewScope = {
    command: 'challenge', targetDoc: options.targetDoc && toPosixPath(options.targetDoc),
    relatedSectionLimit: options.relatedSectionLimit,
  };
  const prepare = (): ReviewMaterial => {
    const plan = planChallenge({ config: snapshot.config, nonGoals, targetSections });
    const bundle = buildContextBundle({
      command: 'challenge', scope, sourceDigest: projectDigest(snapshot, scope),
      judges: plan.reviews.map((job) => job.judgeId), invariants, nonGoals, changedFiles: [],
      diffs: [], sections: targetSections, fullRepoDocTokens,
    });
    return { snapshot, scope, bundle, plan };
  };
  return { prepare, targetDocs: targetDocPaths, sections: targetSections.length, nonGoals: nonGoals.length };
}

export async function runChallenge(options: ChallengeOptions): Promise<ChallengeResult> {
  const reviewing = options.review !== undefined;
  const snapshot = loadWorkspaceSnapshot(options.repoRoot, {
    persistIndex: !reviewing && !options.context && Boolean(options.persistIndex),
    parseCache: options.parseCache,
  });
  const { repoRoot, config, docs, fileTree } = snapshot;
  const provider = resolveProvider(options, config);
  const selected = selectChallenge(snapshot, options);
  const { targetDocs } = selected;
  if (!options.context && !reviewing && !provider) {
    return {
      repoRoot, mode: 'preview-only', targetDocs, findings: [], rejections: [],
      note: `Selected ${selected.sections} sections across ${targetDocs.length} docs (Non-goals injected: ${selected.nonGoals}). Pass --llm or --context to run semantic challenge.`,
    };
  }
  const material = selected.prepare();
  const { plan, bundle } = material;
  if (options.context) {
    return { repoRoot, mode: 'context', targetDocs, findings: [], rejections: [], contextBundle: bundle };
  }
  const submitted = reviewing ? validateReview(bundle, options.review) : undefined;
  const ignoreEntries = loadIgnoreFile(repoRoot);
  const result = await runReviewPlan({
    provider, submitted, config, docs, fileTree, ignoreEntries,
  }, plan, provider ? modelRequests(plan) : undefined);
  if (provider) {
    const fresh = loadWorkspaceSnapshot(repoRoot, { persistIndex: false, parseCache: options.parseCache });
    checkAfterInference(material, selectChallenge(fresh, options).prepare(), ignoreEntries);
  }
  return {
    repoRoot, mode: reviewing ? 'review' : 'llm', targetDocs,
    findings: bindFindings(material, result.findings), rejections: result.rejections, tokenUsage: result.tokenUsage,
  };
}

/** Reconstruct review scope from local data only. Never call a provider or
 * let a report choose the repository. Staged and historical reports must
 * also agree with the files that would actually be modified. */
export function rebuildReview(current: WorkspaceSnapshot, scope: ReviewScope): ReviewMaterial | undefined {
  if (scope.command === 'challenge') return selectChallenge(current, scope).prepare();
  if (scope.custom) return;
  const selected = selectVerify({
    repoRoot: current.repoRoot, staged: scope.staged, includeUntracked: scope.includeUntracked, base: scope.base, since: scope.since,
  }, scope.pending);
  if (!selected.gate.passed) return;
  const material = selected.prepare();
  if (selected.git) {
    const files = new Set([...material.plan.changedFiles, ...material.bundle.sections.map((s) => s.docPath)]);
    for (const file of files) {
      if (current.fileTree.isExcluded(file)) return;
      const actual = current.fileTree.readTextFile(file);
      const expected = selected.git.read(file);
      if (actual?.replace(/\r\n/g, '\n') !== expected?.replace(/\r\n/g, '\n')) return;
    }
    const liveRules = extractGlobalInvariants(current.docs, material.plan.changedFiles);
    if (JSON.stringify(liveRules) !== JSON.stringify(material.bundle.invariants) ||
        JSON.stringify(extractProjectNonGoals(current.docs)) !== JSON.stringify(material.bundle.nonGoals)) return;
  }
  return material;
}
