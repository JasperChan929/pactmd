import { randomUUID } from 'node:crypto';
import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  ParseCache, runChallenge, runPackAsync, runScanAsync, runVerify, type ContextBundle, type ScanResult, type VerifyResult,
} from '@pactmd/core';

const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const repoPath = z.string().trim().min(1)
  .refine((value) => !/^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)|[\0\r\n]/i.test(value),
    'Use repository-relative paths without parent traversal.');
const gitRef = z.string().min(1).regex(/^(?!-)[^\s\0]+$/, 'Expected a Git ref, not an option.');
const offset = z.int().nonnegative().optional();
const snapshotId = z.string().uuid().optional().describe(
  'Required with a positive offset. Copy snapshotId from the first page. Omit it to refresh at offset zero.',
);
const reviewPage = {
  snapshotId,
  review: z.record(z.string(), z.unknown()).optional()
    .describe('Submit the completed responseTemplate here with the same target. Omit offset, snapshotId and maxChars.'),
  offset: offset.describe('Continue at nextOffset with the same target. Start at zero to refresh.'),
  maxChars: z.int().min(2).max(64000).optional().describe('Review page size, default 12000 characters.'),
};

// Use one payload for clients that read structuredContent and older text-only hosts.
function reply(data: Record<string, unknown>): CallToolResult {
  return {
    structuredContent: data,
    content: [{ type: 'text', text: JSON.stringify(data) }],
  };
}

// Keep a bounded set per connection and per tool. A continuation never
// refreshes from disk or falls back to the latest request for the same key.
function pages<T>() {
  const snapshots = new Map<string, { key: string; value: T }>();
  return async (key: string, start: number | undefined, id: string | undefined, load: () => T | Promise<T>) => {
    if (start) {
      const found = id && snapshots.get(id);
      if (!found || found.key !== key) {
        throw new Error('Missing, expired or mismatched snapshotId. Restart from offset 0 with no snapshotId.');
      }
      return { snapshotId: id, value: found.value };
    }
    if (id !== undefined) throw new Error('Omit snapshotId when starting a new result.');
    const value = await load();
    const snapshotId = randomUUID();
    snapshots.set(snapshotId, { key, value });
    if (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value!);
    return { snapshotId, value };
  };
}

type Review = Pick<ContextBundle, 'judges' | 'estimatedTokens' | 'reviewPrompt' | 'responseTemplate'>;

function reviewData({ judges, estimatedTokens, reviewPrompt, responseTemplate }: ContextBundle): Review {
  return { judges, estimatedTokens, reviewPrompt, responseTemplate };
}

function reviewContext(bundle: Review, start = 0, maxChars = 12000) {
  const { reviewPrompt, judges, estimatedTokens } = bundle;
  if (start && /[\uDC00-\uDFFF]/.test(reviewPrompt[start] ?? '')) throw new Error('Offset splits a Unicode character.');
  if (start >= reviewPrompt.length && start > 0) throw new Error('Review offset exceeds the length of the prompt.');
  let end = Math.min(start + maxChars, reviewPrompt.length);
  // Do not split a UTF-16 surrogate pair across successive pages.
  if (end < reviewPrompt.length && /[\uD800-\uDBFF]/.test(reviewPrompt[end - 1]!)) end--;
  return {
    mode: 'context',
    judges,
    estimatedTokens,
    responseTemplate: bundle.responseTemplate,
    reviewPrompt: reviewPrompt.slice(start, end),
    offset: start,
    nextOffset: end < reviewPrompt.length ? end : null,
  };
}

export function createPactmdServer(repoRoot: string): McpServer {
  const parseCache = new ParseCache();
  const server = new McpServer({ name: 'pactmd', version: '0.1.0' });
  const scanPages = pages<ScanResult>();
  const challengePages = pages<Review>();
  const verifyPages = pages<{
    gate: { passed: boolean; blockedBy: string | null };
    review?: Review;
    note?: string;
    untracked?: VerifyResult['untracked'];
    truncations?: VerifyResult['truncations'];
  }>();
  server.registerTool('pactmd_pack', {
    description: 'Get global invariants, scoped rules and relevant sections before coding. Omit paths to use Git changes.',
    annotations,
    inputSchema: z.strictObject({
      paths: z.array(repoPath).optional().describe('Repository-relative file or module paths.'),
      auto: z.boolean().optional().describe('Route by evidence. Skip means no extra context, compact selects local rules, full retains strong matches.'),
      symbol: z.string().trim().min(1).max(128).optional().describe('Public tool, command, route or code symbol to trace within the target paths.'),
      maxTokens: z.int().positive().optional().describe('Estimated JSON token budget. Global invariants are never truncated.'),
    }),
  }, async ({ paths, maxTokens, symbol, auto }) => reply(await runPackAsync({ repoRoot, paths, maxTokens, symbol, auto, format: 'json', parseCache })));

  server.registerTool('pactmd_scan', {
    description: 'Check docs and discover new files locally. Optional dryRun previews Git rename fixes. Continue all lists with snapshotId and nextOffset as offset.',
    annotations,
    inputSchema: z.strictObject({
      staged: z.boolean().optional().describe('Check the Git index instead of the working tree.'),
      deep: z.boolean().optional().describe('Explicit whole-worktree content audit. Incompatible with staged.'),
      dryRun: z.boolean().optional().describe('Include proposed edits for these findings. Never writes files.'),
      offset, snapshotId,
      limit: z.int().min(1).max(100).optional().describe('Items per list, default 25.'),
    }),
  }, async ({ staged, dryRun, deep, offset = 0, limit = 25, snapshotId: id }) => {
    const pageData = await scanPages(
      JSON.stringify([Boolean(staged), Boolean(dryRun), Boolean(deep)]), offset, id,
      () => runScanAsync({ repoRoot, staged, dryRun, deep, persistIndex: false, parseCache }),
    );
    const { scannedDocs, ignoredCount, findings, radar, adjustments, coverageGaps, versionGroups = [],
      referenceDocs = 0, referenceCopies = 0 } = pageData.value;
    const count = Math.max(findings.length, radar.discoveries.length, versionGroups.length);
    if (offset && offset >= count) throw new Error('Offset exceeds the available scan results.');
    const end = offset + limit;
    const page = findings.slice(offset, end);
    const ids = new Set(page.map((f) => f.fingerprint));
    return reply({
      snapshotId: pageData.snapshotId, ...(coverageGaps && { coverageGaps }),
      scannedDocs, ignoredCount, totalFindings: findings.length,
      referenceDocs, referenceCopies, totalVersionGroups: versionGroups.length,
      versionGroups: versionGroups.slice(offset, end),
      findings: page,
      ...(adjustments ? { adjustments: {
        mode: adjustments.mode,
        edits: adjustments.edits.filter((e) => ids.has(e.fingerprint)),
        skipped: adjustments.skipped.filter((e) => ids.has(e.fingerprint)),
      } } : {}),
      radar: {
        baselineInitialized: radar.baselineInitialized,
        totalDiscoveries: radar.discoveries.length,
        discoveries: radar.discoveries.slice(offset, end),
      },
      offset,
      nextOffset: end < count ? end : null,
    });
  });

  server.registerTool('pactmd_verify', {
    description: 'Prepare a gated code vs. docs review for you to perform. Use at most one of base, since or staged. Read all pages with snapshotId and nextOffset before judging.',
    annotations,
    inputSchema: z.strictObject({
      base: gitRef.optional().describe('Branch or commit to compare with HEAD.'),
      since: gitRef.optional().describe('Milestone baseline for cumulative review.'),
      staged: z.boolean().optional(),
      includeUntracked: z.boolean().optional().describe('Explicitly include supported new text files in a working-tree comparison.'),
      ...reviewPage,
    }),
  }, async ({ base, since, staged, includeUntracked, offset, maxChars, snapshotId: id, review: submission }) => {
    if ([base, since, staged].filter(Boolean).length > 1) {
      throw new Error('Choose only one of base, since or staged.');
    }
    if (submission) {
      if (offset !== undefined || maxChars !== undefined || id !== undefined) throw new Error('Submit the review without pagination.');
      const { mode, findings, rejections, note, untracked, truncations } = await runVerify({
        repoRoot, base, since, staged, includeUntracked, review: submission, persistIndex: false, parseCache,
      });
      return reply({ mode, findings, rejections, ...(note && { note }), ...(untracked && { untracked }), ...(truncations && { truncations }) });
    }
    const key = JSON.stringify([base, since, Boolean(staged), Boolean(includeUntracked)]);
    const page = await verifyPages(key, offset, id, async () => {
      const result = await runVerify({ repoRoot, base, since, staged, includeUntracked, context: true, persistIndex: false, parseCache });
      return {
        gate: { passed: result.gate.passed, blockedBy: result.gate.blockedBy ?? null },
        review: result.contextBundle && reviewData(result.contextBundle),
        note: result.note, untracked: result.untracked, truncations: result.truncations,
      };
    });
    const { gate, review, note, untracked, truncations } = page.value;
    const status = { gate, ...(note && { note }), ...(untracked && { untracked }), ...(truncations && { truncations }) };
    if (!review) {
      if (offset) throw new Error('No review pages for a skipped comparison.');
      return reply({ mode: 'skipped', ...status });
    }
    return reply({ ...status, snapshotId: page.snapshotId, ...reviewContext(review, offset, maxChars) });
  });

  server.registerTool('pactmd_challenge', {
    description: 'Prepare a review of active docs for contradictions, duplication and ambiguity. You perform the review. Use snapshotId and nextOffset until nextOffset is null.',
    annotations,
    inputSchema: z.strictObject({
      doc: repoPath.optional().describe('Target document plus up to five related sections. Omit for all active documents.'),
      ...reviewPage,
    }),
  }, async ({ doc, offset, maxChars, snapshotId: id, review: submission }) => {
    if (submission) {
      if (offset !== undefined || maxChars !== undefined || id !== undefined) throw new Error('Submit the review without pagination.');
      const { mode, findings, rejections } = await runChallenge({
        repoRoot, targetDoc: doc, relatedSectionLimit: 5, review: submission, persistIndex: false, parseCache,
      });
      return reply({ mode, findings, rejections });
    }
    const page = await challengePages(doc ?? '', offset, id, async () => {
      const { contextBundle } = await runChallenge({
        repoRoot, targetDoc: doc, relatedSectionLimit: 5, context: true, persistIndex: false, parseCache,
      });
      if (!contextBundle) throw new Error('Challenge did not produce review context.');
      return reviewData(contextBundle);
    });
    return reply({ snapshotId: page.snapshotId, ...reviewContext(page.value, offset, maxChars) });
  });

  return server;
}
