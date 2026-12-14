import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ContextBundleSchema, MockReplayProvider, runChallenge, runVerify,
  type RawSemanticFinding, type ReviewResponse,
} from '../src/index.js';

let repoRoot: string;
const quote = 'Cache expires after 60 seconds.';
const doc = '# Cache\n\n' + quote + ' See `src/cache.ts`.\n';
const customDiffs = [{
  path: 'src/cache.ts', status: 'M' as const,
  removedLines: ['export const TTL = 60;'], addedLines: ['export const TTL = 300;'],
  rawDiff: '-export const TTL = 60;\n+export const TTL = 300;',
}];
const candidate: RawSemanticFinding = {
  category: 'behavior_conflict', verdict: 'doc_drift', severity: 'P1', confidence: 0.92,
  docPath: 'README.md', headingPath: ['Cache'], docQuote: quote,
  codeEvidence: 'TTL changed to 300.', evidencePaths: ['src/cache.ts'], reason: 'The guide is stale.',
  suggestedAction: { type: 'replace', summary: 'Refresh TTL', replacementText: 'Cache expires after 300 seconds.' },
};
const verify = (review: unknown) => runVerify({ repoRoot, customDiffs, review, persistIndex: true });
async function request(): Promise<ReviewResponse> {
  const result = await runVerify({ repoRoot, customDiffs, context: true });
  const bundle = ContextBundleSchema.parse(result.contextBundle);
  expect(bundle.reviewPrompt).toContain(JSON.stringify(bundle.responseTemplate));
  return bundle.responseTemplate;
}

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-review-'));
  mkdirSync(path.join(repoRoot, 'src'));
  writeFileSync(path.join(repoRoot, 'README.md'), doc);
  writeFileSync(path.join(repoRoot, 'src/cache.ts'), 'export const TTL = 300;');
  writeFileSync(path.join(repoRoot, 'src/unrelated.ts'), 'export const OTHER = 200;');
});
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

describe('External review protocol', () => {
  it('rebuilds evidence and applies all four checks without writing an index or applying edits', async () => {
    const review = await request();
    review.batches[0]!.rawFindings.push(candidate,
      { ...candidate, docQuote: 'Invented quote' },
      { ...candidate, evidencePaths: ['src/unrelated.ts'] },
      { ...candidate, suggestedAction: { ...candidate.suggestedAction, replacementText: quote } },
      { ...candidate, confidence: 0.1 },
      { ...candidate, category: 'ambiguous_spec' });
    const checked = await verify(review);
    expect(checked.mode).toBe('review');
    expect(checked.findings).toHaveLength(1);
    expect(checked.rejections.map((r) => r.reason)).toEqual([
      'quote_not_found', 'hallucinated_evidence_path', 'unapplicable_patch', 'low_confidence', 'wrong_judge_category',
    ]);
    const direct = await runVerify({ repoRoot, customDiffs, persistIndex: false,
      provider: new MockReplayProvider({ handler: () => [candidate] }) });
    expect(checked.findings).toEqual(direct.findings);
    expect(checked.tokenUsage).toBeUndefined();
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
    expect(readFileSync(path.join(repoRoot, 'README.md'), 'utf8')).toBe(doc);
  });

  it('rejects forged findings, repeated judges, incompatible modes and mismatched scopes', async () => {
    const review = await request();
    await expect(verify({ ...review, findings: [candidate] })).rejects.toThrow(/Invalid review/);
    await expect(verify({ ...review, protocol: 'v0' })).rejects.toThrow(/Invalid review/);
    await expect(verify({ ...review, batches: [...review.batches, review.batches[0]] })).rejects.toThrow(/one batch/);
    await expect(runChallenge({ repoRoot, review })).rejects.toThrow(/mismatched/);
    await expect(runVerify({ repoRoot, customDiffs, review, context: true })).rejects.toThrow(/only one/);
    await expect(runVerify({ repoRoot, customDiffs: [], review })).rejects.toThrow(/Stale/);
    const provider = new MockReplayProvider();
    await expect(runVerify({ repoRoot, customDiffs, provider, review })).rejects.toThrow(/only one/);
    expect(provider.calls).toHaveLength(0);
  });

  it('rejects changes beyond the displayed diff and rechecks content even with a warm model cache', async () => {
    const long = (end: string) => [{ ...customDiffs[0]!, rawDiff: 'x'.repeat(3000) + end }];
    const res = await runVerify({ repoRoot, customDiffs: long('a'), context: true });
    const response = res.contextBundle!.responseTemplate;
    await expect(runVerify({ repoRoot, customDiffs: long('b'), review: response })).rejects.toThrow(/Stale/);
    const provider = new MockReplayProvider({ handler: () => [candidate] });
    await runVerify({ repoRoot, customDiffs, provider, persistIndex: true });
    const review = await request();
    const index = path.join(repoRoot, '.pactmd/index.json');
    const before = readFileSync(index, 'utf8');
    expect((await verify(review)).findings).toEqual([]);
    expect(readFileSync(index, 'utf8')).toBe(before);
    writeFileSync(path.join(repoRoot, 'README.md'), doc + 'New information.');
    await expect(verify(review)).rejects.toThrow(/Stale/);
  });

  it('keeps challenge and verify separate and accepts explicit abstention for every judge', async () => {
    const targetDoc = 'README.md';
    const { contextBundle } = await runChallenge({ repoRoot, targetDoc, context: true });
    const review = contextBundle!.responseTemplate;
    expect(review.batches).toHaveLength(2);
    await expect(runChallenge({ repoRoot, review })).rejects.toThrow(/mismatched/);
    await expect(runChallenge({ repoRoot, targetDoc, review: { ...review, batches: review.batches.slice(1) } }))
      .rejects.toThrow(/one batch/);
    review.batches[1]!.rawFindings.push({
      ...candidate, category: 'ambiguous_spec', verdict: undefined, evidencePaths: [],
      suggestedAction: { type: 'manual_review', summary: 'Clarify the scope.' },
    });
    const result = await runChallenge({ repoRoot, targetDoc, review });
    expect(result.findings[0]?.ruleId).toBe('l2/spec-challenge');
    expect(result.mode).toBe('review');
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
  });
});
