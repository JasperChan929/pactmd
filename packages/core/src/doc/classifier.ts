import picomatch from 'picomatch';
import type { PactmdConfig } from '../schema/config.js';
import type { DocAuthority, DocLifecycle } from '../schema/finding.js';
import { basenamePosix, dirnamePosix } from '../utils/paths.js';
import { sectionPaths } from './filters.js';
import { archivedRecord, deferredDraft } from './guidance.js';
import type { ParsedDocument } from './types.js';

const LIFECYCLE_RULE_PRIORITY: Record<DocLifecycle, number> = {
  ignore: 0,
  immutable: 1,
  ephemeral: 2,
  evergreen: 3,
};

const CHANGELOG_HEADING_REGEX = /^#{1,3}\s+\[?v?\d+\.\d+(?:\.\d+)?/im;
const CHANGELOG_MULTI_DATE_REGEX = /^#{1,3}\s+.*\b20\d{2}-\d{2}-\d{2}\b/gm;
const ADR_STATUS_IMMUTABLE_REGEX =
  /^\s*(?:>\s*)?(?:[-*]\s*)?(?:\*\*)?(?:status|状态)(?:\*\*)?\s*[:：]\s*(?:superseded|deprecated|rejected|archived|historical|已废弃|已替代|已归档)\b/im;
// A license notice or a pasted license in an example does not retire a guide.
const LICENSE_OPENING =
  /^(?:#{1,4}\s+)?(?:(?:the )?MIT License(?: \(MIT\))?|Apache License(?:,? Version [\d.]+)?|GNU General Public License|Permission is hereby granted, free of charge\b.*)$/i;
const TEST_DATA_PATH = /(?:^|\/)(?:__fixtures__|tests?\/(?:[^/]+\/)*(?:__fixtures__|fixtures?|testdata|data))\//i;
const NORMATIVE_CONTENT_REGEX =
  /\b(MUST|MUST NOT|NEVER|SHALL|REQUIRED|INV-\d{1,4})\b|(严禁|必须|不得|约束|规范|架构)/;
const EPHEMERAL_CONTENT_REGEX =
  /\b(WIP|work in progress|milestone\s+\d+|sprint\s+\d+|roadmap|future plans?)\b|(里程碑|待办|进度|临时方案|排期)/i;

const IMMUTABLE_PATH_PATTERNS = [
  /(?:^|\/)CHANGELOG(?:\.|$)/i,
  /(?:^|\/)changelogs\/v?\d+(?:\.(?:\d+|x))+\.md$/i,
  /(?:^|\/)adr\//i,
  /(?:^|\/)archive\//i,
  /(?:^|\/)LICENSE(?:\.|$)/i,
];

/** A cheap sufficient condition for excluding a document from task context.
 * Full scans still parse archived headings to validate incoming anchors. */
export function inactiveForPack(file: string, raw: string, config: PactmdConfig): boolean {
  if (config.lifecycleRules.length || /^\s*---/.test(raw)) return false;
  return IMMUTABLE_PATH_PATTERNS.some(pattern => pattern.test(file));
}

const EPHEMERAL_PATH_PATTERNS = [
  /TODO/i,
  /PLAN/i,
  /PROGRESS/i,
  /ROADMAP/i,
  /(?:^|\/)plans\//i,
];

export interface ClassifyContext {
  config: PactmdConfig;
  codePathResolver: (candidatePath: string, fromDocPath: string) => string | null;
}

export function extractLinkedModules(
  doc: ParsedDocument,
  codePathResolver: (candidatePath: string, fromDocPath: string) => string | null,
): string[] {
  const modules = new Set<string>();

  for (const scopePattern of doc.frontmatter.scope) {
    const cleaned = scopePattern.replace(/\/\*.*$/, '').replace(/^\.\//, '');
    if (cleaned) modules.add(cleaned);
  }

  for (const section of doc.sections) {
    const candidates = sectionPaths(section);
    for (const candidate of candidates) {
      const resolved = codePathResolver(candidate.path, doc.docPath);
      if (resolved && !resolved.endsWith('.md') && !resolved.endsWith('.mdx')) {
        const dir = dirnamePosix(resolved);
        modules.add(dir || resolved);
      }
    }
  }

  return Array.from(modules).sort();
}

function deriveDefaultAuthority(
  doc: ParsedDocument,
  lifecycle: DocLifecycle,
): DocAuthority {
  if (doc.frontmatter.authority) {
    return doc.frontmatter.authority;
  }
  if (lifecycle === 'immutable') return 'history';
  if (lifecycle === 'ephemeral') return 'plan';

  const base = basenamePosix(doc.docPath).toUpperCase();
  if (base.includes('SPEC') || base.includes('DESIGN')) return 'spec';
  return 'norm';
}

export function classifyDocument(
  doc: ParsedDocument,
  ctx: ClassifyContext,
): { lifecycle: DocLifecycle; authority: DocAuthority; linkedModules: string[] } {
  const linkedModules = extractLinkedModules(doc, ctx.codePathResolver);

  // Priority 1: Exclude check
  const excluded = ctx.config.exclude.some((p) =>
    picomatch(p, { dot: true })(doc.docPath),
  );
  if (excluded) {
    return { lifecycle: 'ignore', authority: 'derived', linkedModules };
  }

  // Priority 2: Explicit frontmatter & config rules
  if (doc.frontmatter.pactmd) {
    const lifecycle = doc.frontmatter.pactmd;
    return {
      lifecycle,
      authority: deriveDefaultAuthority(doc, lifecycle),
      linkedModules,
    };
  }

  if (
    doc.frontmatter.status &&
    /^(deprecated|archived|superseded|historical)$/i.test(doc.frontmatter.status.trim())
  ) {
    return {
      lifecycle: 'immutable',
      authority: doc.frontmatter.authority ?? 'history',
      linkedModules,
    };
  }

  const matchedConfigRules = ctx.config.lifecycleRules.filter((rule) =>
    picomatch(rule.pattern, { dot: true })(doc.docPath),
  );
  if (matchedConfigRules.length > 0) {
    matchedConfigRules.sort(
      (a, b) => LIFECYCLE_RULE_PRIORITY[a.lifecycle] - LIFECYCLE_RULE_PRIORITY[b.lifecycle],
    );
    const winner = matchedConfigRules[0]!;
    return {
      lifecycle: winner.lifecycle,
      authority: winner.authority ?? deriveDefaultAuthority(doc, winner.lifecycle),
      linkedModules,
    };
  }

  // Priority 3: Content structure + code context inference (0-Token)
  // Test input is not project guidance. Explicit frontmatter/config still wins.
  if ((TEST_DATA_PATH.test(doc.docPath) || /(?:^|\/)testdata\//i.test(doc.docPath)) &&
      !/^(?:README|AGENTS|CLAUDE)\.md$/i.test(basenamePosix(doc.docPath))) {
    return { lifecycle: 'ignore', authority: 'derived', linkedModules };
  }
  const content = doc.rawContent;
  const totalTasks = doc.sections.reduce((acc, s) => acc + s.taskItems.length, 0);
  const nonEmptyLines = content.split('\n').filter((l) => l.trim().length > 0).length;

  // 3a. Historical archive features -> immutable
  const firstProse = doc.sections[0]?.proseLines.find((line) => line.text.trim())?.text.trim() ?? '';
  const dateHeadingMatches = content.match(CHANGELOG_MULTI_DATE_REGEX)?.length ?? 0;
  if (
    archivedRecord(doc) || deferredDraft(doc) ||
    IMMUTABLE_PATH_PATTERNS.some((re) => re.test(doc.docPath)) ||
    (CHANGELOG_HEADING_REGEX.test(content) && dateHeadingMatches >= 2) ||
    ADR_STATUS_IMMUTABLE_REGEX.test(content) ||
    LICENSE_OPENING.test(firstProse)
  ) {
    return {
      lifecycle: 'immutable',
      authority: deriveDefaultAuthority(doc, 'immutable'),
      linkedModules,
    };
  }

  // 3b. Process planning features -> ephemeral
  const taskRatio = nonEmptyLines > 0 ? totalTasks / nonEmptyLines : 0;
  const isChecklistDominant =
    (totalTasks >= 4 && taskRatio >= 0.3) ||
    (totalTasks >= 8 && !NORMATIVE_CONTENT_REGEX.test(content));

  if (isChecklistDominant) {
    return {
      lifecycle: 'ephemeral',
      authority: deriveDefaultAuthority(doc, 'ephemeral'),
      linkedModules,
    };
  }

  // Check weak ephemeral path prior when content also has planning signals or tasks
  const isEphemeralPath = EPHEMERAL_PATH_PATTERNS.some((re) => re.test(doc.docPath));
  if (isEphemeralPath && (totalTasks > 0 || EPHEMERAL_CONTENT_REGEX.test(content))) {
    return {
      lifecycle: 'ephemeral',
      authority: deriveDefaultAuthority(doc, 'ephemeral'),
      linkedModules,
    };
  }

  // 3c. Active normative features OR strong code association -> evergreen
  // Even non-standard filenames like `notes/cache-guide.md` become evergreen when linked to active code!
  if (linkedModules.length > 0 || NORMATIVE_CONTENT_REGEX.test(content)) {
    return {
      lifecycle: 'evergreen',
      authority: deriveDefaultAuthority(doc, 'evergreen'),
      linkedModules,
    };
  }

  // Priority 4: Weak path/filename prior fallback
  if (isEphemeralPath) {
    return {
      lifecycle: 'ephemeral',
      authority: deriveDefaultAuthority(doc, 'ephemeral'),
      linkedModules,
    };
  }

  return {
    lifecycle: 'evergreen',
    authority: deriveDefaultAuthority(doc, 'evergreen'),
    linkedModules,
  };
}
