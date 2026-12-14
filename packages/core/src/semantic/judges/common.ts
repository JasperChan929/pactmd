import {
  SemanticJudgeResponseSchema,
  type RawSemanticFinding,
  type SemanticJudgeId,
} from '../../schema/semantic.js';
import type { DocSection } from '../../doc/types.js';
import type { GitFileDiff } from '../../repo/git.js';
import { jsonOutputContract } from '../review.js';
export { jsonOutputContract, JUDGE_CATEGORIES } from '../review.js';
import { presentChanges } from '../excerpts.js';
import { reviewText } from '../context-export.js';

export function describeSections(sections: Array<{ section: DocSection; docLifecycle: string }>): string {
  return sections.map(({ section, docLifecycle }) =>
    `DOC ${section.docPath} (${docLifecycle}) ${JSON.stringify(section.headingPath)}\n${reviewText(section)}`,
  ).join('\n\n');
}

export function describeChanges(
  diffs: GitFileDiff[], snippets: Array<{ path: string; content: string }>,
): string {
  return presentChanges(diffs, snippets).text;
}

export const JSON_OUTPUT_CONTRACT = jsonOutputContract();

export const JUDGE_RULE_IDS: Record<SemanticJudgeId, string> = {
  'behavior-drift': 'l2/behavior-drift',
  'plan-sync': 'l2/plan-sync',
  'doc-contradiction': 'l2/doc-contradiction',
  'spec-challenge': 'l2/spec-challenge',
};

export function parseSemanticResponseJson(rawText: string): RawSemanticFinding[] {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fenced?.[1] ?? trimmed);
  } catch {
    throw new Error('Semantic judge returned malformed JSON. No verification result was cached.');
  }
  const result = SemanticJudgeResponseSchema.safeParse(parsed);
  if (!result.success) throw new Error('Semantic judge returned an invalid findings payload.');
  return result.data.findings;
}
