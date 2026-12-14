import picomatch from 'picomatch';
import { sectionPaths, isAgentEntryDoc } from '../doc/filters.js';
import { activeGuidance, historicalSection, moduleAnnotations } from '../doc/guidance.js';
import type { DocSection, ParsedDocument } from '../doc/types.js';
import type { RepoFileTree } from '../repo/file-tree.js';
import type {
  IndexedDocMeta,
  IndexedSection,
  ReverseIndex,
  VerificationCacheEntry,
} from '../schema/reverse-index.js';
import { sha256Hex } from '../utils/hash.js';
import { dirnamePosix } from '../utils/paths.js';

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'are',
  'was',
  'were',
  'not',
  'all',
  'but',
  'use',
  'using',
  'used',
  'src',
  'docs',
  'doc',
  'lib',
  'app',
  'index',
  'main',
  'test',
  'tests',
  'spec',
  'file',
  'files',
  'code',
  'must',
  'should',
  'will',
  'can',
  'default',
  'true',
  'false',
  'null',
  'void',
  'return',
  'import',
  'export',
  'const',
  'let',
  'var',
  'function',
  'class',
]);

const BILINGUAL_SYNONYMS: Array<[RegExp, string[]]> = [
  [/限流|频率限制|速率限制/, ['rate', 'limiter', 'ratelimit', 'throttle']],
  [/登录|鉴权|认证|令牌/, ['auth', 'login', 'jwt', 'token']],
  [/缓存|过期时间/, ['cache', 'ttl', 'expire']],
  [/存储|持久化|数据库/, ['storage', 'store', 'sqlite', 'database', 'db']],
  [/导出/, ['export', 'csv']],
  [/配置/, ['config', 'settings']],
  [/路由/, ['route', 'router']],
  [/拓扑/, ['topology']],
  [/发布入口|发版|发行包/, ['release']],
  [/分发入口|命令分发/, ['router']],
  [/视觉沙盒|可视化沙盒/, ['visual', 'sandbox']],
  [/日志/, ['log', 'logger']],
];

export function extractSemanticTokens(text: string): string[] {
  const tokens = new Set<string>();

  // Split camelCase, PascalCase, snake_case, kebab-case, and paths
  const expanded = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]+/g, ' ')
    .replace(/[/_.\-:\\()[\]{}'"`<>?,;!@#$%^&*=+|~]+/g, ' ');

  for (const part of expanded.split(/\s+/)) {
    const lower = part.toLowerCase().trim();
    if (lower.length < 3 || /^\d+$/.test(lower)) continue;
    if (STOP_WORDS.has(lower)) continue;
    if (/^[a-z][a-z0-9]{2,30}$/.test(lower)) {
      tokens.add(lower);
    }
  }

  for (const [pattern, englishTokens] of BILINGUAL_SYNONYMS) {
    if (pattern.test(text)) {
      for (const t of englishTokens) {
        tokens.add(t);
      }
    }
  }

  return Array.from(tokens).sort();
}

const GENERIC_TOP_DIRS = new Set([
  'src',
  'lib',
  'app',
  'apps',
  'packages',
  'pkg',
  'docs',
  'tests',
  'test',
]);

function addMapping(record: Record<string, string[]>, key: string, sectionKey: string): void {
  const arr = record[key] ?? (record[key] = []);
  // Each section is visited once. Its paths, directories and tokens are sets.
  arr.push(sectionKey);
}

// Cache only the lexical inputs. Paths, scope, version choices and the
// verification cache are recomputed for every new working tree.
const lexical = new WeakMap<DocSection, { tokens: string[]; contentHash: string }>();
function sectionTerms(section: DocSection) {
  const cached = lexical.get(section);
  if (cached) return cached;
  const visible = section.ignoredLines.length
    ? section.proseLines.filter((line) => !section.ignoredLines.includes(line.line))
        .map((line) => line.text).join('\n')
    : section.proseText;
  const value = {
    tokens: extractSemanticTokens(`${section.docPath} ${section.headingPath.join(' ')} ${visible}`),
    contentHash: sha256Hex(section.rawText, 16),
  };
  lexical.set(section, value);
  return value;
}

export function buildReverseIndex(
  docs: ParsedDocument[],
  fileTree: RepoFileTree,
  existingCache: Record<string, VerificationCacheEntry> = {},
): ReverseIndex {
  const docMetas: Record<string, IndexedDocMeta> = {};
  const sections: Record<string, IndexedSection> = {};
  // A repository may contain paths or ordinary tokens such as "constructor".
  const pathToSections: Record<string, string[]> = Object.create(null);
  const dirToSections: Record<string, string[]> = Object.create(null);
  const tokenToSections: Record<string, string[]> = Object.create(null);

  const managedDocs = docs.map((d) => d.docPath).sort();

  for (const doc of docs) {
    docMetas[doc.docPath] = {
      docPath: doc.docPath,
      lifecycle: doc.lifecycle,
      authority: doc.authority,
      contentHash: doc.contentHash,
      scope: doc.frontmatter.scope,
      ownerOf: doc.frontmatter.owner_of,
      linkedModules: doc.linkedModules,
    };

    if (!activeGuidance(doc)) {
      continue;
    }

    for (const section of doc.sections) {
      if (section.inlineIgnore || historicalSection(section)) continue;

      const paths = new Set<string>();
      const dirs = new Set<string>();

      for (const scopePattern of doc.frontmatter.scope) {
        const cleanedDir = scopePattern.replace(/\/\*.*$/, '').replace(/^\.\//, '');
        if (cleanedDir) dirs.add(cleanedDir);
      }

      const candidates = sectionPaths(section);
      for (const candidate of candidates) {
        const resolved = fileTree.resolveProsePath(candidate.path, doc.docPath);
        if (resolved) {
          paths.add(resolved);
          const dir = fileTree.hasDir(resolved) ? resolved : dirnamePosix(resolved);
          if (dir && !GENERIC_TOP_DIRS.has(dir.toLowerCase())) {
            dirs.add(dir);
          }
        }
      }

      const terms = sectionTerms(section);
      const indexedSection: IndexedSection = {
        sectionKey: section.sectionKey,
        docPath: doc.docPath,
        headingPath: section.headingPath,
        lineRange: section.lineRange,
        contentHash: terms.contentHash,
        estimatedTokens: section.estimatedTokens,
        paths: Array.from(paths).sort(),
        dirs: Array.from(dirs).sort(),
        tokens: terms.tokens.slice(),
      };

      sections[section.sectionKey] = indexedSection;

      for (const p of indexedSection.paths) {
        addMapping(pathToSections, p, section.sectionKey);
      }
      for (const d of indexedSection.dirs) {
        addMapping(dirToSections, d, section.sectionKey);
      }
      for (const t of indexedSection.tokens) {
        addMapping(tokenToSections, t, section.sectionKey);
      }
    }
  }

  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    managedDocs,
    docs: docMetas,
    sections,
    pathToSections,
    dirToSections,
    tokenToSections,
    verificationCache: existingCache,
  };
}

export interface MatchedSectionResult {
  section: DocSection;
  doc: ParsedDocument;
  score: number;
  matchReasons: string[];
}

function hasReviewContent(section: DocSection): boolean {
  if (section.codeBlocks.length || section.invariants.length) return true;
  const skip = new Set(section.ignoredLines);
  for (const task of section.taskItems) {
    if (task.checked) skip.add(task.line);
  }
  return section.proseLines.some(({ line, text }) => {
    if (skip.has(line) || (section.headingLevel && line === section.lineRange[0])) return false;
    // Avoid spending a slot and a model call on a navigation list or separator.
    return !!text.trim() && !/^\s*(?:[-*_]{3,}|(?:[-*+]\s+)?\[[^\]]+\]\([^)]+\))\s*$/.test(text);
  });
}

export function queryRelevantSections(
  index: ReverseIndex,
  changedFiles: string[],
  docs: ParsedDocument[],
  maxSections = 5,
  extraTokens: string[] = [],
  directoryMembers: ReadonlyMap<string, string[]> = new Map(),
): MatchedSectionResult[] {
  const docMap = new Map(docs.map((d) => [d.docPath, d]));
  const moduleRows = new Map<string, Set<string>>();
  const sectionMap = new Map<string, { doc: ParsedDocument; section: DocSection }>();
  for (const doc of docs) {
    if (!activeGuidance(doc)) continue;
    for (const section of doc.sections) {
      if (section.inlineIgnore || historicalSection(section)) continue;
      sectionMap.set(section.sectionKey, { doc, section });
      if (doc.lifecycle === 'evergreen') {
        for (const row of moduleAnnotations(section)) {
          const keys = moduleRows.get(row.name) ?? new Set<string>();
          keys.add(section.sectionKey);
          moduleRows.set(row.name, keys);
        }
      }
    }
  }

  const scores = new Map<string, { score: number; reasons: Set<string> }>();

  const bump = (sectionKey: string, points: number, reason: string): void => {
    if (!sectionMap.has(sectionKey)) return;
    const entry = scores.get(sectionKey) ?? { score: 0, reasons: new Set<string>() };
    if (entry.reasons.has(reason)) return;
    entry.score += points;
    entry.reasons.add(reason);
    scores.set(sectionKey, entry);
  };

  // JSON round trips restore Object.prototype even for null-prototype maps.
  const lookup = (edges: Record<string, string[]>, key: string) =>
    Object.hasOwn(edges, key) ? edges[key]! : [];

  // Root navigation can explicitly delegate the current phase to a document
  // whose name and text do not contain any of the changed filenames.
  if (changedFiles.length) {
    for (const { doc, section } of sectionMap.values()) {
      const title = section.headingPath.at(-1) ?? '';
      if (doc.guidanceRole === 'scope' &&
          /^(?:\d+[.、]\s*)?(?:current (?:stage|phase|scope)|scope rule|当前阶段|当前范围|适用范围)/i.test(title)) {
        bump(section.sectionKey, 16, 'current-scope');
      }
    }
  }

  const scopes = docs
    .filter((d) => d.lifecycle !== 'immutable' && d.lifecycle !== 'ignore' && d.frontmatter.scope.length)
    .map((doc) => ({ doc, matches: picomatch(doc.frontmatter.scope, { dot: true }) }));

  for (const filePath of changedFiles) {
    for (const part of filePath.split('/')) {
      for (const sk of moduleRows.get(part) ?? []) bump(sk, 14, `module:${part}`);
    }
    // 1. Direct doc edit
    const changedDoc = docMap.get(filePath);
    if (changedDoc && changedDoc.lifecycle !== 'immutable' && changedDoc.lifecycle !== 'ignore') {
      for (const s of changedDoc.sections) {
        bump(s.sectionKey, 10, `doc-edited:${filePath}`);
      }
    }

    // 2. Exact path edge match
    for (const sk of lookup(index.pathToSections, filePath)) {
      bump(sk, 12, `exact-path:${filePath}`);
    }
    // Directory input should recall references to its children without giving
    // a long list of files in one section disproportionate weight.
    const members = directoryMembers.get(filePath);
    if (members) {
      // Directory requests should surface the module's own guide before other
      // documents that merely mention the same word.
      const dir = filePath === '.' ? '' : filePath + '/';
      for (const name of ['README.md', 'index.md', 'AGENTS.md']) {
        const landing = docMap.get(dir + name);
        for (const section of landing?.sections ?? []) {
          bump(section.sectionKey, 18, `directory-guide:${filePath}`);
        }
      }
      const childHits = new Set(lookup(index.dirToSections, filePath));
      for (const child of members) {
        for (const sk of lookup(index.pathToSections, child)) childHits.add(sk);
      }
      for (const sk of childHits) bump(sk, 6, `dir-match:${filePath}`);
    }

    // 3. Frontmatter scope glob match
    for (const { doc, matches } of scopes) {
      if (matches(filePath) || members?.some((file) => matches(file))) {
        for (const s of doc.sections) {
          bump(s.sectionKey, 8, `scope-match:${filePath}`);
        }
      }
    }

    // 4. Directory edge match
    let dir = dirnamePosix(filePath);
    while (dir) {
      for (const sk of lookup(index.dirToSections, dir)) {
        bump(sk, 5, `dir-match:${dir}`);
      }
      dir = dirnamePosix(dir);
    }

    // 5. Cross-language token edge match (file path tokens)
    const fileTokens = extractSemanticTokens(filePath);
    for (const token of fileTokens) {
      for (const sk of lookup(index.tokenToSections, token)) {
        bump(sk, 3, `token:${token}`);
      }
    }
  }

  for (const token of extraTokens) {
    for (const sk of lookup(index.tokenToSections, token)) {
      bump(sk, 1, `diff-token:${token}`);
    }
  }

  const ranked: MatchedSectionResult[] = [];
  for (const [sectionKey, data] of scores.entries()) {
    const ref = sectionMap.get(sectionKey);
    if (!ref || !hasReviewContent(ref.section)) continue;
    const { doc, section } = ref;
    // Bundled skills carry supporting manuals for their own use. Weak keyword
    // overlap alone must not pull them into unrelated code reviews.
    const skill = doc.docPath.match(/^(.*?skills\/[^/]+)\/(?:SKILL\.md$|(?:references|examples|assets)\/)/i);
    if (skill && !changedFiles.some((p) => p === skill[1] || p.startsWith(skill[1] + '/')) &&
        !Array.from(data.reasons).some((r) => /^(?:exact-path|scope-match|current-scope)/.test(r))) continue;
    const heading = new Set(extractSemanticTokens(section.headingPath.at(-1) ?? ''));
    const titleHits = Array.from(data.reasons).filter((r) =>
      r.startsWith('token:') && heading.has(r.slice(6))).length;
    const authority = doc.guidanceRole === 'current' ? 6 :
      isAgentEntryDoc(doc.docPath) || doc.authority === 'spec' ? 5 : 0;
    const activeTask = section.taskItems.some((t) => !t.checked);
    const weight = doc.lifecycle === 'ephemeral' && !activeTask ? 0.45 : 1;
    ranked.push({
      section: ref.section,
      doc: ref.doc,
      score: (data.score + titleHits * 6 + authority) * weight,
      matchReasons: Array.from(data.reasons),
    });
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.section.sectionKey.localeCompare(b.section.sectionKey);
  });

  return ranked.slice(0, maxSections);
}
