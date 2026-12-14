import { isAgentEntryDoc } from '../doc/filters.js';
import { computeFingerprint } from '../ignore/fingerprint.js';
import type { Finding } from '../schema/finding.js';
import { basenamePosix } from '../utils/paths.js';
import type { L1RuleContext } from './context.js';

const RULE_ID = 'l1/stale-or-bloat';

const PROGRESS_OR_TODO_PATTERN = /(PROGRESS|TODO|CHANGELOG_WIP)/i;

export function runStaleOrBloatRule(ctx: L1RuleContext): Finding[] {
  const findings: Finding[] = [];
  const rulesCfg = ctx.config.rules;

  for (const doc of ctx.docs) {
    if (doc.lifecycle === 'immutable' || doc.lifecycle === 'ignore') continue;

    const firstLine =
      doc.rawContent.split('\n').find((l) => l.trim().length > 0)?.trim() || doc.docPath;

    // 1. Expired review_by date in frontmatter
    if (doc.frontmatter.review_by) {
      const reviewDate = new Date(doc.frontmatter.review_by);
      if (!Number.isNaN(reviewDate.getTime()) && reviewDate.getTime() < ctx.now.getTime()) {
        const fingerprint = computeFingerprint({
          ruleId: RULE_ID,
          docPath: doc.docPath,
          headingPath: [],
          anchorOrQuote: `review_by:${doc.frontmatter.review_by}`,
        });

        findings.push({
          id: `${RULE_ID}:${fingerprint.slice(7)}`,
          fingerprint,
          ruleId: RULE_ID,
          source: 'deterministic',
          severity: 'P2',
          confidence: 1.0,
          category: 'stale_or_bloat',
          docPath: doc.docPath,
          docLifecycle: doc.lifecycle,
          headingPath: [],
          lineRange: [1, 1],
          docQuote: `review_by: ${doc.frontmatter.review_by}`,
          codeEvidence: `Current date is ${ctx.now.toISOString().slice(0, 10)}; review_by was ${doc.frontmatter.review_by}.`,
          reason: `Document '${doc.docPath}' passed its scheduled review date (${doc.frontmatter.review_by}).`,
          suggestedAction: {
            type: 'manual_review',
            summary: `Review '${doc.docPath}' for accuracy and bump review_by or archive it.`,
          },
        });
      }
    }

    // 2. Entry doc (AGENTS.md / CLAUDE.md / GEMINI.md / CODEX.md / copilot-instructions.md) line/token budget
    const base = basenamePosix(doc.docPath);
    if (isAgentEntryDoc(doc.docPath)) {
      if (
        doc.lineCount > rulesCfg.agentsMaxLines ||
        doc.estimatedTokens > rulesCfg.agentsMaxTokens
      ) {
        const fingerprint = computeFingerprint({
          ruleId: RULE_ID,
          docPath: doc.docPath,
          headingPath: [],
          anchorOrQuote: `entry-budget:${base}`,
        });

        findings.push({
          id: `${RULE_ID}:${fingerprint.slice(7)}`,
          fingerprint,
          ruleId: RULE_ID,
          source: 'deterministic',
          severity: 'P2',
          confidence: 1.0,
          category: 'stale_or_bloat',
          docPath: doc.docPath,
          docLifecycle: doc.lifecycle,
          headingPath: [],
          lineRange: [1, doc.lineCount],
          docQuote: firstLine,
          codeEvidence: `lines=${doc.lineCount} (max ${rulesCfg.agentsMaxLines}), estimatedTokens=${doc.estimatedTokens} (max ${rulesCfg.agentsMaxTokens}).`,
          reason: `Entrypoint doc '${doc.docPath}' exceeds Tier 0 context budget (${doc.lineCount} lines, ~${doc.estimatedTokens} tokens).`,
          suggestedAction: {
            type: 'manual_review',
            summary: `Trim '${doc.docPath}' to <= ${rulesCfg.agentsMaxLines} lines / <= ${rulesCfg.agentsMaxTokens} tokens and route details to sub-docs.`,
          },
        });
      }
    }

    // 3. Ephemeral PROGRESS / TODO bloated completed checklist
    if (doc.lifecycle === 'ephemeral' || PROGRESS_OR_TODO_PATTERN.test(base)) {
      const allTasks = doc.sections.flatMap((s) => s.taskItems);
      const completedTasks = allTasks.filter((t) => t.checked).length;
      const totalTasks = allTasks.length;
      const completionRatio = totalTasks > 0 ? completedTasks / totalTasks : 0;

      if (
        completedTasks >= rulesCfg.bloatMinCompletedTasks &&
        completionRatio > rulesCfg.bloatCompletionRatio &&
        doc.lineCount >= rulesCfg.bloatMinLines
      ) {
        const fingerprint = computeFingerprint({
          ruleId: RULE_ID,
          docPath: doc.docPath,
          headingPath: [],
          anchorOrQuote: `checklist-bloat:${doc.docPath}`,
        });

        const pct = Math.round(completionRatio * 100);
        findings.push({
          id: `${RULE_ID}:${fingerprint.slice(7)}`,
          fingerprint,
          ruleId: RULE_ID,
          source: 'deterministic',
          severity: 'P3',
          confidence: 1.0,
          category: 'stale_or_bloat',
          docPath: doc.docPath,
          docLifecycle: doc.lifecycle,
          headingPath: [],
          lineRange: [1, doc.lineCount],
          docQuote: firstLine,
          codeEvidence: `${completedTasks}/${totalTasks} tasks completed (${pct}%), ${doc.lineCount} lines.`,
          reason: `Ephemeral checklist '${doc.docPath}' is ${pct}% completed (${completedTasks} done items) and bloated (${doc.lineCount} lines).`,
          suggestedAction: {
            type: 'archive',
            summary: `Archive completed history from '${doc.docPath}' to docs/archive/ and keep only active tasks.`,
            targetPath: `docs/archive/${base}`,
          },
        });
      }
    }
  }

  return findings;
}
