import type { CodeEvidence, PackDecision, PackedInvariant } from '../schema/pack.js';
import type { Candidate } from './select.js';

/** Decide what to send to the caller. This policy never changes scan or verify gates. */
export function decidePack(
  paths: string[], rules: PackedInvariant[], candidates: Candidate[], evidence?: CodeEvidence,
): PackDecision {
  if (evidence) {
    const publicEntry = ['tool', 'command', 'route'].includes(evidence.kind) ||
      evidence.refs.some((ref) => ref.role === 'registration');
    return { mode: 'full', reason: publicEntry ? 'public-interface' : 'requested-symbol' };
  }
  if (candidates.some(({ item }) => item.tier === 1 ||
      item.matchReasons.some((m) => /^(?:scope-match|module|current-scope)/.test(m)))) {
    return { mode: 'full', reason: 'scoped-rules' };
  }
  if (candidates.some(({ versioned }) => versioned)) return { mode: 'full', reason: 'versioned-guidance' };
  if (candidates.some(({ item }) => paths.includes(item.docPath) ||
      item.matchReasons.some((m) => /^(?:exact-path|directory-guide|doc-edited):/.test(m)))) {
    return { mode: 'full', reason: 'direct-match' };
  }
  if (candidates.some(({ weak }) => !weak)) {
    return paths.length > 1
      ? { mode: 'full', reason: 'multiple-targets' }
      : { mode: 'compact', reason: 'related-document' };
  }
  if (rules.length) return { mode: 'compact', reason: 'global-rules' };
  return { mode: 'skip', reason: candidates.length ? 'weak-match' : 'no-context' };
}
