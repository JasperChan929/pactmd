import { z } from 'zod';
import {
  FindingCategorySchema,
  DriftVerdictSchema,
  SeveritySchema,
  SuggestedActionSchema,
} from './finding.js';

export const SemanticJudgeIdSchema = z.enum([
  'behavior-drift',
  'plan-sync',
  'doc-contradiction',
  'spec-challenge',
]);
export type SemanticJudgeId = z.infer<typeof SemanticJudgeIdSchema>;

export const RawSemanticFindingSchema = z.object({
  category: FindingCategorySchema,
  verdict: DriftVerdictSchema.optional(),
  severity: SeveritySchema,
  confidence: z.number().min(0).max(1),
  docPath: z.string().min(1),
  headingPath: z.array(z.string()).default([]),
  docQuote: z.string().min(1),
  codeEvidence: z.string().default(''),
  evidencePaths: z.array(z.string()).default([]),
  reason: z.string().min(1),
  suggestedAction: SuggestedActionSchema,
});
export type RawSemanticFinding = z.infer<typeof RawSemanticFindingSchema>;

export const JudgeCandidatesSchema = z.object({
  judgeId: SemanticJudgeIdSchema,
  rawFindings: z.array(RawSemanticFindingSchema),
});
export type JudgeCandidates = z.infer<typeof JudgeCandidatesSchema>;

export const SemanticJudgeResponseSchema = z.object({
  findings: z.array(RawSemanticFindingSchema),
});
export type SemanticJudgeResponse = z.infer<typeof SemanticJudgeResponseSchema>;

export const REVIEW_PROTOCOL = 'pactmd.review/v1' as const;
export const ReviewResponseSchema = z.object({
  protocol: z.literal(REVIEW_PROTOCOL),
  command: z.enum(['verify', 'challenge']),
  reviewId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  batches: z.array(JudgeCandidatesSchema.strict()).min(1).max(SemanticJudgeIdSchema.options.length),
}).strict();
export type ReviewResponse = z.infer<typeof ReviewResponseSchema>;

export const ContextSectionPayloadSchema = z.object({
  docPath: z.string().min(1),
  docLifecycle: z.string().min(1),
  headingPath: z.array(z.string()),
  lineRange: z.tuple([z.number().int().min(1), z.number().int().min(1)]),
  estimatedTokens: z.number().int().min(0),
  content: z.string(),
});
export type ContextSectionPayload = z.infer<typeof ContextSectionPayloadSchema>;

export const TruncationSchema = z.object({
  path: z.string().min(1),
  kind: z.enum(['diff', 'source']),
  // 1-based, inclusive line ranges in the original diff or source. A
  // partially elided line is included too.
  omittedLines: z.array(z.tuple([z.number().int().positive(), z.number().int().positive()])),
});
export type Truncation = z.infer<typeof TruncationSchema>;

export const ContextBundleSchema = z.object({
  command: z.enum(['verify', 'challenge']),
  judges: z.array(SemanticJudgeIdSchema),
  invariants: z.array(z.string()),
  nonGoals: z.array(z.string()),
  changedFiles: z.array(z.string()),
  diffSummary: z.string(),
  truncations: z.array(TruncationSchema).optional(),
  sections: z.array(ContextSectionPayloadSchema),
  estimatedTokens: z.number().int().min(0),
  fullRepoDocTokens: z.number().int().min(0),
  tokenReductionRatio: z.number().min(0).max(1),
  responseTemplate: ReviewResponseSchema,
  reviewPrompt: z.string(),
});
export type ContextBundle = z.infer<typeof ContextBundleSchema>;
