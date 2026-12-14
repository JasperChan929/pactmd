import { sha256Hex } from '../utils/hash.js';
import { toPosixPath } from '../utils/paths.js';

export interface FingerprintInput {
  ruleId: string;
  docPath: string;
  headingPath: string[];
  anchorOrQuote: string;
}

/**
 * Drift-resistant content fingerprint (DESIGN.md §6.3):
 * normalized = lowercase(trim(collapseWhitespace(ruleId + "|" + docPath + "|" + headingPath.join("/") + "|" + anchorOrQuote)))
 * fingerprint = "sha256:" + sha256(normalized).slice(0, 16)
 */
export function computeFingerprint(input: FingerprintInput): string {
  const cleanPart = (s: string): string => s.replace(/\s+/g, ' ').trim();
  const raw = [
    cleanPart(input.ruleId),
    cleanPart(toPosixPath(input.docPath)),
    cleanPart(input.headingPath.map(cleanPart).join('/')),
    cleanPart(input.anchorOrQuote),
  ].join('|');

  const normalized = raw.replace(/\s+/g, ' ').trim().toLowerCase();
  return `sha256:${sha256Hex(normalized, 16)}`;
}
