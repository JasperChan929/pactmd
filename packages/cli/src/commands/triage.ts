import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stripVTControlCharacters } from 'node:util';
import type { Command } from 'commander';
import { loadTriage, prepareDecision, type Decision, type Finding } from '@pactmd/core';
import { formatFindingsMd, formatFindingsText, parseOutputFormat } from '../formatters.js';

type Ask = (question: string) => Promise<string>;

async function choose(finding: Finding, ask: Ask): Promise<Decision | undefined> {
  const choices = ['[s] Skip', '[i] Ignore', '[f] Fix code instructions'];
  if (['replace', 'check_task'].includes(finding.suggestedAction.type)) choices.unshift('[a] Accept');
  if (finding.category === 'semantic_duplicate') choices.push('[m] Merge by reference');
  if (['stale_or_bloat', 'duplicate_draft'].includes(finding.category)) choices.push('[r] Archive');
  if (finding.source === 'llm' && !['code_drift', 'needs_decision'].includes(finding.verdict ?? '')) {
    choices.push('[d] Delete quote');
  }
  const answer = (await ask(choices.join(' · ') + ' > ')).trim().toLowerCase();
  if (!choices.some((c) => c.startsWith(`[${answer}]`))) return;
  switch (answer) {
    case 'a': return { type: 'accept' };
    case 'd': return { type: 'delete' };
    case 'r': return { type: 'archive' };
    case 'm': return { type: 'merge', canonicalDoc: (await ask('Keep which document? ')).trim() };
    case 'f': return { type: 'fix_code' };
    case 'i': return {
      type: 'ignore',
      reason: await ask('Reason for ignoring this finding? '),
      expiresAt: (await ask('Expiration (YYYY-MM-DD, optional) ')).trim() || undefined,
    };
  }
}

export function registerTriageCommand(program: Command): void {
  program.command('triage')
    .description('Review findings and explicitly confirm each change. Non-interactive output is read-only.')
    .option('--from <file>', 'Review a JSON scan/verify/challenge report or - for stdin')
    .option('--dry-run', 'List verified findings without prompting or writing')
    .option('--format <type>', 'Output format: text | json | md', 'text')
    .option('--cwd <dir>', 'Target repository directory', process.cwd())
    .action(async (opts: { cwd: string; from?: string; dryRun?: boolean; format: string }) => {
      const report: unknown = opts.from
        ? JSON.parse(readFileSync(opts.from === '-' ? 0 : opts.from, 'utf8').replace(/^\uFEFF/, ''))
        : undefined;
      const result = loadTriage(opts.cwd, report);
      const format = parseOutputFormat(opts.format);
      if (format === 'json') {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      const summary = `${result.findings.length} verified, ${result.rejected} rejected, ${result.readOnly.length} read-only`;
    const notices = [
      ...(result.rejected ? ['Rejected stale, altered, ignored or unverifiable results. Re-run the original review.'] : []),
      ...(result.readOnly.length ? ['Read-only results lack reproducible review evidence. Run verify or challenge again to enable edits.'] : []),
    ];
      if (format === 'md') {
        console.log(['# pactmd triage', '', summary, ...notices, '', ...formatFindingsMd(result.findings),
        ...(result.readOnly.length ? ['', '## Read-only results', ...formatFindingsMd(result.readOnly)] : []),
      ].join('\n'));
        return;
      }
      console.log(summary);
    for (const notice of notices) console.log(notice);
    if (result.readOnly.length) {
      console.log(stripVTControlCharacters(formatFindingsText(result.readOnly).join('\n')));
    }
      const interactive = !opts.dryRun && opts.from !== '-' && process.stdin.isTTY && process.stdout.isTTY;
      if (!result.findings.length && result.readOnly.length) return;
    if (!interactive) {
        console.log(formatFindingsText(result.findings).join('\n'));
        return;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        for (const finding of result.findings) {
          console.log(stripVTControlCharacters(formatFindingsText([finding]).join('\n')));
          const decision = await choose(finding, (q) => rl.question(q));
          if (!decision) continue;
          try {
            const prepared = prepareDecision(opts.cwd, finding, decision);
            console.log(stripVTControlCharacters(prepared.preview));
            if (prepared.apply && (await rl.question('Type yes to apply this change > ')).trim() === 'yes') {
              prepared.apply();
              console.log('Applied.');
            }
          } catch (error) {
            console.error('Skipped:', error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
          }
        }
      } finally {
        rl.close();
      }
    });
}
