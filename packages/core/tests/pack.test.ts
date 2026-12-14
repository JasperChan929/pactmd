import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  estimateTokens, PackResultSchema, renderPack, runPack, runScan,
} from '../src/index.js';

let repoRoot: string;
function write(file: string, content: string) {
  const target = path.join(repoRoot, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}
function git(...args: string[]) {
  execFileSync('git', ['-c', 'user.email=tests@example.org', '-c', 'user.name=pack-test', ...args],
    { cwd: repoRoot, stdio: 'pipe' });
}

beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-pack-'));
  write('AGENTS.md', '# Rules\n\n- **INV-01**: Never publish secrets.\n  This includes logs.\n- INV-02: Test changes.');
});
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));

describe('pack', () => {
  it('pins declarations, excludes references and respects document and line isolation', () => {
    write('CLAUDE.md', '- INV-02: Test changes.\n- INV-03: Validate input.');
    write('docs/auth.md', [
      '# Auth', 'See INV-07 for details.', 'Real authentication policy.',
      'Hidden auth line <!-- pactmd-ignore: internal -->', '', '## Ignored <!-- pactmd-ignore: hidden -->',
      'INV-09: Relic', '', '```md', 'INV-10: Example', '```',
    ].join('\n'));
    for (const [i, meta] of ['authority: derived', 'authority: history', 'pactmd: ignore', 'pactmd: immutable'].entries()) {
      write(`docs/auth${i}.md`, `---\n${meta}\n---\nINV-19: Hidden auth instructions`);
    }
    write('.pactmd/scratch/auth.md', 'INV-21: Hidden scratch');
    write('PLAN.md', '# Auth\n\n- [x] Auth done\n- [ ] Auth pending');
    const result = runPack({ repoRoot, paths: ['src/auth.ts'] });
    expect(result.invariants.map((inv) => inv.id)).toEqual(['INV-01', 'INV-02', 'INV-03']);
    expect(result.invariants[0]?.content).toContain('This includes logs.');
    expect(result.invariants[0]?.lineRange).toEqual([3, 4]);
    const output = renderPack(result, 'md');
    expect(output).toContain('Real authentication policy');
    expect(output).toContain('Auth pending');
    expect(output).not.toMatch(/Hidden|Relic|Auth done|Example/i);
    expect(output.indexOf('INV-01')).toBeLessThan(output.indexOf('Related sections'));
    expect(existsSync(path.join(repoRoot, '.pactmd/index.json'))).toBe(false);
  });

  it('prioritizes scope over keyword matches for files, directories and planned paths', () => {
    write('src/api/auth.ts', 'never put this source code in a contract');
    write('docs/api.md', '---\nscope: ["src/api/**/*.ts"]\n---\n# Auth\n\n- INV-10: API must validate inputs.');
    write('src/api/AGENTS.md', '# Local\n\n- INV-20: Use local tests.');
    write('docs/other.md', '---\nscope: ["src/web/**"]\n---\n# Auth\n\n- INV-30: Auth web only.');
    write('design.md', '# Validation\n\nUse `src/api/auth.ts` to check tokens.');
    const fromFile = runPack({ repoRoot, paths: ['.\\src\\api\\auth.ts', 'src/api/auth.ts'] });
    expect(fromFile.targetCount).toBe(1);
    expect(fromFile.sections.map((s) => s.tier)).toEqual([1, 1, 2]);
    expect(fromFile.sections.at(-1)?.matchReasons).toContain('exact-path:src/api/auth.ts');
    for (const target of ['src/api/', path.join(repoRoot, 'src/api/auth.ts'), 'src/api/future.ts']) {
      const result = runPack({ repoRoot, paths: [target] });
      expect(result.invariants).toHaveLength(2);
      expect(result.sections[0]?.tier).toBe(1);
      expect(renderPack(result)).toContain('INV-10');
      expect(renderPack(result)).toContain('INV-20');
      expect(renderPack(result)).not.toMatch(/INV-30|never put this/);
    }
    expect(renderPack(runPack({ repoRoot, paths: ['src/web/auth.ts'] }))).not.toMatch(/INV-10|INV-20/);
    expect(() => runPack({ repoRoot, paths: ['../outside'] })).toThrow(/inside the repository/);
  });

  it.each(['json', 'md', 'text'] as const)('budgets the actual %s payload, selecting an intact paragraph', (format) => {
    write('pactmd.config.yaml', 'packMaxTokens: 320');
    write('docs/auth.md', '# Auth\n\n' + 'background '.repeat(2000) + '\n\nAuth MUST validate every request.\n');
    const result = runPack({ repoRoot, paths: ['src/auth.ts'], format });
    expect(result.maxTokens).toBe(320);
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]).toMatchObject({
      content: 'Auth MUST validate every request.', excerpt: true, lineRange: [5, 5],
    });
    expect(result.estimatedTokens).toBe(estimateTokens(renderPack(result, format)));
    expect(result.estimatedTokens).toBeLessThanOrEqual(320);
    expect(PackResultSchema.parse(result)).toEqual(result);
    const overflow = runPack({ repoRoot, paths: ['src/auth.ts'], format, maxTokens: 5 });
    expect(overflow.overBudget).toBe(true);
    expect(overflow.invariants).toEqual(result.invariants);
    expect(overflow.sections).toHaveLength(0);
    expect(overflow.estimatedTokens).toBe(estimateTokens(renderPack(overflow, format)));
  });

  it('returns a stable top five even across repeated calls and does not replace the radar baseline', () => {
    runScan({ repoRoot, persistIndex: true });
    const index = path.join(repoRoot, '.pactmd/index.json');
    const baseline = readFileSync(index, 'utf8');
    for (let i = 0; i < 8; i++) write(`rules/cache${i}.md`, `# Cache\n\nCache policy ${i}.`);
    const pack = runPack({ repoRoot, paths: ['src/cache.ts', 'src/store.py'] });
    expect(pack.maxTokens).toBe(1200);
    expect(pack.sections).toHaveLength(5);
    expect(pack.omittedSections).toBe(3);
    expect(runPack({ repoRoot, paths: ['src/store.py', 'src/cache.ts'] })).toEqual(pack);
    expect(readFileSync(index, 'utf8')).toBe(baseline);
    expect(runScan({ repoRoot, persistIndex: false }).radar.discoveries).toHaveLength(8);
  });

  it('omits navigation and weak project-name hits and selects translated pages once', () => {
    write('docs/en/routing.md', '# Routes { #routes }\n\nRouter policy in English.');
    write('docs/fr/routing.md', '# Routage { #routes }\n\nPolitique du routeur.');
    write('docs/map.md', '# Routing\n\n- [Routing](./en/routing.md)');
    write('README.md', '# Widget\n\nUnrelated release announcement.');
    const result = runPack({ repoRoot, paths: ['widget/routing/index.ts'] });
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]?.docPath).toMatch(/^docs\/(en|fr)\/routing\.md$/);
  });

  it('keeps differing definitions visible and discards duplicate declarations and sections', () => {
    write('CLAUDE.md', '- INV-02: Test changes.\n- INV-02: Different instruction.');
    write('src/test.ts', '');
    write('a.md', '# Notes\n\nValidate `src/test.ts`.');
    write('b.md', '---\nscope: [src/**]\n---\n# Rules\n\nValidate `src/test.ts`.');
    const result = runPack({ repoRoot, paths: ['src/test.ts'] });
    expect(result.invariants.map((i) => i.id)).toEqual(['INV-01', 'INV-02', 'INV-02']);
    expect(result.sections.map((section) => section.docPath)).toEqual(['b.md']);
  });

  it('falls back to globals outside Git and detects staged, unstaged and untracked files in Git', () => {
    expect(runPack({ repoRoot })).toMatchObject({ source: 'none', sections: [] });
    git('init');
    write('docs/rules.md', '---\nscope: ["src/**"]\n---\nFollow module rules.');
    write('src/a.ts', 'old');
    git('add', '.');
    git('commit', '-m', 'base');
    expect(runPack({ repoRoot })).toMatchObject({ source: 'none', sections: [] });
    write('src/b.ts', 'staged');
    git('add', 'src/b.ts');
    write('src/a.ts', 'modified');
    write('src/c.ts', 'untracked');
    write('.pactmd/scratch/auth.md', 'not a target');
    const pack = runPack({ repoRoot });
    expect(pack).toMatchObject({ source: 'git', targetCount: 3 });
    expect(pack.sections[0]?.tier).toBe(1);
    expect(pack.sections[0]?.matchReasons).toEqual([
      'scope-match:src/a.ts', 'scope-match:src/b.ts', 'scope-match:src/c.ts',
    ]);
  });
});
