import { z } from 'zod';

export const PackBudgetSchema = z.number().int().positive().safe();
export const DEFAULT_PACK_TOKENS = 1200;

const SourceSchema = z.object({
  docPath: z.string().min(1),
  lineRange: z.tuple([z.number().int().positive(), z.number().int().positive()]),
  content: z.string().min(1),
});

export const PackedInvariantSchema = SourceSchema.extend({
  id: z.string().regex(/^(?:INV-\d{1,4}|rule:[a-f0-9]{16})$/),
});
export type PackedInvariant = z.infer<typeof PackedInvariantSchema>;

export const PackedSectionSchema = SourceSchema.extend({
  tier: z.union([z.literal(1), z.literal(2)]),
  headingPath: z.array(z.string()),
  matchReasons: z.array(z.string()),
  excerpt: z.boolean(),
});
export type PackedSection = z.infer<typeof PackedSectionSchema>;

export const InterfaceNameSchema = z.string().trim().min(1).max(128)
  .regex(/^(?:[\w$][\w$.-]*|\/[\w./:{}-]*)$/, 'Expected a symbol, command name or route path.');

export const CodeEvidenceSchema = z.object({
  symbol: InterfaceNameSchema,
  kind: z.enum(['tool', 'command', 'route', 'function', 'schema', 'unknown']),
  refs: z.array(z.object({
    role: z.enum(['spec', 'registration', 'schema', 'handler', 'test', 'constant']),
    path: z.string().min(1),
    line: z.number().int().positive(),
    end: z.number().int().positive().optional(),
    detail: z.string().optional(),
  })),
  warnings: z.array(z.string()),
});
export type CodeEvidence = z.infer<typeof CodeEvidenceSchema>;
export type EvidenceRef = CodeEvidence['refs'][number];

export const PackDecisionSchema = z.object({
  mode: z.enum(['skip', 'compact', 'full']),
  reason: z.enum([
    'no-context', 'weak-match', 'global-rules', 'compact-overflow', 'related-document', 'multiple-targets',
    'direct-match', 'scoped-rules', 'versioned-guidance', 'public-interface', 'requested-symbol',
  ]),
});
export type PackDecision = z.infer<typeof PackDecisionSchema>;

export const PackResultSchema = z.object({
  decision: PackDecisionSchema.optional(),
  riskWarnings: z.array(z.string()).optional(),
  invariants: z.array(PackedInvariantSchema),
  sections: z.array(PackedSectionSchema),
  source: z.enum(['paths', 'git', 'none']),
  targetCount: z.number().int().nonnegative(),
  maxTokens: PackBudgetSchema,
  estimatedTokens: z.number().int().nonnegative(),
  overBudget: z.boolean(),
  evidence: CodeEvidenceSchema.optional(),
  omittedSections: z.number().int().nonnegative(),
});
export type PackResult = z.infer<typeof PackResultSchema>;
