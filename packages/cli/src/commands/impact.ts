import { withProgress } from '../progress.js';
import { InvalidArgumentError, type Command } from 'commander';
import { checkImpacts, traceImpact } from '@pactmd/core';

const location = (row: { docPath: string; line: number }) => row.docPath + ':' + row.line;

export function registerImpactCommand(program: Command) {
  program.command('impact [doc]')
    .description('Trace a suspect prose line, or recheck all open cases without a model')
    .option('--line <number>', 'Source line (1-based)', raw => {
      if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        throw new InvalidArgumentError('Expected a positive line number.');
      }
      return Number(raw);
    })
    .option('--confirm <token>', 'Mark only the previewed source as wrong in local impact state')
    .option('--resolve <token>', 'Close one case after reviewing its current downstream statements')
    .option('--format <type>', 'Output format: text | json | md', 'text')
    .option('--cwd <dir>', 'Target repository directory', process.cwd())
    .action(async (doc: string | undefined, options: {
      cwd: string; line?: number; confirm?: string; resolve?: string; format: string;
    }) => {
      const { cwd: repoRoot, line, confirm, resolve, format } = options;
      if (doc !== undefined ? !doc || !line || resolve !== undefined : line !== undefined || confirm !== undefined) {
        throw new Error('Use impact <doc> --line N [--confirm TOKEN] or impact [--resolve TOKEN].');
      }
      const prefix = format === 'md' ? '## ' : '';
      if (doc) {
        const result = await withProgress(format, onProgress =>
          traceImpact({ repoRoot, docPath: doc, line: line!, confirm, onProgress }));
        if (format === 'json') return console.log(JSON.stringify(result, null, 2));
        const rows = [prefix + (result.confirmed ? 'Confirmed source ' : 'Preview ') + location(result.source),
          result.source.quote, 'Review candidates from matching text and explicit links. Verify each independently.'];
        for (const item of result.affected) {
          rows.push(`- ${location(item)} · ${item.relation} · depth ${item.depth} via ${location(item.via)}`);
        }
        if (!result.confirmed) rows.push(result.ambiguous ? 'Repeated source. Disambiguate before confirming.'
          : 'If the source is wrong, repeat this command with --confirm ' + result.token);
        console.log(rows.join('\n'));
        return;
      }
      const result = await withProgress(format, onProgress => checkImpacts({ repoRoot, resolve, onProgress }));
      if (format === 'json') return console.log(JSON.stringify(result, null, 2));
      const rows = [prefix + (result.resolved ? 'Case closed. ' : '') + result.cases.length + ' open case(s)'];
      for (const item of result.cases) {
        rows.push((item.source ? location(item.source) : 'Source changed or unavailable') + ' · ' + item.id.slice(0,12),
          item.removedOrChanged + ' prior target(s) changed or unavailable. Check for residual errors.');
        for (const row of item.pending) rows.push('- Review ' + location(row));
        rows.push('Only after manual review, close with pactmd impact --resolve ' + item.resolveToken);
      }
      console.log(rows.join('\n'));
    });
}
