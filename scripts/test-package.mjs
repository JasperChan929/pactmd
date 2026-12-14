import assert from 'node:assert/strict';
import { dependencyNotices } from './notices.mjs';
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const loadClient = createRequire(path.join(root, 'packages/mcp/package.json'));
const { Client } = loadClient('@modelcontextprotocol/client');
const { StdioClientTransport } = loadClient('@modelcontextprotocol/client/stdio');
const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const archive = path.join(root, 'dist', 'pactmd-' + version + '.tgz');
assert.equal(readFileSync(archive + '.sha256', 'utf8').split(' ')[0],
  createHash('sha256').update(readFileSync(archive)).digest('hex'));

const parent = realpathSync(os.tmpdir());
const tmp = mkdtempSync(path.join(parent, 'pactmd-install-'));
const install = path.join(tmp, 'install dir');
const project = path.join(tmp, '中文 project');
const env = { ...process.env, NODE_PATH: '', npm_config_cache: path.join(tmp, 'cache'),
  npm_config_offline: 'true', npm_config_update_notifier: 'false', GIT_CEILING_DIRECTORIES: tmp };

try {
  mkdirSync(install);
  mkdirSync(project);
  writeFileSync(path.join(install, 'package.json'), '{"private":true}\n');
  copyFileSync(archive, path.join(install, 'local.tgz'));
  execSync('npm install --offline --no-audit --no-fund --ignore-scripts --no-save ./local.tgz', {
    cwd: install, env, stdio: 'inherit', timeout: 60000,
  });
  const moduleDir = path.join(install, 'node_modules/pactmd');
  const bin = path.join(moduleDir, 'bin/pactmd.js');
  const installed = name => readFileSync(path.join(moduleDir, name), 'utf8');
  const meta = JSON.parse(installed('package.json'));
  assert.equal(meta.license, 'MIT');
  assert.equal(meta.private, true);
  const grant = installed('LICENSE');
  assert.equal(grant, readFileSync(path.join(root, 'LICENSE'), 'utf8'));
  assert.match(grant, /Copyright \(c\) 2026 pactmd contributors/);
  assert.match(grant, /Permission is hereby granted/);
  assert.match(grant, /THE SOFTWARE IS PROVIDED "AS IS"/);
  assert.match(installed('README.md'), /\]\(\.\/LICENSE\)/);

  const notices = installed('THIRD-PARTY-NOTICES.txt').trim().split(/(?=^\S+@[\d.]+ · )/m);
  const ids = new Set();
  for (const notice of notices) {
    const [header, ...lines] = notice.split('\n');
    const parts = header.match(/^(\S+@[\d.]+) · (.+)$/);
    assert.ok(parts, 'Invalid notice header ' + header);
    const [, id, type] = parts;
    assert(!ids.has(id), 'Duplicate notice for ' + id);
    ids.add(id);
    const body = lines.join(' ').replace(/\s+/g, ' ');
    if (type === 'MIT') {
      assert.match(body, /copyright/i, id);
      assert.match(body, /permission is hereby granted/i, id);
      assert.match(body, /without warranty/i, id);
    } else if (type === 'Apache-2.0') {
      assert.match(body, /Apache License Version 2\.0/i, id);
      assert.match(body, /END OF TERMS AND CONDITIONS/i, id);
    } else if (type === 'ISC') {
      assert.match(body, /Permission to use, copy, modify/i, id);
    } else {
      assert.fail('Review new bundled license ' + header);
    }
  }
  const format = notices.find(item => item.startsWith('format@0.2.2 · MIT\n'));
  assert.match(format, /Copyright 2010 - 2013 Sami Samhuri/);
  assert.match(format, /Copyright 2010 - 2014 Sami Samhuri/);
  assert(ids.has('zod@' + loadClient('zod/package.json').version));
  console.log(`PASS · installed MIT license and ${ids.size} dependency notices`);

  // A different release of a legacy dependency cannot inherit the exception.
  const dep = path.join(tmp, 'node_modules/format');
  mkdirSync(dep, { recursive: true });
  const inputs = ['node_modules/format/index.js'];
  const change = fields => writeFileSync(path.join(dep, 'package.json'),
    JSON.stringify({ name: 'format', version: '0.2.3', ...fields }));
  change({ licenses: [{ type: 'MIT' }] });
  writeFileSync(path.join(dep, 'NOTICE'), 'Supplement only.');
  assert.throws(() => dependencyNotices(tmp, inputs), /Missing license text/);
  writeFileSync(path.join(dep, 'LICENSE'), ' ');
  assert.throws(() => dependencyNotices(tmp, inputs), /Missing license text/);
  change({});
  assert.throws(() => dependencyNotices(tmp, inputs), /Review license metadata/);
  // Exercise the worker entry in the installed archive directly, so an
  // accidental fallback to serial parsing cannot hide a missing build asset.
  const worker = new Worker(path.join(moduleDir, 'bin/parse-worker.js'), {
    workerData: [{ relPath: 'probe.md', absolutePath: path.join(project,'probe.md'), raw: '# Sample\n\n[ref](other.md)' }],
    env: {}, execArgv: [],
  });
  try {
    const [parsed] = await new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.once('message', resolve);
      worker.once('exit', () => reject(new Error('Missing parser response.')));
    });
    assert.equal(parsed.headingSlugs.has('sample'), true);
    assert.equal(parsed.sections[0].links[0].url, 'other.md');
  } finally {
    await worker.terminate();
  }
  console.log('PASS · installed Markdown worker, heading anchors and links');

  const run = (...args) => execFileSync(process.execPath, [bin, ...args], {
    cwd: project, env, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const json = (...args) => JSON.parse(run(...args, '--format', 'json'));
  assert.equal(execSync('node_modules' + path.sep + '.bin' + path.sep + 'pactmd --version',
    { cwd: install, env, encoding: 'utf8' }).trim(), version);
  assert.match(execSync('node_modules' + path.sep + '.bin' + path.sep + 'pactmd-mcp --help',
    { cwd: install, env, encoding: 'utf8' }), /stdio/);
  assert.match(run(), /Quick start/);
  const help = run('--help');
  for (const cmd of ['doctor', 'init', 'scan', 'verify', 'challenge', 'pack', 'impact', 'triage', 'pre-commit', 'bench', 'mcp']) {
    assert.match(help, new RegExp('^  ' + cmd + '\\b', 'm'));
  }
  assert.equal(json('doctor').ok, true);
  assert.equal(json('init').action, 'preview');
  assert.deepEqual(readdirSync(project), []);
  const doc = '# Project\n\nINV-01: Keep the queue local.\n';
  writeFileSync(path.join(project, 'AGENTS.md'), doc);
  writeFileSync(path.join(project, 'queue.ts'), 'export const capacity = 10;\n');
  assert.equal(json('scan').scannedDocs, 1);
  assert.equal(json('scan', '--deep').scannedDocs, 1);
  assert.equal(json('impact', 'AGENTS.md', '--line', '3').confirmed, false);
  assert.deepEqual(json('impact').cases, []);
  assert.equal(json('verify').mode, 'gate-only');
  assert.equal(json('pack', 'queue.ts', '--auto').invariants[0].id, 'INV-01');
  assert.equal(json('challenge', '--context').mode, 'context');
  assert.equal(json('bench').passed, true);
  assert.equal(json('bench', '--engine-only').passed, true);
  assert.equal(json('bench', '--repos', project).repositories[0].scannedDocs, 1);
  assert.equal(existsSync(path.join(project, '.pactmd')), false);
  console.log('PASS · offline install, both launchers, read-only workflow and built-in fixtures');

  const snippet = (name) => run('mcp', '--print-config', name);
  const { command, args } = JSON.parse(snippet('claude')).mcpServers.pactmd;
  assert.deepEqual(args, [realpathSync(bin), 'mcp', '--cwd', realpathSync(project)]);
  assert.equal(command, process.execPath);
  assert.deepEqual(JSON.parse(snippet('cursor')).mcpServers.pactmd, { command, args });
  assert.ok(snippet('codex').includes('args = ' + JSON.stringify(args)));
  const client = new Client({ name: 'pactmd-package-test', version });
  const transport = new StdioClientTransport({ command, args, cwd: install, stderr: 'pipe' });
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(tools, ['pactmd_challenge', 'pactmd_pack', 'pactmd_scan', 'pactmd_verify']);
    const call = async (name, params = {}) => {
      const response = await client.callTool({ name, arguments: params });
      assert.notEqual(response.isError, true);
      return response.structuredContent;
    };
    assert.equal((await call('pactmd_scan')).scannedDocs, 1);
    assert.equal((await call('pactmd_pack', { paths: ['queue.ts'], auto: true })).invariants[0].id, 'INV-01');
    assert.equal((await call('pactmd_verify')).mode, 'skipped');
    const challenge = { doc: 'AGENTS.md' };
    const first = await call('pactmd_challenge', { ...challenge, maxChars: 20 });
    assert.ok(first.snapshotId && first.nextOffset > 0);
    const next = await call('pactmd_challenge', {
      ...challenge, offset: first.nextOffset, snapshotId: first.snapshotId,
    });
    assert.equal(next.snapshotId, first.snapshotId);
    assert.equal(next.offset, first.nextOffset);
    assert.equal(next.nextOffset, null);
    assert.deepEqual(next.responseTemplate, first.responseTemplate);
    const review = next.responseTemplate;
    review.batches.find((b) => b.judgeId === 'spec-challenge').rawFindings.push({
      category: 'ambiguous_spec', severity: 'P2', confidence: 0.9,
      docPath: challenge.doc, headingPath: ['Project'], docQuote: 'Keep the queue local.',
      reason: 'Define which hosts count as local.',
      suggestedAction: { type: 'manual_review', summary: 'Clarify locality.' },
    });
    const reviewed = await call('pactmd_challenge', { ...challenge, review });
    assert.equal(reviewed.mode, 'review');
    assert.equal(reviewed.findings[0].reviewEvidence.reviewId, review.reviewId);
    const triage = () => JSON.parse(execFileSync(process.execPath, [
      bin, 'triage', '--from', '-', '--format', 'json',
    ], { cwd: project, env, encoding: 'utf8', input: JSON.stringify(reviewed), timeout: 30000 }));
    assert.equal(triage().findings.length, 1);
    try {
      writeFileSync(path.join(project, challenge.doc), doc + '\nLocal means this host.\n');
      const stale = triage();
      assert.equal(stale.findings.length, 0);
      assert.equal(stale.rejected, 1);
    } finally {
      writeFileSync(path.join(project, challenge.doc), doc);
    }
  } finally {
    await client.close();
  }
  assert.deepEqual(readdirSync(project).sort(), ['AGENTS.md', 'queue.ts']);
  console.log('PASS · three client snippets, installed stdio server, all four tools and MCP-to-CLI evidence checks');

  assert.equal(json('init', '--write').action, 'create');
  assert.equal(json('init', '--write').action, 'keep');
  json('scan', '--persist');
  assert.ok(existsSync(path.join(project, '.pactmd/index.json')));
  assert.equal(readFileSync(path.join(project, 'AGENTS.md'), 'utf8'), doc);
  console.log('PASS · explicit initialization and opt-in index');
} finally {
  if (path.dirname(tmp) === parent && path.basename(tmp).startsWith('pactmd-install-') && realpathSync(tmp) === tmp) {
    rmSync(tmp, { recursive: true, force: true });
  }
}
