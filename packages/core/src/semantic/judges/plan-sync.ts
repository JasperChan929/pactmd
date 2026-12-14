import type { DocSection } from '../../doc/types.js';
import type { GitFileDiff } from '../../repo/git.js';
import { describeSections, describeChanges, JSON_OUTPUT_CONTRACT } from './common.js';

export interface PlanSyncInput {
  sections: Array<{ section: DocSection; docLifecycle: string }>;
  diffs: GitFileDiff[];
  renderedChanges?: string;
  codeSnippets: Array<{ path: string; content: string }>;
}

export function buildPlanSyncPrompt(input: PlanSyncInput): {
  systemPrompt: string;
  userPrompt: string;
} {
  const systemPrompt = [
    'plan-sync: report plan_already_done only for a fully implemented unchecked task. Quote the exact checkbox line and use check_task.',
    'Report design_superseded only when the implementation clearly replaces a documented decision.',
    'Cite supplied source paths. Names, partial scaffolding and unrelated legacy files do not prove completion.',
    JSON_OUTPUT_CONTRACT,
  ].join('\n');

  const parts = [
    describeSections(input.sections),
    input.renderedChanges ?? describeChanges(input.diffs, input.codeSnippets),
  ];
  return { systemPrompt, userPrompt: parts.filter(Boolean).join('\n\n') };
}
