import { withProgress } from '../progress.js';
import { InvalidArgumentError, type Command } from 'commander';
import { renderPack, runPackAsync } from '@pactmd/core';
import { parseOutputFormat } from '../formatters.js';

function parseBudget(value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
    throw new InvalidArgumentError('Expected a positive integer token budget.');
  }
  return Number(value);
}

export function registerPackCommand(program: Command): void {
  program
    .command('pack [paths...]')
    .description('Build a read-only execution contract for files or modules (defaults to Git changes)')
    .option('--auto', 'Skip weak matches, condense local guidance and retain scoped or public contracts')
    .option('--symbol <name>', 'Focus public registration, schema, implementation and test references')
    .option('--max-tokens <count>', 'Estimated token budget (default 1200 or packMaxTokens)', parseBudget)
    .option('--format <type>', 'Output format: text | json | md', 'text')
    .option('--cwd <dir>', 'Target repository directory', process.cwd())
    .addHelpText('after', [
      '',
      'Global invariants are always retained, even if they exceed the budget.',
      'With no paths or symbol, pack uses Git changes. A clean tree returns global rules only.',
      '',
      'Examples',
      '  pactmd pack src/helpers.ts --auto --format json',
      '  pactmd pack packages/core/src --format md',
      '  pactmd pack src/auth.ts src/cache.ts --format json --max-tokens 800',
    ].join('\n'))
    .action(async (paths: string[], opts: { cwd: string; auto?: boolean; symbol?: string; maxTokens?: number; format: string }) => {
      const format = parseOutputFormat(opts.format);
      const pack = await withProgress(format, onProgress => runPackAsync({
        repoRoot: opts.cwd, paths, auto: opts.auto, symbol: opts.symbol, maxTokens: opts.maxTokens, format, onProgress,
      }));
      console.log(renderPack(pack, format));
      if (pack.overBudget) {
        console.error('pactmd pack exceeded its budget. All global invariants were retained.');
      }
    });
}
