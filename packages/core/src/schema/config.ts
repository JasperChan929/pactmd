import { z } from 'zod';
import { DocAuthoritySchema, DocLifecycleSchema } from './finding.js';
import { DEFAULT_PACK_TOKENS, PackBudgetSchema } from './pack.js';

export const LifecycleRuleSchema = z.object({
  pattern: z.string().min(1),
  lifecycle: DocLifecycleSchema,
  authority: DocAuthoritySchema.optional(),
}).strict();
export type LifecycleRule = z.infer<typeof LifecycleRuleSchema>;

export const RulesConfigSchema = z.object({
  agentsMaxLines: z.number().int().positive().default(120),
  agentsMaxTokens: z.number().int().positive().default(1500),
  bloatCompletionRatio: z.number().min(0).max(1).default(0.7),
  bloatMinCompletedTasks: z.number().int().positive().default(15),
  bloatMinLines: z.number().int().positive().default(40),
  unregisteredDoc: z.boolean().default(false),
  allowedRootDocs: z.array(z.string()).default([]),
}).strict();
export type RulesConfig = z.infer<typeof RulesConfigSchema>;

export const LlmConfigSchema = z.object({
  baseUrl: z.string().url().optional(),
  model: z.string().min(1).optional(),
  // Optional compatibility assertion only. The host selects the credential.
  apiKeyEnv: z.string().min(1).optional(),
  temperature: z.number().min(0).max(2).default(0),
  maxTokens: z.number().int().positive().default(2048),
  timeoutMs: z.number().int().positive().default(45000),
}).strict();
export type LlmConfig = z.infer<typeof LlmConfigSchema>;

export const DEFAULT_EXCLUDE_PATTERNS = [
  '**/node_modules/**',
  '**/dist/**',
  '**/.git/**',
  '.pactmd/**',
  '**/coverage/**',
];

export const DEFAULT_DOC_PATTERNS = [
  // Universal Markdown/MDX — automatically covers AGENTS.md, CLAUDE.md, .claude/rules/**/*.md,
  // GEMINI.md, CODEX.md, .github/copilot-instructions.md, SKILL.md, docs/**/*.md, etc.
  '**/*.md',
  '**/*.mdx',
  // Non-.md AI coding agent rule files
  '.clinerules',
  '.roorules',
  '.windsurfrules',
  '.cursorrules',
  '.cursor/rules/**/*.mdc',
];

export const PactmdConfigSchema = z.object({
  exclude: z.array(z.string()).default(DEFAULT_EXCLUDE_PATTERNS),
  docPatterns: z.array(z.string()).default(DEFAULT_DOC_PATTERNS),
  lifecycleRules: z.array(LifecycleRuleSchema).default([]),
  confidenceThreshold: z.number().min(0).max(1).default(0.7),
  maxChallengeFindings: z.number().int().min(1).max(10).default(5),
  maxSectionsPerVerify: z.number().int().min(1).max(20).default(5),
  packMaxTokens: PackBudgetSchema.default(DEFAULT_PACK_TOKENS),
  rules: RulesConfigSchema.default({}),
  llm: LlmConfigSchema.default({}),
}).strict();
export type PactmdConfig = z.infer<typeof PactmdConfigSchema>;
