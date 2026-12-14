import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildPack, loadWorkspaceSnapshot, ParseCache, runPack, runPackAsync, runScan, runScanAsync,
} from '../src/index.js';

let repoRoot: string;
const write = (key: string, text: string) => {
  const file = path.join(repoRoot, key);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};
beforeEach(() => { repoRoot = mkdtempSync(path.join(os.tmpdir(), 'pactmd-incremental-')); });
afterEach(() => rmSync(repoRoot, {recursive: true, force: true}));

describe('incremental workspace reads', () => {
  it('prunes only certain archives for pack, even when targeted, and honors overrides', async () => {
    write('AGENTS.md', 'INV-42: Preserve history.');
    write('archive/old.md', 'INV-99: RETIRED.');
    write('archive/active.md', '---\npactmd: evergreen\n---\nINV-11: Still active.');
    write('README.md', '[old](archive/old.md#nowhere)');
    const paths = ['archive/old.md', 'archive/active.md'];
    const options = {repoRoot,paths,auto:true};
    const reference = buildPack(loadWorkspaceSnapshot(repoRoot), options);
    expect(await runPackAsync(options)).toEqual(reference);
    expect(runPack(options)).toEqual(reference);
    expect(reference.targetCount).toBe(1);
    expect(JSON.stringify(reference)).toContain('Still active');
    expect(JSON.stringify(reference)).not.toContain('RETIRED');
    expect((await runScanAsync({repoRoot})).findings.some(f => f.ruleId === 'l1/broken-link')).toBe(true);
    write('pactmd.config.yaml', 'lifecycleRules:\n  - pattern: "archive/old.md"\n    lifecycle: evergreen');
    expect((await runPackAsync(options)).targetCount).toBe(2);
  });

  it('rechecks same-length edits, nested ignores, changed targets and deletions in one session', async () => {
    const parseCache = new ParseCache();
    for (let i=0;i<40;i++) write('guides/rule-' + i + '.md', '# Topic ' + i + '\n\nMiscellaneous rules.');
    const doc = 'guides/rule-20.md';
    const writeRule = (limit: string) => {
      write(doc, '# Cache\n\n`src/cache.ts` must expire in ' + limit + ' seconds.');
      utimesSync(path.join(repoRoot, doc), 100000, 100000);
    };
    writeRule('10');
    const options = {repoRoot, parseCache, paths:['src/cache.ts'],auto:true};
    expect(JSON.stringify(await runPackAsync(options))).toContain('10 seconds');
    expect((await runScanAsync({repoRoot,parseCache})).findings).toHaveLength(1);
    write('src/cache.ts','export const ttl = 20;');
    writeRule('20');
    expect(await runPackAsync(options)).toEqual(runPack({...options,parseCache:undefined}));
    expect(JSON.stringify(await runPackAsync(options))).toContain('20 seconds');
    expect((await runScanAsync({repoRoot,parseCache})).findings).toHaveLength(0);
    write('guides/.gitignore', 'rule-20.md\n');
    expect(JSON.stringify(await runPackAsync(options))).not.toContain('20 seconds');
    write('guides/.gitignore', '');
    expect(JSON.stringify(await runPackAsync(options))).toContain('20 seconds');
    rmSync(path.join(repoRoot, doc));
    expect(JSON.stringify(await runPackAsync(options))).not.toContain('20 seconds');
    expect(readdirSync(repoRoot).sort()).toEqual(['guides','src']);
  });

  it('does not reuse parent-relative section IDs across project roots', async () => {
    const parseCache = new ParseCache();
    write('nested/guide.md', '# Rule\n\n`src/job.ts` must always run in order.');
    write('nested/src/job.ts', 'export const id = 1;');
    await runScanAsync({repoRoot, parseCache});
    const opts = { repoRoot: path.join(repoRoot,'nested'), paths:['src/job.ts'], auto:true };
    const packed = await runPackAsync({...opts, parseCache});
    expect(packed).toEqual(runPack(opts));
    expect(packed.sections[0]!.docPath).toBe('guide.md');
  });

  it('keeps unchanged archive parses when alternating a scan and a pack', async () => {
    const parseCache = new ParseCache();
    write('archive/log.md', '# Old\n\nPrior decisions.');
    write('README.md', '[older](archive/log.md#old)');
    const opts = {repoRoot, parseCache};
    const file = path.join(repoRoot,'archive/log.md');
    const text = '# Old\n\nPrior decisions.';
    expect((await runScanAsync(opts)).findings).toHaveLength(0);
    const prior = parseCache.get(file,text);
    expect(prior).toBeDefined();
    await runPackAsync({...opts,paths:['README.md']});
    expect(parseCache.get(file,text)?.sections).toBe(prior?.sections);
    write('archive/log.md', '# New\n\nPrior decisions.');
    await runPackAsync({...opts,paths:['README.md']});
    expect(parseCache.get(file,text)).toBeUndefined();
    expect((await runScanAsync(opts)).findings[0]?.ruleId).toBe('l1/broken-link');
  });

  it('preserves ordered results, Markdown structure, privacy and progress in large runs', async () => {
    for (let i=0;i<84;i++) write('manual-' + i + '.md',
      '# Guide ' + i + '\n\n[dead](missing-' + i + '.md)\n\n' +
      '```ts\n' + '/* padding */\n'.repeat(1500) + '```\n\n## Hidden <!-- pactmd-ignore -->\n\n[ignored](secret.md)');
    const progress:number[] = [];
    const fast = await runScanAsync({repoRoot,deep:true,onProgress:n => progress.push(n)});
    const slow = runScan({repoRoot,deep:true});
    expect(fast.findings).toEqual(slow.findings);
    expect(fast.findings).toHaveLength(84);
    expect(JSON.stringify(fast)).not.toContain('secret.md');
    expect(progress.at(-1)).toBe(84);
    expect(progress).toEqual([...progress].sort((a,b)=>a-b));
    expect(readdirSync(repoRoot)).toHaveLength(84);
  },30000);
});
