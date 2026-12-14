import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockReplayProvider, runBench, runEngineBench, type SemanticProvider } from '../src/index.js';

const fixturesDir = path.resolve(import.meta.dirname, '../../../fixtures');

describe('Benchmark accounting', () => {
  it('needs no replay file in engine mode and never sends excluded fixtures to either arm', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pactmd-bench-'));
    try {
      const repo = path.join(root, 'sample-repo');
      mkdirSync(repo);
      writeFileSync(path.join(repo, 'README.md'), '# Guidelines\n\nCode must remain readable.');
      writeFileSync(path.join(repo, 'pactmd.config.yaml'), 'exclude: ["secret.ts"]');
      writeFileSync(path.join(repo, 'secret.ts'), 'export const SECRET_CANARY = true;');
      writeFileSync(path.join(root, 'expected.json'), JSON.stringify({
        version: 1, positives: [], negatives: [{
          id: 'excluded', layer: 'semantic', command: 'verify', docPath: 'README.md',
          description: 'Excluded diff', expectGateBlocked: true,
          simulatedDiffs: [{ path: 'secret.ts', rawDiff: '+SECRET_CANARY', addedLines: ['SECRET_CANARY'] }],
        }],
      }));
      const engine = await runEngineBench({ fixturesDir: root });
      expect(engine.semanticMode).toBe('none');
      expect(engine.routing[0]?.passed).toBe(true);
      const provider = new MockReplayProvider();
      await runBench({ fixturesDir: root, provider, compare: true });
      expect(provider.calls.length).toBeGreaterThan(0);
      expect(JSON.stringify(provider.calls)).not.toMatch(/secret\.ts|SECRET_CANARY/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('scores full-context raw candidates separately from guarded findings on the same provider', async () => {
    const replay = MockReplayProvider.fromFile(path.join(fixturesDir, 'semantic-replay.json'));
    const provider: SemanticProvider = {
      name: 'test-double',
      async complete(request) {
        const response = await replay.complete(request);
        const payload = JSON.parse(response.rawText);
        if (request.judgeId === 'spec-challenge') {
          payload.findings.push({ ...payload.findings[0], docQuote: 'Fabricated claim, only in model output.' });
        }
        return { rawText: JSON.stringify(payload), usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 } };
      },
    };
    const result = await runBench({ fixturesDir, provider, compare: true });
    expect(result.semanticMode).toBe('provider');
    expect(result.providerName).toBe(provider.name);
    expect(result.enginePassed).toBe(true);
    expect(result.semantic.falsePositives).toBe(0);
    expect(result.assisted.rejected).toBeGreaterThan(0);
    expect(result.modelControl!.metrics.falsePositives).toBeGreaterThan(0);
    expect(result.modelControl!.calls).toBe(14);
    expect(result.modelControl!.usage?.totalTokens).toBe(14 * 40);
    expect(result.assisted.usage?.totalTokens).toBe(result.assisted.calls * 40);
    expect(replay.calls).toHaveLength(result.modelControl!.calls + result.assisted.calls);
    expect(JSON.stringify(result)).not.toContain('Fabricated claim');
  });

  it('counts extra answers in positive cases once and keeps negative-case FPR separate', async () => {
    const replay = MockReplayProvider.fromFile(path.join(fixturesDir, 'semantic-replay.json'));
    const provider: SemanticProvider = {
      name: 'replay-with-noise',
      async complete(request) {
        const response = await replay.complete(request);
        const payload = JSON.parse(response.rawText);
        if (request.judgeId === 'spec-challenge') {
          payload.findings.push({
            ...payload.findings[0],
            docQuote: '## Concurrency & Code Style',
          });
        } else if (request.judgeId === 'behavior-drift' && request.metadata?.changedFiles?.includes('src/cache.ts')) {
          payload.findings.push({
            ...payload.findings[0],
            docQuote: 'Entries older than the TTL are evicted lazily on read.',
          });
        }
        return { rawText: JSON.stringify(payload) };
      },
    };
    const result = await runBench({ fixturesDir, provider });
    expect(result.semantic.truePositives).toBe(8);
    expect(result.semantic.falsePositives).toBe(2);
    expect(result.semantic.precision).toBe(0.8);
    expect(result.semantic.fpr).toBe(0);
    expect(result.passed).toBe(false);
    expect(result.tokenComparison.verifyUsage).toBeNull();
  });

  it('aggregates both prompts and completions for every judge separately from selection', async () => {
    const replay = MockReplayProvider.fromFile(path.join(fixturesDir, 'semantic-replay.json'));
    let calls = 0;
    const result = await runBench({ fixturesDir, provider: {
      name: 'metered',
      async complete(request) {
        const { rawText } = await replay.complete(request);
        calls++;
        return { rawText, usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 } };
      },
    } });
    expect(result.passed).toBe(true);
    const planCalls = replay.calls.filter((req) => req.judgeId === 'plan-sync');
    expect(planCalls.map((req) => req.metadata?.changedFiles)).toEqual([
      ['src/storage.py'], ['src/rate_limiter.py'],
    ]);
    expect(result.tokenComparison.fullReviewInputEstimate).toBeGreaterThan(result.tokenComparison.contextInputEstimate);
    expect(result.tokenComparison.contextInputEstimate).toBeGreaterThan(0);
    expect(result.tokenComparison.challengeUsage?.totalTokens).toBe(120);
    expect(result.tokenComparison.verifyUsage).toEqual({
      promptTokens: (calls - 2) * 50, completionTokens: (calls - 2) * 10, totalTokens: (calls - 2) * 60,
    });
  });
});
