import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  computeFingerprint, loadIgnoreFile, loadTriage, prepareDecision, MockReplayProvider,
  runVerify, runChallenge, type Finding,
} from '../src/index.js';

let root: string;
const write = (file: string, content: string) => writeFileSync(path.join(root, file), content);
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const exists = (file: string) => existsSync(path.join(root, file));

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pactmd-triage-'));
  mkdirSync(path.join(root, 'src'));
  write('src/service.ts', 'export const enabled = true;');
  write('PLAN.md', '# Plan\r\n\r\n- [ ] Enable the service\r\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function candidate(overrides: Partial<Finding> = {}): Finding {
  const f: Finding = {
    id: 'item', fingerprint: '', source: 'llm', ruleId: 'l2/plan-sync',
    docPath: 'PLAN.md', docLifecycle: 'ephemeral', headingPath: ['Plan'],
    lineRange: [99, 99], docQuote: '- [ ] Enable the service',
    category: 'plan_already_done', confidence: 0.9, severity: 'P2',
    codeEvidence: 'Service enabled', evidencePaths: ['src/service.ts'], reason: 'Complete',
    suggestedAction: { type: 'check_task', summary: 'Check the task' }, ...overrides,
  };
  f.fingerprint = computeFingerprint({ ...f, anchorOrQuote: f.docQuote });
  return f;
}

// Only the real verification pipeline can issue a replayable finding.
async function verified(overrides: Partial<Finding> = {}) {
  const raw = candidate(overrides);
  const provider = new MockReplayProvider({ handler: (req) =>
    raw.ruleId === 'l2/' + req.judgeId ? [{ ...raw, evidencePaths: raw.evidencePaths ?? [] }] : [] });
  if (raw.ruleId === 'l2/doc-contradiction') {
    return (await runChallenge({ repoRoot: root, provider })).findings[0]!;
  }
  if (!exists('.git')) {
    const git = (...args: string[]) => execFileSync('git', [
      '-c', 'user.name=tests', '-c', 'user.email=test@example.invalid', ...args,
    ], { cwd: root, stdio: 'pipe' });
    git('init');
    git('add', 'PLAN.md');
    git('commit', '-m', 'base');
    git('add', 'src/service.ts');
  }
  const result = await runVerify({ repoRoot: root, provider });
  expect(result.findings).toHaveLength(1);
  return result.findings[0]!;
}

describe('triage decisions', () => {
  it('revalidates imported reports, previews without writing and checks only the exact task', async () => {
    const { findings, rejected } = loadTriage(root, { findings: [
      await verified(), candidate({ docQuote: 'bad quote' }), candidate({ confidence: 0.1 }),
      candidate({ evidencePaths: ['src/unknown.ts'] }),
    ] });
    expect(rejected).toBe(3);
    expect(findings[0]?.lineRange).toEqual([3, 3]);
    const action = prepareDecision(root, findings[0]!, { type: 'accept' });
    expect(action.preview).toContain('[x]');
    expect(read('PLAN.md')).toContain('[ ]');
    action.apply!();
    expect(read('PLAN.md')).toBe('# Plan\r\n\r\n- [x] Enable the service\r\n');
    expect(loadTriage(root, [candidate()]).rejected).toBe(1);
    expect(exists('.pactmd')).toBe(false);
  });

  it('uses content checks at confirmation time and refuses to weaken a binding rule', async () => {
    const action = prepareDecision(root, await verified(), { type: 'accept' });
    write('PLAN.md', read('PLAN.md') + 'changed');
    expect(action.apply).toThrow(/changed/);
    const violation = await verified({ ruleId: 'l2/behavior-drift', category: 'spec_violation' });
    expect(() => prepareDecision(root, violation, { type: 'delete' })).toThrow();
    expect(prepareDecision(root, violation, { type: 'fix_code' }).apply).toBeUndefined();
    expect(read('PLAN.md')).toContain('changed');
  });

  it('records a reasoned exemption and does not overwrite a corrupt or changed ignore file', async () => {
    const decision = { type: 'ignore' as const, reason: 'Out of scope', expiresAt: '2099-01-01' };
    const item = await verified();
    const first = prepareDecision(root, item, decision);
    expect(exists('.pactmd-ignore.json')).toBe(false);
    first.apply!();
    expect(loadIgnoreFile(root)[0]).toMatchObject({ reason: decision.reason, expiresAt: decision.expiresAt });
    expect(loadTriage(root, [candidate()]).rejected).toBe(1);
    write('.pactmd-ignore.json', '{"entries":[]}');
    const second = prepareDecision(root, item, decision);
    write('.pactmd-ignore.json', 'invalid');
    expect(second.apply).toThrow();
    expect(() => prepareDecision(root, item, decision)).toThrow();
    expect(read('.pactmd-ignore.json')).toBe('invalid');
  });

  it('leaves older unbound findings readable without authorizing any write', () => {
    const legacy = candidate();
    const report = loadTriage(root, [legacy]);
    expect(report.findings).toEqual([]);
    expect(report.readOnly).toHaveLength(1);
    expect(report.rejected).toBe(0);
    expect(() => prepareDecision(root, legacy, { type: 'accept' })).toThrow(/Read-only/);
    expect(() => prepareDecision(root, legacy, { type: 'ignore', reason: 'old' })).toThrow(/Read-only/);
    expect(exists('.pactmd-ignore.json')).toBe(false);
  });

  it('archives only completed items as immutable and never overwrites an existing archive', () => {
    const progress = '# Progress\n\n' + '- [x] Task\n'.repeat(40) + '\n- [ ] Remaining\n';
    write('PROGRESS.md', progress);
    const f = loadTriage(root).findings.find((f) => f.category === 'stale_or_bloat')!;
    prepareDecision(root, f, { type: 'archive' }).apply!();
    expect(read('PROGRESS.md')).toContain('[ ] Remaining');
    expect(read('PROGRESS.md')).not.toContain('[x]');
    const archive = read('docs/archive/PROGRESS.md');
    expect(archive).toContain('pactmd: immutable');
    expect(archive).not.toContain('Remaining');
    write('PROGRESS.md', progress);
    expect(() => prepareDecision(root, f, { type: 'archive' }).apply!()).toThrow();
    expect(read('PROGRESS.md')).toBe(progress);
    expect(read('docs/archive/PROGRESS.md')).toBe(archive);
  });

  it('moves a confirmed draft to scratch and rolls back when a move breaks an active link', () => {
    write('notes-copy.md', '# Draft');
    write('README.md', '[draft](./notes-copy.md)');
    const f = loadTriage(root).findings.find((item) => item.category === 'duplicate_draft')!;
    expect(prepareDecision(root, f, { type: 'archive' }).apply).toThrow(/broken reference/);
    expect(read('notes-copy.md')).toBe('# Draft');
    write('README.md', '# Service');
    prepareDecision(root, f, { type: 'archive' }).apply!();
    expect(exists('notes-copy.md')).toBe(false);
    expect(read('.pactmd/scratch/notes-copy.md')).toBe('# Draft');
  });

  it('replaces only the selected duplicate quote with a link to the chosen active source', async () => {
    write('README.md', '# Rules\n\nThis is the canonical rule.');
    const duplicate = await verified({
      category: 'semantic_duplicate', ruleId: 'l2/doc-contradiction', evidencePaths: ['README.md'],
      suggestedAction: { type: 'merge', summary: 'Consolidate rules' },
    });
    expect(() => prepareDecision(root, duplicate, { type: 'merge', canonicalDoc: '../x.md' })).toThrow();
    prepareDecision(root, duplicate, { type: 'merge', canonicalDoc: 'README.md' }).apply!();
    expect(read('PLAN.md')).toContain('](README.md)');
    expect(read('README.md')).toBe('# Rules\n\nThis is the canonical rule.');
  });
});
