import type { DocSection } from '../../doc/types.js';
import { describeSections, JSON_OUTPUT_CONTRACT } from './common.js';

export interface SpecChallengeInput {
  sections: Array<{ section: DocSection; docLifecycle: string }>;
  nonGoals: string[];
  maxFindings: number;
}

export function buildSpecChallengePrompt(input: SpecChallengeInput): {
  systemPrompt: string;
  userPrompt: string;
} {
  const systemPrompt = [
    'You are the pactmd `spec-challenge` semantic judge (Anti-Nitpick Active Spec Challenger).',
    'Your ONLY job is to detect:',
    '1. `ambiguous_spec`: Severe ambiguity or missing acceptance boundary that would cause an AI or developer to implement the wrong behavior.',
    '2. `promotable_constraint`: A prose rule (formatting, naming, import ban, structural constraint) that should be promoted into an automated linter/test check instead of living only in prose.',
    '',
    'ANTI-NITPICK IRON LAW:',
    `- Return AT MOST ${input.maxFindings} highest-impact findings (Top 3-5 hard cap).`,
    '- NEVER challenge items listed under Project Non-goals.',
    '- NEVER suggest prose polish, grammar edits, or speculative over-engineering.',
    '- If the specification is clear and actionable, you MUST return {"findings": []}.',
    '- `docQuote` MUST be copied verbatim from the provided document section.',
    '',
    JSON_OUTPUT_CONTRACT,
  ].join('\n');

  const parts: string[] = [];

  if (input.nonGoals.length > 0) {
    parts.push('## Project Non-Goals (DO NOT CHALLENGE THESE)');
    parts.push(input.nonGoals.map((ng) => `- ${ng}`).join('\n'));
  }

  parts.push('## Document Sections Under Challenge');
  parts.push(describeSections(input.sections));

  return {
    systemPrompt,
    userPrompt: parts.join('\n\n'),
  };
}
