#!/usr/bin/env node
import { statSync } from 'node:fs';
import { Command } from 'commander';
import { version } from './runtime.js';
import { registerSetupCommands } from './commands/setup.js';
import { registerBenchCommand } from './commands/bench.js';
import { registerChallengeCommand } from './commands/challenge.js';
import { registerImpactCommand } from './commands/impact.js';
import { registerPackCommand } from './commands/pack.js';
import { registerPreCommitCommand } from './commands/pre-commit.js';
import { registerTriageCommand } from './commands/triage.js';
import { registerScanCommand } from './commands/scan.js';
import { registerVerifyCommand } from './commands/verify.js';

const program = new Command();

program
  .name('pactmd')
  .description('Check project documentation and give coding agents the rules relevant to a task.')
  .version(version)
  .hook('preAction', (_, command) => {
    const cwd = command.opts<{ cwd?: string }>().cwd;
    if (cwd !== undefined && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('--cwd must point to an existing project directory.');
    }
  })
  .showSuggestionAfterError()
  .showHelpAfterError('(Run pactmd <command> --help for usage.)')
  .addHelpText('after', [
    '',
    'Quick start in a project (no configuration or model required)',
    '  pactmd doctor',
    '  pactmd scan',
    '  pactmd pack src --auto',
    '  pactmd verify --context',
    '  pactmd mcp --print-config codex',
    '',
    'Use --cwd <directory> on project commands to inspect a different project.',
  ].join('\n'));

registerSetupCommands(program);

registerScanCommand(program);
registerVerifyCommand(program);
registerChallengeCommand(program);
registerPackCommand(program);
registerImpactCommand(program);
registerTriageCommand(program);
registerPreCommitCommand(program);
registerBenchCommand(program);

program
  .command('mcp')
  .description('Start the read-only stdio MCP server or print a client configuration')
  .option('--cwd <dir>', 'Target repository directory', process.cwd())
  .option('--print-config <client>', 'Print a snippet for codex, claude or cursor without installing it')
  .action(async (opts: { cwd: string; printConfig?: string }) => {
    const { launchMcp } = await import('@pactmd/mcp');
    launchMcp({ cwd: opts.cwd, client: opts.printConfig, entry: import.meta.filename, subcommand: 'mcp' });
  });

if (process.argv.length < 3) program.outputHelp();
else program.parseAsync(process.argv).catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`pactmd error: ${message}`);
  process.exitCode = 1;
});
