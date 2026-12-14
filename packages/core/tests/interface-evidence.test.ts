import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { estimateTokens, PackResultSchema, renderPack, runPack, runScan } from '../src/index.js';

let repoRoot: string;
function write(file: string, contents: string) {
  const target = path.join(repoRoot, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}
function git(...args: string[]) {
  execFileSync('git', ['-c', 'user.name=pactmd', '-c', 'user.email=pactmd@example.org', ...args], { cwd: repoRoot });
}
const contract = [
  '# Public tools', '', '| Tool | Inputs | Output |', '| --- | --- | --- |',
  '| `load_queue` | `id`, `priority?` | `cursor` |',
].join('\n');
const server = (input: string) => [
  '// server.registerTool("load_queue", {inputSchema: {}}, fake)',
  'const sample = `server.registerTool("load_queue", {})`;',
  'server.registerTool("load_queue", {',
  '  description: "example } // /* never invoke",',
  '  inputSchema: ' + input + ',',
  '}, async (args) => handlers.loadQueue(args));',
].join('\n');
const fields = '{ id: z.string(), count: z.number().max(LIMIT).default(4) }';
const scan = (staged = false) => runScan({ repoRoot, persistIndex: false, staged })
  .findings.filter((f) => f.category === 'interface_drift');
const pack = (symbol?: string, target = 'src/index.ts') => runPack({ repoRoot, paths: [target], symbol, format: 'json' });

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-interfaces-'));
  write('SPEC.md', contract);
  write('src/index.ts', 'export { LoadQueueInputSchema } from "./handlers.js";');
  write('src/server.ts', server(fields));
  write('src/handlers.ts', [
    'const LIMIT = 17;',
    'const QueueBase = z.object({ id: z.string(), priority: z.number().optional() });',
    'const LoadQueueInputSchema = QueueBase.extend({ count: z.number() });',
    'const api = { async loadQueue(raw) {',
    '  return LoadQueueInputSchema.parse(raw);',
    '} };',
    'const wrapper = [1, loadQueue({id:"example"})];',
  ].join('\n'));
  write('src/api.test.ts', 'await client.callTool({ name:"load_queue", arguments:{} });');
});
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

describe('public contract evidence', () => {
  it('follows a barrel to its registration, numeric limit, handler, base schema and test', () => {
    const result = pack();
    const proof = result.evidence!;
    expect(proof.symbol).toBe('load_queue');
    expect(proof.refs.map((r) => [r.role, r.line])).toEqual([
      ['spec', 5], ['registration', 3], ['constant', 1], ['handler', 4], ['schema', 3], ['schema', 2], ['test', 1],
    ]);
    expect(proof.refs[1]?.detail).toContain('count.max=LIMIT');
    expect(proof.refs[2]?.detail).toBe('LIMIT=17');
    expect(proof.warnings.join(' ')).toContain('priority');
    expect(proof.warnings.join(' ')).not.toContain('cursor');
    expect(renderPack(result)).not.toContain('never invoke');
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
  });

  it('emits a review-only, line-independent finding, then clears it when the public schema matches', () => {
    const original = scan();
    expect(original).toHaveLength(1);
    expect(original[0]).toMatchObject({ docPath: 'SPEC.md', lineRange: [5, 5],
      source: 'deterministic', severity: 'P2', suggestedAction: { type: 'manual_review' } });
    write('SPEC.md', '\n\n' + contract);
    expect(scan()[0]?.fingerprint).toBe(original[0]!.fingerprint);
    write('src/server.ts', server('z.object({id:z.string(), priority:z.number()})'));
    expect(scan()).toEqual([]);
    expect(pack().evidence?.warnings.join(' ')).not.toContain('priority');
  });

  it.each(['{ ...shared, id: z.string() }', 'createSchema()', 'shared.shape', '{ [key]: value }'])(
    'abstains on dynamic schema %s', (input) => {
      write('src/server.ts', server(input));
      expect(scan()).toEqual([]);
      expect(pack().evidence?.warnings.join(' ')).toMatch(/unresolved/);
    },
  );

  it('respects ignored files, scoped docs, duplicate registrations and inline ignores', () => {
    write('src/other.ts', server(fields));
    expect(scan()).toEqual([]);
    expect(pack('load_queue').evidence?.warnings.join(' ')).toContain('Multiple');
    write('.gitignore', 'src/other.ts\nsrc/api.test.ts\n');
    expect(scan()).toHaveLength(1);
    expect(pack().evidence?.warnings.join(' ')).toMatch(/Not located: test/);
    write('SPEC.md', contract + ' <!-- pactmd-ignore: deferred -->');
    expect(scan()).toEqual([]);
    write('SPEC.md', '---\nscope: ["other/**"]\n---\n' + contract);
    expect(pack('load_queue').evidence?.refs.some((r) => r.role === 'spec')).toBe(false);
    expect(scan()).toEqual([]);
    write('pactmd.config.yaml', 'exclude: ["src/server.ts"]');
    expect(pack('load_queue').evidence?.refs.some((r) => r.role === 'registration')).toBe(false);
  });

  it('preserves coverage when a large project has many unrelated scripts', () => {
    for (let i = 0; i < 200; i++) write('src/part' + i + '.ts', 'export const count = 1');
    expect(scan()).toHaveLength(1);
    write('src/other.ts', server(fields));
    expect(scan()).toEqual([]);
  });

  it('explains conservative abstention for an oversized script in the working tree and index', () => {
    git('init');
    expect(scan()).toHaveLength(1);
    write('extra.ts', 'x'.repeat(512 * 1024 + 1));
    git('add', '.');
    for (const staged of [false, true]) {
      const result = runScan({ repoRoot, staged });
      expect(result.coverageGaps).toEqual([{
        ruleId: 'l1/interface-drift', checkedFiles: 3, skippedFiles: 1, reason: 'source-limit-or-unreadable',
      }]);
      expect(result.findings.filter(f => f.category === 'interface_drift')).toEqual([]);
    }
  });

  it('uses the Git index for a code-only regression even when already fixed in the working tree', () => {
    git('init');
    const good = server('{ id: z.string(), priority: z.number() }');
    write('src/server.ts', good);
    git('add', '.');
    git('commit', '-m', 'initial');
    write('src/server.ts', server(fields));
    git('add', 'src/server.ts');
    write('src/server.ts', good);
    expect(scan()).toEqual([]);
    expect(scan(true)).toHaveLength(1);
  });

  it.each(['md', 'json', 'text'] as const)('measures the delivered %s budget and always retains explicit invariants', (format) => {
    write('AGENTS.md', 'INV-01: Never publish raw events.');
    for (const maxTokens of [5, 160, 340, 1200]) {
      const result = runPack({ repoRoot, paths: ['src/index.ts'], maxTokens, format });
      expect(PackResultSchema.parse(result)).toEqual(result);
      expect(result.invariants[0]?.id).toBe('INV-01');
      expect(estimateTokens(renderPack(result, format))).toBe(result.estimatedTokens);
      if (maxTokens === 5) expect(result.overBudget).toBe(true);
      else expect(result.estimatedTokens).toBeLessThanOrEqual(maxTokens);
    }
  });

  it('provides literal route, CLI, config and Python references without exposing bodies', () => {
    write('src/api.ts', 'router.post("/publish", submit);\nfunction submit(payload) { return "PRIVATE_DATA"; }');
    write('src/cli.ts', 'cli.command("ship <file>").option("-d, --dry-run").action(submit);');
    write('src/config.ts', 'export const AppSchema = z.object({ region: z.string() });');
    write('src/cli.py', 'preview = parser.add_parser("preview")\npreview.add_argument("--source")');
    expect(pack('/publish', 'src/api.ts').evidence?.refs.map((r) => r.role)).toEqual(['registration', 'handler']);
    expect(pack('ship', 'src/cli.ts').evidence?.refs[0]?.detail).toContain('--dry-run');
    expect(pack('AppSchema', 'src/config.ts').evidence?.refs[0]?.detail).toContain('region');
    expect(pack('preview', 'src/cli.py').evidence?.refs[0]?.detail).toContain('--source');
    expect(renderPack(pack('/publish', 'src/api.ts'))).not.toContain('PRIVATE_DATA');
    expect(() => pack('../outside')).toThrow();
  });
});
