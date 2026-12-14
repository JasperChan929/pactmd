import { filterIgnoredFindings } from '../ignore/store.js';
import { SEVERITY_ORDER, type Finding } from '../schema/finding.js';
import type { ScanCoverageGap } from '../repo/interface-evidence.js';
export type { ScanCoverageGap } from '../repo/interface-evidence.js';
import type { IgnoreEntry } from '../schema/ignore.js';
import type { L1RuleContext } from './context.js';
import { runAuthorityInversionRule } from './l1-authority-inversion.js';
import { runBrokenLinkRule } from './l1-broken-link.js';
import { runDuplicateDraftRule } from './l1-duplicate-draft.js';
import { runMissingPathRule } from './l1-missing-path.js';
import { runStaleOrBloatRule } from './l1-stale-or-bloat.js';
import { runContentAudit, checkRootDocs } from './l1-content.js';
import { runContractRules } from './l1-contracts.js';

export interface L1RunResult {
  findings: Finding[];
  ignoredCount: number;
  coverageGaps: ScanCoverageGap[];
}

export function deduplicateAndSortFindings(findings: Finding[]): Finding[] {
  const byFingerprint = new Map<string, Finding>();
  for (const f of findings) {
    const existing = byFingerprint.get(f.fingerprint);
    if (!existing || f.confidence > existing.confidence) {
      byFingerprint.set(f.fingerprint, f);
    }
  }

  return Array.from(byFingerprint.values()).sort((a, b) => {
    const sevCmp = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevCmp !== 0) return sevCmp;
    const confCmp = b.confidence - a.confidence;
    if (confCmp !== 0) return confCmp;
    const pathCmp = a.docPath.localeCompare(b.docPath);
    if (pathCmp !== 0) return pathCmp;
    return a.lineRange[0] - b.lineRange[0];
  });
}

export function runLayer1Rules(
  ctx: L1RuleContext,
  ignoreEntries: IgnoreEntry[],
): L1RunResult {
  const coverageGaps: ScanCoverageGap[] = [];
  const rawFindings: Finding[] = [
    ...runBrokenLinkRule(ctx),
    ...runMissingPathRule(ctx),
    ...runAuthorityInversionRule(ctx),
    ...runDuplicateDraftRule(ctx),
    ...runStaleOrBloatRule(ctx),
    ...runContractRules(ctx, coverageGaps),
    ...(ctx.config.rules.unregisteredDoc ? checkRootDocs(ctx) : []),
    ...(ctx.deep ? runContentAudit(ctx) : []),
  ];

  const deduped = deduplicateAndSortFindings(rawFindings);
  const { kept, ignoredCount } = filterIgnoredFindings(deduped, ignoreEntries, ctx.now);

  return {
    findings: kept,
    ignoredCount, coverageGaps,
  };
}
