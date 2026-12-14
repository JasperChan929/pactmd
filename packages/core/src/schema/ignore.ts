import { z } from 'zod';

export const IgnoreEntrySchema = z.object({
  fingerprint: z.string().regex(/^sha256:[a-f0-9]{16}$/),
  ruleId: z.string().min(1),
  docPath: z.string().min(1),
  reason: z.string().min(1),
  createdAt: z.string().min(1),
  expiresAt: z.string().optional(),
});
export type IgnoreEntry = z.infer<typeof IgnoreEntrySchema>;

export const IgnoreFileSchema = z.object({
  version: z.literal(1).default(1),
  entries: z.array(IgnoreEntrySchema).default([]),
});
export type IgnoreFile = z.infer<typeof IgnoreFileSchema>;
