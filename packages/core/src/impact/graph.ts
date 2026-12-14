import { slugifyHeading } from '../doc/filters.js';
import { activeGuidance, historicalSection } from '../doc/guidance.js';
import type { DocSection, ParsedDocument } from '../doc/types.js';
import { sha256Hex } from '../utils/hash.js';
import { resolvePosixRelative } from '../utils/paths.js';

export interface Statement {
  docPath: string;
  line: number;
  text: string;
  section: DocSection;
}

export function* statements(doc: ParsedDocument): Generator<Statement> {
  if (!activeGuidance(doc)) return;
  for (const section of doc.sections) {
    if (section.inlineIgnore || historicalSection(section)) continue;
    const ignored = new Set(section.ignoredLines);
    for (const task of section.taskItems) if (task.checked) {
      for (let i = task.line; i <= (task.endLine ?? task.line); i++) ignored.add(i);
    }
    for (const { line, text } of section.proseLines) {
      if (ignored.has(line) || (section.headingLevel && section.lineRange[0] === line)) continue;
      const value = text.trim();
      if (!value || /^(?:#|<|[-=*_|\s:]+$)/.test(value)) continue;
      yield { docPath: doc.docPath, line, text: value, section };
    }
  }
}

// Content identity is independent of the position in the file. Only the
// selected source may be confirmed. Copies are separate, unverified claims.
export function identity(row: Statement) {
  return sha256Hex(JSON.stringify([row.docPath, row.section.headingPath, row.text]), 64);
}

export function canMatchText(text: string) {
  return text.length >= 12 || (text.length >= 6 && /\d/.test(text) && /[\p{L}]/u.test(text));
}

function linkTarget(from: string, url: string) {
  if (!url || /^(?:[a-z][a-z\d+.-]*:|\/)/i.test(url)) return;
  try {
    const [file, hash] = url.split('#');
    const target = decodeURIComponent(file!.split('?')[0]!);
    if (/^[\\/]|[\\\0]/.test(target)) return;
    const doc = target ? resolvePosixRelative(from, target) : from;
    if (doc === '..' || doc.startsWith('../')) return;
    return JSON.stringify([doc, decodeURIComponent(hash ?? '').toLowerCase()]);
  } catch { return; }
}

function location(row: Statement) {
  return { docPath: row.docPath, line: row.line };
}

type Relation = 'same-text' | 'section-link' | 'document-link';
interface Visit {
  row: Statement;
  via: Statement;
  relation: Relation;
  depth: number;
}

/** Invert only parsed Markdown links. Never open a link or guess a dependency
 * from a shared keyword or number. Each bucket is expanded once per source. */
export function impactGraph(docs: ParsedDocument[]) {
  const locations = new Map<string, Map<number, Statement>>();
  const links = new Map<string, Statement[]>();
  const copies = new Map<string, Statement[]>();
  const anchors = new Map<DocSection, string[]>();
  function append(index: Map<string, Statement[]>, key: string, row: Statement) {
    const list = index.get(key);
    if (list) list.push(row);
    else index.set(key, [row]);
  }
  for (const doc of docs) {
    if (!activeGuidance(doc)) continue;
    const lines = new Map<number, Statement>();
    locations.set(doc.docPath, lines);
    for (const row of statements(doc)) {
      lines.set(row.line, row);
      if (canMatchText(row.text)) append(copies, row.text, row);
    }
    const counts = new Map<string, number>();
    for (const section of doc.sections) {
      const title = section.headingPath.at(-1) ?? '';
      const id = title.match(/\{\s*#([^\s}]+)\s*\}\s*$/);
      const slug = slugifyHeading(id ? title.slice(0, id.index) : title);
      const keys: string[] = [];
      if (slug) {
        const n = counts.get(slug) ?? 0;
        counts.set(slug, n + 1);
        keys.push(n ? slug + '-' + n : slug);
      }
      if (id) keys.push(id[1]!.toLowerCase());
      anchors.set(section, keys);
      for (const link of section.links) {
        const row = lines.get(link.line);
        if (!row || link.imageOnly) continue;
        const key = linkTarget(doc.docPath, link.url);
        if (key) append(links, key, row);
      }
    }
  }

  function walk(sources: Statement[]) {
    const seen = new Set(sources);
    const expanded = new Set<Statement[]>();
    const visits: Visit[] = [];
    function expand(via: Statement, depth: number) {
      function follow(list: Statement[] | undefined, relation: Relation) {
        if (!list || expanded.has(list)) return;
        expanded.add(list);
        for (const row of list) {
          if (seen.has(row)) continue;
          seen.add(row);
          visits.push({ row, via, relation, depth: depth + 1 });
        }
      }
      for (const key of anchors.get(via.section) ?? []) {
        follow(links.get(JSON.stringify([via.docPath, key])), 'section-link');
      }
      follow(copies.get(via.text), 'same-text');
      follow(links.get(JSON.stringify([via.docPath, ''])), 'document-link');
    }
    for (const source of sources) expand(source, 0);
    for (const visit of visits) expand(visit.row, visit.depth);
    return visits;
  }
  return {
    locations, walk,
    explain(source: Statement, visits: Visit[]) {
      return {
        source: { ...location(source), quote: source.text },
        affected: visits.map(({ row, via, depth, relation }) => ({
          ...location(row), via: location(via), depth, relation, status: 'needs-review' as const,
        })),
      };
    },
  };
}
