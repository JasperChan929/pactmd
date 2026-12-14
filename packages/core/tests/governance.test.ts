import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as graph from '../src/impact/graph.js';
import * as quality from '../src/rules/l1-content.js';
import { loadTriage, ParseCache, runPack, runScan, traceImpact } from '../src/index.js';

let repoRoot: string;
function write(doc: string, text: string) {
  const file = path.join(repoRoot, doc);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}
beforeEach(() => { repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-quality-')); });
afterEach(() => rmSync(repoRoot, { recursive: true, force: true }));
const rule = '每个账户每分钟最多可以请求 1000 次，超出限制后必须等待一分钟再重试。';
const deep = () => runScan({ repoRoot, deep: true }).findings;

describe('explicit document quality audit', () => {
  it('separates repeats within a section, repeated bodies and copies across folders', () => {
    const text = '# Limits\n\n' + rule + '\n\n' + rule + '\n\n## Modes\n\n' + rule;
    write('guide.md', text);
    write('docs/current.md', '# Other\n\n' + rule);
    write('guide2.md', '# Other\n\n' + rule);
    expect(runScan({ repoRoot }).findings).toHaveLength(0);
    const issues = deep();
    expect(issues.some(f => f.ruleId === 'l1/repeated-content' && f.docPath === 'guide.md')).toBe(true);
    expect(issues.some(f => f.ruleId === 'l1/duplicate-file')).toBe(true);
    expect(issues.every(f => f.suggestedAction.type === 'manual_review')).toBe(true);
    expect(readFileSync(path.join(repoRoot, 'guide.md'), 'utf8')).toBe(text);
    expect(existsSync(path.join(repoRoot, '.pactmd'))).toBe(false);
  });

  it('gives a single repeat signal per body, stable across line shifts', () => {
    const body = '## Policy\n\n' + rule + '\n\n## Policy\n\n' + rule;
    write('rules.md', body);
    const found = deep();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ ruleId: 'l1/repeated-content', lineRange: [7, 7] });
    expect(found[0]!.codeEvidence).toContain('rules.md:3');
    write('rules.md', '\n\n' + body);
    expect(deep()[0]!.fingerprint).toBe(found[0]!.fingerprint);
    write('rules.md', '# Policy\n\n' + (rule + '\n\n').repeat(1000));
    expect(deep()).toHaveLength(1);
  });

  it('finds duplicate sections composed of short paragraphs without reporting boilerplate', () => {
    const body = 'Queue processing is serial.\n\nDo not overlap batches.';
    write('steps.md', '# A\n\n' + body + '\n\n# B\n\n' + body);
    const boilerplate = ['- **AND** no additional requests must run while the current job is pending.',
      '- [Guide](https://example.org/reference/long-title)',
      '- **Type:** `string | boolean | string[] | undefined`'].join('\n');
    write('nav.md', boilerplate + '\n\n' + boilerplate);
    expect(deep().map(f => f.docPath)).toEqual(['steps.md']);
  });

  it('reports truly empty leaves, blank documents and bare placeholders', () => {
    write('blank.md', '');
    write('tasks.md', '# Tasks\n\n## Pending\n\nTBD\n\n## Empty\n\n## Used\n\nDo this.');
    write('parent.md', '# Intro\n\n## Child\n\n```ts\nconst x = 42;\n```');
    const issues = deep();
    expect(issues.map(f => [f.docPath,f.lineRange[0]])).toEqual([['blank.md',1],['tasks.md',5],['tasks.md',7]]);
    expect(issues.every(f => f.ruleId === 'l1/empty-content')).toBe(true);
  });

  it('respects legitimate scopes, examples, ignored lines, archived records and tiny recurring labels', () => {
    write('docs/history.md', '---\npactmd: immutable\n---\n' + rule);
    write('docs/templates/example.md', rule);
    write('notes.md', '# Notes\n\n' + rule + '\n\n' + rule + ' <!-- pactmd-ignore: private -->\n\n' +
      '## Example\n\n' + rule + '\n\n## Small\n\nYes.\n\nYes.\n\n## Historical\n\n```\n' + rule + '\n```');
    write('docs/scoped.md', '---\nscope: ["app/**"]\n---\n' + rule);
    write('docs/skip.md', '# Ignore <!-- pactmd-ignore -->\n\n' + rule);
    expect(deep()).toEqual([]);
  });

  it('enforces root registration only when enabled, and accepts exact allowed names', () => {
    write('ok.md', rule);
    write('rogue.md', 'Check the source.');
    write('sub/note.md', 'Another text.');
    expect(runScan({ repoRoot }).findings).toHaveLength(0);
    write('pactmd.config.yaml', 'rules:\n  unregisteredDoc: true\n  allowedRootDocs: [ok.md]\n');
    expect(runScan({ repoRoot }).findings.map(f => [f.ruleId,f.docPath]))
      .toEqual([['l1/unregistered-doc','rogue.md']]);
  });
  it('does not enter global analysis in routine scans or packs, even with an open case', () => {
    write('a.md', rule);
    const audit = vi.spyOn(quality, 'runContentAudit');
    const trace = vi.spyOn(graph, 'impactGraph');
    try {
      const opts = {repoRoot, docPath:'a.md', line:1};
      traceImpact({...opts, confirm:traceImpact(opts).token});
      expect(trace).toHaveBeenCalledTimes(2);
      trace.mockClear();
      runScan({repoRoot});
      const parseCache = new ParseCache();
      runPack({repoRoot,paths:['a.md'],parseCache});
      write('a.md', 'Keep the new limit at 80.');
      const current = runPack({repoRoot,paths:['a.md'],parseCache});
      expect(JSON.stringify(current)).toContain('new limit at 80');
      expect(trace).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
      deep();
      expect(audit).toHaveBeenCalledTimes(1);
    } finally {
      trace.mockRestore();
      audit.mockRestore();
    }
  });

  it('revalidates deep reports in triage and rejects a resolved repeat', () => {
    write('guide.md', rule + '\n\n' + rule);
    const findings = deep();
    expect(loadTriage(repoRoot,{findings}).findings).toHaveLength(1);
    write('guide.md', rule);
    expect(loadTriage(repoRoot,{findings}).rejected).toBe(1);
  });

  it('reports real document progress without exposing filenames', () => {
    write('first.md', 'Queue details');
    write('next.md', 'Other topics');
    const samples: number[][] = [];
    runScan({ repoRoot, deep: true, onProgress: (n,total) => samples.push([n,total]) });
    expect(samples).toEqual([[0,2],[1,2],[2,2]]);
  });

  it('keeps deep checks out of hooks, artifact scans and write operations', () => {
    for (const option of [{ staged: true }, { artifact: 'release' }, { fix: true }, { persistIndex: true }]) {
      expect(() => runScan({ repoRoot, deep: true, ...option })).toThrow(/deep/);
    }
  });
});
