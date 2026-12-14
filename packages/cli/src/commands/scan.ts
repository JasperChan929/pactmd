import { withProgress } from '../progress.js';
import type { Command } from 'commander';
import { runScanAsync } from '@pactmd/core';
import { formatScanResult, parseOutputFormat } from '../formatters.js';

export function registerScanCommand(program: Command): void {
  program
    .command('scan')
    .description('0-Token deterministic doc guardrails and New-Doc Radar')
    .option('--deep', 'Audit repeated passages, empty sections and copies across the working tree', false)
    .option('--staged', 'Check staged documents and newly broken references against the Git index', false)
    .option('--dry-run', 'Preview safe Git rename fixes without writing files or cache', false)
    .option('--fix', 'Apply verified Git rename fixes to working documents, then rescan', false)
    .option('--format <type>', 'Output format: text | json | md', 'text')
    .option('--cwd <dir>', 'Target repository directory', process.cwd())
    .option('--artifact <dir>', 'Check Markdown links inside an unpacked release directory only (read-only)')
    .option('--persist', 'Save the working-tree radar baseline in .pactmd/index.json', false)
    .option('--no-persist', 'Run read-only without saving the index (default)')
    .action(async (opts: {
      staged?: boolean; fix?: boolean; dryRun?: boolean; format?: string; cwd: string; persist?: boolean;
      artifact?: string; deep?: boolean;
    }) => {
      const result = await withProgress(opts.format, onProgress => runScanAsync({
        onProgress,
        deep: opts.deep,
        repoRoot: opts.cwd,
        artifact: opts.artifact,
        staged: Boolean(opts.staged),
        fix: opts.fix,
        dryRun: opts.dryRun,
        persistIndex: opts.persist === true,
      }));
      const format = parseOutputFormat(opts.format);
      console.log(formatScanResult(result, format));
      if (result.findings.some((f) => f.severity === 'P0')) {
        process.exitCode = 1;
      }
    });
}
