import type { Command } from 'commander';
import { reviewOptions, type ReviewFlags } from '../review.js';
import { runChallenge } from '@pactmd/core';
import { formatChallengeResult, parseOutputFormat } from '../formatters.js';

export function registerChallengeCommand(program: Command): void {
  program
    .command('challenge [doc]')
    .description('Actively challenge docs for contradictions, duplicates, and severe ambiguities')
    .option('--llm', 'Run semantic challenge via OpenAI-compatible LLM', false)
    .option('--review <file>', 'Recheck a pactmd.review/v1 JSON response from a file or - for stdin')
    .option('--context', 'Export zero-key minimal challenge bundle for Coding Agents', false)
    .option('--format <type>', 'Output format: text | json | md', 'text')
    .option('--cwd <dir>', 'Target repository directory', process.cwd())
    .action(
      async (
        doc: string | undefined,
        opts: ReviewFlags & { format?: string; cwd: string },
      ) => {
        const result = await runChallenge({
          repoRoot: opts.cwd,
          targetDoc: doc,
          ...reviewOptions(opts),
        });
        const format = parseOutputFormat(opts.format);
        console.log(formatChallengeResult(result, format));
      },
    );
}
