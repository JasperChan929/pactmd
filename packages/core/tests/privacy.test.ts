import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createGitignoreMatcher, loadWorkspaceSnapshot, MockReplayProvider, ParseCache, renderPack,
  runChallenge, runPack, runScan, runVerify, type VerifyOptions,
} from '../src/index.js';

let repoRoot: string;
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.name=tests', '-c', 'user.email=tests@example.org', '-c', 'core.autocrlf=false',
  '-c', 'core.quotePath=false', ...args,
], { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' });
function write(file: string, content: string) {
  mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
  writeFileSync(path.join(repoRoot, file), content);
}
function commit() {
  git('add', '.');
  git('commit', '-m', 'fixture');
}
const doc = '# Cache\n\n`src/cache.ts` uses a TTL of 60.\n';
const code = (n: number) => 'export const TTL = ' + n + ';\n';
beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-filter-'));
  git('init');
  write('README.md', doc);
  write('src/cache.ts', code(60));
});
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

async function review(options: Partial<VerifyOptions> = {}) {
  const provider = new MockReplayProvider();
  const v = await runVerify({ repoRoot, ...options, context: true });
  const live = await runVerify({ repoRoot, ...options, provider });
  expect(v.gate.passed).toBe(true);
  expect(provider.calls.length).toBeGreaterThan(0);
  const material = JSON.stringify([v.contextBundle, v.gate.significance, provider.calls, live.findings]);
  expect(material).not.toContain('HIDDEN_CANARY');
  return { v, material };
}

describe('per-directory ignore policy', () => {
  it('agrees with Git on anchored rules, negation, escaped names and parent pruning', () => {
    write('.gitignore', '*.tmp\nbuild/\n');
    write('lib/.gitignore', [
      '!keep.tmp', '/root.md', 'private/', '!private/', 'private/*', '!private/public.md',
      'folder/*.md', 'logs/', '\\#cache.md', '\\!hidden.md', 'cache[12].md',
    ].join('\n'));
    write('lib/sub/.gitignore', 'keep.tmp\n!rescue.tmp\n');
    write('build/.gitignore', '!notice.md\n');
    write('lib/[ver]/.gitignore', '/internal.md\n');
    const files = [
      'keep.tmp', 'lib/keep.tmp', 'lib/sub/keep.tmp', 'lib/sub/rescue.tmp', 'lib/root.md',
      'lib/sub/root.md', 'lib/private/secret.md', 'lib/private/public.md', 'lib/folder/a.md',
      'lib/sub/folder/a.md', 'lib/sub/logs/a.md', 'logs/a.md', 'lib/!hidden.md', 'lib/#cache.md',
      'lib/cache1.md', 'lib/cache3.md', 'build/notice.md', 'lib/[ver]/internal.md', 'lib/v/internal.md',
    ];
    for (const f of files) write(f, 'Content');
    const expected = new Set(git('check-ignore', '--no-index', '--', ...files).trim().split('\n'));
    const ignored = createGitignoreMatcher(repoRoot);
    for (const file of files) expect(ignored(file), file).toBe(expected.has(file));
  });

  it('removes ignored sources from discovery, scan, pack, challenge and code review even when tracked', async () => {
    write('src/.gitignore', 'notes.md\nhidden.ts\n');
    write('src/notes.md', '# Cache\n\nINV-66: HIDDEN_CANARY `src/does-not-exist.ts`');
    write('src/hidden.ts', 'export const HIDDEN_CANARY = 1;');
    git('add', '-f', 'src/hidden.ts', 'src/notes.md');
    commit();
    write('src/hidden.ts', 'export const HIDDEN_CANARY = 2;');
    write('src/cache.ts', code(200));
    const snapshot = loadWorkspaceSnapshot(repoRoot);
    expect(snapshot.fileTree.hasFile('src/hidden.ts')).toBe(false);
    expect(snapshot.index.managedDocs).toEqual(['README.md']);
    expect(runScan({ repoRoot }).scannedDocs).toBe(1);
    const packet = runPack({ repoRoot, paths: ['src/cache.ts', 'src/hidden.ts'] });
    expect(packet.targetCount).toBe(1);
    const provider = new MockReplayProvider();
    const challenge = await runChallenge({ repoRoot, context: true });
    await runChallenge({ repoRoot, provider });
    expect(JSON.stringify([challenge, provider.calls, renderPack(packet)])).not.toContain('HIDDEN_CANARY');
    const { v } = await review();
    expect(v.contextBundle?.changedFiles).toEqual(['src/cache.ts']);
    expect(v.note).toMatch(/withheld/);
  });

  it('refreshes ignore rules on every snapshot even with a reused Markdown cache', async () => {
    const parseCache = new ParseCache();
    write('src/cache.md', 'HIDDEN_CANARY');
    const challenge = () => runChallenge({ repoRoot, context: true, parseCache });
    expect((await challenge()).contextBundle?.reviewPrompt).toContain('HIDDEN_CANARY');
    write('src/.gitignore', '*.md\n');
    expect((await challenge()).contextBundle?.reviewPrompt).not.toContain('HIDDEN_CANARY');
    write('src/.gitignore', '*.md\n!cache.md\n');
    expect((await challenge()).contextBundle?.reviewPrompt).toContain('HIDDEN_CANARY');
  });

  it('uses the staged ignore files without consulting the checkout, even before HEAD', async () => {
    write('src/.gitignore', 'secret.md\nsecret.ts');
    write('src/secret.md', '# Cache\nHIDDEN_CANARY `src/lost.ts`');
    write('src/secret.ts', 'export const HIDDEN_CANARY = 8080;');
    git('add', '-f', '.');
    write('src/.gitignore', '');
    expect(runScan({ repoRoot, staged: true }).scannedDocs).toBe(1);
    expect(runScan({ repoRoot }).scannedDocs).toBe(2);
    await review({ staged: true });
  });
});

describe('privacy on both sides of review diffs', () => {
  it.each(['working', 'staged', 'base', 'since'] as const)('withholds removed paragraphs in %s comparisons', async (mode) => {
    write('README.md', doc + '\nHIDDEN_CANARY <!-- pactmd-ignore: internal -->\n');
    commit();
    write('README.md', doc + '\nPublic details about queue limits.\n');
    write('src/cache.ts', code(300));
    if (mode === 'base' || mode === 'since') commit();
    if (mode === 'staged') git('add', '.');
    if (mode !== 'working') {
      write('src/cache.ts', 'export const HIDDEN_CANARY = 456;\n');
      write('README.md', doc + '\nHIDDEN_CANARY\n');
    }
    const { v, material } = await review(mode === 'working' ? {} :
      mode === 'staged' ? { staged: true } : { [mode]: 'HEAD~1' });
    expect(material).toContain('Public details');
    expect(material).toContain('TTL = 300');
    expect(v.note).toMatch(/withheld/);
    expect(v.contextBundle?.reviewPrompt).toMatch(/Partial review/);
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
  });

  it.each(['delete', 'rename', 'remove-marker', 'outside-hunk'] as const)('withholds prior hidden text on %s', async (mode) => {
    const prefix = '# Cache\n\n<!-- pactmd-ignore: internal -->\n' + 'Old text.\n'.repeat(18);
    write('notes.md', prefix + 'HIDDEN_CANARY\n');
    commit();
    if (mode === 'delete') rmSync(path.join(repoRoot, 'notes.md'));
    if (mode === 'rename') {
      renameSync(path.join(repoRoot, 'notes.md'), path.join(repoRoot, 'moved.ts'));
      git('add', '-A');
    }
    if (mode === 'remove-marker') write('notes.md', '# Cache\n\nHIDDEN_CANARY\n');
    if (mode === 'outside-hunk') write('notes.md', prefix + 'New text.\n');
    write('src/cache.ts', code(220));
    expect((await review()).v.note).toMatch(/withheld/);
  });

  it('keeps previously ignored tracked files hidden during an unignore, including an unchanged global rule', async () => {
    write('src/.gitignore', 'private.*\n');
    write('src/private.md', '# Cache\n\nINV-17: HIDDEN_CANARY');
    write('src/private.ts', 'export const HIDDEN_CANARY = 10;');
    git('add', '-f', 'src/private.md', 'src/private.ts');
    commit();
    write('src/.gitignore', '');
    write('src/private.ts', 'export const HIDDEN_CANARY = 20;');
    write('src/cache.ts', code(201));
    await review();
  });

  it('respects a directory-only configuration exclusion even when Git lists individual files', async () => {
    write('pactmd.config.yaml', 'exclude: ["private"]');
    commit();
    write('private/sub/page.md', '# Cache\n\nHIDDEN_CANARY');
    write('private/sub/cache.ts', 'export const HIDDEN_CANARY = 300;');
    write('src/cache.ts', code(100));
    git('add', '.');
    expect(runPack({ repoRoot, paths: ['private/sub/cache.ts'] }).targetCount).toBe(0);
    await review({ staged: true });
    await review();
  });

  it('does not treat an unchanged archived page as a coverage gap', async () => {
    write('docs/archive/a.md', '# History\nOld release.');
    commit();
    write('src/cache.ts', code(100));
    expect((await review()).v.note).toBeUndefined();
  });

  it('retains normal public doc edits and their diff when both versions are visible', async () => {
    commit();
    write('README.md', doc.replace('60','120'));
    const { v } = await review();
    expect(v.contextBundle?.diffSummary).toContain('uses a TTL of 120.');
    expect(v.note).toBeUndefined();
  });

  it('never sends a synthetic document deletion without old-side visibility', async () => {
    const { v } = await review({ customDiffs: [
      { status: 'D', path: 'old.md', rawDiff: '-HIDDEN_CANARY', removedLines: ['HIDDEN_CANARY'], addedLines: [] },
      { status: 'M', path: 'src/cache.ts', rawDiff: '+export const TTL = 302;', removedLines: [], addedLines: ['export const TTL = 302;'] },
    ] });
    expect(v.note).toMatch(/withheld/);
  });
});
