import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';
import { dependencyNotices } from './notices.mjs';

const root = path.resolve(import.meta.dirname, '..');
const project = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const scratch = path.join(root, '.pactmd', 'scratch');
mkdirSync(scratch, { recursive: true });
const stage = mkdtempSync(path.join(scratch, 'package-'));
const output = path.join(root, 'dist');
mkdirSync(output, { recursive: true });

const manifest = {
  name: 'pactmd',
  version: project.version,
  license: project.license,
  private: true,
  description: 'Local documentation checks and task context for coding agents',
  type: 'module',
  engines: project.engines,
  bin: { pactmd: 'bin/pactmd.js', 'pactmd-mcp': 'bin/pactmd-mcp.js' },
  files: ['bin', 'fixtures', 'LICENSE', 'THIRD-PARTY-NOTICES.txt'],
};
if (project.license !== 'MIT') throw new Error('Review project license before packaging.');
copyFileSync(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'));
for (const name of ['cli', 'core', 'mcp']) {
  const pkg = JSON.parse(readFileSync(path.join(root, 'packages', name, 'package.json'), 'utf8'));
  if (pkg.license !== project.license) throw new Error('Inconsistent license for ' + pkg.name);
  if (pkg.version !== manifest.version) throw new Error('Align workspace versions before packaging.');
}
writeFileSync(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');

// Bundle compiled workspace code and both Zod generations. No workspace links,
// native tools, dependency resolution or installation scripts at runtime.
const result = await build({
  absWorkingDir: root,
  entryPoints: {
    pactmd: 'packages/cli/dist/index.js', 'pactmd-mcp': 'packages/mcp/dist/index.js',
    'parse-worker': 'packages/core/dist/doc/parse-worker.js',
  },
  outdir: path.join(stage, 'bin'),
  bundle: true, splitting: true, platform: 'node', format: 'esm', target: 'node22',
  charset: 'utf8', legalComments: 'eof', metafile: true,
  banner: { js: 'import {createRequire as makeRequire} from "node:module"; const require = makeRequire(import.meta.url);' },
});
for (const info of Object.values(result.metafile.outputs)) {
  for (const item of info.imports) {
    if (item.external && !isBuiltin(item.path)) throw new Error('Unexpected external dependency ' + item.path);
  }
}
for (const file of Object.values(manifest.bin)) {
  const bin = path.join(stage, file);
  if (!readFileSync(bin, 'utf8').startsWith('#!/usr/bin/env node\n')) throw new Error('Missing Node launcher for ' + file);
  chmodSync(bin, 0o755);
}

// Carry the notices from the dependency packages that actually contributed code.
const notices = dependencyNotices(root, Object.keys(result.metafile.inputs));
writeFileSync(path.join(stage, 'THIRD-PARTY-NOTICES.txt'), notices);

// Explicit allowlist prevents unrelated local files, caches, and scratch
// experiments from getting into an archive even when packaging a dirty tree.
const samples = [
  '.pactmd-ignore.json', 'AGENTS.md', 'PLAN.md', 'PROGRESS.md', 'README.md', 'ROADMAP.md',
  'docs/adr/0001-use-sqlite.md', 'docs/design/auth.md', 'docs/design/export.md', 'docs/design/style.md',
  'docs/plans/v1-storage-v2.md', 'docs/plans/v1-storage.md', 'notes/cache-guide.md',
  'src/auth.ts', 'src/cache.ts', 'src/export/csv.ts', 'src/rate_limiter.py', 'src/storage.py',
];
for (const item of ['expected.json', 'semantic-replay.json', 'ecosystem.json', ...samples.map((f) => 'sample-repo/' + f)]) {
  const file = path.join('fixtures', item);
  mkdirSync(path.dirname(path.join(stage, file)), { recursive: true });
  copyFileSync(path.join(root, file), path.join(stage, file));
}
const readme = readFileSync(path.join(root, 'README.md'), 'utf8')
  .replace(/<!-- source-only:start -->[\s\S]*?<!-- source-only:end -->/g, '')
  .trimEnd() + '\n';
writeFileSync(path.join(stage, 'README.md'), readme);

const [packed] = JSON.parse(execSync('npm pack --offline --ignore-scripts --json', {
  cwd: stage, encoding: 'utf8',
  env: { ...process.env, npm_config_update_notifier: 'false', npm_config_cache: path.join(scratch, 'npm-cache') },
}));
const name = 'pactmd-' + manifest.version + '.tgz';
if (packed.filename !== name || packed.files.some((f) =>
  !/^(?:package\.json|README\.md|LICENSE|THIRD-PARTY-NOTICES\.txt|bin\/[\w-]+\.js|fixtures\/.+)$/.test(f.path))) {
  throw new Error('Unexpected package contents. Inspect ' + stage);
}
const archive = path.join(output, name);
copyFileSync(path.join(stage, name), archive);
const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
writeFileSync(archive + '.sha256', digest + '  ' + name + '\n');
console.log(`Built ${archive} (${packed.size} bytes, ${packed.files.length} files)`);
console.log(`SHA-256 ${digest}`);
