import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  estimateTokens, loadWorkspaceSnapshot, ParseCache, renderPack, runChallenge, runPack, runScan, runVerify,
} from '../src/index.js';

let repoRoot: string;
let parseCache: ParseCache;
function write(file: string, text: string) {
  const full = path.join(repoRoot, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
}
const options = () => ({ repoRoot, parseCache, persistIndex: false });
const pack = (target: string) => runPack({ ...options(), paths: [target], format: 'json' });
const snapshot = () => loadWorkspaceSnapshot(repoRoot, options());

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-general-'));
  parseCache = new ParseCache();
});
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

describe('revision authority without Git', () => {
  it('keeps checking local links in both editions while selecting only current instructions', () => {
    write('README.md', 'Canonical: [API](api-v2.0.md)');
    write('api-v1.0.md', '# API\n\n[Old endpoint](./old.md)');
    write('api-v2.0.md', '# API\n\n[New endpoint](./new.md)');
    const result = runScan(options());
    expect(result.versionGroups?.[0]?.excluded).toEqual(['api-v1.0.md']);
    expect(result.findings.filter((f) => f.ruleId === 'l1/broken-link').map((f) => f.docPath).sort())
      .toEqual(['api-v1.0.md', 'api-v2.0.md']);
    expect(renderPack(pack('src/api.ts'))).not.toContain('Old endpoint');
  });

  it('pairs changed scope statements with source lines without putting old instructions into pack', () => {
    write('README.md', '## 现行设计\n\n- [Reference](service_v1.2.md)');
    write('service_v1.1.md', '# Service\n\n第一阶段只做离线解析。');
    write('service_v1.2.md', '# Service\n\n调整第一阶段优先级：先验证文件同步。');
    const group = runScan(options()).versionGroups![0]!;
    expect(group.priorityReview).toEqual([{
      phase: '第一阶段',
      current: { docPath: 'service_v1.2.md', line: 3, quote: '调整第一阶段优先级：先验证文件同步。' },
      alternative: { docPath: 'service_v1.1.md', line: 3, quote: '第一阶段只做离线解析。' },
    }]);
    expect(renderPack(pack('src/service.ts'))).not.toContain('离线解析');
  });

  it('follows a unique current link in each family, even when a higher draft exists', async () => {
    write('src/runtime.ts', 'export const active = true;');
    write('README.md', '产品依据：[设计](./设计_V1.10.md) 与 [计划](plan-v2.1.md)。');
    write('设计_V1.9.md', '# Runtime\n\nLegacy switch `src/runtime.ts`.');
    write('设计_V1.10.md', '# Runtime\n\nUse the current switch in `src/runtime.ts`.');
    write('设计_V1.11.md', '# Runtime\n\nFuture sketch `src/runtime.ts`.');
    write('plan-v2.0.md', '# Runtime\n\nObsolete schedule.');
    write('plan-v2.1.md', '# Runtime\n\nCurrent schedule.');
    const report = runScan(options());
    expect(report.versionGroups?.map((v) => v.current).sort()).toEqual(['plan-v2.1.md', '设计_V1.10.md']);
    const result = pack('src/runtime.ts');
    expect(renderPack(result)).toContain('current switch');
    expect(renderPack(result)).not.toMatch(/Legacy switch|Future sketch|Obsolete schedule/);
    const verify = await runVerify({ ...options(), context: true, customDiffs: [{
      path: 'src/runtime.ts', status: 'M', addedLines: ['export const active = true;'],
      removedLines: ['export const active = false;'], rawDiff: 'changed runtime',
    }] });
    expect(verify.contextBundle?.reviewPrompt).not.toMatch(/Legacy switch|Future sketch|Obsolete schedule/);
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
  });

  it('does not infer authority from chronology, competing pointers, examples or a namesake in another folder', () => {
    for (const v of ['1.9', '1.10']) write(`api-v${v}.md`, '# API\n\nAPI contract ' + v);
    write('other/api-v1.0.md', '# Other API');
    write('README.md', '## Examples\n\nCurrent spec: [example](api-v1.10.md)');
    expect(runScan(options()).versionGroups?.[0]?.current).toBeNull();
    write('README.md', 'Current spec: [A](api-v1.9.md)');
    expect(runScan(options()).versionGroups?.[0]?.current).toBe('api-v1.9.md');
    expect(snapshot().docMap.get('other/api-v1.0.md')?.lifecycle).toBe('evergreen');
    write('AGENTS.md', 'Source of truth: [B](api-v1.10.md)');
    expect(runScan(options()).versionGroups?.[0]?.current).toBeNull();
    expect(renderPack(pack('src/api.ts'))).toContain('API contract 1.10');
    write('AGENTS.md', '');
    write('api-v1.10.md', '---\npactmd: evergreen\n---\n# API\n\nPinned exception');
    expect(renderPack(pack('src/api.ts'))).toContain('Pinned exception');
  });

  it('preserves the current boundary while omitting explicitly shelved decisions', async () => {
    write('design.md', '# Runtime\n\n## 当前工作范围\n\n先实现本地回放，暂停云同步讨论。\n\n- D4 历史确认，当前搁置：自动上传全部回放。\n');
    const out = await runChallenge({ ...options(), context: true });
    expect(out.contextBundle?.reviewPrompt).toContain('先实现本地回放');
    expect(out.contextBundle?.reviewPrompt).not.toContain('自动上传全部回放');
  });
});

describe('reference material and scope', () => {
  it('reports identical local notes separately from copied reference data', () => {
    const note = '# Queue design\n\n' + 'Store the input before starting the worker. '.repeat(18);
    write('notes/a.md', note);
    write('notes/b.md', note);
    write('elsewhere/c.md', note);
    write('.work/a/sources/company__external/docs/q.md', note);
    write('.work/b/sources/company__external/docs/q.md', note);
    const result = runScan({ ...options(), dryRun: true });
    expect(result.referenceCopies).toBe(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      docPath: 'notes/b.md', category: 'duplicate_draft', suggestedAction: { type: 'manual_review' },
    });
    expect(result.adjustments?.edits).toEqual([]);
  });

  it('recalls the topic directory guide before weak matches from unrelated skill manuals', () => {
    write('notes/queue/README.md', '# Queue\n\nQueue concepts and practice.');
    write('.agents/skills/billing/SKILL.md', '# Queue\n\nBilling-only reference.');
    write('.agents/skills/billing/references/queue.md', '# Queue\n\nBilling-only appendix.');
    const result = pack('notes/queue');
    expect(result.sections[0]?.docPath).toBe('notes/queue/README.md');
    expect(renderPack(result)).not.toContain('Billing-only');
    expect(renderPack(pack('.agents/skills/billing/SKILL.md'))).toContain('Billing-only reference.');
  });

  it('separates cited upstream files from required local files and Markdown links', () => {
    write('notes/engine.md', [
      '来源：External `1a2b3c4` lib/queue.cpp L100，见上游实现。',
      'Engine v2.1.0 使用队列。以下摘录来自 `engine/queue.cpp` L17、L61。',
      '上游提交 `1a2b3c4` 对应 `./lib/local.ts`。',
      'The repository root must contain `lib/lost.cpp`.',
      '`./lib/lost.ts` is local.', '[Local file](./lib/queue.cpp)',
    ].join('\n'));
    expect(runScan(options()).findings.map((f) => f.docQuote)).toEqual([
      '`./lib/local.ts`', '`lib/lost.cpp`', '`./lib/lost.ts`', '[Local file](./lib/queue.cpp)',
    ]);
  });

  it('isolates imported articles and work copies while keeping local documents and explicit overrides', async () => {
    const captured = '---\nsource_url: https://example.org/article\nfetched_at: 2026-04-01\n---\n# Queue\n\nINV-99: External note `src/ghost.ts`';
    write('data/raw/queue.md', captured);
    write('data/raw/local.md', '# Local\n\n`src/missing.ts`');
    write('.work/study/sources/vendor__engine/docs/queue.md', 'External mirror `src/vendor.ts`');
    write('.work/study/sources/vendor__engine/spec.md', '---\npactmd: evergreen\n---\n`src/pinned.ts`');
    write('docs/queue.md', 'Queue policy for `src/queue.ts`.');
    write('src/queue.ts', 'export const size = 10;');
    const r = runScan(options());
    expect(r.findings.map((f) => f.docQuote).sort()).toEqual(['`src/missing.ts`', '`src/pinned.ts`']);
    expect(r.referenceDocs).toBe(2);
    expect(renderPack(pack('src/queue.ts'))).not.toContain('External');
    const c = await runChallenge({ ...options(), context: true });
    expect(c.contextBundle?.reviewPrompt).not.toContain('External');
    const v = await runVerify({ ...options(), context: true, customDiffs: [{
      path: 'data/raw/queue.md', status: 'A', addedLines: [captured], removedLines: [], rawDiff: captured,
    }] });
    expect(v.gate.passed).toBe(false);
  });

  it('checks distributed references even when they are external to workspace guidance', () => {
    write('release/docs/raw/paper.md',
      '---\nsource_url: https://example.org\nsource_type: article\n---\n[Missing](./missing.md)');
    expect(runScan(options()).referenceDocs).toBe(1);
    const shipped = runScan({ ...options(), artifact: 'release' });
    expect(shipped.findings.map((f) => f.docPath)).toEqual(['docs/raw/paper.md']);
  });

  it('limits routing to its subject and respects explicit lifecycle overrides', () => {
    write('AGENTS.md', 'See [notes](notes.md). `focus.md` defines the current scope. 参考 [计划](plan.md)，按 `guide.md` 的步骤执行。');
    for (const file of ['notes', 'focus', 'plan', 'guide']) write(file + '.md', '## Current Scope\n\nCheck ' + file);
    write('experiments/report.md', '# Execution report\n\nApproved instructions.');
    write('pactmd.config.yaml', 'lifecycleRules:\n  - pattern: experiments/report.md\n    lifecycle: evergreen\n');
    const docs = snapshot().docs;
    expect(docs.filter((d) => d.guidanceRole === 'scope').map((d) => d.docPath).sort())
      .toEqual(['focus.md', 'guide.md']);
    expect(docs.find((d) => d.docPath === 'experiments/report.md')!.guidanceRole).toBeUndefined();
  });

  it('pins a routed phase boundary and keeps evidence and hypotheses out of the global rules', () => {
    write('AGENTS.md', '`lab/focus.md` defines the active phase and allowed work.');
    write('lab/focus.md', '# Current Focus\n\n## Current Stage\n\nP0 harness only.\n\n## Next Stage\n\nBuild future modules.');
    write('ideas/capture.md', '# Hypothesis\n\nINV-77: Capture speculative rule.');
    write('experiments/report.md', '# Implementation Report\n\nINV-83: Observation about capture.');
    const result = pack('src/capture.ts');
    expect(renderPack(result)).toContain('P0 harness only.');
    expect(renderPack(result)).not.toMatch(/Build future modules|INV-77|INV-83/);
    expect(result.sections[0]?.docPath).toBe('lab/focus.md');
  });

  it('resolves unique module-relative suffixes without swallowing ambiguous or explicit paths', () => {
    write('modules/player/testing/replay.ts', '');
    write('guide.md', 'Use `testing/replay.ts` and `./testing/replay.ts`.');
    expect(runScan(options()).findings.map((f) => f.docQuote)).toEqual(['`./testing/replay.ts`']);
    write('modules/other/testing/replay.ts', '');
    expect(runScan(options()).findings).toHaveLength(2);
  });

  it('prioritizes package-specific instructions over general prose for the requested directory', () => {
    write('AGENTS.md', '# Principles\n\n' +
      Array.from({length: 18}, (_, i) => `- Never publish private keys for unrelated account ${i}.`).join('\n') +
      '\n\n## Rendering\n\n- `packages/frame-engine` must not import a player runtime.');
    write('packages/frame-engine/src/view.ts', 'export const frame = 1;');
    const out = pack('packages/frame-engine/src/view.ts');
    expect(out.invariants[0]?.content).toContain('must not import a player runtime');
    expect(estimateTokens(renderPack(out, 'json'))).toBeLessThanOrEqual(1200);
  });
});
