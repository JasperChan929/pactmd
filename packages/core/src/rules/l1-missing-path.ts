import { sectionPaths, isFutureOrNonGoalHeading, type ExtractedPathCandidate } from '../doc/filters.js';
import path from 'node:path';
import { computeFingerprint } from '../ignore/fingerprint.js';
import type { Finding } from '../schema/finding.js';
import { resolvePosixRelative, toPosixPath } from '../utils/paths.js';
import { sourcePage, type L1RuleContext } from './context.js';
import { artifactCells, isGeneratedReference } from './artifacts.js';
import type { DocSection, ParsedDocument } from '../doc/types.js';

const RULE_ID = 'l1/missing-path';

function translatedExample(source: ParsedDocument | undefined, section: DocSection, token: string) {
  if (!source) return false;
  const anchor = (s: DocSection) => s.headingPath.at(-1)?.match(/\{\s*#([^\s}]+)\s*\}$/)?.[1];
  const id = anchor(section);
  if (!id) return false;
  const peer = source.sections.find((s) => anchor(s) === id);
  if (!peer || peer.inlineIgnore) return false;
  const mentions = peer.proseLines.filter((p) => p.text.includes(token) && !peer.ignoredLines.includes(p.line));
  return mentions.length === 1 && /\b(?:imaginary|hypothetical) file\b/i.test(mentions[0]!.text);
}

const REMOVED_HEADING = /\b(?:removed (?:files|paths)|what (?:gets|was) removed|what['’]s gone|legacy (?:files|paths|locations))\b|已移除|已删除/i;
const OUTPUT_PREFIX = /\b(?:will (?:be )?(?:create|generate|write)|create (?:a |the )?(?:new )?(?:file|directory|folder)|copy .{0,50} to|installed (?:in|under)|imaginary file at|hypothetical file at)\b|(?:将生成|新建文件|假设存在)/i;
const OUTPUT_SUFFIX = /^(?:\s+(?:file|directory|folder))?\s+(?:(?:will be|is|are|was|were) (?:generated|created|deleted|removed|written)|exists, (?:no|yes)\b)|^\s*[—–|:]\s*(?:obsolete|removed|replaced by)\b|^\s*(?:将被创建|已删除|已移除)/i;

function describesOtherLayout(
  candidate: ExtractedPathCandidate, text: string, section: DocSection, subdirs: Set<string>,
): boolean {
  const pos = text.indexOf(candidate.rawToken);
  if (pos < 0) return false;
  // Restrict intent to the immediate clause. A line may mention both an output
  // and an existing source file which must still be checked.
  const before = text.slice(0, pos).split(/[`;。]/).at(-1)!;
  const after = text.slice(pos + candidate.rawToken.length).split(/[`;。]/)[0]!;
  if (/\bif\s*$/i.test(before) && /^\s+exists\b/i.test(after)) return true;
  if (candidate.path.startsWith('@') && text.includes('`' + candidate.path.slice(1) + '` exists')) return true;
  if (/\b(?:path would be|is written to|try to import)\s*$/i.test(before)) return true;
  if (/\b(?:this repo(?:sitory)?|repo(?:sitory)? root|must (?:already )?exist|checked in at)\b|本仓|必须存在/i.test(text)) return false;
  const clause = text.slice(0, pos).split(/[。；;]|\.\s+/).at(-1)!;
  if (/(?:^|[，,])\s*如\s*`[^`]+`\s*(?:对应|映射到)\s*$/.test(clause)) return true;
  // A remote checkout citation needs both a revision and attribution. Never
  // suppress an unrelated local reference elsewhere on the same line.
  const revision = /(?:\b[a-f\d]{7,40}\b|\bv?\d+\.\d+\.\d+\b)/i;
  const attribution = /(?:对照|来源|节选|静态阅读|上游|外部仓库|upstream|source:|raw\.githubusercontent|https?:\/\/)/i;
  if (!/^\.\.?\//.test(candidate.path) && revision.test(clause.slice(-200)) && attribution.test(text) &&
      !/(?:本地文件|本地路径|local (?:file|path))\s*$/i.test(clause)) return true;
  const citeAt = text.slice(pos + candidate.rawToken.length);
  if (/\bv\d+\.\d+\.\d+\b/i.test(clause) && /^\s*(?:L\d|的\s*`[\w.]+`)/.test(citeAt)) return true;
  if (/(?:源码节选|节选自|摘录来自|excerpt from)\s*[（(]?\s*$/i.test(clause) && /^\s*L\d/.test(citeAt) &&
      (revision.test(text) || /https?:\/\//.test(text))) return true;
  if (REMOVED_HEADING.test(section.headingPath.at(-1) ?? '') ||
      OUTPUT_PREFIX.test(before) || OUTPUT_SUFFIX.test(after)) return true;
  if (!candidate.path.endsWith('/')) return false;
  if (/\b(?:skips|ignores|excludes|do not commit|never commit)\b/i.test(clause)) return true;
  if (/^\.[\w-]+\/skills\/$/i.test(candidate.path) &&
      /安装命令|reads skills from|install (?:the )?skills/i.test(text)) return true;
  const name = candidate.path.slice(0, -1);
  // "lib/" can be shorthand for a subdirectory. Explicit "./lib/" and
  // multi-component paths are not ambiguous in the same way.
  if (!name.includes('/') && subdirs.has(name)) return true;
  if (/\b(?:your (?:project|repo)|project-local|machine-wide|if (?:present|it exists))\b/i.test(text)) return true;
  if (/^\s*\|/.test(text) && /^\.[\w-]+\//.test(name) &&
      /\b(?:support matrix|supported tools|installation paths)\b/i.test(section.headingPath.join(' '))) return true;
  return false;
}

// A tutorial can name files relative to a separate sample project. Accept such a
// root only when both the include and the referenced file exist in the tree.
function exampleRoots(ctx: L1RuleContext, content: string): string[] {
  const roots = new Set<string>();
  for (const match of content.matchAll(/^\s*\{\*\s+(\S+)(.*?)\*\}\s*$/gm)) {
    const source = match[1]!.replace(/^(?:\.\.?\/)+/, '');
    if (!ctx.fileTree.hasFile(source)) continue;
    const title = match[2]!.match(/title\["([^"]+)"\]/)?.[1];
    roots.add(title && source.endsWith('/' + title)
      ? source.slice(0, -title.length - 1)
      : path.posix.dirname(source));
  }
  return Array.from(roots);
}

export function runMissingPathRule(ctx: L1RuleContext): Finding[] {
  const findings: Finding[] = [];
  const subdirs = new Set(Array.from(ctx.fileTree.dirSet, (dir) => path.posix.basename(dir)));

  for (const doc of ctx.docs) {
    if (doc.lifecycle !== 'evergreen') continue;
    const examples = exampleRoots(ctx, doc.rawContent);
    const source = sourcePage(ctx, doc)?.page;

    for (const section of doc.sections) {
      if (section.inlineIgnore) continue;
      if (isFutureOrNonGoalHeading(section.headingPath)) continue;
      // GIVEN/WHEN/THEN examples describe the filesystem of a hypothetical run.
      if (/^Scenario\s*:/i.test(section.headingPath.at(-1) ?? '') &&
          /\bWHEN\b/.test(section.proseText) && /\bTHEN\b/.test(section.proseText)) continue;

      const candidates = sectionPaths(section);
      if (!candidates.length) continue;
      const outputs = artifactCells(section);
      const byLine = new Map(section.proseLines.map((pl) => [pl.line, pl.text]));

      for (const candidate of candidates) {
        const resolved = ctx.fileTree.resolvePath(candidate.path, doc.docPath);
        if (resolved) continue;
        if (examples.some((root) => ctx.fileTree.exists(path.posix.join(root, candidate.path)))) continue;
        const text = byLine.get(candidate.line) ?? '';

        const normalized = toPosixPath(candidate.path);
        const docRel = resolvePosixRelative(doc.docPath, normalized);
        const relative = /^\.\.?\//.test(candidate.path);
        const target = relative ? ctx.renameMap.get(docRel) :
          ctx.renameMap.get(normalized) ?? ctx.renameMap.get(docRel);
        if (!target && !relative && !/\brepo(?:sitory)? root\b|仓库根目录/i.test(text) &&
            ctx.fileTree.resolveProsePath(candidate.path, doc.docPath)) continue;
        if (isGeneratedReference(candidate, text, outputs.get(candidate.line))) continue;
        if (!target && (describesOtherLayout(candidate, text, section, subdirs) ||
            translatedExample(source, section, candidate.rawToken))) continue;
        const local = relative ? docRel : normalized;
        if (!target && !local.startsWith('..') && !path.isAbsolute(local) &&
            ctx.fileTree.isGitignored(local)) continue;
        const renamedTo = target && ctx.fileTree.hasFile(target) ? target : undefined;

        const fingerprint = computeFingerprint({
          ruleId: RULE_ID,
          docPath: doc.docPath,
          headingPath: section.headingPath,
          anchorOrQuote: candidate.path,
        });

        const replacementText = renamedTo
          ? candidate.rawToken.replace(candidate.path, () => {
              if (!relative) return renamedTo;
              const local = path.posix.relative(path.posix.dirname(doc.docPath), renamedTo);
              return local.startsWith('../') ? local : `./${local}`;
            })
          : undefined;

        findings.push({
          id: `${RULE_ID}:${fingerprint.slice(7)}`,
          fingerprint,
          ruleId: RULE_ID,
          source: 'deterministic',
          severity: 'P0',
          confidence: 1.0,
          category: 'missing_path',
          docPath: doc.docPath,
          docLifecycle: doc.lifecycle,
          headingPath: section.headingPath,
          lineRange: [candidate.line, candidate.line],
          docQuote: candidate.rawToken,
          codeEvidence: renamedTo
            ? `Path '${candidate.path}' was renamed to '${renamedTo}' (via git -M).`
            : `Path '${candidate.path}' not found in repo root, doc-relative, or workspace roots.`,
          reason: renamedTo
            ? `Referenced path '${candidate.path}' no longer exists; git history shows it was renamed to '${renamedTo}'.`
            : `Referenced path '${candidate.path}' does not exist in the repository.`,
          suggestedAction: renamedTo
            ? {
                type: 'replace',
                summary: `Replace missing path '${candidate.path}' with '${renamedTo}'.`,
                replacementText,
                targetPath: renamedTo,
              }
            : {
                type: 'manual_review',
                summary: `Verify whether '${candidate.path}' was deleted or moved and update the doc.`,
              },
        });
      }
    }
  }

  return findings;
}
