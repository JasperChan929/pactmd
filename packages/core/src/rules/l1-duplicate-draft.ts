import { computeFingerprint } from '../ignore/fingerprint.js';
import { isAgentEntryDoc } from '../doc/filters.js';
import { activeGuidance } from '../doc/guidance.js';
import type { Finding } from '../schema/finding.js';
import { basenamePosix, dirnamePosix } from '../utils/paths.js';
import type { L1RuleContext } from './context.js';

const RULE_ID = 'l1/duplicate-draft';

const CLONE_SUFFIX_REGEX = /^(.+?)[-_](v(?:[2-9]|\d{2,})|new|final|copy|draft|backup)(\.(?:md|mdx|mdc))$/i;

export function runDuplicateDraftRule(ctx: L1RuleContext): Finding[] {
  const findings: Finding[] = [];
  const ownerMap = new Map<string, string[]>();
  const bodies = new Map<string, string>();

  for (const doc of ctx.docs) {
    if (doc.lifecycle === 'immutable' || doc.lifecycle === 'ignore') continue;

    // 1. Detect obvious AI clone suffixes in filename
    const base = basenamePosix(doc.docPath);
    const match = base.match(CLONE_SUFFIX_REGEX);
    // Flag substantial, byte-equivalent notes without assuming that a filename
    // determines ownership. Avoid mirrored READMEs, templates and scoped variants.
    if (!match && activeGuidance(doc) && !isAgentEntryDoc(base) && !/^README\./i.test(base) &&
        doc.estimatedTokens >= 100 && !doc.frontmatter.scope.length &&
        !doc.frontmatter.owner_of.length && !/(?:^|\/)_?templates?\//i.test(doc.docPath) &&
        doc.sections.every((section) => !section.ignoredLines.length)) {
      const key = [dirnamePosix(doc.docPath), doc.authority, doc.contentHash].join('|');
      const original = bodies.get(key);
      if (!original) bodies.set(key, doc.docPath);
      else if (ctx.docMap.get(original)?.rawContent === doc.rawContent) {
        const first = doc.rawContent.split('\n').findIndex((line) => line.trim());
        const fingerprint = computeFingerprint({
          ruleId: RULE_ID, docPath: doc.docPath, headingPath: [],
          anchorOrQuote: 'identical:' + doc.contentHash,
        });
        findings.push({
          id: RULE_ID + ':' + fingerprint.slice(7), fingerprint, ruleId: RULE_ID,
          source: 'deterministic', severity: 'P2', confidence: 1, category: 'duplicate_draft',
          docPath: doc.docPath, docLifecycle: doc.lifecycle, headingPath: [],
          lineRange: [first + 1, first + 1], docQuote: doc.rawContent.split('\n')[first]!.trim(),
          codeEvidence: `Identical normalized text in ${original} and ${doc.docPath}.`,
          reason: 'Two notes in the same directory contain identical text.',
          suggestedAction: { type: 'manual_review', summary: 'Check whether both copies are intentional.' },
        });
      }
    }
    // A named version transition is a guide, not evidence of a draft copy.
    const versionGuide = /(?:^|[-_])v\d+[-_](?:to|vs)[-_].*v\d+\.(?:md|mdx|mdc)$/i.test(base);
    if (match && !versionGuide) {
      const stem = match[1]!;
      const suffix = match[2]!;
      const ext = match[3]!;
      const dir = dirnamePosix(doc.docPath);
      const siblingBasePath = dir ? `${dir}/${stem}${ext}` : `${stem}${ext}`;
      const hasSiblingBase = ctx.docMap.has(siblingBasePath);

      const firstNonEmptyLine =
        doc.rawContent.split('\n').find((l) => l.trim().length > 0)?.trim() || doc.docPath;

      const fingerprint = computeFingerprint({
        ruleId: RULE_ID,
        docPath: doc.docPath,
        headingPath: [],
        anchorOrQuote: `clone-suffix:${doc.docPath}`,
      });

      findings.push({
        id: `${RULE_ID}:${fingerprint.slice(7)}`,
        fingerprint,
        ruleId: RULE_ID,
        source: 'deterministic',
        severity: 'P2',
        confidence: 1.0,
        category: 'duplicate_draft',
        docPath: doc.docPath,
        docLifecycle: doc.lifecycle,
        headingPath: [],
        lineRange: [1, 1],
        docQuote: firstNonEmptyLine,
        codeEvidence: hasSiblingBase
          ? `Sibling original document '${siblingBasePath}' exists alongside clone suffix '-${suffix}'.`
          : `Filename '${base}' carries draft/clone suffix '${suffix}'.`,
        reason: hasSiblingBase
          ? `Document '${doc.docPath}' looks like an AI clone/draft duplicate of '${siblingBasePath}'.`
          : `Document '${doc.docPath}' uses a draft/clone suffix ('${suffix}') outside .pactmd/scratch/.`,
        suggestedAction: hasSiblingBase
          ? {
              type: 'merge',
              summary: `Merge changes into '${siblingBasePath}' and remove or move '${doc.docPath}' to .pactmd/scratch/.`,
              targetPath: siblingBasePath,
            }
          : {
              type: 'archive',
              summary: `Move draft '${doc.docPath}' into .pactmd/scratch/ or rename to a canonical document.`,
              targetPath: `.pactmd/scratch/${base}`,
            },
      });
    }

    // 2. Collect owner_of declarations
    for (const topic of doc.frontmatter.owner_of) {
      const key = topic.trim().toLowerCase();
      if (!key) continue;
      const list = ownerMap.get(key) ?? [];
      list.push(doc.docPath);
      ownerMap.set(key, list);
    }
  }

  // Emit findings for duplicate owner_of topics
  for (const [topic, docPaths] of ownerMap.entries()) {
    if (docPaths.length <= 1) continue;
    const sorted = [...docPaths].sort();
    const canonical = sorted[0]!;

    for (const dupPath of sorted.slice(1)) {
      const doc = ctx.docMap.get(dupPath);
      if (!doc) continue;

      const fingerprint = computeFingerprint({
        ruleId: RULE_ID,
        docPath: dupPath,
        headingPath: [],
        anchorOrQuote: `owner_of:${topic}`,
      });

      findings.push({
        id: `${RULE_ID}:${fingerprint.slice(7)}`,
        fingerprint,
        ruleId: RULE_ID,
        source: 'deterministic',
        severity: 'P2',
        confidence: 1.0,
        category: 'duplicate_draft',
        docPath: dupPath,
        docLifecycle: doc.lifecycle,
        headingPath: [],
        lineRange: [1, 1],
        docQuote: `owner_of: ${topic}`,
        codeEvidence: `Topic '${topic}' is also claimed as owner_of by '${canonical}'.`,
        reason: `Duplicate single-source-of-truth declaration: both '${canonical}' and '${dupPath}' declare owner_of '${topic}'.`,
        suggestedAction: {
          type: 'merge',
          summary: `Consolidate ownership of '${topic}' into '${canonical}' and remove duplicate definition.`,
          targetPath: canonical,
        },
      });
    }
  }

  return findings;
}
