import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getGitDiff, loadTriage, MockReplayProvider, prepareDecision, runChallenge, runVerify,
  type RawSemanticFinding, type VerifyOptions,
} from '../src/index.js';

let repoRoot: string;
const file = (name: string) => path.join(repoRoot, name);
const write = (name: string, body: string) => writeFileSync(file(name), body);
const read = (name: string) => readFileSync(file(name), 'utf8');
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...args,
], { cwd: repoRoot, stdio: 'pipe' });
const source = (ttl: number) => 'export const TTL = ' + ttl + ';\n';
const quote = '`src/cache.ts` defaults to 60 seconds.';
const guide = '# Cache\n\n' + quote + '\n';
const raw: RawSemanticFinding = {
  category: 'behavior_conflict', verdict: 'doc_drift', severity: 'P1', confidence: 0.92,
  docPath: 'README.md', headingPath: ['Cache'], docQuote: quote,
  codeEvidence: 'TTL changed to 300.', evidencePaths: ['src/cache.ts'], reason: 'The guide is stale.',
  suggestedAction: { type: 'replace', summary: 'Update TTL.', replacementText: quote.replace('60', '300') },
};
const provider = () => new MockReplayProvider({
  handler: (request) => request.judgeId === 'behavior-drift' ? [raw] : [],
});
const customDiffs = [{
  path: 'src/cache.ts', status: 'M' as const, rawDiff: '-export const TTL = 60;\n+export const TTL = 300;',
  addedLines: [source(300)], removedLines: [source(60)],
}];
const live = (options: Partial<VerifyOptions> = {}) => runVerify({ repoRoot, provider: provider(), ...options });
function init() {
  git('init');
  write('src/cache.ts', source(60));
  git('add', '.');
  git('commit', '-m', 'initial');
  write('src/cache.ts', source(300));
}
beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-evidence-'));
  mkdirSync(file('src'));
  write('src/cache.ts', source(300));
  write('README.md', guide);
});
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

describe('review binding at import and confirmation', () => {
  it('binds a detached externally reviewed finding and refuses the reverted implementation', async () => {
    init();
    const packet = await runVerify({ repoRoot, context: true });
    const reply = packet.contextBundle!.responseTemplate;
    reply.batches[0]!.rawFindings.push(raw);
    const accepted = await runVerify({ repoRoot, review: reply });
    const items = JSON.parse(JSON.stringify(accepted.findings));
    expect(items[0].reviewEvidence.reviewId).toBe(reply.reviewId);
    expect(JSON.stringify(items[0].reviewEvidence)).not.toContain('export const');
    const loaded = loadTriage(repoRoot, { findings: items });
    expect(loaded.findings).toHaveLength(1);
    const prepared = prepareDecision(repoRoot, loaded.findings[0]!, { type: 'accept' });
    write('src/cache.ts', source(60));
    expect(loadTriage(repoRoot, items)).toMatchObject({ findings: [], rejected: 1 });
    expect(() => prepareDecision(repoRoot, items[0], { type: 'accept' })).toThrow(/stale/);
    expect(prepared.apply).toThrow(/changed/);
    expect(read('README.md')).toBe(guide);
    expect(existsSync(file('.pactmd'))).toBe(false);
  }, 30000);

  it('rejects changed action content but still applies an intact report after unrelated changes', async () => {
    init();
    const result = await live({ persistIndex: true });
    const item = result.findings[0]!;
    const edited = { ...item, suggestedAction: { ...item.suggestedAction, replacementText: 'new text' } };
    expect(loadTriage(repoRoot, [edited]).rejected).toBe(1);
    const put = prepareDecision(repoRoot, item, { type: 'accept' });
    item.suggestedAction.replacementText = 'changed after preview';
    write('src/untracked.ts', 'export const unrelated = true;');
    put.apply!();
    expect(read('README.md')).toBe(guide.replace('60', '300'));
  }, 30000);

  it.each(['staged', 'base', 'since'] as const)('checks both %s source and working tree before granting a write', async (kind) => {
    init();
    git('add', 'src/cache.ts');
    if (kind !== 'staged') git('commit', '-m', 'new TTL');
    const report = await live(kind === 'staged' ? { staged: true } : { [kind]: 'HEAD~1' });
    expect(loadTriage(repoRoot, report).findings).toHaveLength(1);
    const fix = prepareDecision(repoRoot, report.findings[0]!, { type: 'accept' });
    write('src/cache.ts', source(900));
    expect(fix.apply).toThrow(/changed/);
    expect(loadTriage(repoRoot, report).rejected).toBe(1);
    expect(read('README.md')).toBe(guide);
  }, 30000);

  it('revalidates comparison documents for challenge, even when the quoted text did not change', async () => {
    write('other.md', '# Other\n\nThe cache is invalidated after a minute.');
    const result = await runChallenge({
      repoRoot, targetDoc: 'other.md',
      provider: new MockReplayProvider({ handler: ({ judgeId }) => judgeId === 'doc-contradiction' ? [{
        ...raw, category: 'semantic_duplicate', evidencePaths: ['other.md'], codeEvidence: 'Duplicate',
        suggestedAction: { type: 'merge', summary: 'Merge repeated definitions.' },
      }] : [] }),
    });
    expect(result.findings).toHaveLength(1);
    const item = result.findings[0]!;
    const put = prepareDecision(repoRoot, item, { type: 'merge', canonicalDoc: 'other.md' });
    write('other.md', '# Other\n\nNow unrelated.');
    expect(put.apply).toThrow(/changed/);
    expect(loadTriage(repoRoot, result).rejected).toBe(1);
    expect(read('README.md')).toBe(guide);
  });

  it('does not allow stale exemption or deterministic rename actions', async () => {
    init();
    const result = await live();
    const exempt = prepareDecision(repoRoot, result.findings[0]!, { type: 'ignore', reason: 'not applicable' });
    write('src/cache.ts', source(60));
    git('mv', 'src/cache.ts', 'src/cached.ts');
    expect(exempt.apply).toThrow();
    expect(existsSync(file('.pactmd-ignore.json'))).toBe(false);
    const mismatch = loadTriage(repoRoot).findings.find((f) => f.category === 'missing_path')!;
    const renamed = prepareDecision(repoRoot, mismatch, { type: 'accept' });
    write('src/cache.ts', source(60));
    expect(renamed.apply).toThrow();
    expect(read('README.md')).toBe(guide);
  }, 30000);

  it('uses tracked working content even before the first commit', () => {
    git('init');
    git('add', '.');
    write('src/cache.ts', source(900));
    expect(getGitDiff(repoRoot).rawDiff).toContain('TTL = 900');
    expect(getGitDiff(repoRoot, { staged: true }).rawDiff).toContain('TTL = 300');
  });
});

describe('exact model inputs and cache integrity', () => {
  it('misses when source changes under a constant diff; the external response expires too', async () => {
    const model = provider();
    const verify = () => live({ customDiffs, provider: model, persistIndex: true });
    const initial = await verify();
    const cached = await verify();
    expect(cached.gate.blockedBy).toBe('gate_c_cache_hit');
    expect(cached.findings).toEqual(initial.findings);
    expect(loadTriage(repoRoot, initial).readOnly).toHaveLength(1);
    const ctx = await runVerify({ repoRoot, customDiffs, context: true });
    write('src/cache.ts', source(900));
    const updated = await verify();
    expect(updated.gate.cacheKey).not.toEqual(initial.gate.cacheKey);
    expect(updated.gate.passed).toBe(true);
    expect(model.calls).toHaveLength(2);
    expect(model.calls[1]?.userPrompt).toContain('TTL = 900');
    await expect(runVerify({ repoRoot, customDiffs, review: ctx.contextBundle!.responseTemplate }))
      .rejects.toThrow(/mismatched/);
  });

  it('treats a missing or inconsistent cache digest as a miss', async () => {
    const model = provider();
    const verify = () => live({ customDiffs, provider: model, persistIndex: true });
    for (const legacy of [true, false]) {
      const { gate } = await verify();
      const index = JSON.parse(read('.pactmd/index.json'));
      const entry = index.verificationCache[gate.cacheKey];
      if (legacy) delete entry.digest;
      else entry.candidates[0].rawFindings = [];
      write('.pactmd/index.json', JSON.stringify(index));
      const fresh = await verify();
      expect(fresh.gate.passed).toBe(true);
      expect(fresh.findings).toHaveLength(1);
    }
    expect(model.calls).toHaveLength(3);
  });

  it('does not return or persist results when inputs change while the provider runs', async () => {
    const delayed = new MockReplayProvider({ handler: () => {
      write('src/cache.ts', source(700));
      return [raw];
    } });
    await expect(live({ customDiffs, provider: delayed, persistIndex: true })).rejects.toThrow(/changed during inference/);
    expect(existsSync(file('.pactmd/index.json'))).toBe(false);
    const rewrite = new MockReplayProvider({ handler: () => {
      write('README.md', '# Changed');
      return [];
    } });
    await expect(runChallenge({ repoRoot, provider: rewrite })).rejects.toThrow(/changed during inference/);
  });
});
