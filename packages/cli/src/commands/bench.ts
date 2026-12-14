import { fixturesDir } from '../runtime.js';
import type { Command } from 'commander';
import { runBench, runEngineBench, runRepositoryBench, type RepositoryBenchResult } from '@pactmd/core';
import { OpenAICompatibleProvider } from '../openai-compatible.js';
import { formatBenchResult, parseOutputFormat } from '../formatters.js';

function formatRepositories(result: RepositoryBenchResult, format: string): string {
  if (format === 'json') return JSON.stringify(result, null, 2);
  const lines = [`${format === 'md' ? '# ' : ''}pactmd repository benchmark · ${result.repeat} run(s)`];
  for (const repo of result.repositories) {
    const checked = repo.cases.length;
    const failures = repo.cases.filter((item) => !item.passed);
    const status = checked ? `${checked - failures.length}/${checked} checks passed` : 'unlabelled';
    lines.push('', `${format === 'md' ? '## ' : ''}${repo.repoRoot} @ ${repo.revision?.slice(0, 12) ?? 'no HEAD'}${repo.clean ? '' : ' (unverified tree)'}`,
      `- ${repo.scannedDocs} docs, ${repo.findings} findings, ${status}`,
      `- Cold ${repo.coldMs} ms` + (repo.warmMedianMs === null ? '' : `, warm median ${repo.warmMedianMs} ms`),
      `- Signature ${repo.signature}${repo.stable ? '' : ' (INCONSISTENT)'}`);
    for (const gap of repo.coverageGaps ?? []) {
      lines.push(`- Partial scan · ${gap.ruleId} skipped (${gap.skippedFiles} source files not checked)`);
    }
    for (const [rule, count] of Object.entries(repo.counts)) lines.push(`- ${rule} × ${count}`);
    for (const item of failures) lines.push(`- FAIL ${item.id} (${item.docPath}, expected ${item.expected})`);
  }
  return lines.join('\n');
}

export function registerBenchCommand(program: Command): void {
  program
    .command('bench')
    .description('Run deterministic + semantic benchmark suite against fixtures/')
    .option('--fixtures <dir>', 'Use custom fixtures instead of the built-in sample', fixturesDir)
    .option('--engine-only', 'Test deterministic scans, routing and selection without a provider or replay', false)
    .option('--compare', 'Also measure unfiltered full-context responses on the same fixtures (requires --llm)', false)
    .option('--model <name>', 'Override model for this --llm benchmark')
    .option('--llm', 'Run semantic benchmark against live OpenAI-compatible LLM', false)
    .option('--repos <dirs...>', 'Measure read-only Layer 1 scans of existing local repositories')
    .option('--repeat <count>', 'Scans per repository for --repos (default 1)')
    .option('--format <type>', 'Output format: text | json | md', 'text')
    .action(async (opts: {
      compare?: boolean; engineOnly?: boolean; model?: string;
      fixtures: string; llm?: boolean; format?: string; repos?: string[]; repeat?: string;
    }) => {
      if ((opts.compare || opts.model !== undefined) && !opts.llm) {
        throw new Error('--compare and --model require --llm.');
      }
      if (opts.engineOnly && (opts.llm || opts.repos)) {
        throw new Error('--engine-only cannot be combined with --llm or --repos.');
      }
      if (opts.repos) {
        if (opts.llm) throw new Error('--repos uses local scans only. Omit --llm.');
        const result = runRepositoryBench({
          roots: opts.repos, fixturesDir: opts.fixtures, repeat: Number(opts.repeat ?? 1),
        });
        console.log(formatRepositories(result, parseOutputFormat(opts.format)));
        if (!result.passed) process.exitCode = 1;
        return;
      }
      if (opts.repeat) throw new Error('--repeat requires --repos.');
      const format = parseOutputFormat(opts.format);
      const result = opts.engineOnly
        ? await runEngineBench({ fixturesDir: opts.fixtures })
        : await runBench({
          fixturesDir: opts.fixtures, compare: opts.compare,
          providerFactory: opts.llm ? (config) => new OpenAICompatibleProvider({
            ...config, model: opts.model ?? config.model,
          }) : undefined,
        });
      console.log(formatBenchResult(result, format));
      if (!result.passed) {
        process.exitCode = 1;
      }
    });
}
