import { z } from 'zod';
import { DriftVerdictSchema, FindingCategorySchema, SeveritySchema, type Finding } from '../schema/finding.js';
import type { TokenUsage } from '../semantic/provider.js';

export const SimulatedDiffSchema = z.object({
  path: z.string().min(1),
  oldPath: z.string().optional(),
  status: z.enum(['A', 'M', 'D', 'R']).default('M'),
  addedLines: z.array(z.string()).default([]),
  removedLines: z.array(z.string()).default([]),
  rawDiff: z.string().default(''),
});

export const PositiveExpectationSchema = z.object({
  id: z.string().min(1),
  layer: z.enum(['deterministic', 'semantic']),
  command: z.enum(['scan', 'verify', 'challenge']),
  category: FindingCategorySchema,
  severity: SeveritySchema.optional(),
  verdict: DriftVerdictSchema.optional(),
  docPath: z.string().min(1),
  quoteContains: z.string().optional(),
  description: z.string().min(1),
  simulatedDiffs: z.array(SimulatedDiffSchema).optional(),
});
export type PositiveExpectation = z.infer<typeof PositiveExpectationSchema>;

export const NegativeExpectationSchema = z.object({
  id: z.string().min(1),
  layer: z.enum(['deterministic', 'semantic']),
  command: z.enum(['scan', 'verify', 'challenge']),
  docPath: z.string().min(1),
  forbiddenCategory: FindingCategorySchema.optional(),
  quoteContains: z.string().optional(),
  expectGateBlocked: z.boolean().optional(),
  description: z.string().min(1),
  simulatedDiffs: z.array(SimulatedDiffSchema).optional(),
});
export type NegativeExpectation = z.infer<typeof NegativeExpectationSchema>;

export const ExpectedFixturesSchema = z.object({
  version: z.literal(1),
  sampleRepo: z.string().default('sample-repo'),
  replayFile: z.string().default('semantic-replay.json'),
  positives: z.array(PositiveExpectationSchema),
  negatives: z.array(NegativeExpectationSchema),
});
export type ExpectedFixtures = z.infer<typeof ExpectedFixturesSchema>;

export interface LayerMetrics {
  truePositives: number;
  falseNegatives: number;
  falsePositives: number;
  trueNegatives: number;
  failedNegatives: number;
  precision: number;
  recall: number;
  fpr: number;
}

export interface CaseEvaluation {
  id: string;
  kind: 'positive' | 'negative';
  layer: 'deterministic' | 'semantic';
  command: 'scan' | 'verify' | 'challenge';
  passed: boolean;
  detail: string;
}

export interface EngineBenchResult {
  fixturesDir: string;
  semanticMode: 'none';
  deterministic: LayerMetrics;
  routing: Array<{ id: string; passed: boolean; expected: 'blocked' | 'selected' }>;
  cases: CaseEvaluation[];
  unexpectedDeterministicFindings: number;
  tokenComparison: Omit<BenchResult['tokenComparison'], 'verifyUsage' | 'challengeUsage'>;
  passed: boolean;
  durationMs: number;
}

export interface ModelControl {
  /** Unfiltered model output is counted, never returned as verified findings. */
  metrics: LayerMetrics;
  calls: number;
  usage: TokenUsage | null;
  durationMs: number;
}

export interface BenchResult {
  fixturesDir: string;
  semanticMode: 'offline-replay' | 'provider' | 'llm';
  providerName: string;
  enginePassed: boolean;
  routing: EngineBenchResult['routing'];
  modelControl?: ModelControl;
  assisted: { calls: number; durationMs: number; usage: TokenUsage | null; rejected: number };
  deterministic: LayerMetrics;
  semantic: LayerMetrics;
  tokenComparison: {
    fullRepoDocTokens: number;
    avgSelectedDocTokens: number;
    verifyRuns: number;
    fullReviewInputEstimate: number;
    contextInputEstimate: number;
    verifyUsage: TokenUsage | null;
    challengeUsage: TokenUsage | null;
    /** Reduction in selected document context only, not billed usage. */
    tokenReductionRatio: number;
  };
  cases: CaseEvaluation[];
  unexpectedDeterministicFindings: number;
  unexpectedSemanticFindings: Finding[];
  passed: boolean;
  durationMs: number;
}
