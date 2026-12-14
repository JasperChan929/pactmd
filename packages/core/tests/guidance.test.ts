import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  estimateTokens, loadWorkspaceSnapshot, renderPack, runChallenge, runPack, runScan, runVerify,
} from '../src/index.js';

let root: string;
const write = (name: string, text: string) => {
  const full = path.join(root, name);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
};
const scan = () => runScan({ repoRoot: root, persistIndex: false });
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), 'pactmd-guidance-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('output contracts and source references', () => {
  it('distinguishes generated paths from required inputs, including separate cells on one row', () => {
    write('guide.md', [
      '# Service', '运行时日志落盘至 `.engine/.local/`，来源是 `src/missing.ts`。',
      '上传文件封存至 `.engine/.local/objects/`。', '写入 `.staging/` 暂存目录。',
      'Local runtime files are stored in `.state/cache.json`.',
      '本地运行与原件层：`.cache/runtime/`（自动 `.gitignore`，存放运行日志）。',
      '', '| Source | Generated artifacts |', '|---|---|',
      '| `cfg/input.json` | `.engine/data.json` |', '',
      '`.engine/required.json` must exist in this repository.',
      'Read `.runtime/config.json` before starting.',
      'See [manual](./gone.md).',
    ].join('\n'));
    expect(scan().findings.map((f) => f.docQuote)).toEqual([
      '`src/missing.ts`', '`cfg/input.json`', '`.engine/required.json`',
      '`.runtime/config.json`', '[manual](./gone.md)',
    ]);
  });
});

describe('current guidance', () => {
  const target = 'modules/rpc-bridge/src/server.ts';
  beforeEach(() => {
    write(target, 'export const PORT = 90;');
    write('AGENTS.md', [
      '# Engineering', '## 包依赖边界', '```text',
      '└── rpc-bridge/  # Layer 1 only', '```', '',
      '- **分层铁律**：`rpc-bridge` 严禁导入 `web-host`。',
      '- The engine MUST NOT load UI code.',
      '- Avoid this if possible.', 'Never leak this. <!-- pactmd-ignore: outdated -->',
      '## Examples', '- You must prefer examples.',
    ].join('\n'));
    write('docs/SPEC.md', '# Product\n\n## RPC protocol\n\nRPC requests MUST carry a correlation ID.');
    write('docs/HISTORY_ARCHIVE_V01_V02.md',
      '# 历史会话交接日志归档\n\n## Session #12\n\nOld rules at `' + target + '`.');
    write('docs/next.md', '# RFC\n\n远期设计草案，当前迭代不加载进主开发上下文。\n\nDeferred `' + target + '`.');
    write('PROGRESS.md', [
      '# Plan', '## Current', '- [ ] Finish RPC tests', '## Session Handoff Log',
      '### Session #45', 'Obsolete workaround: `' + target + '`.',
    ].join('\n'));
  });

  it.each(['md', 'json'] as const)('pins real rules and finds the current protocol within the %s budget', (format) => {
    const pack = runPack({ repoRoot: root, paths: [target], format });
    const output = renderPack(pack, format);
    expect(pack.invariants.map((i) => i.content).join(' ')).toContain('严禁导入');
    expect(output).toContain('MUST NOT load UI code');
    expect(output).toContain('Layer 1 only');
    expect(output).toContain('correlation ID');
    expect(output).not.toMatch(/Old rules|Obsolete|Deferred|prefer examples|Never leak/);
    expect(estimateTokens(output)).toBeLessThanOrEqual(1200);
    expect(pack.estimatedTokens).toBe(estimateTokens(output));
    expect(scan().findings).toEqual([]);
  });

  it('keeps historical sections out of verify and challenge, with explicit lifecycle taking precedence', async () => {
    write('docs/archived-v2.md', '---\npactmd: evergreen\n---\n# Archived sessions\n\nCurrent rule');
    const snapshot = loadWorkspaceSnapshot(root, { persistIndex: false });
    expect(snapshot.docMap.get('docs/HISTORY_ARCHIVE_V01_V02.md')?.lifecycle).toBe('immutable');
    expect(snapshot.docMap.get('docs/archived-v2.md')?.lifecycle).toBe('evergreen');
    const review = await runVerify({
      repoRoot: root, context: true, persistIndex: false, customDiffs: [{
        path: target, status: 'M', addedLines: ['export const PORT = 90;'],
        removedLines: ['export const PORT = 80;'], rawDiff: 'changed port',
      }],
    });
    expect(review.contextBundle?.reviewPrompt).toContain('correlation ID');
    expect(review.contextBundle?.reviewPrompt).not.toMatch(/Old rules|Obsolete|Deferred/);
    const challenge = await runChallenge({ repoRoot: root, context: true });
    expect(challenge.contextBundle?.reviewPrompt).not.toMatch(/Old rules|Obsolete|Deferred/);
    expect(challenge.contextBundle?.reviewPrompt).toContain('Finish RPC tests');
  });

  it('keeps the edited heading in a long spec without reintroducing a session log', async () => {
    const added = 'The service must preserve the caller identity.';
    write('docs/SPEC.md', Array.from({ length: 12 }, (_, i) =>
      `## Part ${i}\n\nAn implementation detail for section ${i}.`).join('\n\n') +
      '\n\n## Identity\n\n' + added + '\n\n## Session #7\n\nOld decision.');
    const review = await runVerify({
      repoRoot: root, context: true, persistIndex: false, customDiffs: [{
        path: 'docs/SPEC.md', status: 'M', addedLines: [added, 'Old decision.'],
        removedLines: [], rawDiff: '+Old decision.',
      }],
    });
    expect(review.contextBundle?.sections[0]?.headingPath).toEqual(['Identity']);
    expect(review.contextBundle?.reviewPrompt).not.toContain('Old decision.');
    expect(review.gate.matchedSections.length).toBeLessThanOrEqual(5);
  });

  it('separates a stale pointer from a hard boundary and preserves explicit INV declarations', () => {
    write('AGENTS.md', [
      '# Rules', '- INV-12: Keep generated output local.',
      '下一步：M2.3。发布前严禁引入新模块。', '## 历史会话',
      '必须执行旧流程。', '## Examples', 'Never apply sample instructions.',
    ].join('\n'));
    const result = runPack({ repoRoot: root, paths: [target] });
    expect(result.invariants[0]?.id).toBe('INV-12');
    expect(result.invariants[0]?.content).not.toContain('M2.3');
    expect(result.invariants[1]?.id).toMatch(/^rule:[0-9a-f]{16}$/);
    expect(result.invariants[1]?.content).toBe('发布前严禁引入新模块。');
    expect(result.invariants).toHaveLength(2);
    const tiny = runPack({ repoRoot: root, paths: [target], maxTokens: 2 });
    expect(tiny.overBudget).toBe(true);
    expect(tiny.invariants.map((i) => i.id)).toEqual(['INV-12']);
  });
});

describe('cross-file contract checks', () => {
  it('checks an unpacked release independently of source docs, ignore patterns and build output references', () => {
    write('.gitignore', 'bundle/');
    write('SPEC.md', '# Contract');
    write('README.md', '[Guide](./SPEC.md)');
    write('bundle/README.md', '[Guide](./SPEC.md) [OK](./included.md)\n\n`runtime/unrelated.json`');
    write('bundle/included.md', '# Included');
    expect(scan().findings).toHaveLength(0);
    const result = runScan({ repoRoot: root, artifact: 'bundle' });
    expect(result.findings.map((f) => f.docQuote)).toEqual(['[Guide](./SPEC.md)']);
    expect(() => runScan({ repoRoot: root, artifact: '..' })).toThrow(/inside the repository/);
    expect(() => runScan({ repoRoot: root, artifact: 'bundle', fix: true })).toThrow(/read-only/);
  });

  it('flags a completed next task once with a line-independent fingerprint, and abstains on ambiguous tasks', () => {
    write('AGENTS.md', 'Next task: `M7.2b` → M7.3');
    write('plan.md', '# Plan\n\n- [x] **M7.2b** Implement\n- [ ] M7.3 Test\n');
    const first = scan().findings.find((f) => f.category === 'progress_drift')!;
    expect(first.codeEvidence).toContain('plan.md:3');
    write('AGENTS.md', '\n\nNext task: `M7.2b` → M7.3');
    expect(scan().findings[0]?.fingerprint).toEqual(first.fingerprint);
    write('other-plan.md', '- [ ] M7.2b Other project');
    expect(scan().findings).toHaveLength(0);
    write('AGENTS.md', '下一步：M7.3');
    expect(scan().findings).toHaveLength(0);
  });

  it('matches a unique module and its direct workspace dependencies, ignoring third parties and prohibitions', () => {
    for (const name of ['client', 'schema', 'engine', 'bridge']) {
      write(`packages/${name}/package.json`, JSON.stringify({
        name: '@local/' + name,
        dependencies: name === 'client'
          ? { '@local/schema': '*', '@local/engine': '*', '@local/bridge': '*', other: '^1.0' }
          : {},
      }));
    }
    write('AGENTS.md', [
      '# Layers', '```text', '├── client/ # depends on schema + engine',
      '└── bridge/ # 禁止依赖 schema + engine', '```',
    ].join('\n'));
    const findings = scan().findings;
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ category: 'dependency_drift', lineRange: [3, 3] });
    expect(findings[0]?.reason).toContain('@local/bridge');
    expect(findings[0]?.codeEvidence).not.toContain('other');
  });

  it('treats omissions from a CLI overview as review advice, never executing help code', () => {
    write('package.json', JSON.stringify({ name: 'tool', bin: { tool: './dist/cli.js' } }));
    write('src/cli.ts', 'throw Error("do not run");\nconst help = `\nUsage:\n  tool init\n  tool check\n  tool export\n`;');
    write('README.md', '## CLI commands\n\n```sh\ntool init\ntool check\n```');
    const item = scan().findings[0]!;
    expect(item).toMatchObject({ severity: 'P3', category: 'cli_coverage', source: 'deterministic' });
    expect(item.codeEvidence).toContain('export');
    write('README.md', '## CLI commands\n\n```sh\ntool init\ntool check\ntool export\n```');
    expect(scan().findings).toEqual([]);
  });
});
