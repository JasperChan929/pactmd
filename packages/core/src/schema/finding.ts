import { z } from 'zod';

export const DocLifecycleSchema = z.enum([
  'evergreen',
  'ephemeral',
  'immutable',
  'ignore',
]);
export type DocLifecycle = z.infer<typeof DocLifecycleSchema>;

export const DocAuthoritySchema = z.enum([
  'norm',
  'spec',
  'plan',
  'derived',
  'history',
]);
export type DocAuthority = z.infer<typeof DocAuthoritySchema>;

export const SeveritySchema = z.enum(['P0', 'P1', 'P2', 'P3']);
export type Severity = z.infer<typeof SeveritySchema>;

export const DriftVerdictSchema = z.enum(['code_drift', 'doc_drift', 'needs_decision']);

export const FindingCategorySchema = z.enum([
  'broken_link',
  'missing_path',
  'authority_inversion',
  'duplicate_draft',
  'unregistered_doc',
  'repeated_content',
  'empty_content',
  'duplicate_file',
  'stale_or_bloat',
  'progress_drift',
  'dependency_drift',
  'cli_coverage',
  'interface_drift',
  'behavior_conflict',
  'spec_violation',
  'plan_already_done',
  'design_superseded',
  'internal_contradiction',
  'semantic_duplicate',
  'ambiguous_spec',
  'promotable_constraint',
]);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

export const SuggestedActionTypeSchema = z.enum([
  'replace',
  'merge',
  'delete',
  'check_task',
  'archive',
  'fix_code',
  'promote_to_lint',
  'manual_review',
]);
export type SuggestedActionType = z.infer<typeof SuggestedActionTypeSchema>;

export const SuggestedActionSchema = z.object({
  type: SuggestedActionTypeSchema,
  summary: z.string().min(1),
  replacementText: z.string().optional(),
  targetPath: z.string().optional(),
});
export type SuggestedAction = z.infer<typeof SuggestedActionSchema>;

// Persist only scope and hashes. Model responses cannot supply this binding.
export const ReviewScopeSchema = z.discriminatedUnion('command', [
  z.object({
    command: z.literal('verify'),
    staged: z.boolean(),
    includeUntracked: z.literal(true).optional(),
    base: z.string().min(1).optional(),
    since: z.string().min(1).optional(),
    custom: z.literal(true).optional(),
    pending: z.array(z.string().min(1)).optional(),
  }).strict(),
  z.object({
    command: z.literal('challenge'),
    targetDoc: z.string().min(1).optional(),
    relatedSectionLimit: z.number().int().nonnegative().optional(),
  }).strict(),
]);
export type ReviewScope = z.infer<typeof ReviewScopeSchema>;

const Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const ReviewEvidenceSchema = z.object({
  version: z.literal(1),
  scope: ReviewScopeSchema,
  reviewId: Digest,
  findingHash: Digest,
}).strict();
export type ReviewEvidence = z.infer<typeof ReviewEvidenceSchema>;

export const FindingSchema = z.object({
  reviewEvidence: ReviewEvidenceSchema.optional(),
  id: z.string().min(1),
  fingerprint: z.string().regex(/^sha256:[a-f0-9]{16}$/),
  ruleId: z.string().min(1),
  source: z.enum(['deterministic', 'llm']),
  verdict: DriftVerdictSchema.optional(),
  severity: SeveritySchema,
  confidence: z.number().min(0).max(1),
  category: FindingCategorySchema,
  docPath: z.string().min(1),
  docLifecycle: DocLifecycleSchema,
  headingPath: z.array(z.string()),
  lineRange: z.tuple([z.number().int().min(1), z.number().int().min(1)]),
  docQuote: z.string().min(1),
  codeEvidence: z.string(),
  evidencePaths: z.array(z.string()).optional(),
  reason: z.string().min(1),
  suggestedAction: SuggestedActionSchema,
});
export type Finding = z.infer<typeof FindingSchema>;

export const SEVERITY_ORDER: Record<Severity, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};
