import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { estimateTokens, PackResultSchema, renderPack, runPack, type PackOptions } from '../src/index.js';

let repoRoot: string;
function write(file: string, body: string) {
  const location = path.join(repoRoot, file);
  mkdirSync(path.dirname(location), { recursive: true });
  writeFileSync(location, body);
}
const auto = (options: Partial<PackOptions> = {}) => runPack({
  repoRoot, paths: ['src/priority.ts'], auto: true, ...options,
});

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-auto-'));
  write('src/priority.ts', 'export const priority = 1;');
});
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

describe('adaptive pack', () => {
  it('keeps the default contract stable and skips empty requests', () => {
    const plain = auto({ auto: false });
    expect(plain).not.toHaveProperty('decision');
    expect(renderPack(plain)).not.toMatch(/Auto |skipped/);
    const skipped = auto();
    expect(skipped.decision).toEqual({ mode: 'skip', reason: 'no-context' });
    expect(skipped.estimatedTokens).toBe(estimateTokens(renderPack(skipped)));
    expect(skipped.sections).toEqual([]);
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
  });

  it('abstains on a single weak word, but retains actual mandates and scoped rules', () => {
    write('notes.md', '# News\n\nThe feature was a high priority last summer.');
    expect(auto().decision).toEqual({ mode: 'skip', reason: 'weak-match' });
    write('notes.md', '# News\n\nQueue priority MUST be positive.');
    expect(auto().decision?.mode).toBe('compact');
    expect(renderPack(auto())).toContain('MUST be positive');
    write('API.md', '---\nscope: ["src/**"]\n---\n# API\n\nKeep IDs stable.');
    expect(auto().decision).toEqual({ mode: 'full', reason: 'scoped-rules' });
    expect(renderPack(auto())).toContain('Keep IDs stable.');
  });

  it('uses the caller budget for one intact rule when compact would omit all guidance', () => {
    const rule = 'Priority MUST preserve ' + 'each original value '.repeat(100) + 'in full.';
    write('guide.md', '# Priority\n\n' + rule);
    const result = auto({ format: 'md', maxTokens: 720 });
    expect(result.decision).toEqual({ mode: 'full', reason: 'compact-overflow' });
    expect(result.sections[0]?.content).toBe(rule);
    expect(result.estimatedTokens).toBe(estimateTokens(renderPack(result, 'md')));
    expect(result.estimatedTokens).toBeLessThanOrEqual(720);
    const tight = auto({ format: 'md', maxTokens: 400 });
    expect(tight.sections).toEqual([]);
    expect(tight.estimatedTokens).toBe(estimateTokens(renderPack(tight, 'md')));
  });

  it('does not amplify weak matches when multiple file paths are supplied', () => {
    write('notes.md', '# News\n\nThe feature was a high priority last summer.');
    const paths = ['src/priority.ts', 'src/other.ts'];
    expect(auto({ paths }).decision?.mode).toBe('skip');
    write('notes.md', '# Priority\n\nPriority must stay positive.');
    expect(auto({ paths }).decision?.reason).toBe('multiple-targets');
  });

  it('promotes current phases and direct paths, without exposing ignored sources', () => {
    write('AGENTS.md', '`lab/phase.md` defines the active phase.');
    write('lab/phase.md', '## Current Stage\n\nRelease tests only.');
    expect(auto().decision?.reason).toBe('scoped-rules');
    expect(renderPack(auto())).toContain('Release tests only.');
    write('AGENTS.md', '');
    write('guide.md', '# Scale\n\nInspect `src/priority.ts` before editing.\n\nSecret <!-- pactmd-ignore: skip -->');
    expect(auto().decision?.reason).toBe('direct-match');
    expect(renderPack(auto())).not.toContain('Secret');
    write('.gitignore', 'src/priority.ts\n');
    expect(auto().decision?.mode).toBe('skip');
    expect(() => auto({ paths: ['../other'] })).toThrow(/inside the repository/);
  });

  it('keeps a real generator include as direct evidence without changing ordinary pack', () => {
    write('samples/small/demo.py', 'print("hidden source body")');
    write('guide/en/usage.md', '# Usage\n\nKeep the fallback for earlier releases.\n\n{* ../../../../samples/small/demo.py hl[1] *}');
    const paths = ['samples/small/demo.py'];
    const plain = auto({ paths, auto: false });
    const result = auto({ paths });
    expect(result.decision?.reason).toBe('direct-match');
    expect(renderPack(result)).toContain('Keep the fallback');
    expect(renderPack(result)).not.toMatch(/hidden source body|hl\[1\]/);
    expect(auto({ paths, auto: false })).toEqual(plain);
  });

  it('uses exact local links and ignores foreign links and ignored includes', () => {
    write('lib/a.ts', 'export const value = 1;');
    const paths = ['lib/a.ts'];
    write('docs/guide.md', '# Guide\n\nSee [usage](../lib/a.ts#entry) for the rule.');
    expect(auto({ paths }).decision?.reason).toBe('direct-match');
    write('docs/guide.md', '# Guide\n\nSee [usage](https://example.org/lib/a.ts).\n\n{* ../lib/a.ts *} <!-- pactmd-ignore: private -->');
    expect(auto({ paths }).decision?.reason).not.toBe('direct-match');
    write('docs/guide.md', '# Guide\n\nExample\n\n{* ../../different/a.ts *}');
    expect(auto({ paths }).decision?.reason).not.toBe('direct-match');
  });

  it('retains an explicit symbol and registration differences even for a single file', () => {
    write('src/server.ts', 'svc.registerTool("priority", { inputSchema: { value: z.number() } }, apply);');
    write('SPEC.md', '# Tools\n\n| Tool | Inputs |\n|---|---|\n| `priority` | `value`, `mode?` |');
    const entry = auto({ paths: ['src/server.ts'] });
    expect(entry.decision).toEqual({ mode: 'full', reason: 'public-interface' });
    expect(entry.evidence?.warnings.join(' ')).toContain('mode');
    expect(auto({ symbol: 'unknown' }).decision).toEqual({ mode: 'full', reason: 'requested-symbol' });
  });

  it('keeps explicit rules despite a small budget and rejects an invalid budget even when empty', () => {
    expect(() => auto({ maxTokens: 0 })).toThrow();
    write('AGENTS.md', 'INV-01: Never change the ledger.');
    const result = auto({ maxTokens: 3 });
    expect(result.decision).toMatchObject({ mode: 'compact', reason: 'global-rules' });
    expect(result.overBudget).toBe(true);
    expect(result.invariants[0]?.id).toBe('INV-01');
    expect(result.estimatedTokens).toBe(estimateTokens(renderPack(result)));
  });

  it.each(['md', 'text', 'json'] as const)('budgets the actual %s payload and limits weakly related material', (format) => {
    for (let i = 0; i < 8; i++) write('guide' + i + '.md', '# Priority\n\nPriority guidance ' + i + '. ' + 'context '.repeat(47));
    const compact = auto({ format });
    expect(compact.decision?.mode).toBe('compact');
    expect(compact.sections.length).toBeGreaterThan(0);
    expect(compact.sections.length).toBeLessThanOrEqual(2);
    expect(compact.estimatedTokens).toBeLessThan(auto({ format, auto: false }).estimatedTokens);
    expect(compact.estimatedTokens).toBeLessThanOrEqual(format === 'json' ? 500 : 360);
    for (const maxTokens of [7, 180, 1200]) {
      const r = auto({ format, maxTokens });
      expect(PackResultSchema.parse(r)).toEqual(r);
      expect(r.estimatedTokens).toBe(estimateTokens(renderPack(r, format)));
      expect(r.overBudget).toBe(r.estimatedTokens > maxTokens);
    }
  });
});
