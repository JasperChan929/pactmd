import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ContextBundleSchema, MockReplayProvider, runVerify, type GitFileDiff } from '../src/index.js';
import { presentChanges } from '../src/semantic/excerpts.js';

let repoRoot: string;
const write = (name: string, data: string) => writeFileSync(path.join(repoRoot, name), data);
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.email=test@example.invalid', '-c', 'user.name=test', '-c', 'core.autocrlf=false', ...args,
], { cwd: repoRoot, stdio: 'pipe' });

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-coverage-'));
  mkdirSync(path.join(repoRoot, 'src'));
  write('README.md', '# Cache\n\nThe TTL in `src/cache.ts` defaults to 60.');
});
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

function initialize() {
  git('init');
  write('.gitignore', 'src/ignored.ts\n');
  git('add', '.');
  git('commit', '-m', 'baseline');
}

const modified = (rawDiff: string): GitFileDiff => ({
  path: 'src/cache.ts', status: 'M', rawDiff, addedLines: ['export const TTL = 300;'],
  removedLines: ['export const TTL = 60;'],
});

describe('bounded review input', () => {
  it('shows a late change in both exports and model calls, marks omitted lines, and binds elided text', async () => {
    const target = 'export const TTL = 300;';
    const lines = Array.from({ length: 1300 }, (_, i) => '// line ' + i);
    write('src/cache.ts', lines.join('\n') + '\n' + target + '\n');
    const raw = 'diff --git a/src/cache.ts b/src/cache.ts\n@@ -1,1301 +1,1301 @@\n' +
      lines.map(l => ' ' + l).join('\n') + '\n-export const TTL = 60;\n+' + target;
    const options = { repoRoot, customDiffs: [modified(raw)] };
    const result = await runVerify({ ...options, context: true });
    const bundle = ContextBundleSchema.parse(result.contextBundle);
    expect(bundle.reviewPrompt).toContain(target);
    expect(bundle.diffSummary).toMatch(/truncated diff/);
    expect(bundle.diffSummary.length).toBeLessThan(2600);
    expect(bundle.truncations?.[0]?.omittedLines[0]?.[0]).toBe(1);
    expect(result.note).toMatch(/Partial review/);
    const provider = new MockReplayProvider();
    const checked = await runVerify({ ...options, provider });
    expect(checked.truncations?.map(t => t.kind)).toEqual(['diff', 'source']);
    expect(checked.note).toMatch(/truncated/);
    const prompt = provider.calls[0]!.userPrompt;
    expect(prompt.split('FILE src/cache.ts')[1]).toContain(target);
    expect(prompt.split('FILE src/cache.ts')[0]).toContain('+' + target);
    await expect(runVerify({ repoRoot, review: bundle.responseTemplate,
      customDiffs: [modified(raw.replace('line 8\n', 'line 9\n'))] })).rejects.toThrow(/Stale/);
  });

  it('matches a document referenced only by a keyword at the end of a long change', async () => {
    write('README.md', '# Quasar\n\nA quasar must rotate.');
    const addedLines = Array.from({ length: 100 }, (_, i) => 'export const filler' + i + ' = 1;');
    addedLines.push('export const quasar = 5;');
    const diff = { ...modified(addedLines.map(l => '+' + l).join('\n')), addedLines, removedLines: [] };
    const result = await runVerify({ repoRoot, customDiffs: [diff], context: true });
    expect(result.gate.matchedSections[0]?.matchReasons).toContain('diff-token:quasar');
    expect(result.contextBundle?.reviewPrompt).toContain('quasar = 5');
  });

  it('keeps the first, middle and last changed blocks in order, including Unicode', () => {
    const after = ' unchanged 🐳\n'.repeat(500);
    const raw = ['FIRST', 'MIDDLE', 'LAST'].map((v,i) =>
      '@@ -1,2 +' + (1 + 500 * i) + ',2 @@\n-old\n+' + v + '\n' + after).join('');
    const { text, truncations } = presentChanges([modified(raw)]);
    expect(text).toMatch(/FIRST[\s\S]*MIDDLE[\s\S]*LAST/);
    expect(text.length).toBeLessThan(2600);
    expect(text.isWellFormed()).toBe(true);
    expect(truncations[0]!.omittedLines.length).toBeGreaterThanOrEqual(3);
  });

  it('reports both ends of one very long changed line and leaves small diffs intact', () => {
    const raw = '+BEGIN' + '🐳'.repeat(5000) + 'END';
    const view = presentChanges([modified(raw)]);
    expect(view.text).toContain('BEGIN');
    expect(view.text).toContain('END');
    expect(view.text.isWellFormed()).toBe(true);
    expect(view.truncations[0]?.omittedLines).toEqual([[1, 1]]);
    const plain = presentChanges([modified('+small\n')]);
    expect(plain.text).toBe('### src/cache.ts (M)\n+small\n');
    expect(plain.truncations).toEqual([]);
  });
});

describe('untracked worktree changes', () => {
  it('defaults to counts only, then explicitly includes eligible text with no indexing side effects', async () => {
    initialize();
    write('src/cache.ts', 'export const TTL = 300;\n');
    write('src/ignored.ts', 'HIDDEN_CANARY');
    write('.env', 'HIDDEN_CANARY');
    write('src/binary.ts', '\0HIDDEN_CANARY');
    write('src/large.ts', 'HIDDEN_CANARY' + 'X'.repeat(512 * 1024));
    const provider = new MockReplayProvider();
    const blocked = await runVerify({ repoRoot, provider });
    expect(blocked.gate.blockedBy).toBe('gate_a_untracked_only');
    expect(blocked.untracked).toEqual({ total: 4, omitted: 4, included: 0 });
    expect(blocked.note).toContain('--include-untracked');
    expect(JSON.stringify(blocked)).not.toContain('binary.ts');
    expect(provider.calls).toHaveLength(0);
    const opts = { repoRoot, includeUntracked: true };
    const packet = await runVerify({ ...opts, context: true });
    expect(packet.untracked).toEqual({ total: 4, omitted: 3, included: 1 });
    expect(packet.contextBundle?.diffSummary).toContain('+export const TTL = 300;');
    expect(packet.contextBundle?.reviewPrompt).toContain('3 untracked');
    await runVerify({ ...opts, provider });
    expect(provider.calls[0]?.userPrompt).toContain('TTL = 300');
    expect(JSON.stringify([provider.calls,packet.contextBundle])).not.toContain('HIDDEN_CANARY');
    const review = packet.contextBundle!.responseTemplate;
    await expect(runVerify({ repoRoot, review })).rejects.toThrow(/Stale/);
    write('src/cache.ts', 'export const TTL = 500;');
    await expect(runVerify({ ...opts, review })).rejects.toThrow(/Stale/);
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
  }, 30000);

  it('keeps new guidance out of tracked-only verification until requested', async () => {
    initialize();
    write('.git/info/exclude', 'private.md\n');
    write('private.md', 'INV-78: LOCAL_PRIVATE_GUIDANCE');
    write('new.md', 'INV-77: OUT_OF_SCOPE_NEW_GUIDANCE');
    write('src/cache.ts', 'export const TTL = 300;');
    git('add', 'src/cache.ts');
    const normal = await runVerify({ repoRoot, context: true });
    expect(normal.note).toContain('1 untracked');
    expect(normal.contextBundle?.reviewPrompt).not.toContain('OUT_OF_SCOPE_NEW_GUIDANCE');
    const included = await runVerify({ repoRoot, context: true, includeUntracked: true });
    expect(included.contextBundle?.reviewPrompt).toContain('OUT_OF_SCOPE_NEW_GUIDANCE');
    expect(JSON.stringify([normal, included])).not.toContain('LOCAL_PRIVATE_GUIDANCE');
    expect((await runVerify({repoRoot, staged: true, context: true})).untracked).toBeUndefined();
  });

  it('rejects untracked opt-in outside working-tree comparisons', async () => {
    for (const scope of [{ staged: true }, { since: 'HEAD' }, { base: 'HEAD' }, { customDiffs: [] }]) {
      await expect(runVerify({ repoRoot, includeUntracked: true, ...scope })).rejects.toThrow(/working-tree/);
    }
    await expect(runVerify({ repoRoot, includeUntracked: true })).rejects.toThrow(/Git worktree/);
  });
});
