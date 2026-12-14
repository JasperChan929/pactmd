import type { DocSection } from '../../doc/types.js';
import { describeSections, JSON_OUTPUT_CONTRACT } from './common.js';

export interface DocContradictionInput {
  sections: Array<{ section: DocSection; docLifecycle: string }>;
}

export function buildDocContradictionPrompt(input: DocContradictionInput): {
  systemPrompt: string;
  userPrompt: string;
} {
  const systemPrompt = [
    'You are the pactmd `doc-contradiction` semantic judge (Cross-Doc / Cross-Section auditor).',
    'Your ONLY job is to detect:',
    '1. `internal_contradiction`: Two rules or specifications across documents or sections directly contradict each other.',
    '2. `semantic_duplicate`: Two documents/sections define the SAME concrete rule or protocol in different wording (rephrased duplicate ownership that causes drift).',
    '',
    'STRICT ABSTAIN RULES (High-SNR Priority):',
    '- Normal hierarchical elaboration (e.g., SPEC giving a high-level overview while DESIGN details the implementation) is NOT a semantic duplicate; you MUST return {"findings": []}.',
    '- Only flag genuinely conflicting rules or duplicated detailed specifications.',
    '- `docQuote` MUST be copied verbatim from the target document section, and `evidencePaths` MUST list the conflicting/duplicated document path.',
    '',
    JSON_OUTPUT_CONTRACT,
  ].join('\n');

  const parts: string[] = ['## Active Document Sections'];
  parts.push(describeSections(input.sections));

  return {
    systemPrompt,
    userPrompt: parts.join('\n\n'),
  };
}
