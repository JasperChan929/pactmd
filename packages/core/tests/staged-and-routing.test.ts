import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadWorkspaceSnapshot, MockReplayProvider, runScan, runVerify,
  saveIgnoreFile, verifySemanticFindings, type RawSemanticFinding,
} from '../src/index.js';

let repoRoot: string;
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.email=tests@example.org', '-c', 'user.name=pactmd-test', ...args,
], { cwd: repoRoot, stdio: 'pipe' });
function write(name: string, content: string) {
  const file = path.join(repoRoot, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-regression-'));
});
afterEach(() => rmSync(repoRoot, { force: true, recursive: true }));

describe('Git index snapshots', () => {
  it('uses staged blobs, configuration and paths before the first commit', () => {
    git('init');
    write('docs/示例.md', '# Example\n\n`src/missing.ts` and `src/ok.ts` and `fixtures/`');
    write('fixtures/ref.md', '# Excluded\n`src/not-found.ts`');
    write('pactmd.config.yaml', 'exclude: ["fixtures/**"]');
    write('src/ok.ts', 'export const ok = true;');
    git('add', '.');
    write('docs/示例.md', '# Worktree only');
    write('pactmd.config.yaml', 'exclude: ["docs/**"]');
    write('src/missing.ts', '');
    rmSync(path.join(repoRoot, 'src/ok.ts'));
    const result = runScan({ repoRoot, staged: true });
    expect(result.findings.map((f) => f.docQuote)).toEqual(['`src/missing.ts`']);
    expect(result.radar.discoveries.map((d) => d.docPath)).toEqual(['docs/示例.md']);
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
  });

  it('reports newly broken incoming links without surfacing unrelated historical issues', () => {
    git('init');
    write('README.md', '# Test\n\n[link](docs/ref.md#intro)\n\n`src/already-gone.ts`');
    write('docs/ref.md', '# Intro');
    git('add', '.');
    git('commit', '-m', 'initial');
    expect(runScan({ repoRoot, staged: true }).scannedDocs).toBe(0);
    write('src/code.ts', 'export const constant = 1');
    git('add', 'src/code.ts');
    expect(runScan({ repoRoot, staged: true }).findings).toEqual([]);
    git('rm', 'docs/ref.md');
    write('docs/ref.md', '# Intro');
    const result = runScan({ repoRoot, staged: true });
    expect(result.findings.map((f) => f.category)).toEqual(['broken_link']);
  });

  it('keeps encoded URLs, labels, relative paths and fragments when Git moves a file', () => {
    git('init');
    write('docs/guide.md', '# Guide\n\n[./old.md](./old.md#intro) and `./old.md`');
    write('docs/old.md', '# Intro');
    git('add', '.');
    git('commit', '-m', 'init');
    git('mv', 'docs/old.md', 'docs/新 file.md');
    const staged = runScan({ repoRoot, staged: true });
    expect(staged.findings[0]?.suggestedAction.replacementText).toBe('[./old.md](./%E6%96%B0%20file.md#intro)');
    git('commit', '-m', 'move');
    const { findings } = runScan({ repoRoot, persistIndex: false });
    expect(findings.map((f) => f.suggestedAction.replacementText)).toEqual([
      '[./old.md](./%E6%96%B0%20file.md#intro)', '`./新 file.md`',
    ]);
  });
});

describe('Public repository regressions', () => {
  it('requires local evidence for site anchors and tutorial-relative files', () => {
    write('docs/.vitepress/config.ts', 'export default {}');
    write('docs/guide.md', [
      '# server.host', '[ok](#server-host) [bad](#server-other)',
      '{* ../../samples/api/app/main.py title["app/main.py"] *}',
      'See `app/main.py` and `app/missing.py`.',
      '## Scenario: Initial setup', '**WHEN** setup runs', '**THEN** create `cfg/default.yaml`.',
      '## Existing configuration', 'Options live at `cfg/current.yaml`.',
    ].join('\n\n'));
    write('samples/api/app/main.py', 'print(1)');
    const { findings } = runScan({ repoRoot, persistIndex: false });
    expect(findings.map((f) => f.docQuote)).toEqual([
      '[bad](#server-other)', '`app/missing.py`', '`cfg/current.yaml`',
    ]);
  });

  it('handles prototype names, generated routes, translated headings and archived checklists', () => {
    write('docs/guide.md', '# constructor\n\n[site](/guide/intro) [other](./page#intro)\n\n{* ../../examples_src/demo.py hl[1] *}');
    write('docs/page.md', '# 介绍 { #intro }');
    write('docs/archive/tasks.md', '# Old\n' + '- [x] done\n'.repeat(50));
    const s = loadWorkspaceSnapshot(repoRoot, { persistIndex: false });
    expect(s.index.tokenToSections['constructor']).toHaveLength(1);
    expect(s.docMap.get('docs/archive/tasks.md')?.lifecycle).toBe('immutable');
    expect(runScan({ repoRoot, persistIndex: false }).findings).toEqual([]);
  });

  it('retains radar work across a scan and compares a new spec with its module peer', async () => {
    write('old.md', '---\nscope: [src/api/**]\n---\n# Old\nMust use v1.');
    runScan({ repoRoot, persistIndex: true });
    write('new.md', '---\nscope: [src/api/**]\n---\n# New\nMust use v2.');
    runScan({ repoRoot, persistIndex: true });
    const provider = new MockReplayProvider();
    const result = await runVerify({ repoRoot, customDiffs: [], provider, persistIndex: true });
    expect(result.gate.passed).toBe(true);
    const compare = provider.calls.find((c) => c.judgeId === 'doc-contradiction');
    expect(compare?.userPrompt).toContain('Must use v1');
    expect(compare?.userPrompt).toContain('Must use v2');
    expect((await runVerify({ repoRoot, customDiffs: [], provider })).gate.passed).toBe(false);
  });
});

const candidate: RawSemanticFinding = {
  category: 'behavior_conflict', severity: 'P1', confidence: 0.9,
  docPath: 'README.md', headingPath: ['TTL'], docQuote: 'Timeout is  60.',
  codeEvidence: '`src/ttl.ts` uses 300.', evidencePaths: ['src/ttl.ts'], reason: 'Mismatch',
  suggestedAction: { type: 'replace', summary: 'Update', replacementText: 'Timeout is 300.' },
};

describe('Semantic evidence and cache', () => {
  beforeEach(() => {
    write('README.md', '# TTL\n\n`src/ttl.ts` Timeout is  60.\nIgnored. <!-- pactmd-ignore: old -->');
    write('src/ttl.ts', 'export const TTL = 300');
  });

  it('rejects mismatched headings, whitespace, ignored lines and omitted evidence', () => {
    const { docs, fileTree } = loadWorkspaceSnapshot(repoRoot, { persistIndex: false });
    const result = verifySemanticFindings({
      judgeId: 'behavior-drift', docs, fileTree, diffPaths: new Set(), ignoreEntries: [],
      confidenceThreshold: 0.7, rawFindings: [
        { ...candidate, headingPath: ['Wrong'] },
        { ...candidate, docQuote: 'Timeout is 60.', suggestedAction: { type: 'manual_review', summary: 'Review' } },
        { ...candidate, docQuote: 'Ignored.' },
        { ...candidate, codeEvidence: '`src/ghost.ts` says so.' },
        { ...candidate, evidencePaths: [], codeEvidence: '' },
        candidate,
        { ...candidate, category: 'spec_violation', verdict: 'doc_drift' },
      ],
    });
    expect(result.rejected.map((r) => r.reason)).toEqual([
      'quote_not_found', 'quote_not_found', 'quote_not_found',
      'hallucinated_evidence_path', 'hallucinated_evidence_path',
    ]);
    expect(result.verified.map((f) => f.verdict)).toEqual(['needs_decision', 'code_drift']);
    expect(result.verified.every((f) => f.suggestedAction.type === 'manual_review')).toBe(true);
  });

  it('revalidates cached candidates after an ignore, expiry and threshold change without LLM calls', async () => {
    const provider = new MockReplayProvider({ handler: () => [candidate] });
    const verify = () => runVerify({ repoRoot, provider, persistIndex: true, customDiffs: [{
      path: 'src/ttl.ts', status: 'M', addedLines: ['export const TTL = 300'],
      removedLines: ['export const TTL = 60'], rawDiff: 'ttl change',
    }] });
    const first = await verify();
    const { ruleId, fingerprint, docPath } = first.findings[0]!;
    const entry = { ruleId, fingerprint, docPath, reason: 'test', createdAt: '2020-01-01' };
    saveIgnoreFile(repoRoot, [entry]);
    expect((await verify()).findings).toEqual([]);
    saveIgnoreFile(repoRoot, [{ ...entry, expiresAt: '2021-01-01' }]);
    expect((await verify()).findings).toHaveLength(1);
    write('pactmd.config.yaml', 'confidenceThreshold: 0.95');
    expect((await verify()).rejections[0]?.reason).toBe('low_confidence');
    expect(provider.calls).toHaveLength(1);
  });

  it('does not cache a malformed response as a valid abstention', async () => {
    const responses = ['not JSON', '{}', '{"findings":[]}'];
    const provider = {
      name: 'unstable',
      complete: async () => ({ rawText: responses.shift()! }),
    };
    const verify = () => runVerify({ repoRoot, provider, persistIndex: true, customDiffs: [{
      path: 'src/ttl.ts', status: 'M', addedLines: ['export const TTL = 300'],
      removedLines: ['export const TTL = 60'], rawDiff: 'ttl change',
    }] });
    await expect(verify()).rejects.toThrow(/malformed JSON/);
    await expect(verify()).rejects.toThrow(/invalid findings/);
    expect((await verify()).gate.passed).toBe(true);
    expect((await verify()).gate.blockedBy).toBe('gate_c_cache_hit');
    expect(responses).toHaveLength(0);
  });

  it('rejects cross-judge categories and unrelated evidence even for an existing path', async () => {
    write('src/unrelated.ts', 'export const unrelated = true');
    const provider = new MockReplayProvider({ handler: () => [
      { ...candidate, category: 'ambiguous_spec' },
      { ...candidate, evidencePaths: ['src/unrelated.ts'] },
      candidate,
    ] });
    const result = await runVerify({ repoRoot, provider, persistIndex: false, customDiffs: [{
      path: 'src/ttl.ts', status: 'A', addedLines: ['export const TTL = 300'],
      removedLines: [], rawDiff: '+++ b/src/ttl.ts\n+export const TTL = 300',
    }] });
    expect(result.rejections.map((r) => r.reason)).toEqual([
      'wrong_judge_category', 'hallucinated_evidence_path',
    ]);
    expect(result.findings).toHaveLength(1);
    const prompt = provider.calls[0]!.userPrompt;
    expect(prompt).not.toContain('Ignored.');
    expect(prompt.match(/export const TTL = 300/g)).toHaveLength(1);
  });
});
