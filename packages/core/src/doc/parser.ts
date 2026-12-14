import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkFrontmatter from 'remark-frontmatter';
import { parse as parseYaml } from 'yaml';
import type { Content, Heading, Link, ListItem, PhrasingContent, Root, Yaml } from 'mdast';
import { DocAuthoritySchema, DocLifecycleSchema } from '../schema/finding.js';
import { sha256Hex } from '../utils/hash.js';
import { estimateTokens, slugifyHeading } from './filters.js';
import { invariantDeclarations } from './invariants.js';
import type {
  CodeBlock,
  DocSection,
  MarkdownLink,
  ParsedDocument,
  ParsedFrontmatter,
  ProseLine,
  TaskItem,
} from './types.js';

const PACTMD_IGNORE_REGEX = /<!--\s*pactmd-ignore(?::\s*(.*?))?\s*-->/i;

const mdProcessor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkFrontmatter, ['yaml']);

function extractNodeText(node: Content | PhrasingContent): string {
  if ('value' in node && typeof node.value === 'string') {
    return node.value;
  }
  if ('children' in node && Array.isArray(node.children)) {
    return node.children
      .map((child) => extractNodeText(child as Content | PhrasingContent))
      .join('');
  }
  return '';
}

function parseFrontmatterYaml(yamlValue: string): ParsedFrontmatter {
  const fallback: ParsedFrontmatter = {
    scope: [],
    owner_of: [],
    raw: {},
  };

  try {
    const parsed: unknown = parseYaml(yamlValue);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return fallback;
    }
    const obj = parsed as Record<string, unknown>;
    const lifecycleResult = DocLifecycleSchema.safeParse(obj.pactmd);
    const authorityResult = DocAuthoritySchema.safeParse(obj.authority);

    const scope = Array.isArray(obj.scope)
      ? obj.scope.filter((x): x is string => typeof x === 'string')
      : typeof obj.scope === 'string'
        ? [obj.scope]
        : [];

    const ownerOf = Array.isArray(obj.owner_of)
      ? obj.owner_of.filter((x): x is string => typeof x === 'string')
      : typeof obj.owner_of === 'string'
        ? [obj.owner_of]
        : [];

    const reviewBy =
      typeof obj.review_by === 'string'
        ? obj.review_by
        : obj.review_by instanceof Date
          ? obj.review_by.toISOString().slice(0, 10)
          : undefined;

    const status = typeof obj.status === 'string' ? obj.status : undefined;

    return {
      pactmd: lifecycleResult.success ? lifecycleResult.data : undefined,
      authority: authorityResult.success ? authorityResult.data : undefined,
      status,
      scope,
      owner_of: ownerOf,
      review_by: reviewBy,
      raw: obj,
    };
  } catch {
    return fallback;
  }
}

interface RawSectionBoundary {
  headingPath: string[];
  headingLevel: number;
  startLine: number;
  endLine: number;
  inlineIgnore?: string;
}

function collectMarkdownLinks(node: Content | Root, out: MarkdownLink[], lines: string[], anchors: Set<string>): void {
  if (node.type === 'html') {
    for (const match of node.value.matchAll(/<(?:a|h[1-6])\b[^>]*?\s(?:id|name)\s*=\s*["']([^"']+)["']/gi)) {
      anchors.add(match[1]!.toLowerCase());
    }
    return;
  }
  if (node.type === 'code' || node.type === 'inlineCode') {
    return;
  }
  if (node.type === 'link') {
    const linkNode = node as Link;
    const line = linkNode.position?.start.line ?? 1;
    const text = extractNodeText(linkNode);
    const rawLine = lines[line - 1] ?? '';
    const pos = linkNode.position;
    const literal = pos && pos.end.line === line
      ? rawLine.slice(pos.start.column - 1, pos.end.column - 1)
      : undefined;
    out.push({
      text,
      imageOnly: linkNode.children.length === 1 && linkNode.children[0]?.type === 'image',
      url: linkNode.url,
      line,
      rawMarkdown: literal || `[${text}](${linkNode.url})`,
    });
    return;
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      collectMarkdownLinks(child as Content, out, lines, anchors);
    }
  }
}

function collectTaskItems(node: Content | Root, out: TaskItem[], lines: string[]): void {
  if (node.type === 'listItem') {
    const item = node as ListItem;
    if (typeof item.checked === 'boolean') {
      const line = item.position?.start.line ?? 1;
      const rawLine = lines[line - 1] ?? '';
      const firstChild = item.children[0];
      const text = firstChild ? extractNodeText(firstChild).trim() : rawLine.trim();
      out.push({
        checked: item.checked,
        text,
        line,
        endLine: item.position?.end.line ?? line,
        rawLine,
      });
    }
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      collectTaskItems(child as Content, out, lines);
    }
  }
}

function collectCodeBlocks(node: Content | Root, out: CodeBlock[]): void {
  if (node.type === 'code') {
    const startLine = node.position?.start.line ?? 1;
    const endLine = node.position?.end.line ?? startLine;
    out.push({
      lang: node.lang ?? null,
      value: node.value,
      lineRange: [startLine, endLine],
    });
    return;
  }
  if ('children' in node && Array.isArray(node.children)) {
    for (const child of node.children) {
      collectCodeBlocks(child as Content, out);
    }
  }
}

export function parseMarkdownDocument(
  docPath: string,
  absolutePath: string,
  rawContent: string,
): ParsedDocument {
  const normalizedContent = rawContent.replace(/\r\n/g, '\n');
  const lines = normalizedContent.split('\n');
  const lineCount = lines.length;
  const contentHash = sha256Hex(normalizedContent, 16);

  const tree = mdProcessor.parse(normalizedContent) as Root;

  let frontmatter: ParsedFrontmatter = { scope: [], owner_of: [], raw: {} };
  let frontmatterEndLine = 0;

  for (const child of tree.children) {
    if (child.type === 'yaml') {
      const yamlNode = child as Yaml;
      frontmatter = parseFrontmatterYaml(yamlNode.value);
      frontmatterEndLine = yamlNode.position?.end.line ?? 0;
      break;
    }
  }

  // Collect all headings (H1-H6) for slug table, and H1-H4 for section splitting
  const headingSlugs = new Set<string>();
  const slugCounts = new Map<string, number>();
  const splitHeadings: Array<{ level: number; text: string; line: number }> = [];

  for (const child of tree.children) {
    if (child.type === 'heading') {
      const h = child as Heading;
      const text = extractNodeText(h).trim();
      // Markdown site generators can preserve a stable anchor across translations.
      const explicitId = text.match(/\{\s*#([^\s}]+)\s*\}\s*$/);
      if (explicitId) headingSlugs.add(explicitId[1]!.toLowerCase());
      const baseSlug = slugifyHeading(explicitId ? text.slice(0, explicitId.index) : text);
      if (baseSlug) {
        const count = slugCounts.get(baseSlug) ?? 0;
        const uniqueSlug = count === 0 ? baseSlug : `${baseSlug}-${count}`;
        slugCounts.set(baseSlug, count + 1);
        headingSlugs.add(uniqueSlug);
      }
      if (h.depth <= 4) {
        splitHeadings.push({
          level: h.depth,
          text,
          line: h.position?.start.line ?? 1,
        });
      }
    }
  }

  // Build section boundaries
  const boundaries: RawSectionBoundary[] = [];
  const bodyStartLine = Math.min(frontmatterEndLine + 1, Math.max(1, lineCount));

  if (splitHeadings.length === 0) {
    boundaries.push({
      headingPath: [],
      headingLevel: 0,
      startLine: bodyStartLine,
      endLine: Math.max(bodyStartLine, lineCount),
    });
  } else {
    const firstHeading = splitHeadings[0]!;
    if (firstHeading.line > bodyStartLine) {
      const preambleText = lines.slice(bodyStartLine - 1, firstHeading.line - 1).join('\n').trim();
      if (preambleText.length > 0) {
        boundaries.push({
          headingPath: [],
          headingLevel: 0,
          startLine: bodyStartLine,
          endLine: firstHeading.line - 1,
        });
      }
    }

    const headingStack: Array<{ level: number; text: string }> = [];

    for (let i = 0; i < splitHeadings.length; i += 1) {
      const current = splitHeadings[i]!;
      const next = splitHeadings[i + 1];

      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= current.level) {
        headingStack.pop();
      }
      headingStack.push({ level: current.level, text: current.text });

      // Check for <!-- pactmd-ignore: ... --> immediately above the heading
      let inlineIgnore: string | undefined;
      for (let lookBack = current.line - 2; lookBack >= Math.max(0, current.line - 4); lookBack -= 1) {
        const prevLine = (lines[lookBack] ?? '').trim();
        if (!prevLine) continue;
        const ignoreMatch = prevLine.match(PACTMD_IGNORE_REGEX);
        if (ignoreMatch) {
          inlineIgnore = (ignoreMatch[1] ?? 'inline ignore').trim() || 'inline ignore';
        }
        break;
      }

      boundaries.push({
        headingPath: headingStack.map((item) => item.text),
        headingLevel: current.level,
        startLine: current.line,
        endLine: next ? next.line - 1 : lineCount,
        inlineIgnore,
      });
    }
  }

  const allLinks: MarkdownLink[] = [];
  const allTasks: TaskItem[] = [];
  const allCodeBlocks: CodeBlock[] = [];
  collectMarkdownLinks(tree, allLinks, lines, headingSlugs);
  collectTaskItems(tree, allTasks, lines);
  collectCodeBlocks(tree, allCodeBlocks);

  const codeLineSet = new Set<number>();
  for (const cb of allCodeBlocks) {
    for (let l = cb.lineRange[0]; l <= cb.lineRange[1]; l += 1) {
      codeLineSet.add(l);
    }
  }

  const sections: DocSection[] = boundaries.map((b, idx) => {
    const rawSlice = lines.slice(b.startLine - 1, b.endLine);
    const rawText = rawSlice.join('\n');

    let sectionInlineIgnore = b.inlineIgnore;
    const ignoredLines = new Set<number>();

    // Inspect lines for inline ignores (both section-start and paragraph/line level)
    let sawNonHeadingContent = false;
    for (let offset = 0; offset < rawSlice.length; offset += 1) {
      const lineNum = b.startLine + offset;
      if (codeLineSet.has(lineNum)) continue;
      const text = rawSlice[offset] ?? '';
      const trimmed = text.trim();

      if (offset === 0 && b.headingLevel > 0) {
        const headingIgnore = trimmed.match(PACTMD_IGNORE_REGEX);
        if (headingIgnore) {
          sectionInlineIgnore = (headingIgnore[1] ?? 'inline ignore').trim() || 'inline ignore';
        }
        continue;
      }

      if (!trimmed) continue;

      // Past decisions are often interleaved with current instructions. Only
      // suppress explicitly withdrawn records, never the surrounding section.
      if (/^(?:[-*+]\s+)?(?:[\w.-]+\s+)?(?:历史确认[，,、 ]*当前搁置|已撤销决策|previously accepted[ ,–-]+now (?:withdrawn|shelved))\s*[:：]/i.test(trimmed)) {
        ignoredLines.add(lineNum);
        continue;
      }
      const ignoreMatch = trimmed.match(PACTMD_IGNORE_REGEX);
      if (ignoreMatch) {
        const reason = (ignoreMatch[1] ?? 'inline ignore').trim() || 'inline ignore';
        const isStandaloneComment = /^<!--\s*pactmd-ignore(?::\s*.*?)?\s*-->$/i.test(trimmed);

        if (isStandaloneComment && !sawNonHeadingContent) {
          sectionInlineIgnore = reason;
        } else if (isStandaloneComment) {
          // Ignore the following contiguous non-empty block (paragraph/list)
          ignoredLines.add(lineNum);
          for (let k = offset + 1; k < rawSlice.length; k += 1) {
            const nextText = (rawSlice[k] ?? '').trim();
            if (!nextText) {
              if (k > offset + 1) break;
              continue;
            }
            ignoredLines.add(b.startLine + k);
          }
        } else {
          // Trailing comment on same line
          ignoredLines.add(lineNum);
        }
        continue;
      }

      sawNonHeadingContent = true;
    }

    if (sectionInlineIgnore) {
      for (let l = b.startLine; l <= b.endLine; l += 1) {
        ignoredLines.add(l);
      }
    }

    const proseLines: ProseLine[] = [];
    for (let offset = 0; offset < rawSlice.length; offset += 1) {
      const lineNum = b.startLine + offset;
      if (codeLineSet.has(lineNum)) continue;
      proseLines.push({ line: lineNum, text: rawSlice[offset] ?? '' });
    }
    const proseText = proseLines.map((p) => p.text).join('\n');

    const sectionCodeBlocks = allCodeBlocks.filter(
      (cb) => cb.lineRange[0] >= b.startLine && cb.lineRange[0] <= b.endLine,
    );
    const sectionTasks = allTasks.filter(
      (t) => t.line >= b.startLine && t.line <= b.endLine,
    );
    const sectionLinks = allLinks.filter(
      (lk) => lk.line >= b.startLine && lk.line <= b.endLine,
    );

    const invariants = invariantDeclarations(docPath, proseLines, ignoredLines).map((d) => d.content);

    const headingSlugKey = b.headingPath.length > 0 ? b.headingPath.join(' > ') : '(preamble)';
    const sectionKey = `${docPath}#${idx}:${headingSlugKey}`;

    return {
      sectionKey,
      docPath,
      headingPath: b.headingPath,
      headingLevel: b.headingLevel,
      lineRange: [b.startLine, Math.max(b.startLine, b.endLine)],
      estimatedTokens: estimateTokens(rawText),
      rawText,
      proseText,
      proseLines,
      codeBlocks: sectionCodeBlocks,
      taskItems: sectionTasks,
      invariants,
      links: sectionLinks,
      inlineIgnore: sectionInlineIgnore,
      ignoredLines: Array.from(ignoredLines).sort((a, bNum) => a - bNum),
    };
  });

  return {
    docPath,
    absolutePath,
    rawContent: normalizedContent,
    contentHash,
    lineCount,
    estimatedTokens: estimateTokens(normalizedContent),
    frontmatter,
    headingSlugs,
    sections,
    lifecycle: 'evergreen',
    authority: 'norm',
    linkedModules: [],
  };
}
