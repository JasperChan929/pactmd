import path from 'node:path';
import { nestedEntry } from '../doc/invariants.js';
import { activeGuidance, moduleAnnotations } from '../doc/guidance.js';
import type { ParsedDocument, ProseLine } from '../doc/types.js';
import {
  extractSemanticTokens, queryRelevantSections, type MatchedSectionResult,
} from '../index/reverse-index.js';
import type { WorkspaceSnapshot } from '../pipeline.js';
import type { PackedInvariant, PackedSection } from '../schema/pack.js';
import { dirnamePosix, resolvePosixRelative, toPosixPath } from '../utils/paths.js';

export function taskPaths(snapshot: WorkspaceSnapshot, paths: string[]): string[] {
  const result = new Set<string>();
  for (const raw of paths) {
    const normalized = toPosixPath(raw);
    const relative = path.relative(snapshot.repoRoot, path.resolve(snapshot.repoRoot, normalized));
    const file = toPosixPath(relative) || '.';
    if (!raw.trim() || file === '..' || file.startsWith('../') || path.isAbsolute(relative) ||
        (path.win32.isAbsolute(normalized) && !path.isAbsolute(normalized))) {
      throw new Error(`Expected a path inside the repository: ${raw}`);
    }
    if (file !== '.' && snapshot.fileTree.isExcluded(file, snapshot.fileTree.hasDir(file))) continue;
    const doc = snapshot.docMap.get(file);
    if (!snapshot.references.has(file) && (!doc || activeGuidance(doc))) result.add(file);
  }
  return Array.from(result).sort();
}

function withEntryScope(doc: ParsedDocument): ParsedDocument {
  if (!nestedEntry(doc) || doc.frontmatter.scope.length) return doc;
  const scope = [dirnamePosix(doc.docPath) + '/**'];
  return { ...doc, frontmatter: { ...doc.frontmatter, scope } };
}

function linesFor(hit: MatchedSectionResult, pinned?: Set<number>): ProseLine[] {
  const { section } = hit;
  const rows = moduleAnnotations(section).filter((row) => hit.matchReasons.includes('module:' + row.name));
  if (rows.length) return rows;
  const omit = new Set(section.ignoredLines);
  for (const task of section.taskItems) {
    if (task.checked) omit.add(task.line);
  }
  if (section.headingLevel) omit.add(section.lineRange[0]);
  return section.proseLines.filter(({ line, text }) =>
    !omit.has(line) && !pinned?.has(line) && text.trim().length > 0 &&
    !/^\s*(?:[-*_]{3,}|\/\/\/|\{\*.*\*\}|<\/?[a-z][^>]*>)\s*$/i.test(text));
}

/** Ignore project-name-only matches. For an index file, the parent names the module. */
export function focusTokens(target: string): string[] {
  const { name, dir } = path.posix.parse(target);
  const tokens = extractSemanticTokens(name);
  const module = dir.split('/').findLast((part) => part.includes('-') || part.includes('_'));
  if (tokens.length && !['server', 'client', 'api'].includes(name)) return tokens;
  if (!module && tokens.length) return tokens;
  return extractSemanticTokens(module ?? path.posix.basename(dir));
}

function relevance(hit: MatchedSectionResult, focus: Set<string>): number {
  const { section, doc, matchReasons } = hit;
  if (matchReasons.includes('current-scope')) return 9;
  if (matchReasons.some((r) => r.startsWith('directory-guide:'))) return 8;
  if (/^(?:\d+[.、]\s*)?(?:当前工作范围|当前实施范围|current (?:work|implementation) scope)/i.test(section.headingPath.at(-1) ?? '') &&
      matchReasons.some((r) => r.startsWith('token:') && focus.has(r.slice(6)))) return 8;
  if (matchReasons.some((r) => r.startsWith('module:'))) return 8;
  if (matchReasons.some((r) => /^(exact-path|doc-edited):/.test(r))) return 7;
  const terms = matchReasons.filter((r) => r.startsWith('token:')).map((r) => r.slice(6));
  const overlap = terms.filter((token) => focus.has(token)).length;
  const leaf = new Set(extractSemanticTokens(section.headingPath.at(-1) ?? ''));
  if (doc.authority === 'spec' && terms.some((t) => focus.has(t) && leaf.has(t))) return 6;
  if (doc.lifecycle === 'ephemeral' && !section.taskItems.some((task) => !task.checked)) {
    return overlap ? 1 : 0;
  }
  if (overlap >= 2) return 6;
  if (matchReasons.some((r) => /^(dir-match|scope-match):/.test(r))) return 3;
  const title = new Set(extractSemanticTokens([path.posix.parse(doc.docPath).name, ...section.headingPath].join(' ')));
  if (!overlap) {
    // Module names can be more descriptive than entry filenames like server.ts.
    return terms.some((token) => title.has(token)) && doc.authority === 'spec' ? 4 : 0;
  }
  if (terms.some((t) => focus.has(t) && title.has(t))) return doc.authority === 'spec' ? 5 : 2;
  return doc.authority === 'spec' ? 2 : 1;
}

// A shared explicit anchor and the same page under parallel locale directories
// identify translations. Do not merge sections merely because their titles match.
function translationKey(item: PackedSection): string | undefined {
  const anchor = item.headingPath.at(-1)?.match(/\{\s*#([^\s}]+)\s*\}$/)?.[1];
  const canonical = item.docPath.replace(/^(docs\/)[a-z]{2}(?:-[a-z]+)?\//i, '$1');
  return anchor && canonical !== item.docPath ? canonical + '#' + anchor : undefined;
}

export interface Candidate {
  /** Internal ranking signals, not serialized into the agent's budget. */
  weak: boolean;
  versioned: boolean;
  item: PackedSection;
  lines: ProseLine[];
}

function body(lines: ProseLine[]): string {
  return lines.map((line, i) =>
    (i && lines[i - 1]!.line + 1 < line.line ? '\n' : '') + line.text,
  ).join('\n').trim();
}

/**
 * Mark explicit links and template includes as routing evidence for auto mode.
 * Neither is an ordinary path assertion. Do not change the persisted index,
 * missing-path checks or the semantic trigger gate.
 */
function routingIndex(snapshot: WorkspaceSnapshot, docs: ParsedDocument[], paths: string[]) {
  const { index, fileTree } = snapshot;
  const targets = new Set(paths.filter((p) => fileTree.hasFile(p)));
  if (!targets.size) return index;
  const extra = new Map<string, Set<string>>();
  function add(file: string, section: string) {
    if (!targets.has(file)) return;
    const hits = extra.get(file) ?? new Set(index.pathToSections[file] ?? []);
    hits.add(section);
    extra.set(file, hits);
  }
  for (const doc of docs) {
    for (const section of doc.sections) {
      if (section.inlineIgnore) continue;
      for (const link of section.links) {
        if (link.imageOnly || section.ignoredLines.includes(link.line)) continue;
        const url = link.url.split(/[?#]/)[0]!;
        if (!url || /^(?:\/|[a-z]+:)/i.test(url)) continue;
        try {
          add(resolvePosixRelative(doc.docPath, decodeURIComponent(url)), section.sectionKey);
        } catch { /* Malformed URLs cannot establish a direct match. */ }
      }
      for (const { line, text } of section.proseLines) {
        if (!text.includes('{*') || section.ignoredLines.includes(line)) continue;
        const raw = text.match(/^\s*\{\*\s+([^\s*]+)(?:\s+.*?)?\*\}\s*$/)?.[1];
        if (!raw || /^(?:\/|[a-z]+:)/i.test(raw)) continue;
        const relative = resolvePosixRelative(doc.docPath, raw);
        // Some generators resolve against their own source root. Allow a
        // complete in-tree path only, never a repository-wide basename guess.
        const rooted = raw.replace(/^(?:\.\.?\/)+/, '');
        if (fileTree.hasFile(relative)) add(relative, section.sectionKey);
        else if (rooted.includes('/')) add(rooted, section.sectionKey);
      }
    }
  }
  if (!extra.size) return index;
  const pathToSections = { ...index.pathToSections };
  for (const [file, hits] of extra) pathToSections[file] = [...hits];
  return { ...index, pathToSections };
}

export function selectSections(
  snapshot: WorkspaceSnapshot, paths: string[], declarations: PackedInvariant[], focus: Set<string>,
  auto = false,
): Candidate[] {
  if (!paths.length) return [];
  const pinned = new Map<string, Set<number>>();
  for (const inv of declarations) {
    const lines = pinned.get(inv.docPath) ?? new Set<number>();
    for (let i = inv.lineRange[0]; i <= inv.lineRange[1]; i++) lines.add(i);
    pinned.set(inv.docPath, lines);
  }

  const docs = snapshot.docs.filter(activeGuidance).map(withEntryScope);
  const directories = new Map<string, string[]>();
  for (const target of paths) {
    if (target === '.' || snapshot.fileTree.hasDir(target)) {
      directories.set(target, Array.from(snapshot.fileTree.fileSet)
        .filter((file) => target === '.' || file.startsWith(target + '/')));
    }
  }
  const index = auto ? routingIndex(snapshot, docs, paths) : snapshot.index;
  const hits = queryRelevantSections(index, paths, docs, Infinity, [], directories)
    .map((hit) => ({ hit, rank: relevance(hit, focus) }))
    .filter(({ rank }) => rank > 0)
    .sort((a, b) => b.rank - a.rank);
  // A compound name such as "export-router" should not pull in every
  // unrelated router when a nearby section names both parts of the task.
  const hasCompoundHit = paths.length === 1 && focus.size > 1 && hits.some(({ hit }) =>
    hit.matchReasons.some((r) => r.startsWith('dir-match:')) &&
    Array.from(focus).every((word) => hit.matchReasons.includes('token:' + word)));
  const candidates: Candidate[] = [];
  for (const { hit, rank } of hits) {
    const { doc, section, matchReasons } = hit;
    if (doc.guidanceRole === 'scope' &&
        /^(?:next (?:stage|phase)|future work|下一阶段|远期计划)$/i.test(section.headingPath.at(-1) ?? '')) continue;
    if (doc.lifecycle === 'ephemeral' && section.taskItems.length &&
        section.taskItems.every((task) => task.checked) && !paths.includes(doc.docPath)) continue;
    const scoped = matchReasons.some((reason) => reason.startsWith('scope-match:'));
    if (hasCompoundHit && matchReasons.every((r) => r.startsWith('token:')) &&
        !Array.from(focus).every((word) => matchReasons.includes('token:' + word))) continue;
    // Scope limits applicability, even if a sibling module shares keywords.
    if (doc.frontmatter.scope.length && !scoped) continue;
    const lines = linesFor(hit, pinned.get(doc.docPath)).filter(({ text }) =>
      !/(?:\bSession\s*#\d+|已验收\s*·|已全部验收|已独立归档|冲刺期不加载)/i.test(text));
    if (!lines.length) continue;
    const content = body(lines);
    const module = matchReasons.some((reason) => reason.startsWith('module:'));
    const tier = matchReasons.includes('current-scope') ||
      ((scoped || module) && (doc.authority === 'norm' || doc.authority === 'spec')) ? 1 : 2;
    const reasons = matchReasons.filter((reason) =>
      /^(?:module|scope-match|exact-path|directory-guide):/.test(reason));
    candidates.push({
      weak: rank <= 1 && matchReasons.every((r) => r.startsWith('token:')) &&
        !/\b(?:must|shall|never|required|forbidden)\b|必须|禁止|不得|严禁/i.test(content),
      // A generic word in a large current design does not make it the task contract.
      versioned: doc.guidanceRole === 'current' && rank >= 5,
      lines,
      item: {
        tier, docPath: doc.docPath, headingPath: section.headingPath,
        lineRange: [lines[0]!.line, lines.at(-1)!.line], content,
        matchReasons: (reasons.length ? reasons : matchReasons).slice(0, 3), excerpt: module,
      },
    });
  }
  const seen = new Set<string>();
  const translations = new Set<string>();
  const modules = new Set<string>();
  return candidates.sort((a, b) => a.item.tier - b.item.tier).filter(({ item }) => {
    const names = item.matchReasons.filter((r) => r.startsWith('module:'));
    if (names.length && names.every((name) => modules.has(name))) return false;
    for (const name of names) modules.add(name);
    const key = translationKey(item);
    if (seen.has(item.content) || (key && translations.has(key))) return false;
    seen.add(item.content);
    if (key) translations.add(key);
    return true;
  });
}

// An oversized section may still contain a complete, relevant paragraph.
// Keep tables and individual list items intact, including their nested details.
export function excerpts({ item, lines }: Candidate, keywords: Set<string>): PackedSection[] {
  const groups: ProseLine[][] = [];
  for (const line of lines) {
    const previous = groups.at(-1);
    if (previous && previous.at(-1)!.line + 1 === line.line) previous.push(line);
    else groups.push([line]);
  }
  // Split long lists only between peer items. Keep nested details with their parent.
  const paragraphs: ProseLine[][] = [];
  for (const group of groups) {
    let current: ProseLine[] = [];
    for (const line of group) {
      if (current.length && /^(?:\d+[.)]|[-*+])\s+/.test(line.text)) {
        paragraphs.push(current);
        current = [];
      }
      current.push(line);
    }
    paragraphs.push(current);
  }
  if (paragraphs.length < 2) return [];
  const exact = item.matchReasons.filter((r) => r.startsWith('exact-path:'))
    .map((r) => r.slice('exact-path:'.length));
  const ranked = paragraphs.map((group) => {
    const content = body(group);
    const overlap = extractSemanticTokens(content).filter((word) => keywords.has(word)).length;
    const score = (exact.some((file) => content.includes(file)) ? 10 : 0) + overlap * 2 +
      (/\b(?:MUST|NEVER|SHALL)\b|必须|禁止|不得/.test(content) ? 1 : 0);
    return { content, score, start: group[0]!.line, end: group.at(-1)!.line };
  });
  const best = ranked.sort((a, b) => b.score - a.score)[0]!.score;
  const titleMatch = extractSemanticTokens(item.headingPath.at(-1) ?? '').some((word) => keywords.has(word));
  const overview = item.matchReasons.some((r) => r.startsWith('directory-guide:'));
  if (overview) ranked.sort((a, b) => a.start - b.start);
  return ranked.filter((p) => (p.score === best && (best >= 2 || item.tier === 1 || titleMatch)) || overview)
    .map(({ content, start, end }) => ({
      ...item, content, lineRange: [start, end], excerpt: true,
    }));
}
