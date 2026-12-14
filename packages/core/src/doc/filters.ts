import type { DocSection } from './types.js';

const PLACEHOLDER_PATTERNS: RegExp[] = [
  /(?:^|\/)foo\/bar\b/i,
  /^bar\/baz\b/i,
  /^example\//i,
  /^examples\//i,
  /^path\/to\//i,
  /^your[-_]/i,
  /^(?:home|users)\/(?:johndoe|username|your[-_]name)\//i,
  /^(?:\$[A-Z_][A-Z0-9_]*|%[A-Z_][A-Z0-9_]*%)\//i,
  /\/your[-_]/i,
  /[<>{}[\]*?]/,
  /\.\.\./,
  /^sample\//i,
  /^my[-_]/i,
];

const NON_FILE_PREFIXES: RegExp[] = [
  /^[a-z0-9+().-]+:\/\//i, // URL schemes including http(s)://, file://, ws(s)://
  /^mailto:/i,
  /^tel:/i,
  /^data:/i,
  /^#/,
  /^@[a-z0-9._-]+\/[a-z0-9._-]+$/i, // scoped npm packages like @pactmd/core
  /^--?[a-z0-9]/i, // CLI flags
  /^(?:~\/|localhost:\d+\/|\.\.?\/$)/i,
  /^\/api\//i, // HTTP API routes
  /^\/v\d+\//i,
  /^l[123]\/[a-z0-9-]+$/i, // pactmd rule IDs like l1/missing-path
];

const MIME_PREFIXES = new Set([
  'application',
  'text',
  'image',
  'audio',
  'video',
  'multipart',
  'font',
  'model',
]);

const RUNTIME_OR_OPTIONAL_PATH_PATTERNS: RegExp[] = [
  /^\.?pactmd\//i,
  /^\.git\//i,
  /^node_modules\//i,
  /^dist\//i,
  /^coverage\//i,
  /^docs\/archive\/?$/i,
];

const FUTURE_OR_EXAMPLE_HEADING_PATTERN =
  /\b(roadmap|future|planned|non[- ]?goals?|upcoming|todo\s+later|benchmark|fixtures?)\b|(规划|未来|不做|远期|基准集|评估基准|正样本|负样本)/i;

const ILLUSTRATIVE_LINE_PATTERN =
  /(例如|比如|假设|即使文件名是|e\.g\.|for example|such as|hypothetically)/i;

const FILE_EXT_PATTERN =
  /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|py|go|rs|java|kt|rb|php|cs|cpp|cc|c|h|hpp|swift|scala|sh|bash|zsh|ps1|md|mdx|mdc|json|yaml|yml|toml|ini|sql|graphql|gql|proto|html|css|scss|vue|svelte|txt|xml)$/i;

const AGENT_ENTRY_DOC_PATTERNS: RegExp[] = [
  /^(?:AGENTS|AGENTS\.override|CLAUDE|CLAUDE\.local|CODEX|GEMINI)\.md$/i,
  /^\.(?:claude|gemini)\/(?:CLAUDE|GEMINI)\.md$/i,
  /^\.github\/copilot-instructions\.md$/i,
];

export function isAgentEntryDoc(docPath: string): boolean {
  const normalized = docPath.replaceAll('\\', '/').replace(/^\.\//, '');
  return AGENT_ENTRY_DOC_PATTERNS.some((re) => re.test(normalized));
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjkCount += 1;
    } else if (!/\s/.test(ch)) {
      otherCount += 1;
    }
  }
  return Math.ceil(cjkCount / 1.5 + otherCount / 4);
}

export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function isFutureOrNonGoalHeading(headingPath: string[]): boolean {
  return headingPath.some((h) => FUTURE_OR_EXAMPLE_HEADING_PATTERN.test(h));
}

export function isIllustrativeLine(lineText: string): boolean {
  return ILLUSTRATIVE_LINE_PATTERN.test(lineText);
}

export function isPlaceholderPath(raw: string): boolean {
  const cleaned = raw.trim().replace(/^['"`(]+|['"`),.;:]+$/g, '');
  if (!cleaned) return true;
  return PLACEHOLDER_PATTERNS.some((re) => re.test(cleaned));
}

export function isNonFileReference(raw: string): boolean {
  const cleaned = raw.trim();
  if (!cleaned) return true;
  if (NON_FILE_PREFIXES.some((re) => re.test(cleaned))) return true;
  if (RUNTIME_OR_OPTIONAL_PATH_PATTERNS.some((re) => re.test(cleaned.replace(/^\.\//, '')))) return true;

  // MIME types such as application/json, text/plain
  const slashParts = cleaned.split('/');
  if (slashParts.length === 2 && slashParts[0] && MIME_PREFIXES.has(slashParts[0].toLowerCase())) {
    return true;
  }

  // HTTP route / URL fragment
  if (cleaned.startsWith('/')) {
    return true;
  }

  // Plain word-pair alternatives like "evergreen/ephemeral" or "README/PLAN"
  if (!FILE_EXT_PATTERN.test(cleaned) && !cleaned.endsWith('/')) {
    return true;
  }

  return false;
}

export interface ExtractedPathCandidate {
  path: string;
  line: number;
  rawToken: string;
}

const INLINE_CODE_REGEX = /`([^`\n]+)`/g;
const PROSE_PATH_REGEX =
  /(?:^|[\s([{"'（【])((?:\.\.?\/)?(?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+\.[a-zA-Z0-9]{1,8})(?=$|[\s)\]}"'）】,:;。，])/g;

export function extractPathCandidates(
  proseLines: Array<{ line: number; text: string }>,
  ignoredLines: Set<number>,
): ExtractedPathCandidate[] {
  const results: ExtractedPathCandidate[] = [];
  const seen = new Set<string>();
  let externalList = false;
  let previousLine = 0;
  const remotePaths = new Set<string>();

  for (const { line, text } of proseLines) {
    if (line !== previousLine + 1 || !/^\s*[-+*]\s/.test(text)) externalList = false;
    previousLine = line;
    if (ignoredLines.has(line)) continue;
    if (/\b(?:not available locally|remote files only|not in this repo(?:sitory)?)\b|仅远程提供|不在本仓库/i.test(text)) {
      externalList = true;
      continue;
    }
    if (/^\s*(?:<!--.*-->|<<<\s)/.test(text)) continue;
    // Template includes resolve against a site generator's source root.
    if (/^\s*\{\*.*\*\}\s*$/.test(text)) continue;
    if (isIllustrativeLine(text)) continue;

    // Strip markdown links [label](url) so broken links are handled by l1/broken-link, not double-reported
    const textWithoutMdLinks = text.replace(/\[[^\]]*\]\([^)]+\)/g, ' ');

    const addCandidate = (token: string, rawToken: string): void => {
      const candidate = token.trim().replace(/^['"]|['"]$/g, '');
      if (externalList) remotePaths.add(candidate);
      if (remotePaths.has(candidate)) return;
      if (!candidate.includes('/')) return;
      // Skip shell commands with spaces
      if (/\s/.test(candidate)) return;
      if (isPlaceholderPath(candidate) || isNonFileReference(candidate)) return;

      const dedupeKey = `${line}:${candidate}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      results.push({ path: candidate, line, rawToken });
    };

    // 1. Inline code spans
    INLINE_CODE_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = INLINE_CODE_REGEX.exec(textWithoutMdLinks)) !== null) {
      const inner = match[1]?.trim();
      if (!inner) continue;
      // Ignore markdown link snippets inside inline code, e.g. `[Token](./token.md)`
      if (inner.includes('](')) continue;
      if (!inner.includes('/') || /\s/.test(inner)) continue;
      // Strip optional line suffix like foo/bar.ts:12 or foo/bar.ts#L10
      const stripped = inner.replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L\d+)?)$/, '');
      addCandidate(stripped, `\`${inner}\``);
    }

    // 2. Bare paths in prose (outside inline code)
    const proseOutsideInlineCode = textWithoutMdLinks.replace(INLINE_CODE_REGEX, ' ');
    PROSE_PATH_REGEX.lastIndex = 0;
    while ((match = PROSE_PATH_REGEX.exec(proseOutsideInlineCode)) !== null) {
      const candidate = match[1];
      // Product/library pairs in prose (e.g. React/Three.js) are not file references.
      if (candidate && /^[A-Z][A-Za-z0-9]+\/[A-Z][A-Za-z0-9]+\.js$/.test(candidate)) continue;
      if (!candidate) continue;
      addCandidate(candidate, candidate);
    }
  }

  return results;
}

// A section belongs to one parsed Markdown snapshot. A new byte sequence
// produces a new section object. Resolutions always use the current file tree.
const pathsBySection = new WeakMap<DocSection, ExtractedPathCandidate[]>();
export function sectionPaths(section: DocSection): readonly ExtractedPathCandidate[] {
  let candidates = pathsBySection.get(section);
  if (!candidates) {
    candidates = extractPathCandidates(section.proseLines, new Set(section.ignoredLines));
    pathsBySection.set(section, candidates);
  }
  return candidates;
}
