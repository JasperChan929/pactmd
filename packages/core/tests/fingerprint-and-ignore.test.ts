import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeFingerprint,
  filterIgnoredFindings,
  loadIgnoreFile,
  runScan,
  saveIgnoreFile,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pactmd-ignore-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Drift-resistant content fingerprint & .pactmd-ignore.json', () => {
  it('computes stable sha256:<16-hex> independent of line numbers and whitespace variations', () => {
    const fp1 = computeFingerprint({
      ruleId: 'l1/missing-path',
      docPath: 'docs/design/export.md',
      headingPath: ['Export Design', 'Legacy'],
      anchorOrQuote: '  src/legacy/batch_v1.ts  ',
    });
    const fp2 = computeFingerprint({
      ruleId: 'l1/missing-path',
      docPath: 'docs\\design\\export.md',
      headingPath: ['Export Design', 'Legacy'],
      anchorOrQuote: 'SRC/LEGACY/BATCH_V1.TS',
    });

    expect(fp1).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(fp1).toBe(fp2);
  });

  it('preserves ignore when 15 lines are inserted above, and re-triggers when text changes', () => {
    const repo = createTempRepo();
    const docPath = path.join(repo, 'README.md');

    writeFileSync(
      docPath,
      '# App\n\n## Legacy\n\nStill mentions `src/deleted/old.ts`.\n',
    );

    const initial = runScan({ repoRoot: repo, persistIndex: false });
    expect(initial.findings).toHaveLength(1);
    const finding = initial.findings[0]!;

    saveIgnoreFile(repo, [
      {
        fingerprint: finding.fingerprint,
        ruleId: finding.ruleId,
        docPath: finding.docPath,
        reason: 'Known historical reference',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    // Insert 15 lines above the section to cause severe line-number drift
    const filler = Array.from({ length: 15 }, (_, i) => `Intro line ${i + 1}.`).join('\n');
    writeFileSync(
      docPath,
      `# App\n\n${filler}\n\n## Legacy\n\nStill mentions \`src/deleted/old.ts\`.\n`,
    );

    const afterDrift = runScan({ repoRoot: repo, persistIndex: false });
    expect(afterDrift.findings).toHaveLength(0);
    expect(afterDrift.ignoredCount).toBe(1);

    // Substantively modify the referenced path -> fingerprint changes -> resumes monitoring
    writeFileSync(
      docPath,
      `# App\n\n${filler}\n\n## Legacy\n\nNow mentions \`src/deleted/newer_missing.ts\`.\n`,
    );

    const afterChange = runScan({ repoRoot: repo, persistIndex: false });
    expect(afterChange.findings).toHaveLength(1);
    expect(afterChange.findings[0]?.docQuote).toContain('src/deleted/newer_missing.ts');
  });

  it('respects expiresAt and sorts entries deterministically on save', () => {
    const repo = createTempRepo();
    const fpA = computeFingerprint({
      ruleId: 'l1/missing-path',
      docPath: 'b.md',
      headingPath: [],
      anchorOrQuote: 'src/b.ts',
    });
    const fpB = computeFingerprint({
      ruleId: 'l1/missing-path',
      docPath: 'a.md',
      headingPath: [],
      anchorOrQuote: 'src/a.ts',
    });

    saveIgnoreFile(repo, [
      {
        fingerprint: fpA,
        ruleId: 'l1/missing-path',
        docPath: 'b.md',
        reason: 'active',
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
      },
      {
        fingerprint: fpB,
        ruleId: 'l1/missing-path',
        docPath: 'a.md',
        reason: 'expired',
        createdAt: '2024-01-01T00:00:00.000Z',
        expiresAt: '2025-01-01T00:00:00.000Z',
      },
    ]);

    const loaded = loadIgnoreFile(repo);
    expect(loaded.map((e) => e.docPath)).toEqual(['a.md', 'b.md']);

    const mockFindings = [
      {
        id: '1',
        fingerprint: fpA,
        ruleId: 'l1/missing-path',
        source: 'deterministic' as const,
        severity: 'P0' as const,
        confidence: 1,
        category: 'missing_path' as const,
        docPath: 'b.md',
        docLifecycle: 'evergreen' as const,
        headingPath: [],
        lineRange: [1, 1] as [number, number],
        docQuote: 'src/b.ts',
        codeEvidence: '',
        reason: 'missing',
        suggestedAction: { type: 'manual_review' as const, summary: 'check' },
      },
      {
        id: '2',
        fingerprint: fpB,
        ruleId: 'l1/missing-path',
        source: 'deterministic' as const,
        severity: 'P0' as const,
        confidence: 1,
        category: 'missing_path' as const,
        docPath: 'a.md',
        docLifecycle: 'evergreen' as const,
        headingPath: [],
        lineRange: [1, 1] as [number, number],
        docQuote: 'src/a.ts',
        codeEvidence: '',
        reason: 'missing',
        suggestedAction: { type: 'manual_review' as const, summary: 'check' },
      },
    ];

    const filtered = filterIgnoredFindings(
      mockFindings,
      loaded,
      new Date('2026-06-01T00:00:00.000Z'),
    );
    expect(filtered.ignoredCount).toBe(1);
    expect(filtered.kept.map((f) => f.docPath)).toEqual(['a.md']);
  });
});
