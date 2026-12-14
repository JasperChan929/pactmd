import { readFileSync } from 'node:fs';
import { createProvider } from './openai-compatible.js';

export interface ReviewFlags {
  context?: boolean;
  review?: string;
  llm?: boolean;
}

export function reviewOptions({ context, review, llm }: ReviewFlags) {
  if ([context, review !== undefined, llm].filter(Boolean).length > 1) {
    throw new Error('Choose only one of --context, --review or --llm.');
  }
  if (review !== undefined) {
    const text = readFileSync(review === '-' ? 0 : review, 'utf8');
    try {
      return { review: JSON.parse(text.replace(/^\uFEFF/, '')) as unknown };
    } catch {
      throw new Error('Expected a single JSON review response. Use the responseTemplate from --context.');
    }
  }
  return { context, providerFactory: llm ? createProvider : undefined };
}
