import { FindingSchema, ReviewScopeSchema, type Finding, type ReviewScope } from '../schema/finding.js';
import { sha256Hex } from '../utils/hash.js';

const Content = FindingSchema.omit({ reviewEvidence: true });

/** Bind the normalized verdict, cited paths and complete suggested action to the
 * material actually reviewed. This detects drift, not the identity of the author. */
export function bindEvidence(finding: Finding, scope: ReviewScope, reviewId: string): Finding {
  const content = Content.parse(finding);
  const normalized = ReviewScopeSchema.parse(scope);
  const findingHash = 'sha256:' + sha256Hex(JSON.stringify([normalized, reviewId, content]), 64);
  return { ...content, reviewEvidence: { version: 1, scope: normalized, reviewId, findingHash } };
}

export function intact(finding: Finding): boolean {
  const proof = finding.reviewEvidence;
  return !!proof && bindEvidence(finding, proof.scope, proof.reviewId).reviewEvidence!.findingHash === proof.findingHash;
}
