import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ParseCache } from '../doc/parse-cache.js';
import { runScan } from '../pipeline.js';
import { getRepositoryRevision } from '../repo/git.js';
import type { Finding } from '../schema/finding.js';
import { sha256Hex } from '../utils/hash.js';

const ObservationSchema = z.object({
  id: z.string().min(1),
  docPath: z.string().min(1),
  ruleId: z.string().min(1),
  quoteContains: z.string().min(1).optional(),
  expected: z.enum(['report', 'abstain']),
});
export type Observation = z.infer<typeof ObservationSchema>;
const ManifestSchema = z.record(z.string(), z.array(ObservationSchema));

export function checkObservations(labels: Observation[], findings: Finding[]) {
  return labels.map((label) => {
    const reported = findings.some((item) =>
      item.docPath === label.docPath && item.ruleId === label.ruleId &&
      (!label.quoteContains || item.docQuote.includes(label.quoteContains)));
    return { ...label, reported, passed: reported === (label.expected === 'report') };
  });
}

export interface RepositoryBenchOptions {
  roots: string[];
  fixturesDir: string;
  repeat?: number;
}

/** Run local checkouts only. No fetching, checkout, model calls or index writes. */
export function runRepositoryBench(options: RepositoryBenchOptions) {
  const repeat = z.number().int().positive().safe().parse(options.repeat ?? 1);
  const manifest = path.join(options.fixturesDir, 'ecosystem.json');
  const labels = existsSync(manifest)
    ? ManifestSchema.parse(JSON.parse(readFileSync(manifest, 'utf8'))) : {};
  const repositories = options.roots.map((root) => {
    const repoRoot = path.resolve(root);
    if (!statSync(repoRoot).isDirectory()) throw new Error(`Not a repository directory: ${root}`);
    const { revision, clean } = getRepositoryRevision(repoRoot);
    const times: number[] = [];
    const parseCache = new ParseCache();
    const signatures = new Set<string>();
    const scan = () => {
      const result = runScan({ repoRoot, persistIndex: false, parseCache });
      times.push(result.durationMs);
      const ids = result.findings.map((f) => [f.fingerprint, f.severity]).sort();
      signatures.add(sha256Hex(JSON.stringify([result.scannedDocs, ids, ...(result.coverageGaps ?? [])])));
      return result;
    };
    const first = scan();
    for (let i = 1; i < repeat; i++) scan();

    const counts: Record<string, number> = {};
    for (const f of first.findings) counts[f.ruleId] = (counts[f.ruleId] ?? 0) + 1;
    const sorted = times.slice(1).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const warmMedianMs = sorted.length ? (sorted[mid]! + sorted[sorted.length - mid - 1]!) / 2 : null;
    const cases = checkObservations(revision && clean ? labels[revision] ?? [] : [], first.findings);
    return {
      repoRoot, revision, clean, scannedDocs: first.scannedDocs, coverageGaps: first.coverageGaps,
      findings: first.findings.length, counts, times, coldMs: times[0]!, warmMedianMs,
      stable: signatures.size === 1, signature: [...signatures][0]!,
      cases, passed: signatures.size === 1 && cases.every((entry) => entry.passed),
    };
  });
  return { repeat, repositories, passed: repositories.every((repo) => repo.passed) };
}

export type RepositoryBenchResult = ReturnType<typeof runRepositoryBench>;
