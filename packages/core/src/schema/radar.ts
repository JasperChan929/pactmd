import { z } from 'zod';
import { DocLifecycleSchema } from './finding.js';

export const RadarDiscoverySchema = z.object({
  docPath: z.string().min(1),
  inferredLifecycle: DocLifecycleSchema,
  linkedModules: z.array(z.string()),
  routingHint: z.string().optional(),
});
export type RadarDiscovery = z.infer<typeof RadarDiscoverySchema>;

export const RadarReportSchema = z.object({
  baselineInitialized: z.boolean(),
  discoveries: z.array(RadarDiscoverySchema),
});
export type RadarReport = z.infer<typeof RadarReportSchema>;

const PhaseQuoteSchema = z.object({
  docPath: z.string(), line: z.number().int().positive(), quote: z.string().min(1),
});

export const VersionGroupSchema = z.object({
  members: z.array(z.string()),
  current: z.string().nullable(),
  excluded: z.array(z.string()),
  priorityReview: z.array(z.object({
    phase: z.string(), current: PhaseQuoteSchema, alternative: PhaseQuoteSchema,
  })),
  evidence: z.object({ docPath: z.string(), line: z.number().int().positive() }).optional(),
});
export type VersionGroup = z.infer<typeof VersionGroupSchema>;
