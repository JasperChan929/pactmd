import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadWorkspaceSnapshot, runScan, runVerify } from '../src/index.js';

describe('Workspace persistence is opt-in', () => {
  let repoRoot: string;
  beforeEach(() => {
    repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-no-index-'));
    writeFileSync(path.join(repoRoot, 'README.md'), '# Guide');
  });
  afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

  it('leaves the project unchanged by default and only persists when requested', async () => {
    const index = path.join(repoRoot, '.pactmd/index.json');
    loadWorkspaceSnapshot(repoRoot);
    runScan({ repoRoot });
    await runVerify({ repoRoot, customDiffs: [] });
    expect(existsSync(path.dirname(index))).toBe(false);
    await runVerify({ repoRoot, customDiffs: [], persistIndex: true });
    const saved = readFileSync(index, 'utf8');
    writeFileSync(path.join(repoRoot, 'guide.md'), '# New');
    expect(runScan({ repoRoot }).radar.discoveries).toHaveLength(1);
    expect(readFileSync(index, 'utf8')).toEqual(saved);
  });

  it('does not follow a redirected index directory when persisting', () => {
    const other = mkdtempSync(path.join(os.tmpdir(), 'pactmd-other-'));
    try {
      symlinkSync(other, path.join(repoRoot, '.pactmd'), process.platform === 'win32' ? 'junction' : 'dir');
      expect(() => runScan({ repoRoot, persistIndex: true })).toThrow(/link/);
      expect(existsSync(path.join(other, 'index.json'))).toBe(false);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
