import { sectionPaths, isFutureOrNonGoalHeading } from '../doc/filters.js';
import { computeFingerprint } from '../ignore/fingerprint.js';
import type { Finding } from '../schema/finding.js';
import type { L1RuleContext } from './context.js';

const RULE_ID = 'l1/authority-inversion';

const HISTORICAL_CONTEXT_PATTERN =
  /\b(history|historical|archive|archived|superseded|deprecated|legacy|formerly|previously|background|obsolete|replaced)\b|(历史|归档|已废弃|已替代|背景|原方案|早期|过去|旧版)/i;

export function runAuthorityInversionRule(ctx: L1RuleContext): Finding[] {
  const findings: Finding[] = [];

  for (const doc of ctx.docs) {
    if (doc.lifecycle !== 'evergreen') continue;

    for (const section of doc.sections) {
      if (section.inlineIgnore) continue;
      if (isFutureOrNonGoalHeading(section.headingPath)) continue;
      if (HISTORICAL_CONTEXT_PATTERN.test(section.headingPath.join(' '))) continue;

      const ignoredLines = new Set(section.ignoredLines);
      const lineTextMap = new Map(section.proseLines.map((pl) => [pl.line, pl.text]));
      const seenTargets = new Set<string>();

      const checkReference = (targetPath: string, line: number, quote: string): void => {
        if (ignoredLines.has(line)) return;
        const resolved = ctx.fileTree.resolvePath(targetPath, doc.docPath);
        if (!resolved || resolved === doc.docPath) return;

        const targetDoc = ctx.docMap.get(resolved);
        if (!targetDoc) return;
        if (targetDoc.lifecycle !== 'immutable' && targetDoc.authority !== 'derived') {
          return;
        }

        const lineText = lineTextMap.get(line) ?? '';
        if (HISTORICAL_CONTEXT_PATTERN.test(lineText)) return;
        if (/(?:^|\/)(?:changelog|release[-_]notes|license)\.mdx?$/i.test(resolved) &&
            !/\b(?:normative|specification|source of truth|must follow|authoritative)\b|现行规范|权威依据/i.test(lineText)) return;

        const dedupeKey = `${line}:${resolved}`;
        if (seenTargets.has(dedupeKey)) return;
        seenTargets.add(dedupeKey);

        const fingerprint = computeFingerprint({
          ruleId: RULE_ID,
          docPath: doc.docPath,
          headingPath: section.headingPath,
          anchorOrQuote: resolved,
        });

        const targetRole =
          targetDoc.lifecycle === 'immutable' ? 'immutable archive' : 'derived summary';

        findings.push({
          id: `${RULE_ID}:${fingerprint.slice(7)}`,
          fingerprint,
          ruleId: RULE_ID,
          source: 'deterministic',
          severity: 'P2',
          confidence: 1.0,
          category: 'authority_inversion',
          docPath: doc.docPath,
          docLifecycle: doc.lifecycle,
          headingPath: section.headingPath,
          lineRange: [line, line],
          docQuote: quote,
          codeEvidence: `Target '${resolved}' has lifecycle='${targetDoc.lifecycle}', authority='${targetDoc.authority}'.`,
          reason: `Active evergreen doc cites ${targetRole} '${resolved}' as a current normative reference without historical context.`,
          suggestedAction: {
            type: 'manual_review',
            summary: `Replace reference to '${resolved}' with the current authoritative spec, or explicitly label it as historical background.`,
            targetPath: resolved,
          },
        });
      };

      // Check markdown links
      for (const link of section.links) {
        if (link.imageOnly) continue;
        const filePart = link.url.split('#')[0]?.split('?')[0]?.trim() ?? '';
        if (!filePart || /^(?:\/|https?:\/\/|mailto:)/i.test(filePart)) continue;
        checkReference(filePart, link.line, link.rawMarkdown);
      }

      // Check inline path references
      const candidates = sectionPaths(section);
      for (const candidate of candidates) {
        checkReference(candidate.path, candidate.line, candidate.rawToken);
      }
    }
  }

  return findings;
}
