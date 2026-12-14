import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeFingerprint,
  loadWorkspaceSnapshot,
  MockReplayProvider,
  parseMarkdownDocument,
  planSectionsForVerify,
  runChallenge,
  runVerify,
  verifySemanticFindings,
  type RawSemanticFinding,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pactmd-sem-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Semantic engine, 4-step Hallucination Guard, and --context export', () => {
  it('routes tasks and old design decisions to plan-sync while excluding simple descriptions', () => {
    const sections = [
      '# Token validation\n\nSee `docs/decision-log.md`. Tests must use assertions.',
      '# Storage design\n\nThe server uses SQLite.',
      '# Deployment\n\n- [ ] Add retries.',
      '# Decision\n\nPrefer offline storage.',
    ].map((text) => ({
      docLifecycle: 'evergreen',
      section: parseMarkdownDocument('docs/design/server.md', '/server.md', text).sections[0]!,
    }));
    expect(planSectionsForVerify(sections)).toEqual(sections.slice(1));
  });

  it('enforces all 4 steps of the deterministic Hallucination Guard independently', () => {
    const repo = createTempRepo();
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src/auth.ts'), 'export const ok = true;\n');
    writeFileSync(
      path.join(repo, 'docs.md'),
      '# Auth Spec\n\n## Token Rule\n\nTokens expire after 15 minutes.\n',
    );

    const snapshot = loadWorkspaceSnapshot(repo, { persistIndex: false });

    const ignoredQuote = 'Tokens expire after 15 minutes.';
    const ignoredFp = computeFingerprint({
      ruleId: 'l2/behavior-drift',
      docPath: 'docs.md',
      headingPath: ['Auth Spec', 'Token Rule'],
      anchorOrQuote: ignoredQuote,
    });

    const candidates: RawSemanticFinding[] = [
      // 1. Hallucinated quote (not in doc)
      {
        category: 'behavior_conflict',
        severity: 'P1',
        confidence: 0.95,
        docPath: 'docs.md',
        headingPath: ['Auth Spec', 'Token Rule'],
        docQuote: 'This sentence does not exist anywhere in the document.',
        codeEvidence: '`src/auth.ts` says otherwise.',
        evidencePaths: ['src/auth.ts'],
        reason: 'Fake quote test',
        suggestedAction: { type: 'manual_review', summary: 'review' },
      },
      // 2. Hallucinated evidence path
      {
        category: 'behavior_conflict',
        severity: 'P1',
        confidence: 0.95,
        docPath: 'docs.md',
        headingPath: ['Auth Spec', 'Token Rule'],
        docQuote: 'Tokens expire after 15 minutes.',
        codeEvidence: '`src/nonexistent_ghost.ts` sets TTL to 5 minutes.',
        evidencePaths: ['src/nonexistent_ghost.ts'],
        reason: 'Ghost path test',
        suggestedAction: { type: 'manual_review', summary: 'review' },
      },
      // 3. Unapplicable patch (replacementText identical to docQuote)
      {
        category: 'behavior_conflict',
        severity: 'P1',
        confidence: 0.95,
        docPath: 'docs.md',
        headingPath: ['Auth Spec', 'Token Rule'],
        docQuote: 'Tokens expire after 15 minutes.',
        codeEvidence: '`src/auth.ts` checks exp.',
        evidencePaths: ['src/auth.ts'],
        reason: 'No-op patch test',
        suggestedAction: {
          type: 'replace',
          summary: 'bad patch',
          replacementText: 'Tokens expire after 15 minutes.',
        },
      },
      // 4a. Low confidence (< 0.7)
      {
        category: 'behavior_conflict',
        severity: 'P1',
        confidence: 0.55,
        docPath: 'docs.md',
        headingPath: ['Auth Spec', 'Token Rule'],
        docQuote: 'Tokens expire after 15 minutes.',
        codeEvidence: '`src/auth.ts` checks exp.',
        evidencePaths: ['src/auth.ts'],
        reason: 'Low confidence test',
        suggestedAction: { type: 'manual_review', summary: 'review' },
      },
      // 4b. Ignored fingerprint
      {
        category: 'behavior_conflict',
        severity: 'P1',
        confidence: 0.92,
        docPath: 'docs.md',
        headingPath: ['Auth Spec', 'Token Rule'],
        docQuote: ignoredQuote,
        codeEvidence: '`src/auth.ts` checks exp.',
        evidencePaths: ['src/auth.ts'],
        reason: 'Ignored fingerprint test',
        suggestedAction: { type: 'manual_review', summary: 'review' },
      },
    ];

    const res = verifySemanticFindings({
      judgeId: 'behavior-drift',
      rawFindings: candidates,
      docs: snapshot.docs,
      fileTree: snapshot.fileTree,
      diffPaths: new Set(['src/auth.ts']),
      confidenceThreshold: 0.7,
      ignoreEntries: [
        {
          fingerprint: ignoredFp,
          ruleId: 'l2/behavior-drift',
          docPath: 'docs.md',
          reason: 'intentionally ignored',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });

    expect(res.verified).toHaveLength(0);
    expect(res.rejected.map((r) => r.reason)).toEqual([
      'quote_not_found',
      'hallucinated_evidence_path',
      'unapplicable_patch',
      'low_confidence',
      'ignored_fingerprint',
    ]);
  });

  it('caps spec-challenge findings at maxChallengeFindings and injects Non-goals into prompts', async () => {
    const repo = createTempRepo();
    writeFileSync(
      path.join(repo, 'SPEC.md'),
      [
        '# Spec',
        '',
        '## Requirements',
        '',
        '- Req A',
        '- Req B',
        '- Req C',
        '- Req D',
        '- Req E',
        '- Req F',
        '- Req G',
        '',
        '## Non-goals',
        '',
        '- Multi-tenant SaaS dashboard is strictly out of scope.',
      ].join('\n'),
    );

    const provider = new MockReplayProvider({
      handler: (req) => {
        if (req.judgeId !== 'spec-challenge') return [];
        // Return 7 valid items; engine must hard-cap to config.maxChallengeFindings (5)
        return ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((letter) => ({
          category: 'ambiguous_spec' as const,
          severity: 'P2' as const,
          confidence: 0.9,
          docPath: 'SPEC.md',
          headingPath: ['Spec', 'Requirements'],
          docQuote: `- Req ${letter}`,
          codeEvidence: '`SPEC.md` lacks measurable bounds.',
          evidencePaths: ['SPEC.md'],
          reason: `Requirement ${letter} is underspecified.`,
          suggestedAction: { type: 'manual_review' as const, summary: 'clarify' },
        }));
      },
    });

    const out = await runChallenge({
      repoRoot: repo,
      provider,
      persistIndex: false,
    });

    expect(out.findings).toHaveLength(5);
    const specCall = provider.calls.find((c) => c.judgeId === 'spec-challenge');
    expect(specCall?.userPrompt).toContain('Multi-tenant SaaS dashboard');
  });

  it('exports zero-key --context review bundles for verify and challenge without API key', async () => {
    const repo = createTempRepo();
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src/cache.ts'), 'export const TTL = 300;\n');
    writeFileSync(
      path.join(repo, 'AGENTS.md'),
      '# Entry\n\n- **INV-01**: Never break cache invariants.\n\n## Non-goals\n\n- No distributed Redis cluster.\n',
    );
    writeFileSync(
      path.join(repo, 'README.md'),
      '# Cache\n\n`src/cache.ts` defaults to 60s.\n',
    );

    const verifyCtx = await runVerify({
      repoRoot: repo,
      context: true,
      persistIndex: false,
      customDiffs: [
        {
          path: 'src/cache.ts',
          status: 'M',
          removedLines: ['export const TTL = 60;'],
          addedLines: ['export const TTL = 300;'],
          rawDiff: '-export const TTL = 60;\n+export const TTL = 300;',
        },
      ],
    });

    expect(verifyCtx.mode).toBe('context');
    expect(verifyCtx.contextBundle).toBeDefined();
    expect(verifyCtx.contextBundle?.invariants[0]).toContain('INV-01');
    expect(verifyCtx.contextBundle?.reviewPrompt).toContain('src/cache.ts');

    const challengeCtx = await runChallenge({
      repoRoot: repo,
      context: true,
      persistIndex: false,
    });
    expect(challengeCtx.mode).toBe('context');
    expect(challengeCtx.contextBundle?.nonGoals[0]).toContain('No distributed Redis cluster');
  });
});
