import type { DocSection, ParsedDocument } from '../doc/types.js';
import type { GitFileDiff } from '../repo/git.js';
import type { RepoFileTree } from '../repo/file-tree.js';
import { deduplicateAndSortFindings } from '../rules/run-l1.js';
import type { PactmdConfig } from '../schema/config.js';
import type { Finding } from '../schema/finding.js';
import type { IgnoreEntry } from '../schema/ignore.js';
import {
  verifySemanticFindings,
  type GuardRejection,
} from './hallucination-guard.js';
import { buildBehaviorDriftPrompt } from './judges/behavior-drift.js';
import { parseSemanticResponseJson } from './judges/common.js';
import { buildDocContradictionPrompt } from './judges/doc-contradiction.js';
import { buildPlanSyncPrompt } from './judges/plan-sync.js';
import { buildSpecChallengePrompt } from './judges/spec-challenge.js';
import { presentChanges } from './excerpts.js';
import type { JudgeCandidates, SemanticJudgeId, Truncation } from '../schema/semantic.js';
import type { SemanticProvider, SemanticRequest, TokenUsage } from './provider.js';
import { planSectionsForVerify } from './review.js';
export { planSectionsForVerify } from './review.js';

export interface SemanticRunOutput {
  findings: Finding[];
  rejections: GuardRejection[];
  tokenUsage?: TokenUsage;
}

function addUsage(acc: TokenUsage, next?: TokenUsage): void {
  if (!next) return;
  acc.promptTokens += next.promptTokens;
  acc.completionTokens += next.completionTokens;
  acc.totalTokens += next.totalTokens;
}

type Sections = Array<{ section: DocSection; docLifecycle: string; authority?: string }>;

interface JudgeInput {
  provider?: SemanticProvider;
  submitted?: JudgeCandidates[];
  privacy?: string;
  config: PactmdConfig;
  docs: ParsedDocument[];
  fileTree: RepoFileTree;
  ignoreEntries: IgnoreEntry[];
}

export interface Review {
  judgeId: SemanticJudgeId;
  sections: Sections;
  prompt: () => { systemPrompt: string; userPrompt: string };
}

export interface ReviewPlan {
  reviews: Review[];
  truncations?: Truncation[];
  changedFiles: string[];
}

export function modelRequests(plan: ReviewPlan, privacy?: string): SemanticRequest[] {
  return plan.reviews.map(({ judgeId, sections, prompt }) => {
    const docPaths = Array.from(new Set(sections.map(({ section }) => section.docPath)));
    const instructions = prompt();
    if (privacy || plan.truncations?.length) instructions.systemPrompt += '\nSome changes are withheld. Do not infer facts about omitted material.';
    return { judgeId, ...instructions, metadata: { docPaths, changedFiles: [...plan.changedFiles] } };
  });
}

export async function runReviewPlan(
  params: JudgeInput, plan: ReviewPlan,
  requests?: SemanticRequest[],
  cached?: JudgeCandidates[],
): Promise<SemanticRunOutput & { candidates: JudgeCandidates[] }> {
  const { reviews, changedFiles } = plan;
  const tokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let usageComplete = !params.submitted;
  const findings: Finding[] = [];
  const rejections: GuardRejection[] = [];
  const candidates: JudgeCandidates[] = [];
  for (const [i, { judgeId, sections }] of reviews.entries()) {
    let batch = (params.submitted ?? cached)?.find((item) => item.judgeId === judgeId);
    if (!batch) {
      if (cached || params.submitted || !params.provider) throw new Error(`Missing candidate batch for ${judgeId}`);
      const request = requests?.[i];
      if (!request || request.judgeId !== judgeId) throw new Error('Missing planned review request.');
      const response = await params.provider.complete(request);
      if (!response.usage) usageComplete = false;
      addUsage(tokenUsage, response.usage);
      batch = { judgeId, rawFindings: parseSemanticResponseJson(response.rawText) };
    }
    candidates.push(batch);
    // Reapply all four checks, including time-dependent ignores, even on a cache hit.
    const result = verifySemanticFindings({
      ...batch,
      docs: params.docs,
      allowedSections: new Set(sections.map(({ section }) => section.sectionKey)),
      fileTree: params.fileTree,
      diffPaths: new Set(changedFiles),
      confidenceThreshold: params.config.confidenceThreshold,
      ignoreEntries: params.ignoreEntries,
    });
    findings.push(...(judgeId === 'spec-challenge'
      ? deduplicateAndSortFindings(result.verified).slice(0, params.config.maxChallengeFindings)
      : result.verified));
    rejections.push(...result.rejected);
  }
  return {
    findings: deduplicateAndSortFindings(findings), rejections,
    tokenUsage: usageComplete ? tokenUsage : undefined, candidates,
  };
}

interface VerifyMaterial {
  invariants: string[];
  matchedSections: Sections;
  diffs: GitFileDiff[];
  codeSnippets: Array<{ path: string; content: string }>;
  compareDocs?: boolean;
}

export function planVerify(params: VerifyMaterial): ReviewPlan {
  const { matchedSections: sections, diffs, codeSnippets, invariants } = params;
  const { text: renderedChanges, truncations } = presentChanges(diffs, codeSnippets);
  const reviews: Review[] = [{
    judgeId: 'behavior-drift', sections,
    prompt: () => buildBehaviorDriftPrompt({ invariants, sections, diffs, codeSnippets, renderedChanges }),
  }];
  const plans = planSectionsForVerify(sections);
  if (plans.length) {
    reviews.push({
      judgeId: 'plan-sync', sections: plans,
      prompt: () => buildPlanSyncPrompt({ sections: plans, diffs, codeSnippets, renderedChanges }),
    });
  }
  if (params.compareDocs) {
    reviews.push({
      judgeId: 'doc-contradiction', sections,
      prompt: () => buildDocContradictionPrompt({ sections }),
    });
  }
  const changedFiles = Array.from(new Set([...diffs.map((d) => d.path), ...codeSnippets.map((c) => c.path)]));
  return { reviews, changedFiles, truncations };
}

export async function runVerifyJudges(params: JudgeInput & VerifyMaterial & { cached?: JudgeCandidates[] }) {
  const plan = planVerify(params);
  return runReviewPlan(params, plan, params.provider ? modelRequests(plan, params.privacy) : undefined, params.cached);
}

interface ChallengeMaterial {
  config: PactmdConfig;
  nonGoals: string[];
  targetSections: Sections;
}

export function planChallenge(params: ChallengeMaterial): ReviewPlan {
  const { targetSections: sections, nonGoals } = params;
  const reviews: Review[] = [
    { judgeId: 'doc-contradiction', sections, prompt: () => buildDocContradictionPrompt({ sections }) },
    {
      judgeId: 'spec-challenge', sections,
      prompt: () => buildSpecChallengePrompt({ sections, nonGoals, maxFindings: params.config.maxChallengeFindings }),
    },
  ];
  return { reviews, changedFiles: [] };
}

export async function runChallengeJudges(params: JudgeInput & ChallengeMaterial): Promise<SemanticRunOutput> {
  const plan = planChallenge(params);
  return runReviewPlan(params, plan, params.provider ? modelRequests(plan, params.privacy) : undefined);
}
