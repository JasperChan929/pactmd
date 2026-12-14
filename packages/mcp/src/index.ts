#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { launchMcp } from './launch.js';

function main(): void {
  const { values } = parseArgs({
    options: {
      cwd: { type: 'string', default: process.cwd() },
      help: { type: 'boolean', short: 'h' },
      'print-config': { type: 'string' },
    },
  });
  if (values.help) {
    console.log([
      'Usage: pactmd-mcp [--cwd <repository>] [--print-config codex|claude|cursor]',
      '',
      'Start a read-only MCP server over stdio, scoped to one local repository.',
      'Tools: pactmd_pack, pactmd_scan, pactmd_verify, pactmd_challenge.',
      'The host reviews verify and challenge context. No API key is required.',
      'Use --print-config to print a client snippet and exit without installing anything.',
    ].join('\n'));
    return;
  }

  launchMcp({ cwd: values.cwd, client: values['print-config'], entry: import.meta.filename });
}

try {
  main();
} catch (error) {
  console.error('pactmd-mcp:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
