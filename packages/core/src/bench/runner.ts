import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  loadWorkspaceSnapshot,
  runChallenge,
  runScan,
  runVerify,
} from '../pipeline.js';
import type { Finding } from '../schema/finding.js';
import { MockReplayProvider } from '../semantic/mock-provider.js';
import { buildContextBundle, extractGlobalInvariants, extractProjectNonGoals } from '../semantic/context-export.js';
import { activeGuidance, historicalSection } from '../doc/guidance.js';
import { runModelControl } from './model-control.js';
import { reviewableFiles, visibleDiffs } from '../semantic/material.js';
import type { SemanticProvider, SemanticProviderFactory, TokenUsage } from '../semantic/provider.js';
import { computeMetrics, matchesNegativeViolation, matchesPositive } from './metrics.js';
import {
  ExpectedFixturesSchema,
  type BenchResult,
  type EngineBenchResult,
  type CaseEvaluation,
} from './types.js';

export interface RunBenchOptions {
  fixturesDir: string;
  providerFactory?: SemanticProviderFactory;
  compare?: boolean;
  provider?: SemanticProvider;
}

async function evaluateEngine(options: Pick<RunBenchOptions, 'fixturesDir'>) {
  const start = Date.now();
  const fixturesDir = path.resolve(options.fixturesDir);
  const expectedPath = path.join(fixturesDir, 'expected.json');
  if (!existsSync(expectedPath)) {
    throw new Error(`Expected fixtures manifest not found at ${expectedPath}`);
  }

  const expected = ExpectedFixturesSchema.parse(
    JSON.parse(readFileSync(expectedPath, 'utf8')),
  );

  const sampleRepoDir = path.join(fixturesDir, expected.sampleRepo);
  const cases: CaseEvaluation[] = [];

  // 1. Deterministic Layer (0-Token scan)
  const scanResult = runScan({
    repoRoot: sampleRepoDir,
    persistIndex: false,
  });

  const detPositives = expected.positives.filter((p) => p.layer === 'deterministic');
  const detNegatives = expected.negatives.filter((n) => n.layer === 'deterministic');

  const matchedDetFindingIds = new Set<string>();
  let detTp = 0;
  let detFn = 0;

  for (const pos of detPositives) {
    const hit = scanResult.findings.find((f) => !matchedDetFindingIds.has(f.id) && matchesPositive(f, pos));
    if (hit) {
      detTp += 1;
      matchedDetFindingIds.add(hit.id);
      cases.push({
        id: pos.id,
        kind: 'positive',
        layer: 'deterministic',
        command: 'scan',
        passed: true,
        detail: `Matched ${hit.ruleId} (${hit.severity}) in ${hit.docPath}`,
      });
    } else {
      detFn += 1;
      cases.push({
        id: pos.id,
        kind: 'positive',
        layer: 'deterministic',
        command: 'scan',
        passed: false,
        detail: `Missed expected ${pos.category} in ${pos.docPath}`,
      });
    }
  }

  let detTn = 0;

  for (const neg of detNegatives) {
    const violation = scanResult.findings.find((f) => matchesNegativeViolation(f, neg));
    if (violation) {
      cases.push({
        id: neg.id,
        kind: 'negative',
        layer: 'deterministic',
        command: 'scan',
        passed: false,
        detail: `False positive ${violation.ruleId} on ${neg.docPath}: ${violation.docQuote}`,
      });
    } else {
      detTn += 1;
      cases.push({
        id: neg.id,
        kind: 'negative',
        layer: 'deterministic',
        command: 'scan',
        passed: true,
        detail: `Cleanly abstained on ${neg.docPath}`,
      });
    }
  }

  const unexpectedDeterministicFindings = scanResult.findings.filter(
    (f) => !matchedDetFindingIds.has(f.id),
  ).length;


  // Evaluate routing without reading replay data or constructing a provider.
  const snapshot = loadWorkspaceSnapshot(sampleRepoDir, { persistIndex: false });
  const activeDocs = snapshot.docs.filter(activeGuidance);
  const fullRepoDocTokens = activeDocs.reduce((sum, d) => sum + d.estimatedTokens, 0);
  const fullSections = activeDocs.flatMap((doc) => doc.sections
    .filter((section) => !section.inlineIgnore && !historicalSection(section))
    .map((section) => ({ section, docLifecycle: doc.lifecycle })));
  const invariants = extractGlobalInvariants(activeDocs);
  const nonGoals = extractProjectNonGoals(activeDocs);
  let fullReviewInputEstimate = 0;
  let contextInputEstimate = 0;

  const semPositives = expected.positives.filter((p) => p.layer === 'semantic');
  const semNegatives = expected.negatives.filter((n) => n.layer === 'semantic');

  const selected: number[] = [];
  const routing: EngineBenchResult['routing'] = [];
  for (const item of [...semPositives, ...semNegatives]) {
    if (item.command !== 'verify') continue;
    const diffs = item.simulatedDiffs ?? [];
    const control = await runVerify({
      repoRoot: sampleRepoDir, customDiffs: diffs, context: true, persistIndex: false,
    });
    const visible = visibleDiffs(snapshot, reviewableFiles(snapshot, diffs));
    fullReviewInputEstimate += buildContextBundle({
      command: 'verify', judges: ['behavior-drift', 'plan-sync'], invariants, nonGoals,
      changedFiles: visible.map((d) => d.path), diffs: visible, sections: fullSections, fullRepoDocTokens,
    }).estimatedTokens;
    contextInputEstimate += control.contextBundle?.estimatedTokens ?? 0;
    selected.push(control.gate.selectedTokens);
    if ('category' in item) {
      const matched = control.contextBundle?.sections.some((section) =>
        section.docPath === item.docPath && (!item.quoteContains || section.content.includes(item.quoteContains)));
      routing.push({ id: item.id, expected: 'selected', passed: Boolean(matched) });
    } else if (item.expectGateBlocked) {
      routing.push({ id: item.id, expected: 'blocked', passed: !control.gate.passed });
    }
  }
  const avgSelectedDocTokens = selected.length ? Math.round(selected.reduce((a, b) => a + b, 0) / selected.length) : 0;
  const tokenReductionRatio = fullRepoDocTokens > 0 ? Math.max(0, 1 - avgSelectedDocTokens / fullRepoDocTokens) : 0;
  const deterministic = computeMetrics(
    detTp, detFn, unexpectedDeterministicFindings, detTn, detNegatives.length - detTn,
  );
  const engine: EngineBenchResult = {
    fixturesDir, semanticMode: 'none', deterministic, routing, cases, unexpectedDeterministicFindings,
    tokenComparison: { fullRepoDocTokens, verifyRuns: selected.length, fullReviewInputEstimate,
      contextInputEstimate, avgSelectedDocTokens, tokenReductionRatio },
    passed: deterministic.recall === 1 && deterministic.fpr === 0 && !unexpectedDeterministicFindings &&
      routing.every((c) => c.passed) && (!selected.length || tokenReductionRatio >= 0.7),
    durationMs: Date.now() - start,
  };
  return { engine, snapshot, sampleRepoDir, expected, semPositives, semNegatives };
}

export async function runEngineBench(options: Pick<RunBenchOptions, 'fixturesDir'>): Promise<EngineBenchResult> {
  return (await evaluateEngine(options)).engine;
}

export async function runBench(options: RunBenchOptions): Promise<BenchResult> {
  const start = Date.now();
  if (options.provider && options.providerFactory) throw new Error('Choose a provider or a provider factory.');
  if ((options.compare || ('llm' in options && options.llm)) && !options.provider && !options.providerFactory) {
    throw new Error('Model evaluation requires an explicit provider.');
  }
  const { engine, snapshot, sampleRepoDir, expected, semPositives, semNegatives } = await evaluateEngine(options);
  const { deterministic, unexpectedDeterministicFindings, fixturesDir } = engine;
  const cases = [...engine.cases];
  const supplied = options.provider ?? options.providerFactory?.(snapshot.config.llm);
  const source = supplied ?? MockReplayProvider.fromFile(path.join(fixturesDir, expected.replayFile));
  const semanticMode = source instanceof MockReplayProvider ? 'offline-replay'
    : options.providerFactory ? 'llm' : 'provider';
  let calls = 0;
  let rejected = 0;
  const semanticProvider: SemanticProvider = {
    name: source.name,
    complete(request) { calls++; return source.complete(request); },
  };
  const assistedStart = Date.now();
  const verifyUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let usageComplete = true;
  const recordVerification = (res: Awaited<ReturnType<typeof runVerify>>) => {
    rejected += res.rejections.length;
    if (!res.gate.passed) return;
    if (!res.tokenUsage?.totalTokens) {
      usageComplete = false;
      return;
    }
    verifyUsage.promptTokens += res.tokenUsage.promptTokens;
    verifyUsage.completionTokens += res.tokenUsage.completionTokens;
    verifyUsage.totalTokens += res.tokenUsage.totalTokens;
  };
  const matchedChallenge = new Set<string>();
  const unexpectedSemanticFindings: Finding[] = [];
  let semTp = 0;
  let semFn = 0;
  let semTn = 0;

  // Run challenge once across the repo for all challenge positive cases
  const hasChallengeCases =
    semPositives.some((p) => p.command === 'challenge') ||
    semNegatives.some((n) => n.command === 'challenge');

  const challengeResult = hasChallengeCases
    ? await runChallenge({
        repoRoot: sampleRepoDir,
        provider: semanticProvider,
        persistIndex: false,
      })
    : null;

  for (const pos of semPositives) {
    let findings: Finding[] = [];
    if (pos.command === 'verify') {
      const res = await runVerify({
        repoRoot: sampleRepoDir,
        provider: semanticProvider,
        customDiffs: pos.simulatedDiffs ?? [],
        bypassCache: true,
        persistIndex: false,
      });
      recordVerification(res);
      findings = res.findings;
    } else if (pos.command === 'challenge' && challengeResult) {
      findings = challengeResult.findings;
    }

    const hit = findings.find((f) => !matchedChallenge.has(f.id) && matchesPositive(f, pos));
    if (pos.command === 'challenge' && hit) matchedChallenge.add(hit.id);
    if (pos.command === 'verify') unexpectedSemanticFindings.push(...findings.filter((f) => f !== hit));
    if (hit) {
      semTp += 1;
      cases.push({
        id: pos.id,
        kind: 'positive',
        layer: 'semantic',
        command: pos.command,
        passed: true,
        detail: `Matched ${hit.ruleId} (${hit.category}) in ${hit.docPath}`,
      });
    } else {
      semFn += 1;
      cases.push({
        id: pos.id,
        kind: 'positive',
        layer: 'semantic',
        command: pos.command,
        passed: false,
        detail: `Missed expected ${pos.category} in ${pos.docPath}`,
      });
    }
  }

  // All challenge expectations share a single run.
  unexpectedSemanticFindings.push(...(challengeResult?.findings ?? []).filter((f) => !matchedChallenge.has(f.id)));

  for (const neg of semNegatives) {
    let findings: Finding[] = [];
    let gateBlocked = false;

    if (neg.command === 'verify') {
      const res = await runVerify({
        repoRoot: sampleRepoDir,
        provider: semanticProvider,
        customDiffs: neg.simulatedDiffs ?? [],
        bypassCache: true,
        persistIndex: false,
      });
      recordVerification(res);
      findings = res.findings;
      gateBlocked = !res.gate.passed;
      unexpectedSemanticFindings.push(...findings);
    } else if (neg.command === 'challenge' && challengeResult) {
      findings = challengeResult.findings;
    }

    const violation = findings.find((f) => matchesNegativeViolation(f, neg));
    if (violation || (neg.command === 'verify' && findings.length)) {
      const problem = violation ?? findings[0]!;
      cases.push({
        id: neg.id,
        kind: 'negative',
        layer: 'semantic',
        command: neg.command,
        passed: false,
        detail: `Semantic false positive ${problem.ruleId} (${problem.category}) on ${problem.docPath}`,
      });
    } else if (neg.expectGateBlocked && !gateBlocked) {
      cases.push({
        id: neg.id,
        kind: 'negative',
        layer: 'semantic',
        command: neg.command,
        passed: false,
        detail: `Expected 3-stage gate to block trivial change on ${neg.docPath}, but gate passed`,
      });
    } else {
      semTn += 1;
      cases.push({
        id: neg.id,
        kind: 'negative',
        layer: 'semantic',
        command: neg.command,
        passed: true,
        detail: gateBlocked
          ? `Blocked at 0-Token trigger gate on ${neg.docPath}`
          : `Semantic judge cleanly abstained on ${neg.docPath}`,
      });
    }
  }

  const semantic = computeMetrics(
    semTp, semFn, unexpectedSemanticFindings.length, semTn, semNegatives.length - semTn,
  );

  const passed = engine.passed && semantic.recall >= 0.8 && semantic.precision >= 0.85 && semantic.fpr === 0;
  const challengeUsage = challengeResult?.tokenUsage ?? null;
  const assisted = {
    calls, rejected: rejected + (challengeResult?.rejections.length ?? 0), durationMs: Date.now() - assistedStart,
    usage: usageComplete && (!hasChallengeCases || challengeUsage) ? {
      promptTokens: verifyUsage.promptTokens + (challengeUsage?.promptTokens ?? 0),
      completionTokens: verifyUsage.completionTokens + (challengeUsage?.completionTokens ?? 0),
      totalTokens: verifyUsage.totalTokens + (challengeUsage?.totalTokens ?? 0),
    } : null,
  };
  const modelControl = options.compare
    ? await runModelControl(snapshot, expected, source) : undefined;

  return {
    fixturesDir,
    semanticMode, providerName: source.name, enginePassed: engine.passed, routing: engine.routing,
    modelControl, assisted,
    deterministic,
    semantic,
    tokenComparison: {
      ...engine.tokenComparison, verifyUsage: usageComplete ? verifyUsage : null, challengeUsage,
    },
    cases,
    unexpectedDeterministicFindings,
    unexpectedSemanticFindings,
    passed,
    durationMs: Date.now() - start,
  };
}
