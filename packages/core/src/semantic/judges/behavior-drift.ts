import type { DocSection } from '../../doc/types.js';
import type { GitFileDiff } from '../../repo/git.js';
import { describeSections, describeChanges, jsonOutputContract } from './common.js';

export interface BehaviorDriftInput {
  invariants: string[];
  sections: Array<{ section: DocSection; docLifecycle: string }>;
  diffs: GitFileDiff[];
  renderedChanges?: string;
  codeSnippets: Array<{ path: string; content: string }>;
}

export function buildBehaviorDriftPrompt(input: BehaviorDriftInput): {
  systemPrompt: string;
  userPrompt: string;
} {
  const systemPrompt = [
    'behavior-drift: compare actual code with the quoted document.',
    'A binding SPEC or INV violation, including a stub, is spec_violation with verdict code_drift and action fix_code. Preserve the requirement.',
    'For behavior_conflict, use doc_drift when the description is stale, code_drift when the implementation broke a rule, or needs_decision with manual_review when direction is unclear.',
    'Ignore harmless implementation detail, refactoring, logging and style. Cite only supplied code or diff paths.',
    jsonOutputContract(true),
  ].join('\n');

  const parts = [
    input.invariants.length ? `Global invariants\n${input.invariants.join('\n')}` : '',
    describeSections(input.sections),
    input.renderedChanges ?? describeChanges(input.diffs, input.codeSnippets),
  ];
  return { systemPrompt, userPrompt: parts.filter(Boolean).join('\n\n') };
}
