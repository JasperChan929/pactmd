import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const entry = path.resolve(import.meta.dirname, '../dist/index.js');
let cwd: string;
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.email=tests@example.org', '-c', 'user.name=pactmd-test', ...args,
], { cwd, stdio: 'pipe' });
const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], {
  cwd, encoding: 'utf8', input: 'yes\n',
});
const write = (file: string, value: string) => writeFileSync(path.join(cwd, file), value);

beforeEach(() => {
  cwd = mkdtempSync(path.join(os.tmpdir(), 'pactmd-command-'));
  git('init');
  mkdirSync(path.join(cwd, 'src'));
  write('src/before.ts', 'export const a = 1;');
  write('README.md', '# Guide\n\nSee `src/before.ts`.');
  git('add', '.');
  git('commit', '-m', 'initial');
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

it('previews a rename, prevents piped confirmation and returns the post-fix exit code', () => {
  git('mv', 'src/before.ts', 'src/after.ts');
  const preview = run('scan', '--dry-run', '--format', 'json');
  expect(preview.status).toBe(1);
  expect(JSON.parse(preview.stdout).adjustments.edits).toHaveLength(1);
  write('report.json', preview.stdout);
  const triage = run('triage', '--from', 'report.json');
  expect(triage.status).toBe(0);
  expect(triage.stdout).toContain('1 verified');
  expect(readFileSync(path.join(cwd, 'README.md'), 'utf8')).toContain('src/before.ts');
  expect(run('scan', '--fix', '--staged').status).toBe(1);
  const applied = run('scan', '--fix', '--format', 'md');
  expect(applied.status).toBe(0);
  expect(applied.stdout).toContain('Applied');
  expect(readFileSync(path.join(cwd, 'README.md'), 'utf8')).toContain('src/after.ts');
  expect(existsSync(path.join(cwd, '.pactmd'))).toBe(false);
});

it('keeps the hook opt-in, quiet on clean commits and sensitive only to staged content', () => {
  expect(run('pre-commit').stdout).toBe('');
  write('notes-copy.md', '# Draft');
  git('add', '.');
  expect(run('pre-commit').status).toBe(0);
  expect(run('pre-commit', '--fail-on', 'P2').status).toBe(1);
  write('README.md', '# Guide\n\nSee `src/missing.ts`.');
  git('add', 'README.md');
  write('README.md', '# Fixed but unstaged');
  const result = run('pre-commit', '--format', 'json');
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout).findings[0].severity).toBe('P0');
  expect(git('show', ':README.md').toString()).toContain('src/missing.ts');
  expect(existsSync(path.join(cwd, '.pactmd'))).toBe(false);
  expect(existsSync(path.join(cwd, '.git/hooks/pre-commit'))).toBe(false);
});

it('round-trips a reviewed report through triage and rejects a revert without offering stale edits', () => {
  write('src/before.ts', 'export const a = 2;');
  const reply = JSON.parse(run('verify', '--context', '--format', 'json').stdout).contextBundle.responseTemplate;
  reply.batches[0].rawFindings.push({
    category: 'behavior_conflict', severity: 'P1', confidence: 0.99, verdict: 'doc_drift',
    docPath: 'README.md', headingPath: ['Guide'], docQuote: 'See `src/before.ts`.',
    evidencePaths: ['src/before.ts'], reason: 'Example fact changed.',
    suggestedAction: { type: 'replace', summary: 'Clarify the example', replacementText: 'See the new value.' },
  });
  write('reply.json', JSON.stringify(reply));
  const reviewed = run('verify', '--review', 'reply.json', '--format', 'json');
  expect(reviewed.status).toBe(0);
  const item = JSON.parse(reviewed.stdout).findings[0];
  expect(item.reviewEvidence.reviewId).toBe(reply.reviewId);
  write('report.json', reviewed.stdout);
  const check = () => JSON.parse(run('triage', '--from', 'report.json', '--format', 'json').stdout);
  expect(check().findings).toHaveLength(1);
  write('src/before.ts', 'export const a = 1;');
  expect(check()).toMatchObject({ findings: [], rejected: 1 });
  const legacy = { ...item };
  delete legacy.reviewEvidence;
  write('report.json', JSON.stringify([legacy]));
  expect(check().readOnly).toHaveLength(1);
  expect(run('triage', '--from', 'report.json').stdout).toContain('1 read-only');
  expect(readFileSync(path.join(cwd, 'README.md'), 'utf8')).toBe('# Guide\n\nSee `src/before.ts`.');
  expect(existsSync(path.join(cwd, '.pactmd'))).toBe(false);
}, 30000);

it('discloses untracked sources and requires the same explicit working-tree scope for replay', () => {
  write('src/before.ts', 'export const a = 9;');
  write('src/new.ts', 'export const extra = 17;');
  const normal = run('verify', '--context', '--format', 'md');
  expect(normal.stdout).toContain('--include-untracked');
  expect(normal.stdout).not.toContain('extra = 17');
  const explicit = run('verify', '--include-untracked', '--context', '--format', 'json');
  const packet = JSON.parse(explicit.stdout);
  expect(packet.untracked).toMatchObject({ included: 1, omitted: 0 });
  expect(packet.contextBundle.reviewPrompt).toContain('extra = 17');
  expect(run('verify', '--staged', '--include-untracked').status).toBe(1);
  expect(run('verify', 'HEAD', '--since', 'HEAD').status).toBe(1);
  expect(run('verify', 'HEAD', '--staged').status).toBe(1);
  expect(run('verify', '--since', 'HEAD', '--staged').status).toBe(1);
}, 30000);

it('previews impact, requires a fresh token and only writes local state on explicit opt-in', () => {
  const raw = '# Rules\n\nThe queue must wait 60 seconds.\n\n## More\n\nSee [rules](#rules).';
  write('rules.md', raw);
  write('empty.md', '# Empty\n\nTBD');
  expect(run('scan','--deep').stdout).toContain('l1/empty-content');
  expect(run('scan','--deep','--staged').status).toBe(1);
  const args = ['impact', 'rules.md', '--line', '3', '--format','json'];
  const first = JSON.parse(run(...args).stdout);
  expect(first.affected[0].relation).toBe('section-link');
  expect(run(...args,'--confirm','wrong').status).toBe(1);
  expect(run('impact','--line','3').status).toBe(1);
  expect(existsSync(path.join(cwd,'.pactmd'))).toBe(false);
  expect(run(...args,'--confirm',first.token).status).toBe(0);
  const pack = run('pack','rules.md','--auto','--format','md').stdout;
  expect(pack).toContain('withheld');
  expect(pack).not.toContain('60 seconds');
  expect(readFileSync(path.join(cwd,'rules.md'),'utf8')).toBe(raw);
  write('rules.md', raw.replace('60 seconds','90 seconds'));
  const item = JSON.parse(run('impact','--format','json').stdout).cases[0];
  expect(item.pending).toHaveLength(1);
  expect(run('impact','--resolve',item.resolveToken).stdout).toContain('0 open case');
},30000);
