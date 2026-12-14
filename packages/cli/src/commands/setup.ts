import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Command } from 'commander';
import {
  CONFIG_FILENAMES, DEFAULT_PACK_TOKENS, IGNORE_FILENAME, INDEX_REL_PATH, IgnoreFileSchema,
  discoverDocuments, hasGitHead, isAgentEntryDoc, isGitRepository, loadConfig, loadReverseIndex,
} from '@pactmd/core';
import { resolveService } from '../model-service.js';
import { fixturesDir, version } from '../runtime.js';

type Options = { cwd: string; format: string };
const template = [
  '# pactmd works without this file. Adjust these limits for your project.',
  `packMaxTokens: ${DEFAULT_PACK_TOKENS}`,
  '',
  '# Optional additional exclusions, relative to the repository root.',
  '# exclude:',
  '#   - "generated/**"',
  '',
  '# Optional module-specific document lifecycle.',
  '# lifecycleRules:',
  '#   - pattern: "docs/archive/**"',
  '#     lifecycle: immutable',
  '',
].join('\n');

// Count even broken links and directories as occupied paths. An existing
// lower-priority config must never be shadowed by a new YAML file.
function configurations(root: string) {
  return CONFIG_FILENAMES.filter((name) => lstatSync(path.join(root, name), { throwIfNoEntry: false }));
}

function initialize(opts: Options & { write?: boolean; dryRun?: boolean }) {
  const root = realpathSync(opts.cwd);
  const existing = configurations(root);
  const file = existing[0] ?? CONFIG_FILENAMES[0];
  const action = existing.length ? 'keep' : opts.write && !opts.dryRun ? 'create' : 'preview';
  if (action === 'create') writeFileSync(path.join(root, file), template, { flag: 'wx' });

  const next = action === 'preview' ? 'pactmd init --write' : 'pactmd doctor';
  if (opts.format === 'json') {
    console.log(JSON.stringify({ root, action, file, existing, next, ...(action === 'preview' && { template }) }, null, 2));
    return;
  }
  const lines = [
    action === 'preview' ? `Preview of ${file} (no changes)`
      : action === 'create' ? `Created ${file}` : `Kept existing configuration in ${existing.join(', ')}`,
    stripVTControlCharacters(root),
  ];
  if (action === 'preview') lines.push('', opts.format === 'md' ? '```yaml\n' + template + '```' : template);
  lines.push('', 'Next in this directory', '  ' + next, 'Run pactmd scan with or without a config file.');
  console.log(lines.join('\n'));
}

interface Check {
  name: string;
  status: 'ok' | 'info' | 'warning' | 'error';
  message: string;
}

function doctor(opts: Options) {
  const root = realpathSync(opts.cwd);
  const checks: Check[] = [];
  const check = (name: string, status: Check['status'], message: string) => checks.push({ name, status, message });
  check('node', Number(process.versions.node.split('.')[0]) >= 22 ? 'ok' : 'error', process.version + ' (requires Node.js 22+)');
  const git = isGitRepository(root);
  check('git', git ? 'ok' : 'info', !git ? 'No accessible Git worktree. Use explicit paths with pack.'
    : hasGitHead(root) ? 'Working tree and HEAD available.' : 'Working tree available. No commits yet.');
  const files = configurations(root);
  if (files.length > 1) check('precedence', 'warning', `Found ${files.join(', ')}. Only ${files[0]} is active.`);
  let config;
  try {
    config = loadConfig(root);
    check('config', 'ok', `${files[0] ?? 'Built-in defaults'} · pack budget ${config.packMaxTokens}`);
  } catch (error) {
    const message = error instanceof Error && /^(?:Cannot parse pactmd|Invalid pactmd configuration|Expected a configuration object)/.test(error.message)
      ? error.message : 'Cannot read configuration. Check the file and its permissions.';
    check('config', 'error', message);
  }
  if (config) {
    try {
      const service = resolveService(config.llm);
      check('model', 'info', (service.custom ? 'Host-selected service.' : 'Built-in service.') +
        ' Model use is opt-in. Credentials and connectivity were not checked.');
    } catch {
      check('model', 'warning', 'Model service or credential binding is not trusted. --llm is blocked. Local review remains available.');
    }
    try {
      const docs = discoverDocuments(root, config);
      const entries = docs.filter((doc) => isAgentEntryDoc(doc.relPath)).map((doc) => doc.relPath);
      check('documents', docs.length ? 'ok' : 'warning', docs.length
        ? `${docs.length} document candidate(s). Root instructions · ${entries.join(', ') || 'none'}.`
        : 'No documents matched. Check --cwd, .gitignore, exclude and docPatterns.');
    } catch {
      check('documents', 'error', 'Document discovery failed. Check file access and exclusion patterns.');
    }
  }
  const ignore = path.join(root, IGNORE_FILENAME);
  if (existsSync(ignore)) {
    try {
      const parsed = IgnoreFileSchema.parse(JSON.parse(readFileSync(ignore, 'utf8')));
      check('ignores', 'ok', `Ignore entries · ${parsed.entries.length}`);
    } catch {
      check('ignores', 'error', `Invalid ${IGNORE_FILENAME}. Review the JSON and fingerprints.`);
    }
  }
  if (!existsSync(path.join(root, INDEX_REL_PATH))) {
    check('index', 'info', 'No saved index. Use pactmd scan --persist for a local radar baseline.');
  } else if (loadReverseIndex(root)) {
    check('index', 'ok', 'Local index is readable.');
  } else {
    check('index', 'warning', 'Index unreadable. Inspect .pactmd/index.json before rebuilding with scan --persist.');
  }
  for (const file of ['expected.json', 'semantic-replay.json', 'sample-repo']) {
    if (existsSync(path.join(fixturesDir, file))) continue;
    check('bench', 'error', 'Built-in benchmark files missing. Reinstall the package or rebuild from source.');
    break;
  }
  const ok = !checks.some((item) => item.status === 'error');
  const next = ok ? ['pactmd scan', 'pactmd pack <path> --auto', 'pactmd mcp --print-config codex'] : ['pactmd doctor'];
  if (opts.format === 'json') {
    console.log(JSON.stringify({ version, root, ok, checks, next }, null, 2));
  } else {
    console.log([
      (opts.format === 'md' ? '# ' : '') + `pactmd ${version} · ${ok ? 'Ready' : 'Needs attention'}`,
      stripVTControlCharacters(root), '',
      ...checks.map((c) => `- [${c.status.toUpperCase()}] ${c.name} · ${c.message}`),
      '', ok ? 'Next in this directory' : 'Fix the errors, then rerun',
      ...next.map((command) => '  ' + command),
    ].join('\n'));
  }
  if (!ok) process.exitCode = 1;
}

export function registerSetupCommands(program: Command) {
  program.command('doctor')
    .description('Check local setup, document discovery and configuration without writing or using a model')
    .option('--cwd <dir>', 'Target repository directory', process.cwd())
    .option('--format <type>', 'Output format: text | json | md', 'text')
    .action(doctor);
  program.command('init')
    .description('Preview an optional starter config. Existing configs are always kept.')
    .option('--write', 'Create pactmd.config.yaml only if no configuration already exists')
    .option('--dry-run', 'Preview only, even with --write')
    .option('--cwd <dir>', 'Target repository directory', process.cwd())
    .option('--format <type>', 'Output format: text | json | md', 'text')
    .action(initialize);
}
