import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ParseCache, loadWorkspaceSnapshot, runScan, runRepositoryBench, getRepositoryRevision,
} from '../src/index.js';

let root: string;
let repoRoot: string;
function write(file: string, content: string) {
  const full = path.join(repoRoot, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pactmd-ecosystem-'));
  repoRoot = path.join(root, 'project');
  mkdirSync(repoRoot);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const scan = () => runScan({ repoRoot, persistIndex: false });
const quotes = () => scan().findings.map((f) => f.docQuote);

describe('ecosystem controls', () => {
  it('distinguishes a license from a license mention and fenced examples', () => {
    write('guide.md', '# Guide\n\nLicensed under the MIT License.\n\nSee `src/missing.ts`.');
    write('options.md', '# Build\n\n```\nMIT License\n```\n\n[Guide](./guide.md)');
    write('terms.md', 'MIT License\n\nCopyright Example\n\n`src/retired.ts`');
    expect(quotes()).toEqual(['`src/missing.ts`']);
    expect(loadWorkspaceSnapshot(repoRoot, { persistIndex: false }).docMap.get('terms.md')?.lifecycle)
      .toBe('immutable');
  });

  it('separates version migration guides from clones and excludes only test input', () => {
    write('migrate-lib-v1-to-lib-v2.md', '# Upgrade from v1 to v2');
    write('important-v2.md', '# Copy');
    write('tests/fixtures/auth-copy.md', '# Saved output');
    write('tests/fixtures/README.md', 'See `src/broken.ts`.');
    write('tests/parser/data/input.md', '[Broken](bad.md)');
    write('testdata/input.md', '[Broken](bad.md)');
    write('testdata/active.md', '---\npactmd: evergreen\n---\nSee `src/check.ts`.');
    expect(quotes().sort()).toEqual(['# Copy', '`src/broken.ts`', '`src/check.ts`'].sort());
  });

  it('verifies explicit HTML ids, generated files and ordinary missing anchors independently', () => {
    write('.gitignore', '/docs/generated.md\n');
    write('docs/index.md', [
      '# Index', '## <a id="platform">Linux</a>', '<a name="manual"></a>',
      '[Platform](#platform) [Manual](#manual) [Missing](#gone)',
      '[Generated](./generated.md#foo) [Missing](./other.md)',
      '```html', '<a id="gone"></a>', '```',
    ].join('\n\n'));
    expect(quotes()).toEqual(['[Missing](#gone)', '[Missing](./other.md)']);
  });

  it('requires both translation fallback evidence and a real source target', () => {
    write('docs/en/docs/index.md', '# Intro');
    write('docs/es/docs/index.md', '[Page](page.md#hello) [Bad](missing.md) [Anchor](page.md#no)');
    write('docs/en/docs/page.md', '# Hello');
    expect(quotes()).toHaveLength(3);
    write('docs/missing-translation.md', '# Untranslated pages');
    expect(quotes()).toEqual(['[Bad](missing.md)', '[Anchor](page.md#no)']);
  });

  it('keeps real assertions next to templates, optional inputs and remote lists', () => {
    write('README.md', [
      '# Rules', 'If `cfg/local.json` exists, load it.',
      'Create a new file at `cfg/new.json` and see `src/real.ts`.',
      'Set `$RUNNER_TEMP/event.json` when testing.',
      'Read these remote files (not available locally).',
      '- `third/remote.md`', '- `third/other.md`', '',
      'Read `third/required.md` in this repository.',
      '## Other', 'Now read `third/remote.md` in this repository.',
    ].join('\n'));
    expect(quotes()).toEqual(['`src/real.ts`', '`third/required.md`', '`third/remote.md`']);
  });

  it('requires a shared explicit anchor and an unambiguous sample in the source language', () => {
    write('docs/missing-translation.md', '# Notice');
    write('docs/en/docs/demo.md', '# Demo { #demo }\n\nAn imaginary file at `app/demo.py`');
    write('docs/fr/docs/demo.md', '# Exemple { #demo }\n\n`app/demo.py`\n\n## More { #more }\n\n`app/demo.py`');
    const result = scan().findings;
    expect(result).toHaveLength(1);
    expect(result[0]?.lineRange).toEqual([7, 7]);
  });

  it('reuses unchanged parses but invalidates edits and recomputes lifecycle and file existence', () => {
    const parseCache = new ParseCache();
    const options = { repoRoot, persistIndex: false, parseCache };
    write('guide.md', '# API\n\n`src/old.ts`');
    expect(runScan(options).findings[0]?.docQuote).toBe('`src/old.ts`');
    write('guide.md', '# API\n\n`src/new.ts`');
    expect(runScan(options).findings[0]?.docQuote).toBe('`src/new.ts`');
    write('src/new.ts', 'export const a = 1;');
    expect(runScan(options).findings).toEqual([]);
    rmSync(path.join(repoRoot, 'src/new.ts'));
    write('pactmd.config.yaml', 'lifecycleRules:\n  - pattern: guide.md\n    lifecycle: immutable\n');
    expect(runScan(options).findings).toEqual([]);
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
  });

  it('scores clean pinned revisions, surfaces missed labels and leaves unlabelled checkouts unscored', () => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test',
      '-c', 'user.email=test@example.org', ...args], { cwd: repoRoot, stdio: 'pipe' });
    write('README.md', 'See `src/absent.ts`.');
    git('init');
    git('add', 'README.md');
    git('commit', '-m', 'test');
    const revision = getRepositoryRevision(repoRoot).revision!;
    const fixture = path.join(root, 'ecosystem.json');
    writeFileSync(fixture, JSON.stringify({ [revision]: [
      { id: 'missing', docPath: 'README.md', ruleId: 'l1/missing-path', expected: 'report' },
      { id: 'intentional-failure', docPath: 'README.md', ruleId: 'l1/broken-link', expected: 'report' },
    ] }));
    const options = { roots: [repoRoot], fixturesDir: root, repeat: 2 };
    const result = runRepositoryBench(options);
    expect(result.passed).toBe(false);
    expect(result.repositories[0]?.stable).toBe(true);
    expect(result.repositories[0]?.cases.map((c) => c.passed)).toEqual([true, false]);
    expect(result.repositories[0]?.times).toHaveLength(2);
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
    write('README.md', 'Dirty.');
    expect(runRepositoryBench(options).repositories[0]?.cases).toEqual([]);
    expect(readFileSync(path.join(repoRoot, 'README.md'), 'utf8')).toBe('Dirty.');
  });
});
