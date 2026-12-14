import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadWorkspaceSnapshot, runScan } from '../src/index.js';
import { applyEdits } from '../src/adjust/write.js';

let repoRoot: string;
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.email=tests@example.org', '-c', 'user.name=pactmd-test',
  '-c', 'core.autocrlf=false', ...args,
], { cwd: repoRoot, stdio: 'pipe' });
const write = (file: string, text: string) => writeFileSync(path.join(repoRoot, file), text);
const read = (file: string) => readFileSync(path.join(repoRoot, file), 'utf8');
const original = '\uFEFF# Guide\r\n\r\nUse `src/old.ts` and [intro](./docs/old.md#intro).\nKeep this line.\r\n';

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-adjust-'));
  git('init');
  mkdirSync(path.join(repoRoot, 'src'));
  mkdirSync(path.join(repoRoot, 'docs'));
  write('src/old.ts', 'export const value = 1;\n');
  write('docs/old.md', '# Intro\n');
  write('README.md', original);
  git('add', '.');
  git('commit', '-m', 'initial');
  git('mv', 'src/old.ts', 'src/new.ts');
  git('mv', 'docs/old.md', 'docs/new.md');
});
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

describe('safe rename adjustment', () => {
  it('previews the Git index, refuses staged writes and lets dry-run override fix', () => {
    const result = runScan({ repoRoot, staged: true, dryRun: true, fix: true });
    expect(result.adjustments?.mode).toBe('preview');
    expect(result.adjustments?.edits).toHaveLength(2);
    expect(runScan({ repoRoot, dryRun: true }).adjustments?.edits).toEqual(result.adjustments?.edits);
    expect(() => runScan({ repoRoot, staged: true, fix: true })).toThrow(/Git index/);
    expect(read('README.md')).toBe(original);
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
  });

  it('withholds a link edit when the destination no longer has its heading', () => {
    git('commit', '-m', 'move');
    write('docs/new.md', '# Changed');
    const result = runScan({ repoRoot, fix: true });
    expect(result.findings.map((f) => f.category)).toEqual(['broken_link']);
    expect(read('README.md')).toBe(original.replace('src/old.ts', 'src/new.ts'));
  });

  it('follows committed and staged renames as a single chain', () => {
    git('commit', '-m', 'move');
    git('mv', 'src/new.ts', 'src/final.ts');
    const result = runScan({ repoRoot, dryRun: true });
    expect(result.adjustments?.edits.map((e) => e.after)).toContain('`src/final.ts`');
  });

  it('previews and applies both edits on one line, preserves original bytes and rescans', () => {
    git('commit', '-m', 'move');
    expect(runScan({ repoRoot, persistIndex: false }).adjustments).toBeUndefined();
    const preview = runScan({ repoRoot, dryRun: true });
    expect(preview.adjustments?.edits).toHaveLength(2);
    expect(read('README.md')).toBe(original);
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
    const result = runScan({ repoRoot, fix: true });
    expect(result.adjustments).toEqual({ ...preview.adjustments, mode: 'applied' });
    expect(result.findings).toEqual([]);
    expect(read('README.md')).toBe(original.replaceAll('old.', 'new.'));
    expect(runScan({ repoRoot, fix: true }).adjustments?.edits).toEqual([]);
    expect(git('diff', '--cached', '--name-only').length).toBe(0);
  });

  it('never applies ambiguous edits, manual actions or draft moves', () => {
    git('commit', '-m', 'move');
    const repeated = '# Repeat\n\n`src/old.ts` twice `src/old.ts` and `src/unknown.ts`.\n';
    write('README.md', repeated);
    write('README-draft.md', '# Draft');
    const result = runScan({ repoRoot, fix: true });
    expect(result.adjustments?.skipped).toHaveLength(1);
    expect(result.adjustments?.edits).toHaveLength(0);
    expect(read('README.md')).toBe(repeated);
    expect(read('README-draft.md')).toBe('# Draft');
    expect(result.findings.some((f) => f.severity === 'P0')).toBe(true);
  });

  it('preflights all files and reverts earlier edits after a validation failure', () => {
    git('commit', '-m', 'move');
    write('second.md', '# Other\n\n`src/old.ts`');
    const snapshot = loadWorkspaceSnapshot(repoRoot, { persistIndex: false });
    const edits = runScan({ repoRoot, dryRun: true }).adjustments!.edits;
    expect(edits).toHaveLength(3);
    const contents = read('second.md');
    write('second.md', contents + '\nLater changes');
    expect(() => applyEdits(repoRoot, snapshot.docMap, edits, () => {})).toThrow(/changed/);
    expect(read('README.md')).toBe(original);
    expect(read('second.md')).toContain('Later changes');
    write('second.md', contents);
    expect(() => applyEdits(repoRoot, snapshot.docMap, edits, () => {
      expect(read('README.md')).toContain('src/new.ts');
      throw new Error('failed validation');
    })).toThrow(/failed validation/);
    expect(read('README.md')).toBe(original);
    expect(read('second.md')).toBe(contents);
    expect(readdirSync(repoRoot).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
