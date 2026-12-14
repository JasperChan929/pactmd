import { activeGuidance, historicalSection } from '../doc/guidance.js';
import type { WorkspaceSnapshot } from '../pipeline.js';
import type { RawSemanticFinding, SemanticJudgeId } from '../schema/semantic.js';
import { extractGlobalInvariants, extractProjectNonGoals } from '../semantic/context-export.js';
import { buildBehaviorDriftPrompt } from '../semantic/judges/behavior-drift.js';
import { parseSemanticResponseJson } from '../semantic/judges/common.js';
import { buildDocContradictionPrompt } from '../semantic/judges/doc-contradiction.js';
import { buildPlanSyncPrompt } from '../semantic/judges/plan-sync.js';
import { buildSpecChallengePrompt } from '../semantic/judges/spec-challenge.js';
import type { SemanticProvider } from '../semantic/provider.js';
import { readCodeSnippets, reviewableFiles, visibleDiffs } from '../semantic/material.js';
import { computeMetrics, matchesNegativeViolation, matchesPositive } from './metrics.js';
import type { ExpectedFixtures, ModelControl } from './types.js';

/** Full active fixture context, same prompts and provider, no trigger gate or
 * post-filter. Raw answers never become Findings and never enter the cache. */
export async function runModelControl(
  snapshot: WorkspaceSnapshot, expected: ExpectedFixtures, provider: SemanticProvider,
): Promise<ModelControl> {
  const start = Date.now();
  const docs = snapshot.docs.filter(activeGuidance);
  const sections = docs.flatMap((doc) => doc.sections.filter((sec) => !sec.inlineIgnore && !historicalSection(sec))
    .map((section) => ({ section, docLifecycle: doc.lifecycle })));
  const docPaths = docs.map((doc) => doc.docPath);
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let calls = 0;
  let metered = true;
  async function ask(judgeId: SemanticJudgeId, prompt: { systemPrompt: string; userPrompt: string }, changedFiles: string[]) {
    calls++;
    const response = await provider.complete({ judgeId, ...prompt, metadata: { docPaths, changedFiles } });
    if (!response.usage) metered = false;
    else {
      usage.promptTokens += response.usage.promptTokens;
      usage.completionTokens += response.usage.completionTokens;
      usage.totalTokens += response.usage.totalTokens;
    }
    return parseSemanticResponseJson(response.rawText);
  }

  const positives = expected.positives.filter((p) => p.layer === 'semantic');
  const negatives = expected.negatives.filter((n) => n.layer === 'semantic');
  let tp = 0, fp = 0, tn = 0;
  let challenge: RawSemanticFinding[] | undefined;
  const matched = new Set<RawSemanticFinding>();
  for (const item of [...positives, ...negatives]) {
    let answers: RawSemanticFinding[];
    if (item.command === 'challenge') {
      challenge ??= [
        ...await ask('doc-contradiction', buildDocContradictionPrompt({ sections }), []),
        ...await ask('spec-challenge', buildSpecChallengePrompt({
          sections, nonGoals: extractProjectNonGoals(docs), maxFindings: snapshot.config.maxChallengeFindings,
        }), []),
      ];
      answers = challenge;
    } else {
      const diffs = visibleDiffs(snapshot, reviewableFiles(snapshot, item.simulatedDiffs ?? []));
      const paths = diffs.map((file) => file.path);
      const codeSnippets = readCodeSnippets(snapshot, paths);
      const input = { sections, diffs, codeSnippets };
      answers = [
        ...await ask('behavior-drift', buildBehaviorDriftPrompt({
          ...input, invariants: extractGlobalInvariants(docs, paths),
        }), paths),
        ...await ask('plan-sync', buildPlanSyncPrompt(input), paths),
      ];
    }
    if ('category' in item) {
      const hit = answers.find((a) => !matched.has(a) && matchesPositive(a, item));
      if (hit) {
        tp++;
        if (item.command === 'challenge') matched.add(hit);
      }
      if (item.command === 'verify') fp += answers.length - Number(Boolean(hit));
    } else if (item.command === 'verify') {
      if (!answers.length) tn++;
      fp += answers.length;
    } else if (!answers.some((a) => matchesNegativeViolation(a, item))) tn++;
  }
  fp += (challenge?.length ?? 0) - matched.size;
  return {
    metrics: computeMetrics(tp, positives.length - tp, fp, tn, negatives.length - tn),
    calls, usage: metered ? usage : null, durationMs: Date.now() - start,
  };
}
