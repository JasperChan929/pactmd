import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { PackResultSchema, runChallenge, runPack, traceImpact } from '@pactmd/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = mkdtempSync(path.join(os.tmpdir(), 'pactmd-mcp-'));
const project = path.join(root, 'my project');
const entry = path.resolve(import.meta.dirname, '../dist/index.js');
const client = new Client({ name: 'pactmd-integration', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath, args: [entry, '--cwd', project], stderr: 'pipe',
});
const git = (...args: string[]) => execFileSync('git', [
  '-c', 'user.email=tests@example.org', '-c', 'user.name=pactmd-test', ...args,
], { cwd: root, stdio: 'pipe' });
const write = (file: string, text: string) => writeFileSync(path.join(project, file), text);

beforeAll(async () => {
  mkdirSync(path.join(project, 'src'), { recursive: true });
  git('init');
  write('AGENTS.md', '# Invariants\n\n- INV-01: Preserve the cache contract.');
  write('README.md', [
    '# Cache 🐳', '`src/cache.ts` defaults to 60 seconds.',
    'Hidden details <!-- pactmd-ignore: old -->', '',
    '[Missing](./absent.md)', '`src/missing.ts`',
  ].join('\n'));
  write('pactmd.config.yaml', 'exclude: ["excluded.ts"]\nllm:\n  baseUrl: http://127.0.0.1:1');
  write('src/cache.ts', 'export const TTL = 60;\n');
  write('src/.gitignore', 'local.md\nlocal.ts\n');
  write('src/local.md', '# Local\n\nINV-91: NESTED_PRIVATE_CANARY');
  write('src/local.ts', 'export const NESTED_PRIVATE_CANARY = 1;');
  write('cache.md', '# Cache updates\n\nPublic version.\n\nPRIOR_PRIVATE_CANARY <!-- pactmd-ignore: internal -->\n');
  git('-C', project, 'add', '-f', 'src/local.ts', 'src/local.md');
  write('excluded.ts', 'export const excluded = 1;\n');
  writeFileSync(path.join(root, 'outside.ts'), 'export const other = 1;\n');
  git('add', '.');
  git('commit', '-m', 'base');
  write('src/cache.ts', 'export const TTL = 300;\n');
  write('src/local.ts', 'export const NESTED_PRIVATE_CANARY = 2;');
  write('cache.md', '# Cache updates\n\nNew public version.\n');
  git('add', '.');
  git('commit', '-m', 'change');
  write('src/cache.ts', 'export const TTL = 400;\n');
  write('src/local.ts', 'export const NESTED_PRIVATE_CANARY = 3;');
  write('excluded.ts', 'export const EXCLUDED_CANARY = 2;\n');
  writeFileSync(path.join(root, 'outside.ts'), 'export const OUTSIDE_CANARY = 2;\n');
  git('add', '.');
  write('src/cache.ts', 'export const TTL = 500;\n');
  await client.connect(transport);
});

afterAll(async () => {
  await client.close();
  rmSync(root, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError, JSON.stringify(res.content)).not.toBe(true);
  const data = res.structuredContent;
  expect(data).toBeDefined();
  const first = res.content[0];
  if (first?.type !== 'text') throw new Error('Missing text fallback');
  expect(JSON.parse(first.text)).toEqual(data);
  return data!;
}

describe('MCP stdio round trips', () => {
  it('prints portable client launch settings without modifying the target project', () => {
    const snippet = (host: string) => execFileSync(process.execPath, [
      entry, '--cwd', project, '--print-config', host,
    ], { encoding: 'utf8' });
    const launch = JSON.parse(snippet('claude')).mcpServers.pactmd;
    expect(launch.command).toBe(process.execPath);
    expect(launch.args).toEqual([realpathSync(entry), '--cwd', realpathSync(project)]);
    expect(JSON.parse(snippet('cursor')).mcpServers.pactmd).toEqual(launch);
    const toml = snippet('codex');
    expect(toml).toContain('[mcp_servers.pactmd]');
    expect(toml).toContain('args = ' + JSON.stringify(launch.args));
  });

  it('advertises exactly the four local read-only tools with closed argument schemas', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'pactmd_challenge', 'pactmd_pack', 'pactmd_scan', 'pactmd_verify',
    ]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  it('returns the same contract as Core, including mandatory content on budget overflow', async () => {
    const paths = ['src/cache.ts'];
    const data = await call('pactmd_pack', { paths });
    expect(PackResultSchema.parse(data)).toEqual(runPack({ repoRoot: project, paths, format: 'json' }));
    const tiny = await call('pactmd_pack', { paths, maxTokens: 5 });
    expect(tiny.overBudget).toBe(true);
    expect(tiny.invariants).toEqual(data.invariants);
  });

  it('can request an adaptive decision with the same result as Core', async () => {
    const params = { paths: ['src/cache.ts'], auto: true };
    const data = await call('pactmd_pack', params);
    expect(data.decision).toMatchObject({ mode: 'full', reason: 'direct-match' });
    expect(data).toEqual(runPack({ ...params, repoRoot: project, format: 'json' }));
  });

  it('can focus a symbol, without including arbitrary source text in its answer', async () => {
    const data = await call('pactmd_pack', { paths: ['src/cache.ts'], symbol: 'missingExport' });
    expect(data.evidence).toMatchObject({ symbol: 'missingExport', kind: 'unknown', refs: [] });
    expect(JSON.stringify(data)).not.toContain('export const TTL');
    expect(existsSync(path.join(project, '.pactmd'))).toBe(false);
  });

  it('pages actual scan findings without treating P0 findings as protocol errors', async () => {
    const a = await call('pactmd_scan', { limit: 1 });
    expect(a.totalFindings).toBe(2);
    expect((await call('pactmd_scan', { dryRun: true })).adjustments)
      .toMatchObject({ mode: 'preview', edits: [] });
    expect(a.nextOffset).toBe(1);
    const b = await call('pactmd_scan', { limit: 1, offset: a.nextOffset, snapshotId: a.snapshotId });
    expect(b.nextOffset).toBeNull();
    expect(a.findings).not.toEqual(b.findings);
    expect(JSON.stringify(a)).not.toContain('absolutePath');
  });

  it('uses in-root staged, working and baseline diffs and does not export ignored content', async () => {
    for (const [args, value] of [
      [{ staged: true }, 400], [{}, 500], [{ base: 'HEAD~1' }, 300], [{ since: 'HEAD~1' }, 300],
    ] as const) {
      const result = await call('pactmd_verify', args);
      expect(result.mode).toBe('context');
      expect(result.reviewPrompt).toContain(`+export const TTL = ${value}`);
      expect(result.reviewPrompt).not.toMatch(/OUTSIDE_CANARY|EXCLUDED_CANARY|NESTED_PRIVATE_CANARY|PRIOR_PRIVATE_CANARY|Hidden details/);
    }
    const unchanged = await call('pactmd_verify', { base: 'HEAD' });
    expect(unchanged).toMatchObject({ mode: 'skipped', gate: { passed: false } });
  });

  it('keeps nested ignores out of each tool and marks filtered comparisons', async () => {
    const checked = await call('pactmd_verify', { base: 'HEAD~1' });
    expect(checked.reviewPrompt).toContain('Partial review');
    for (const data of [
      checked, await call('pactmd_scan'), await call('pactmd_challenge'),
      await call('pactmd_pack', { paths: ['src/cache.ts', 'src/local.md'] }),
    ]) expect(JSON.stringify(data)).not.toContain('PRIVATE_CANARY');
  });

  it('reconstructs a zero-key review across pages without splitting a surrogate pair', async () => {
    const expected = await runChallenge({
      repoRoot: project, targetDoc: 'README.md', relatedSectionLimit: 5, context: true,
    });
    const prompt = expected.contextBundle!.reviewPrompt;
    const first = await call('pactmd_challenge', { doc: 'README.md', maxChars: prompt.indexOf('🐳') + 1 });
    expect(first.nextOffset).toBe(prompt.indexOf('🐳'));
    const content = readFileSync(path.join(project, 'README.md'), 'utf8');
    try {
      write('README.md', content + '\nNew revision.');
      const rest = await call('pactmd_challenge', { doc: 'README.md', offset: first.nextOffset, snapshotId: first.snapshotId });
      expect(String(first.reviewPrompt) + rest.reviewPrompt).toBe(prompt);
      expect(prompt).not.toContain('Hidden details');
      expect(rest.nextOffset).toBeNull();
      expect((await call('pactmd_challenge', { doc: 'README.md' })).reviewPrompt).toContain('New revision.');
    } finally {
      write('README.md', content);
    }
  });

  it('keeps interleaved targets pinned and rejects missing, foreign and evicted page IDs', async () => {
    const doc = 'README.md';
    const old = readFileSync(path.join(project, doc), 'utf8');
    const first = await call('pactmd_challenge', { doc, maxChars: 15 });
    const second = await call('pactmd_challenge', { doc: 'cache.md', maxChars: 15 });
    const offset = first.nextOffset;
    const wrong = async (args: Record<string, unknown>) => {
      const response = await client.callTool({ name: 'pactmd_challenge', arguments: args });
      expect(response.isError).toBe(true);
    };
    await wrong({ doc, offset });
    await wrong({ doc, offset, snapshotId: second.snapshotId });
    await wrong({ doc, offset: 0, snapshotId: first.snapshotId });
    try {
      write(doc, old + '\nChanged after the first page.');
      const rest = await call('pactmd_challenge', { doc, offset, snapshotId: first.snapshotId });
      expect(rest.snapshotId).toBe(first.snapshotId);
      expect(rest.responseTemplate).toEqual(first.responseTemplate);
      expect(rest.reviewPrompt).not.toContain('Changed after');
      for (let i = 0; i < 4; i++) await call('pactmd_challenge', { doc, maxChars: 25 });
      await wrong({ doc, offset, snapshotId: first.snapshotId });
    } finally {
      write(doc, old);
    }
  });

  it('binds scan and verify continuations to their own scopes', async () => {
    const scan = await call('pactmd_scan', { limit: 1 });
    const verify = await call('pactmd_verify', { maxChars: 25 });
    for (const [name, args] of [
      ['pactmd_scan', { offset: 1 }],
      ['pactmd_scan', { offset: 1, snapshotId: scan.snapshotId, dryRun: true }],
      ['pactmd_verify', { offset: verify.nextOffset, snapshotId: scan.snapshotId }],
      ['pactmd_verify', { offset: verify.nextOffset, snapshotId: verify.snapshotId, staged: true }],
    ] as const) expect((await client.callTool({ name, arguments: args })).isError).toBe(true);
    const next = await call('pactmd_verify', { offset: verify.nextOffset, snapshotId: verify.snapshotId });
    expect(next.responseTemplate).toEqual(verify.responseTemplate);
  });

  it('reports incomplete scans and explicitly scoped new files', async () => {
    const extras = ['SPEC.md', 'big.ts', 'src/fresh.ts'];
    try {
      write('SPEC.md', '# Tools\n\n| Tool | Inputs |\n| --- | --- |\n| `list_queue` | `mode` |');
      write('big.ts', 'x'.repeat(512 * 1024 + 1));
      write('src/fresh.ts', 'export const FRESH_VALUE = 42;');
      const checked = await call('pactmd_scan');
      expect(checked.coverageGaps).toMatchObject([{ ruleId: 'l1/interface-drift', skippedFiles: 1 }]);
      const normal = await call('pactmd_verify');
      expect(normal.untracked).toMatchObject({ total: 3, included: 0, omitted: 3 });
      expect(normal.reviewPrompt).not.toContain('FRESH_VALUE');
      const explicit = await call('pactmd_verify', { includeUntracked: true });
      expect(explicit.untracked).toMatchObject({ included: 2, omitted: 1 });
      expect(explicit.reviewPrompt).toContain('FRESH_VALUE');
      expect((await client.callTool({ name: 'pactmd_verify', arguments: {
        staged: true, includeUntracked: true,
      } })).isError).toBe(true);
    } finally {
      for (const name of extras) rmSync(path.join(project, name), { force: true });
    }
  });

  it('revalidates answers locally and refuses stale submissions even with a cached MCP page', async () => {
    const packet = await call('pactmd_verify', { staged: true });
    const review = packet.responseTemplate;
    const result = await call('pactmd_verify', { staged: true, review });
    expect(result).toMatchObject({ mode: 'review', findings: [], rejections: [] });
    expect((await client.callTool({ name: 'pactmd_verify', arguments: { review } })).isError).toBe(true);

    const doc = 'README.md';
    const first = await call('pactmd_challenge', { doc });
    const answer = { doc, review: first.responseTemplate };
    expect((await call('pactmd_challenge', answer)).mode).toBe('review');
    const content = readFileSync(path.join(project, doc), 'utf8');
    try {
      write(doc, content + '\nReview this new requirement.');
      const stale = await client.callTool({ name: 'pactmd_challenge', arguments: answer });
      expect(stale.isError).toBe(true);
    } finally {
      write(doc, content);
    }
    expect(existsSync(path.join(project, '.pactmd'))).toBe(false);
  });

  it('rejects path escapes, extra options and invalid refs and stays usable without persisting state', async () => {
    for (const [name, args] of [
      ['pactmd_pack', { paths: ['../outside.ts'] }],
      ['pactmd_pack', { maxTokens: 0 }],
      ['pactmd_challenge', { doc: 'C:\\elsewhere.md' }],
      ['pactmd_challenge', { doc: 'absent.md' }],
      ['pactmd_scan', { cwd: '..' }],
      ['pactmd_scan', { fix: true }],
      ['pactmd_verify', { llm: true }],
      ['pactmd_verify', { base: '--stat' }],
      ['pactmd_verify', { base: 'HEAD', staged: true }],
      ['pactmd_verify', { base: 'not-a-real-branch' }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name + JSON.stringify(args)).toBe(true);
    }
    expect((await call('pactmd_scan')).totalFindings).toBe(2);
    expect(existsSync(path.join(project, '.pactmd'))).toBe(false);
    expect(readFileSync(path.join(project, 'src/cache.ts'), 'utf8')).toBe('export const TTL = 500;\n');
  });
  it('keeps deep scans opt-in and revalidates local risk decisions in the same session', async () => {
    write('risk.md', '# Queue\n\nQueue must wait exactly 600 seconds.\n\n## Next\n\nTBD');
    const opts = { repoRoot:project, docPath:'risk.md', line:3 };
    const args = { paths:['risk.md'], auto:true };
    expect(JSON.stringify(await call('pactmd_pack',args))).toContain('600 seconds');
    const page = await call('pactmd_scan',{deep:true,limit:1});
    const mixed = await client.callTool({name:'pactmd_scan',arguments:{offset:1,snapshotId:page.snapshotId}});
    expect(mixed.isError).toBe(true);
    expect(JSON.stringify(await call('pactmd_scan',{deep:true}))).toContain('l1/empty-content');
    expect(JSON.stringify(await call('pactmd_scan'))).not.toContain('l1/empty-content');
    expect(existsSync(path.join(project,'.pactmd'))).toBe(false);
    traceImpact({...opts,confirm:traceImpact(opts).token});
    const guarded = await call('pactmd_pack',args);
    expect(JSON.stringify(guarded)).not.toContain('600 seconds');
    expect(guarded.riskWarnings).toBeDefined();
    write('risk.md', '# Queue\n\nQueue must wait exactly 300 seconds.');
    expect(JSON.stringify(await call('pactmd_pack',args))).toContain('300 seconds');
  });
});
