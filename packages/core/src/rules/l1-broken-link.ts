import { isPlaceholderPath, slugifyHeading } from '../doc/filters.js';
import path from 'node:path';
import type { ParsedDocument } from '../doc/types.js';
import { computeFingerprint } from '../ignore/fingerprint.js';
import type { Finding } from '../schema/finding.js';
import { resolvePosixRelative } from '../utils/paths.js';
import { sourcePage, type L1RuleContext } from './context.js';

const RULE_ID = 'l1/broken-link';

function isExternalLink(url: string): boolean {
  return /^(?:https?:\/\/|mailto:|tel:|data:|javascript:)/i.test(url.trim());
}

function translationFallback(ctx: L1RuleContext, doc: ParsedDocument, target: string): string | null {
  const translation = sourcePage(ctx, doc);
  if (!translation || !target.startsWith(translation.local)) return null;
  const fallback = translation.source + target.slice(translation.local.length);
  return ctx.docMap.has(fallback) ? fallback : null;
}

function hasAnchor(ctx: L1RuleContext, doc: ParsedDocument, anchor: string): boolean {
  const slug = slugifyHeading(anchor);
  if (!slug || doc.headingSlugs.has(slug) || doc.headingSlugs.has(anchor.toLowerCase())) return true;
  // VitePress turns dotted option names into dash-separated anchors.
  let dir = path.posix.dirname(doc.docPath);
  while (!ctx.fileTree.hasDir(path.posix.join(dir, '.vitepress'))) {
    if (dir === '.') return false;
    dir = path.posix.dirname(dir);
  }
  return doc.sections.some((s) => {
    const heading = s.headingPath.at(-1);
    const label = heading?.replace(/<[^>]+>/g, '').replaceAll('.', ' ');
    return label && slugifyHeading(label) === slug;
  });
}

export function runBrokenLinkRule(ctx: L1RuleContext): Finding[] {
  const findings: Finding[] = [];

  for (const doc of ctx.docs) {
    if (doc.lifecycle === 'immutable' || doc.lifecycle === 'ignore') continue;
    const severity = doc.lifecycle === 'evergreen' ? 'P0' : 'P2';

    for (const section of doc.sections) {
      if (section.inlineIgnore) continue;
      const ignoredLines = new Set(section.ignoredLines);

      for (const link of section.links) {
        if (ignoredLines.has(link.line)) continue;
        const rawUrl = link.url.trim();
        if (!rawUrl || isExternalLink(rawUrl) || rawUrl.startsWith('/') || /^[A-Z_]+_URL$/.test(rawUrl)) continue;
        if (isPlaceholderPath(rawUrl) || (rawUrl === 'url' && link.text === 'text')) continue;

        const [filePartRaw, anchorPartRaw] = rawUrl.split('#');
        const filePart = (filePartRaw ?? '').split('?')[0]?.trim() ?? '';
        const anchorPart = anchorPartRaw?.trim() ?? '';

        // Same-document heading anchor
        if (!filePart && anchorPart) {
          let decodedAnchor = anchorPart;
          try {
            decodedAnchor = decodeURIComponent(anchorPart);
          } catch {
            // keep raw anchor
          }
          if (!hasAnchor(ctx, doc, decodedAnchor)) {
            const fingerprint = computeFingerprint({
              ruleId: RULE_ID,
              docPath: doc.docPath,
              headingPath: section.headingPath,
              anchorOrQuote: link.rawMarkdown,
            });

            findings.push({
              id: `${RULE_ID}:${fingerprint.slice(7)}`,
              fingerprint,
              ruleId: RULE_ID,
              source: 'deterministic',
              severity,
              confidence: 1.0,
              category: 'broken_link',
              docPath: doc.docPath,
              docLifecycle: doc.lifecycle,
              headingPath: section.headingPath,
              lineRange: [link.line, link.line],
              docQuote: link.rawMarkdown,
              codeEvidence: `Missing heading anchor '#${anchorPart}' in ${doc.docPath}`,
              reason: `Broken in-document anchor link '#${anchorPart}' does not match any heading in ${doc.docPath}.`,
              suggestedAction: {
                type: 'manual_review',
                summary: `Update or remove broken anchor '#${anchorPart}'.`,
              },
            });
          }
          continue;
        }

        // Relative file target
        let decodedFile = filePart;
        try {
          decodedFile = decodeURIComponent(filePart);
        } catch {
          // keep raw
        }

        const expectedRel = resolvePosixRelative(doc.docPath, decodedFile);
        if ((decodedFile === '.' || decodedFile === './') && !anchorPart) continue;
        const resolved = ctx.fileTree.hasFile(expectedRel) ? expectedRel :
          ctx.fileTree.resolvePath(decodedFile, doc.docPath) ??
          (!path.posix.extname(decodedFile) && ctx.fileTree.hasFile(`${expectedRel}.md`)
            ? `${expectedRel}.md` : null) ?? translationFallback(ctx, doc, expectedRel);
        if (!resolved) {
          const target = ctx.renameMap.get(expectedRel);
          // Generated reference pages can be intentionally absent in a checkout.
          if (!target && !expectedRel.startsWith('..') && !path.isAbsolute(expectedRel) &&
              ctx.fileTree.isGitignored(expectedRel)) continue;
          const renamedDoc = target && ctx.docMap.get(target);
          let anchor = anchorPart;
          try {
            anchor = decodeURIComponent(anchorPart);
          } catch {
            // Keep the original anchor for the same check used for existing links.
          }
          const validAnchor = !anchor || (renamedDoc && hasAnchor(ctx, renamedDoc, anchor));
          const renamedTo = target && validAnchor && ctx.fileTree.hasFile(target) ? target : undefined;

          const fingerprint = computeFingerprint({
            ruleId: RULE_ID,
            docPath: doc.docPath,
            headingPath: section.headingPath,
            anchorOrQuote: link.rawMarkdown,
          });

          // Git names are root-relative. Preserve the link label, query and fragment.
          const replacementText = renamedTo
            ? link.rawMarkdown.replace(`](${filePart}`, () => {
                const relative = path.posix.relative(path.posix.dirname(doc.docPath), renamedTo);
                const prefix = filePart.startsWith('./') && !relative.startsWith('../') ? './' : '';
                return `](${prefix}${relative.split('/').map(encodeURIComponent).join('/')}`;
              })
            : undefined;

          findings.push({
            id: `${RULE_ID}:${fingerprint.slice(7)}`,
            fingerprint,
            ruleId: RULE_ID,
            source: 'deterministic',
            severity,
            confidence: 1.0,
            category: 'broken_link',
            docPath: doc.docPath,
            docLifecycle: doc.lifecycle,
            headingPath: section.headingPath,
            lineRange: [link.line, link.line],
            docQuote: link.rawMarkdown,
            codeEvidence: renamedTo
              ? `Target '${expectedRel}' not found; git rename history shows '${renamedTo}'.`
              : `Target file '${expectedRel}' does not exist in repository.`,
            reason: `Broken relative link '${rawUrl}' points to a non-existent file.`,
            suggestedAction: renamedTo
              ? {
                  type: 'replace',
                  summary: `Update link target to renamed file '${renamedTo}'.`,
                  replacementText,
                  targetPath: renamedTo,
                }
              : {
                  type: 'manual_review',
                  summary: `Fix or remove broken link '${rawUrl}'.`,
                },
          });
          continue;
        }

        // File exists; validate optional heading anchor if target is a parsed doc
        if (anchorPart) {
          const targetDoc = ctx.docMap.get(resolved);
          if (targetDoc) {
            let decodedAnchor = anchorPart;
            try {
              decodedAnchor = decodeURIComponent(anchorPart);
            } catch {
              // keep raw
            }
            if (!hasAnchor(ctx, targetDoc, decodedAnchor)) {
              const fingerprint = computeFingerprint({
                ruleId: RULE_ID,
                docPath: doc.docPath,
                headingPath: section.headingPath,
                anchorOrQuote: link.rawMarkdown,
              });

              findings.push({
                id: `${RULE_ID}:${fingerprint.slice(7)}`,
                fingerprint,
                ruleId: RULE_ID,
                source: 'deterministic',
                severity,
                confidence: 1.0,
                category: 'broken_link',
                docPath: doc.docPath,
                docLifecycle: doc.lifecycle,
                headingPath: section.headingPath,
                lineRange: [link.line, link.line],
                docQuote: link.rawMarkdown,
                codeEvidence: `Target '${resolved}' exists, but heading anchor '#${anchorPart}' was not found.`,
                reason: `Broken heading anchor '#${anchorPart}' in linked document '${resolved}'.`,
                suggestedAction: {
                  type: 'manual_review',
                  summary: `Update anchor '#${anchorPart}' to match a heading in '${resolved}'.`,
                },
              });
            }
          }
        }
      }
    }
  }

  return findings;
}
