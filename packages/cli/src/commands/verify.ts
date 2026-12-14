import type { Command } from 'commander';
import { reviewOptions, type ReviewFlags } from '../review.js';
import { runVerify } from '@pactmd/core';
import { formatVerifyResult, parseOutputFormat } from '../formatters.js';

export function registerVerifyCommand(program: Command): void {
  program
    .command('verify [base]')
    .description('3-stage gated bidirectional semantic verification (Doc <-> Code/Diff)')
    .option('--since <ref>', 'Verify cumulative drift since git ref/tag')
    .option('--staged', 'Verify staged changes only', false)
    .option('--include-untracked', 'Include supported new text files in a working-tree review (off by default)', false)
    .option('--llm', 'Run semantic verification via OpenAI-compatible LLM', false)
    .option('--review <file>', 'Recheck a pactmd.review/v1 JSON response from a file or - for stdin')
    .option('--context', 'Export zero-key minimal review bundle for Coding Agents', false)
    .option('--no-cache', 'Bypass Gate C verification cache')
    .option('--persist', 'Save the working-tree index and model cache (not for staged or historical comparisons)', false)
    .option('--no-persist', 'Run without saving the index (default)')
    .option('--format <type>', 'Output format: text | json | md', 'text')
    .option('--cwd <dir>', 'Target repository directory', process.cwd())
    .action(
      async (
        base: string | undefined,
        opts: ReviewFlags & {
          since?: string;
          staged?: boolean;
          includeUntracked?: boolean;
          cache?: boolean;
          persist?: boolean;
          format?: string;
          cwd: string;
        },
      ) => {
        const result = await runVerify({
          repoRoot: opts.cwd,
          base,
          since: opts.since,
          staged: Boolean(opts.staged),
          includeUntracked: opts.includeUntracked,
          ...reviewOptions(opts),
          bypassCache: opts.cache === false,
          persistIndex: opts.persist === true,
        });
        const format = parseOutputFormat(opts.format);
        console.log(formatVerifyResult(result, format));
      },
    );
}
