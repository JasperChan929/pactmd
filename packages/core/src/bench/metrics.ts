import type { Finding } from '../schema/finding.js';
import { toPosixPath } from '../utils/paths.js';
import type { LayerMetrics, NegativeExpectation, PositiveExpectation } from './types.js';

export function matchesPositive(finding: Pick<Finding, 'docPath' | 'category' | 'severity' | 'verdict' | 'docQuote'>, exp: PositiveExpectation): boolean {
  if (toPosixPath(finding.docPath) !== toPosixPath(exp.docPath)) return false;
  if (finding.category !== exp.category) return false;
  if (exp.severity && finding.severity !== exp.severity) return false;
  if (exp.verdict && finding.verdict !== exp.verdict) return false;
  if (exp.quoteContains && !finding.docQuote.includes(exp.quoteContains)) {
    return false;
  }
  return true;
}

export function matchesNegativeViolation(finding: Pick<Finding, 'docPath' | 'category' | 'docQuote'>, exp: NegativeExpectation): boolean {
  if (toPosixPath(finding.docPath) !== toPosixPath(exp.docPath)) return false;
  if (exp.forbiddenCategory && finding.category !== exp.forbiddenCategory) return false;
  if (exp.quoteContains && !finding.docQuote.includes(exp.quoteContains)) return false;
  return true;
}

export function computeMetrics(tp: number, fn: number, fp: number, tn: number, failedNegatives: number): LayerMetrics {
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  // Precision counts findings. FPR counts negative scenarios, once per scenario.
  const fpr = failedNegatives + tn === 0 ? 0 : failedNegatives / (failedNegatives + tn);
  return {
    truePositives: tp,
    falseNegatives: fn,
    falsePositives: fp,
    trueNegatives: tn,
    failedNegatives,
    precision,
    recall,
    fpr,
  };
}
