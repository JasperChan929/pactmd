import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getGitDiff,
  getGitRenameMap,
  loadConfig,
  MockReplayProvider,
  RepoFileTree,
  runScan,
  runVerify,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pactmd-gate-test-'));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'pactmd-test',
      GIT_AUTHOR_EMAIL: 'test@pactmd.local',
      GIT_COMMITTER_NAME: 'pactmd-test',
      GIT_COMMITTER_EMAIL: 'test@pactmd.local',
    },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Repo file tree, Git -M rename tracking, graceful degradation, and 3-Stage Trigger Gate', () => {
  it('resolves repo-root, doc-relative, and workspace sub-package relative paths', () => {
    const repo = createTempRepo();
    mkdirSync(path.join(repo, 'packages/api/src'), { recursive: true });
    mkdirSync(path.join(repo, 'docs/guides'), { recursive: true });
    writeFileSync(path.join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    writeFileSync(path.join(repo, 'packages/api/package.json'), '{"name":"api"}\n');
    writeFileSync(path.join(repo, 'packages/api/src/server.ts'), 'export const port = 3000;\n');
    writeFileSync(path.join(repo, 'docs/guides/intro.md'), '# Intro\n');
    writeFileSync(path.join(repo, 'docs/guides/ref.md'), '# Ref\n');

    const tree = new RepoFileTree(repo, loadConfig(repo).exclude);
    expect(tree.resolvePath('packages/api/src/server.ts', 'README.md')).toBe(
      'packages/api/src/server.ts',
    );
    expect(tree.resolvePath('./ref.md', 'docs/guides/intro.md')).toBe(
      'docs/guides/ref.md',
    );
    expect(tree.resolvePath('src/server.ts', 'docs/guides/intro.md')).toBe(
      'packages/api/src/server.ts',
    );
  });

  it('tracks git -M file renames and produces exact replacementText on l1/missing-path', () => {
    const repo = createTempRepo();
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(
      path.join(repo, 'src/old_worker.ts'),
      'export function runWorker(): string {\n  return "ok";\n}\n',
    );
    writeFileSync(
      path.join(repo, 'README.md'),
      '# Worker\n\nWorker entry is `src/old_worker.ts`.\n',
    );

    git(repo, ['init']);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'init']);

    git(repo, ['mv', 'src/old_worker.ts', 'src/new_worker.ts']);
    git(repo, ['commit', '-m', 'rename worker']);

    const renameMap = getGitRenameMap(repo);
    expect(renameMap.get('src/old_worker.ts')).toBe('src/new_worker.ts');

    const scan = runScan({ repoRoot: repo, persistIndex: false });
    expect(scan.findings).toHaveLength(1);
    expect(scan.findings[0]?.ruleId).toBe('l1/missing-path');
    expect(scan.findings[0]?.suggestedAction.type).toBe('replace');
    expect(scan.findings[0]?.suggestedAction.replacementText).toBe('`src/new_worker.ts`');
  });

  it('degrades gracefully when repository has no .git directory', () => {
    const repo = createTempRepo();
    writeFileSync(path.join(repo, 'README.md'), '# Non-Git Repo\n');

    expect(getGitRenameMap(repo).size).toBe(0);
    const diff = getGitDiff(repo);
    expect(diff.available).toBe(false);
    expect(diff.files).toEqual([]);

    const scan = runScan({ repoRoot: repo, persistIndex: false });
    expect(scan.findings).toEqual([]);
  });

  it('enforces all 3 Trigger Gates (Gate A trivial, Gate B no doc match, Gate C hash cache hit)', async () => {
    const repo = createTempRepo();
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src/cache.ts'), 'export const DEFAULT_TTL = 300;\n');
    writeFileSync(path.join(repo, 'src/untracked_util.ts'), 'export const x = 1;\n');
    writeFileSync(
      path.join(repo, 'README.md'),
      '# Cache\n\n`src/cache.ts` sets default TTL to 60 seconds.\n',
    );

    const provider = new MockReplayProvider({
      handler: () => [
        {
          category: 'behavior_conflict',
          severity: 'P1',
          confidence: 0.95,
          docPath: 'README.md',
          headingPath: ['Cache'],
          docQuote: '`src/cache.ts` sets default TTL to 60 seconds.',
          codeEvidence: '`src/cache.ts` sets `DEFAULT_TTL = 300`.',
          evidencePaths: ['src/cache.ts'],
          reason: 'TTL mismatch',
          suggestedAction: {
            type: 'replace',
            summary: 'Update TTL to 300',
            replacementText: '`src/cache.ts` sets default TTL to 300 seconds.',
          },
        },
      ],
    });

    // Gate A: pure comment/whitespace edit -> blocked at 0-Token
    const gateA = await runVerify({
      repoRoot: repo,
      provider,
      persistIndex: true,
      customDiffs: [
        {
          path: 'src/cache.ts',
          status: 'M',
          removedLines: ['// old comment'],
          addedLines: ['// updated comment'],
          rawDiff: '-// old comment\n+// updated comment',
        },
      ],
    });
    expect(gateA.gate.passed).toBe(false);
    expect(gateA.gate.blockedBy).toBe('gate_a_trivial_change');
    expect(provider.calls).toHaveLength(0);

    // Gate B: significant code edit on a file not referenced by any doc -> blocked at 0-Token
    const gateB = await runVerify({
      repoRoot: repo,
      provider,
      persistIndex: true,
      customDiffs: [
        {
          path: 'src/untracked_util.ts',
          status: 'M',
          removedLines: ['export const x = 1;'],
          addedLines: ['export const x = 2;'],
          rawDiff: '-export const x = 1;\n+export const x = 2;',
        },
      ],
    });
    expect(gateB.gate.passed).toBe(false);
    expect(gateB.gate.blockedBy).toBe('gate_b_no_doc_match');
    expect(provider.calls).toHaveLength(0);

    // Pass all 3 gates: significant diff matching README.md
    const realDiff = [
      {
        path: 'src/cache.ts',
        status: 'M' as const,
        removedLines: ['export const DEFAULT_TTL = 60;'],
        addedLines: ['export const DEFAULT_TTL = 300;'],
        rawDiff: '-export const DEFAULT_TTL = 60;\n+export const DEFAULT_TTL = 300;',
      },
    ];
    const firstPass = await runVerify({
      repoRoot: repo,
      provider,
      persistIndex: true,
      customDiffs: realDiff,
    });
    expect(firstPass.gate.passed).toBe(true);
    expect(firstPass.findings).toHaveLength(1);
    expect(provider.calls.length).toBeGreaterThan(0);

    const callsAfterFirst = provider.calls.length;

    // Gate C: exact same diff + unchanged doc section -> cache hit at 0-Token!
    const gateC = await runVerify({
      repoRoot: repo,
      provider,
      persistIndex: true,
      customDiffs: realDiff,
    });
    expect(gateC.gate.passed).toBe(false);
    expect(gateC.gate.blockedBy).toBe('gate_c_cache_hit');
    expect(gateC.findings).toHaveLength(1);
    expect(provider.calls.length).toBe(callsAfterFirst);
  });
});
