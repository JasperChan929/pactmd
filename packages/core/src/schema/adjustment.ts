import { z } from 'zod';

export const AdjustmentEditSchema = z.object({
  docPath: z.string().min(1),
  fingerprint: z.string().min(1),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  before: z.string().min(1),
  after: z.string(),
});
export type AdjustmentEdit = z.infer<typeof AdjustmentEditSchema>;

export const AdjustmentReportSchema = z.object({
  mode: z.enum(['preview', 'applied']),
  edits: z.array(AdjustmentEditSchema),
  skipped: z.array(z.object({
    docPath: z.string(),
    fingerprint: z.string(),
    reason: z.string(),
  })),
});
export type AdjustmentReport = z.infer<typeof AdjustmentReportSchema>;
