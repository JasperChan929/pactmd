import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ParseCache, checkImpacts, renderPack, runPack, traceImpact } from '../src/index.js';
import { measurePack } from '../src/pack/render.js';

const scenario = JSON.parse(readFileSync(new URL('../../../fixtures/impact.json', import.meta.url), 'utf8'));
const original = scenario.docs['rules.md'] as string;
let repoRoot: string;
const file = (doc: string) => path.join(repoRoot, doc);
const write = (doc: string, text: string) => writeFileSync(file(doc), text);
const preview = () => traceImpact({ repoRoot, ...scenario.source });
const confirm = () => traceImpact({ repoRoot, ...scenario.source, confirm: preview().token });
beforeEach(() => {
  repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-impacts-'));
  for (const [name,text] of Object.entries(scenario.docs)) write(name, String(text));
});
afterEach(() => rmSync(repoRoot,{ recursive: true, force: true }));

describe('impact of one selected statement', () => {
  it('returns shortest explainable paths including same-doc references, cycles and copies', () => {
    const trace = preview();
    expect(trace.affected.map(x => [x.docPath, x.line, x.relation, x.depth]).sort())
      .toEqual([...scenario.expected].sort());
    expect(trace.affected.find(x => x.docPath === 'plan.md')!.via.docPath).toBe('design.md');
    expect(JSON.stringify(trace)).not.toContain('NEVER_EXPOSE');
    expect(existsSync(file('.pactmd'))).toBe(false);
    for (const docPath of ['history.md','example.md','ignored.md','../outside.md']) {
      expect(() => traceImpact({ repoRoot, docPath, line: 3 })).toThrow();
    }
  });

  it('keeps section links apart from file references and handles headings and escaped targets', () => {
    write('more.md', '[all](rules.md)\n\n[log](rules.md#independent)\n\n[exact](rules%2Emd#capacity)');
    expect(preview().affected.filter(x => x.docPath === 'more.md').map(x => x.line).sort()).toEqual([1,5]);
    expect(() => traceImpact({repoRoot, docPath: 'rules.md', line: 1})).toThrow();
    expect(() => traceImpact({repoRoot, docPath: 'rules.md', line: 0})).toThrow();
  });

  it('follows short numeric claims, refuses ambiguous confirmation, and checks newly added copies', () => {
    const source = '最大并发为 1000。';
    write('rules.md', '# Sizing\n\n' + source + '\n\n' + source);
    expect(preview().ambiguous).toBe(true);
    expect(() => confirm()).toThrow(/Ambiguous/);
    write('rules.md', '# Sizing\n\n' + source);
    confirm();
    write('rules.md', '# Sizing\n\n最大并发为 100。');
    write('later.md', source);
    expect(checkImpacts({repoRoot}).cases[0]!.pending).toContainEqual({docPath:'later.md', line:1});
  });

  it('invalidates stale confirmations and never infers truth from a copy', () => {
    const before = preview();
    write('copy.md', 'A different claim.');
    expect(() => traceImpact({ repoRoot, ...scenario.source, confirm: before.token })).toThrow(/changed|stale/i);
    expect(existsSync(file('.pactmd'))).toBe(false);
    expect(checkImpacts({repoRoot}).cases).toHaveLength(0);
  });

  it('keeps other statements in the same document, warns on related content and preserves budgets', () => {
    const parseCache = new ParseCache();
    const pack = (target: string) => runPack({repoRoot, paths: [target], parseCache, auto: true, format: 'json'});
    expect(JSON.stringify(pack('rules.md'))).toContain('1000 concurrent');
    confirm();
    const state = readFileSync(file('.pactmd/impact.json'),'utf8');
    expect(state).not.toContain('1000 concurrent');
    const protectedPack = pack('rules.md');
    expect(JSON.stringify(protectedPack)).not.toContain('1000 concurrent');
    expect(JSON.stringify(protectedPack)).toContain('audit log');
    expect(protectedPack.riskWarnings?.length).toBeGreaterThan(0);
    expect(protectedPack.estimatedTokens).toBe(measurePack(protectedPack,'json'));
    expect(renderPack(pack('plan.md'))).toMatch(/review/i);
    expect(pack('copy.md').riskWarnings?.length).toBeGreaterThan(0);
    expect(JSON.stringify(pack('copy.md'))).toContain('1000 concurrent');
    write('rules.md','\n\n'+original);
    expect(JSON.stringify(pack('rules.md'))).not.toContain('1000 concurrent');
    expect(readFileSync(file('.pactmd/impact.json'),'utf8')).toBe(state);
  });

  it('preserves explicit invariants and surfaces a conflict even with a tiny budget', () => {
    write('AGENTS.md','# Policy\n\nINV-01: Always use 1000 jobs.');
    const opts = {repoRoot, docPath:'AGENTS.md',line:3};
    traceImpact({...opts,confirm:traceImpact(opts).token});
    const pack = runPack({repoRoot,paths:['other.md'],maxTokens:2,auto:true});
    expect(pack.overBudget).toBe(true);
    expect(pack.invariants[0]!.id).toBe('INV-01');
    expect(renderPack(pack)).toMatch(/conflict/i);
  });

  it('keeps downstream work open after correction and requires a fresh resolution receipt', () => {
    confirm();
    write('rules.md',original.replace('1000','100'));
    const current = checkImpacts({repoRoot}).cases[0]!;
    expect(current.sourcePresent).toBe(false);
    expect(current.pending.some(x => x.docPath === 'copy.md')).toBe(true);
    expect(JSON.stringify(runPack({repoRoot, paths:['rules.md']}))).toContain('100 concurrent');
    expect(current.resolveToken).toBeTruthy();
    write('copy.md','Updated guidance.');
    expect(() => checkImpacts({repoRoot,resolve:current.resolveToken!})).toThrow(/changed|stale/i);
    const next = checkImpacts({repoRoot}).cases[0]!;
    checkImpacts({repoRoot,resolve:next.resolveToken!});
    expect(checkImpacts({repoRoot}).cases).toHaveLength(0);
  });

  it('keeps separate cases for multiple errors and rejects corrupted state', () => {
    confirm();
    const opts = {repoRoot,docPath:'rules.md',line:11};
    traceImpact({...opts,confirm:traceImpact(opts).token});
    expect(checkImpacts({repoRoot}).cases).toHaveLength(2);
    write('.pactmd/impact.json','{');
    expect(() => runPack({repoRoot, paths:['rules.md']})).toThrow(/impact/i);
    expect(() => confirm()).toThrow(/impact/i);
    expect(readFileSync(file('.pactmd/impact.json'),'utf8')).toBe('{');
  });
});
