import { z } from 'zod';
import { DocAuthoritySchema, DocLifecycleSchema } from './finding.js';
import { JudgeCandidatesSchema } from './semantic.js';

export const IndexedSectionSchema = z.object({
  sectionKey: z.string().min(1),
  docPath: z.string().min(1),
  headingPath: z.array(z.string()),
  lineRange: z.tuple([z.number().int().min(1), z.number().int().min(1)]),
  contentHash: z.string().min(1),
  estimatedTokens: z.number().int().min(0),
  paths: z.array(z.string()),
  dirs: z.array(z.string()),
  tokens: z.array(z.string()),
});
export type IndexedSection = z.infer<typeof IndexedSectionSchema>;

export const IndexedDocMetaSchema = z.object({
  docPath: z.string().min(1),
  lifecycle: DocLifecycleSchema,
  authority: DocAuthoritySchema,
  contentHash: z.string().min(1),
  scope: z.array(z.string()).default([]),
  ownerOf: z.array(z.string()).default([]),
  linkedModules: z.array(z.string()).default([]),
});
export type IndexedDocMeta = z.infer<typeof IndexedDocMetaSchema>;

export const VerificationCacheEntrySchema = z.object({
  cacheKey: z.string().min(1),
  diffHash: z.string().min(1),
  sectionHash: z.string().min(1),
  createdAt: z.string().min(1),
  // Old caches contain filtered findings and must be treated as misses.
  candidates: z.array(JudgeCandidatesSchema).optional(),
  // Absent on old entries, which are never accepted as current evidence.
  digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type VerificationCacheEntry = z.infer<typeof VerificationCacheEntrySchema>;

export const ReverseIndexSchema = z.object({
  version: z.literal(1).default(1),
  updatedAt: z.string().min(1),
  managedDocs: z.array(z.string()),
  pendingReview: z.array(z.string()).optional(),
  docs: z.record(z.string(), IndexedDocMetaSchema),
  sections: z.record(z.string(), IndexedSectionSchema),
  pathToSections: z.record(z.string(), z.array(z.string())),
  dirToSections: z.record(z.string(), z.array(z.string())),
  tokenToSections: z.record(z.string(), z.array(z.string())),
  verificationCache: z.record(z.string(), VerificationCacheEntrySchema).default({}),
});
export type ReverseIndex = z.infer<typeof ReverseIndexSchema>;
