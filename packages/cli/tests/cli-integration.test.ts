import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { estimateTokens, PackResultSchema, runBench } from '@pactmd/core';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const CLI_ENTRY = path.join(REPO_ROOT, 'packages/cli/dist/index.js');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');

function runCli(args: string[]): string {
  return execFileSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('CLI integration & hybrid benchmark acceptance', () => {
  it('runs a local multi-repository benchmark without models or claiming unlabelled results', () => {
    const data = JSON.parse(runCli([
      'bench', '--repos', REPO_ROOT, path.join(FIXTURES_DIR, 'sample-repo'), '--repeat', '2', '--format', 'json',
    ]));
    expect(data.passed).toBe(true);
    expect(data.repositories).toHaveLength(2);
    expect(data.repositories[1]).toMatchObject({ stable: true, findings: 5, cases: [] });
    expect(data.repositories[1].times).toHaveLength(2);
  });

  it('packs multiple targets into standalone JSON and Markdown using the requested budget', () => {
    const args = ['pack', 'src/cache.ts', 'src/auth.ts', '--cwd', path.join(FIXTURES_DIR, 'sample-repo')];
    const output = runCli([...args, '--format', 'json', '--max-tokens', '430']);
    const pack = PackResultSchema.parse(JSON.parse(output));
    expect(pack.targetCount).toBe(2);
    expect(pack.invariants).toHaveLength(2);
    expect(pack.estimatedTokens).toBe(estimateTokens(output));
    expect(pack.estimatedTokens).toBeLessThanOrEqual(430);
    const md = runCli([...args, '--format', 'md']);
    expect(md).toContain('## Global invariants');
    expect(md).toContain('notes/cache-guide.md');
    expect(md).not.toContain('src/db/sqlite_legacy.py');
  });

  it('exposes the optional routing decision and preserves the selected output format', () => {
    const args = ['pack', 'src/cache.ts', '--cwd', path.join(FIXTURES_DIR, 'sample-repo'), '--auto'];
    const json = runCli([...args, '--format', 'json']);
    const result = PackResultSchema.parse(JSON.parse(json));
    expect(result.decision?.mode).toBe('full');
    expect(result.estimatedTokens).toBe(estimateTokens(json));
    expect(runCli([...args, '--format', 'md'])).toContain('Auto full');
  });

  it('passes the exact public command name to the code evidence search', () => {
    const out = JSON.parse(runCli(['pack', 'packages/cli/src/commands/pack.ts', '--symbol', 'pack', '--format', 'json']));
    expect(out.evidence).toMatchObject({ symbol: 'pack', kind: 'command' });
    expect(out.evidence.refs[0].detail).toContain('--symbol');
    expect(out.estimatedTokens).toBeLessThanOrEqual(1200);
  });

  it('passes hybrid benchmark with 100% deterministic recall, 0% FPR, and >=70% token reduction', async () => {
    const bench = await runBench({ fixturesDir: FIXTURES_DIR });

    expect(bench.passed).toBe(true);
    expect(bench.deterministic.recall).toBe(1);
    expect(bench.deterministic.fpr).toBe(0);
    expect(bench.unexpectedDeterministicFindings).toBe(0);
    expect(bench.semantic.recall).toBe(1);
    expect(bench.semantic.precision).toBe(1);
    expect(bench.semantic.fpr).toBe(0);
    expect(bench.tokenComparison.tokenReductionRatio).toBeGreaterThanOrEqual(0.7);
  });

  it('CLI scan on pactmd own repository passes with 0 findings in json and md formats', () => {
    const jsonOut = runCli(['scan', '--format', 'json', '--no-persist']);
    const parsed = JSON.parse(jsonOut) as {
      scannedDocs: number;
      findings: unknown[];
    };
    expect(parsed.scannedDocs).toBeGreaterThanOrEqual(3);
    expect(parsed.findings).toEqual([]);

    const mdOut = runCli(['scan', '--format', 'md', '--no-persist']);
    expect(mdOut).toContain('# pactmd scan report');
    expect(mdOut).toContain('No findings detected');
  });

  it('CLI bench outputs valid JSON and Markdown reports', () => {
    const jsonOut = runCli(['bench', '--format', 'json']);
    const parsed = JSON.parse(jsonOut) as { passed: boolean };
    expect(parsed.passed).toBe(true);

    const mdOut = runCli(['bench', '--format', 'md']);
    expect(mdOut).toContain('# pactmd benchmark report');
    expect(mdOut).toContain('PASS');
  });

  it('round-trips a review using stdin and rejects conflicting model flags', () => {
    const args = ['challenge', '--cwd', path.join(FIXTURES_DIR, 'sample-repo'), '--format', 'json'];
    const { contextBundle } = JSON.parse(runCli([...args, '--context']));
    const result = execFileSync(process.execPath, [CLI_ENTRY, ...args, '--review', '-'], {
      cwd: REPO_ROOT, encoding: 'utf8', input: JSON.stringify(contextBundle.responseTemplate),
    });
    expect(JSON.parse(result)).toMatchObject({ mode: 'review', findings: [], rejections: [] });
    expect(() => runCli([...args, '--review', '-', '--llm'])).toThrow(/only one/);
    expect(() => runCli([...args, '--context', '--llm'])).toThrow(/only one/);
  });

  it('keeps the engine benchmark independent and gates the full model comparison', () => {
    const data = JSON.parse(runCli(['bench', '--engine-only', '--format', 'json']));
    expect(data).toMatchObject({ passed: true, semanticMode: 'none' });
    expect(data.routing).toHaveLength(5);
    expect(data.semantic).toBeUndefined();
    expect(() => runCli(['bench', '--compare'])).toThrow(/require --llm/);
    expect(() => runCli(['bench', '--engine-only', '--llm'])).toThrow(/cannot be combined/);
  });

  it('CLI challenge --context and verify --format json execute cleanly', () => {
    const challengeMd = runCli(['challenge', '--context', '--format', 'md']);
    expect(challengeMd).toContain('Zero-Key Review Bundle');
    expect(challengeMd).toContain('INV-01');

    const verifyJson = runCli(['verify', '--format', 'json', '--no-persist']);
    const parsed = JSON.parse(verifyJson) as { mode: string; gate: { passed: boolean } };
    expect(parsed.mode).toBe('gate-only');
  });
});
