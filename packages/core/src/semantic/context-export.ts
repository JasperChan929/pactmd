import { estimateTokens } from '../doc/filters.js';
import { globalDeclarations } from '../doc/invariants.js';
import { activeGuidance, historicalSection } from '../doc/guidance.js';
import type { DocSection, ParsedDocument } from '../doc/types.js';
import type { GitFileDiff } from '../repo/git.js';
import { REVIEW_PROTOCOL, type ContextBundle, type ReviewResponse, type SemanticJudgeId } from '../schema/semantic.js';
import { presentChanges } from './excerpts.js';
import { sha256Hex } from '../utils/hash.js';
import { jsonOutputContract, planSectionsForVerify } from './review.js';

export function extractGlobalInvariants(docs: ParsedDocument[], paths: string[] = []): string[] {
  return Array.from(new Set(globalDeclarations(docs, paths).map((d) => d.content)));
}

export function extractProjectNonGoals(docs: ParsedDocument[]): string[] {
  const nonGoals: string[] = [];
  for (const doc of docs) {
    if (!activeGuidance(doc)) continue;
    for (const sec of doc.sections) {
      if (sec.inlineIgnore || historicalSection(sec)) continue;
      const headingJoined = sec.headingPath.join(' ');
      if (/\bnon[- ]?goals?\b|不做清单|不做/i.test(headingJoined)) {
        for (const pl of sec.proseLines) {
          if (sec.ignoredLines.includes(pl.line)) continue;
          const trimmed = pl.text.trim();
          if (/^[-*]\s+/.test(trimmed)) {
            nonGoals.push(trimmed.replace(/^[-*]\s+/, '').trim());
          }
        }
      }
    }
  }
  return nonGoals;
}

export interface BuildContextBundleInput {
  command: 'verify' | 'challenge';
  judges: SemanticJudgeId[];
  invariants: string[];
  nonGoals: string[];
  changedFiles: string[];
  diffs: GitFileDiff[];
  sections: Array<{ section: DocSection; docLifecycle: string }>;
  fullRepoDocTokens: number;
  privacy?: string;
  /** Informational only. Unselected files do not alter the review material. */
  notice?: string;
  /** Hash of the pinned revision and source contents. Never include raw snippets in the template. */
  sourceDigest?: string;
  scope?: { targetDoc?: string; relatedSectionLimit?: number; base?: string; since?: string; staged?: boolean };
}

export function reviewText(section: DocSection): string {
  if (section.inlineIgnore) return '';
  if (!section.ignoredLines.length) return section.rawText;
  const ignored = new Set(section.ignoredLines);
  return section.rawText.split('\n').map((line, i) =>
    ignored.has(section.lineRange[0] + i) ? '' : line).join('\n');
}

export function buildContextBundle(input: BuildContextBundleInput): ContextBundle {
  const { text: diffSummary, truncations } = presentChanges(input.diffs);

  const sectionPayloads = input.sections.map(({ section, docLifecycle }) => {
    const content = reviewText(section);
    return {
      docPath: section.docPath,
      docLifecycle,
      headingPath: section.headingPath,
      lineRange: section.lineRange,
      estimatedTokens: estimateTokens(content),
      content,
    };
  });

  const plans = input.judges.includes('plan-sync')
    ? new Set(planSectionsForVerify(input.sections).map((p) => p.section.sectionKey)) : new Set<string>();
  const planNumbers = input.sections.flatMap(({ section }, i) => plans.has(section.sectionKey) ? [i + 1] : []);
  // Bind the review to the selected material, including the untruncated diff.
  const reviewId = 'sha256:' + sha256Hex(JSON.stringify([
    REVIEW_PROTOCOL, input.command, input.scope, input.judges, input.invariants, input.nonGoals,
    input.changedFiles, input.diffs.map(({ path, status, oldPath, rawDiff }) => [path, status, oldPath, rawDiff]),
    sectionPayloads, planNumbers, ...(input.privacy ? [input.privacy] : []),
    ...(input.sourceDigest ? [input.sourceDigest] : []),
    ...(truncations.length ? [truncations, diffSummary] : []),
  ]), 64);
  const responseTemplate: ReviewResponse = {
    protocol: REVIEW_PROTOCOL, command: input.command, reviewId,
    batches: input.judges.map((judgeId) => ({ judgeId, rawFindings: [] })),
  };
  const promptParts: string[] = [
    `# pactmd ${input.command} — Zero-Key Review Bundle`,
    `Judges: ${input.judges.join(', ')}`,
    ...(input.privacy ? [input.privacy] : []),
    ...(input.notice ? [input.notice] : []),
    ...(truncations.length ? ['Partial review. Truncated excerpts mark omitted lines. Do not infer facts about missing material.'] : []),
  ];

  if (input.invariants.length > 0) {
    promptParts.push('## Global Invariants (INV-xx)');
    promptParts.push(input.invariants.join('\n'));
  }

  if (input.nonGoals.length > 0) {
    promptParts.push('## Project Non-Goals (DO NOT CHALLENGE)');
    promptParts.push(input.nonGoals.map((ng) => `- ${ng}`).join('\n'));
  }

  if (diffSummary) {
    promptParts.push('## Changed Code / Diff');
    promptParts.push(diffSummary);
  }

  promptParts.push('## Targeted Document Sections');
  for (const [i, s] of sectionPayloads.entries()) {
    promptParts.push(
      `### [${i + 1}] ${s.docPath} (${s.docLifecycle}) — ${s.headingPath.join(' > ') || '(root)'} [L${s.lineRange[0]}-L${s.lineRange[1]}]\n${s.content}`,
    );
  }

  promptParts.push(
    '## Review Instructions',
    ...(planNumbers.length ? [`For plan-sync only review numbered sections ${planNumbers.join(', ')}.`] : []),
    ...(input.command === 'verify' ? [
      'Distinguish observed code behavior from intended constraints. Report code_drift, doc_drift, or needs_decision for each behavior conflict.',
    ] : []),
    'Inspect ONLY the targeted sections above against the code/diff or cross-doc rules.',
    'Report only high-signal conflicts, spec violations, completed unchecked tasks, semantic duplicates, or severe ambiguities. Quote exact text verbatim and abstain if no real issue exists.',
    'For code judgments cite changed code paths. For document contradictions cite the other document.',
    jsonOutputContract(input.judges.includes('behavior-drift'), responseTemplate),
  );

  const reviewPrompt = promptParts.join('\n\n');
  const estimatedTokens = estimateTokens(reviewPrompt);
  const selectedSectionTokens = sectionPayloads.reduce(
    (sum, s) => sum + s.estimatedTokens,
    0,
  );
  const tokenReductionRatio =
    input.fullRepoDocTokens > 0
      ? Math.max(0, Math.min(1, 1 - selectedSectionTokens / input.fullRepoDocTokens))
      : 0;

  return {
    command: input.command,
    judges: input.judges,
    invariants: input.invariants,
    nonGoals: input.nonGoals,
    changedFiles: input.changedFiles,
    diffSummary,
    ...(truncations.length && { truncations }),
    sections: sectionPayloads,
    estimatedTokens,
    fullRepoDocTokens: input.fullRepoDocTokens,
    tokenReductionRatio,
    responseTemplate,
    reviewPrompt,
  };
}
