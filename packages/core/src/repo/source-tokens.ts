import path from 'node:path';
import type { RepoFileTree } from './file-tree.js';

export interface Token {
  value: string;
  line: number;
  literal: boolean;
  close?: number;
}

export interface Source {
  path: string;
  tokens: Token[];
  test: boolean;
}

// A lexical index for literal declarations only. Never import repository code.
// Quoted text, regexes and comments must not contribute executable tokens.
function tokenize(text: string, python: boolean): Token[] {
  const tokens: Token[] = [];
  const stack: number[] = [];
  const pairs = new Map([['(', ')'], ['{', '}'], ['[', ']']]);
  const words = /[a-zA-Z_$][\w$]*|\d[\d_]*|\.\.\.|=>|[^\s]/gy;
  let line = 1;
  for (let i = 0; i < text.length;) {
    const c = text[i]!;
    if (c === '\n') line++;
    if (/\s/.test(c)) { i++; continue; }
    if (python ? c === '#' : text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (!python && text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) break;
      line += text.slice(i, end).split('\n').length - 1;
      i = end + 2;
      continue;
    }
    const start = line;
    const regex = !python && c === '/' && /^(?:=|return|\(|,|:|=>|\[|!)$/.test(tokens.at(-1)?.value ?? '');
    if (regex || c === '"' || c === "'" || c === '`') {
      const quote = python && text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      const from = i + quote.length;
      i = from;
      let cls = false;
      while (i < text.length) {
        if (text[i] === '\n') line++;
        if (text[i] === '\\') {
          if (text[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (regex && text[i] === '[') cls = true;
        if (regex && text[i] === ']') cls = false;
        if (!cls && text.startsWith(quote, i)) break;
        i++;
      }
      const value = !regex && i - from <= 128 && i < text.length ? text.slice(from, i) : '';
      tokens.push({ value, line: start, literal: true });
      i += quote.length;
      continue;
    }
    words.lastIndex = i;
    const value = words.exec(text)![0];
    const top = stack.at(-1);
    if (pairs.has(value)) stack.push(tokens.length);
    else if (top !== undefined && pairs.get(tokens[top]!.value) === value) {
      tokens[top]!.close = tokens.length;
      stack.pop();
    }
    tokens.push({ value, line: start, literal: false });
    i += value.length;
  }
  return tokens;
}

export const SCRIPT = /\.(?:[cm]?[jt]sx?|py)$/i;
const TEST = /(?:^|\/)(?:tests?\/|__tests__\/|test_[^/]+\.py$)|(?:\.test|\.spec)\.[^.]+$/i;
const HIDDEN = /(?:^|\/)(?:\.|vendor\/|generated\/|__fixtures__\/|fixtures\/)|\.(?:min|generated|d)\.[^.]+$/i;

/** Read a bounded, deterministic subset. Truncated searches cannot prove absence. */
export function readSources(tree: RepoFileTree, targets: string[], registrationsOnly = false) {
  const roots = tree.workspaceRoots;
  const owner = (file: string) => roots.findLast((d) => file === d || file.startsWith(d + '/')) ?? '';
  const owners = new Set(targets.map(owner));
  const local = (file: string) => !targets.length || owners.has(owner(file)) ||
    targets.some((t) => t === '.' || file.startsWith(t + '/'));
  const score = (file: string) => {
    if (targets.includes(file)) return 0;
    if (/^(?:server|cli|routes?|commands?|tools?|handlers?|api|index)\./i.test(path.posix.basename(file))) return 1;
    if (/(?:schema|contract|config|constants|common)/i.test(file)) return 2;
    return TEST.test(file) ? 4 : 3;
  };
  const files = [...tree.fileSet].filter((f) => SCRIPT.test(f) && !HIDDEN.test(f) &&
    (!registrationsOnly || (!TEST.test(f) && !f.endsWith('.py'))) &&
    (local(f) || /(?:schema|contract|types)/i.test(f)))
    .sort((a, b) => score(a) - score(b) || a.localeCompare(b));
  const sources: Source[] = [];
  let remaining = 4 * 1024 * 1024;
  // Scan can discard unrelated scripts without tokenizing them. Keep its
  // byte cap and refuse absence claims if a possible registration was skipped.
  const perFile = 512 * 1024;
  const selected = tree.preloadSources(files.slice(0, registrationsOnly ? 1024 : 160), perFile, remaining);
  let checkedFiles = 0;
  for (const file of selected) {
    const raw = tree.readTextFile(file, Math.min(remaining, perFile));
    if (raw === null || raw.includes('\0')) continue;
    remaining -= Buffer.byteLength(raw);
    if (registrationsOnly && !raw.includes('registerTool')) {
      checkedFiles++;
      continue;
    }
    if (sources.length >= 160) break;
    checkedFiles++;
    sources.push({ path: file, tokens: tokenize(raw, file.endsWith('.py')), test: TEST.test(file) });
  }
  const skippedFiles = files.length - checkedFiles;
  return { sources, local, checkedFiles, skippedFiles, incomplete: skippedFiles > 0 };
}
