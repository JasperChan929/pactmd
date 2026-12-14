import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@pactmd/core';

const entry = path.resolve(import.meta.dirname, '../dist/index.js');
let root: string;
const write = (file: string, contents: string) => writeFileSync(path.join(root, file), contents);
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

function cli(args: string[], expected = 0) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: root },
  });
  expect(result.status, result.stderr || result.stdout).toBe(expected);
  return result;
}
const json = (args: string[], expected = 0) => JSON.parse(cli([...args, '--format', 'json'], expected).stdout);

beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), 'pactmd 试用-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('First use', () => {
  it('offers help and a read-only setup preview in a project without Git', () => {
    expect(cli([]).stdout).toContain('Quick start');
    expect(json(['init']).action).toBe('preview');
    const preview = json(['init', '--write', '--dry-run']);
    expect(preview.action).toBe('preview');
    const status = json(['doctor']);
    expect(status.ok).toBe(true);
    expect(status.checks).toContainEqual(expect.objectContaining({ name: 'documents', status: 'warning' }));
    expect(readdirSync(root)).toEqual([]);

    expect(json(['init', '--write'])).toMatchObject({ action: 'create', file: 'pactmd.config.yaml' });
    expect(read('pactmd.config.yaml')).toBe(preview.template);
    expect(loadConfig(root).packMaxTokens).toBe(1200);
    expect(readdirSync(root)).toEqual(['pactmd.config.yaml']);
  });

  it.each(['yaml', 'yml', 'json'])('does not overwrite or shadow existing %s configuration', (ext) => {
    const name = 'pactmd.config.' + ext;
    const contents = '{"packMaxTokens":220}';
    write(name, contents);
    expect(json(['init', '--write'])).toMatchObject({ action: 'keep', file: name });
    expect(read(name)).toBe(contents);
    expect(readdirSync(root)).toEqual([name]);
    expect(json(['pack', 'src/file.ts']).maxTokens).toBe(220);
  });

  it('respects --cwd even when run from an unrelated project', () => {
    const target = path.join(root, 'second repo');
    mkdirSync(target);
    write('AGENTS.md', '# Parent');
    write('second repo/README.md', '# Nested');
    json(['init', '--write', '--cwd', target]);
    expect(existsSync(path.join(root, 'pactmd.config.yaml'))).toBe(false);
    expect(readdirSync(target).sort()).toEqual(['README.md', 'pactmd.config.yaml']);
    expect(cli(['init', '--write', '--cwd', 'missing'], 1).stderr).toMatch(/existing project directory/);
    expect(cli(['doctor', '--cwd', 'AGENTS.md'], 1).stderr).toMatch(/existing project directory/);
    expect(read('AGENTS.md')).toBe('# Parent');
  });

  it('reports invalid files, but never prints raw configuration or secrets', () => {
    const secret = 'PRIVATE_TEST_VALUE';
    write('pactmd.config.yaml', 'packMaxTokens: ' + secret);
    write('pactmd.config.yml', 'packMaxTokens: 400');
    write('.pactmd-ignore.json', 'not JSON');
    const report = json(['doctor'], 1);
    expect(report.ok).toBe(false);
    expect(report.checks.filter((c: { status: string }) => c.status === 'error')
      .map((c: { name: string }) => c.name)).toEqual(['config', 'ignores']);
    expect(JSON.stringify(report)).toContain('packMaxTokens');
    expect(JSON.stringify(report)).toContain('precedence');
    expect(JSON.stringify(report)).not.toContain(secret);
    write('pactmd.config.yaml', 'llm: [' + secret);
    expect(cli(['doctor'], 1).stdout).not.toContain(secret);
    expect(cli(['scan'], 1).stderr).not.toContain(secret);
    expect(json(['init', '--write']).action).toBe('keep');
    expect(read('pactmd.config.yaml')).toBe('llm: [' + secret);
  });

  it('reports unknown keys and suggests the schema spelling without leaking values', () => {
    for (const [body, expected] of [
      ['packMaxToken: PRIVATE_VALUE', 'packMaxTokens'],
      ['lifecycleRules:\n  - patten: PRIVATE_VALUE\n    lifecycle: evergreen', 'lifecycleRules.0.pattern'],
      ['llm:\n  baseUrll: PRIVATE_VALUE', 'llm.baseUrl'],
      ['rules:\n  agentsMaxLine: PRIVATE_VALUE', 'rules.agentsMaxLines'],
      ['lifecycleRules:\n  - pattern: "*.md"\n    lifecycle: evergreen\n    authorityy: PRIVATE_VALUE', 'lifecycleRules.0.authority'],
    ] as const) {
      write('pactmd.config.yaml', body);
      const report = json(['doctor'], 1);
      expect(report.ok).toBe(false);
      expect(JSON.stringify(report)).toContain('Did you mean ' + expected);
      expect(JSON.stringify(report)).not.toContain('PRIVATE_VALUE');
    }
    write('pactmd.config.yaml', 'packMaxToken: 210');
    expect(cli(['pack', 'src'], 1).stderr).toContain('packMaxTokens');
  }, 30000);

  it('discloses a partial interface scan in text, Markdown and JSON', () => {
    write('SPEC.md', '# Tools\n\n| Tool | Inputs |\n| --- | --- |\n| `inspect_queue` | `id` |');
    write('big.ts', 'a'.repeat(512 * 1024 + 10));
    for (const format of ['text', 'md']) {
      const text = cli(['scan', '--format', format]).stdout;
      expect(text).toMatch(/Partial scan.*interface-drift/);
      expect(text).not.toContain('No findings detected');
    }
    expect(json(['scan']).coverageGaps[0].skippedFiles).toBe(1);
  });

  it('keeps local commands usable and reports untrusted model settings without echoing the values', () => {
    write('README.md', '# Rules\n\nAlways use queue storage.');
    write('pactmd.config.yaml', 'llm:\n  apiKeyEnv: NOT_AUTHORIZED_SENTINEL\n');
    const status = json(['doctor']);
    expect(status.ok).toBe(true);
    expect(status.checks).toContainEqual(expect.objectContaining({ name: 'model', status: 'warning' }));
    expect(JSON.stringify(status)).not.toContain('NOT_AUTHORIZED_SENTINEL');
    expect(json(['challenge', '--context']).mode).toBe('context');
    expect(cli(['challenge', '--llm'], 1).stderr).toMatch(/credential selection|Untrusted/);
  });

  it('does not print ignored document contents in the CLI, including removed Git lines', () => {
    const git = (...args: string[]) => execFileSync('git', [
      '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args,
    ], { cwd: root, stdio: 'pipe' });
    git('init');
    mkdirSync(path.join(root, 'src'));
    write('README.md', '# Cache\n\n`src/cache.ts` caches responses.\n\nOLD_CLI_PRIVATE <!-- pactmd-ignore: internal -->\n');
    write('src/cache.ts', 'export const TTL = 60;');
    write('src/.gitignore', 'internal.md\n');
    write('src/internal.md', '# Cache\n\nINV-88: OTHER_CLI_PRIVATE');
    git('add', '.');
    git('commit', '-m', 'fixture');
    write('README.md', '# Cache\n\n`src/cache.ts` caches responses.\n\nUpdated public policy.\n');
    write('src/cache.ts', 'export const TTL = 300;');
    const result = json(['verify', '--context']);
    expect(result.contextBundle.reviewPrompt).toContain('Partial review');
    expect(result.contextBundle.reviewPrompt).toContain('TTL = 300');
    expect(JSON.stringify(result)).not.toContain('CLI_PRIVATE');
    expect(cli(['verify', '--context', '--format', 'md']).stdout).not.toContain('CLI_PRIVATE');
    expect(cli(['challenge', '--context']).stdout).not.toContain('CLI_PRIVATE');
  });

  it('requires opt-in for both creating and advancing an index', () => {
    write('README.md', '# Home');
    json(['scan']);
    json(['verify']);
    json(['scan', '--dry-run', '--persist']);
    json(['verify', '--context', '--persist']);
    expect(readdirSync(root)).toEqual(['README.md']);
    json(['scan', '--persist']);
    const baseline = read('.pactmd/index.json');
    write('guide.md', '# Guide');
    expect(json(['scan']).radar.discoveries.map((item: { docPath: string }) => item.docPath)).toEqual(['guide.md']);
    json(['scan', '--no-persist']);
    json(['verify']);
    expect(read('.pactmd/index.json')).toBe(baseline);
    json(['scan', '--persist']);
    expect(json(['scan']).radar.discoveries).toHaveLength(0);
  }, 30000);

  it('finds built-in benchmarks independently of the caller and accepts an explicit override', () => {
    mkdirSync(path.join(root, 'fixtures'));
    write('fixtures/expected.json', 'broken manifest');
    expect(json(['bench', '--engine-only']).passed).toBe(true);
    expect(cli(['bench', '--fixtures', 'missing'], 1).stderr).toContain('Expected fixtures manifest not found');
  });
});
