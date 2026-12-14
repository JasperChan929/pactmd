import type { Command } from 'commander';
import { runScan, SEVERITY_ORDER, SeveritySchema } from '@pactmd/core';
import { formatScanResult, parseOutputFormat } from '../formatters.js';

export function registerPreCommitCommand(program: Command): void {
  program.command('pre-commit')
    .description('Check the Git index without writing, staging or calling a model. Install separately in your own hook.')
    .option('--fail-on <severity>', 'Block at or above P0, P1, P2 or P3', 'P0')
    .option('--format <type>', 'Output format: text | json | md', 'text')
    .option('--cwd <dir>', 'Target repository directory', process.cwd())
    .action((opts: { cwd: string; failOn: string; format: string }) => {
      const threshold = SeveritySchema.parse(opts.failOn);
      const result = runScan({ repoRoot: opts.cwd, staged: true, persistIndex: false });
      const format = parseOutputFormat(opts.format);
      if (format !== 'text' || result.findings.length || result.coverageGaps?.length || result.radar.discoveries.length) {
        console.log(formatScanResult(result, format));
      }
      if (result.findings.some((f) => SEVERITY_ORDER[f.severity] <= SEVERITY_ORDER[threshold])) {
        process.exitCode = 1;
      }
    });
}
