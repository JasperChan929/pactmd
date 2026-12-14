import type { GitFileDiff } from '../repo/git.js';
import type { Truncation } from '../schema/semantic.js';

type Snippet = { path: string; content: string };
type Anchor = { offset: number; line: number | undefined };

function evenly<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  return Array.from({ length: count }, (_, i) => items[Math.round(i * (items.length - 1) / (count - 1))]!);
}

// Sample both ends of each changed block. Track corresponding new-side line
// numbers so a late change is visible in the file excerpt too.
function changes(diff: string): Anchor[] {
  const anchors: Anchor[] = [];
  let line: number | undefined;
  let last: Anchor | undefined;
  for (const match of diff.matchAll(/^.+/gm)) {
    const text = match[0];
    const header = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) line = Number(header[1]);
    const change = /^[+-]/.test(text) && (line !== undefined || !/^(?:---|\+\+\+) /.test(text));
    if (change) {
      if (!last) anchors.push({ offset: match.index!, line });
      last = { offset: match.index! + text.length - 1, line };
    } else if (last) {
      anchors.push(last);
      last = undefined;
    }
    if (line !== undefined && (text[0] === '+' || text[0] === ' ')) line++;
  }
  if (last) anchors.push(last);
  return evenly(anchors, 8);
}

function sourceOffsets(text: string, anchors: Anchor[], diff?: GitFileDiff): number[] {
  const wanted = new Set(anchors.map((a) => a.line));
  const offsets: number[] = [];
  let line = 1;
  for (let i = 0; i < text.length;) {
    const next = text.indexOf('\n', i);
    if (wanted.has(line)) {
      offsets.push(i);
      const end = next < 0 ? text.length : next;
      if (end - i > 1000) offsets.push(end - 1);
    }
    if (next < 0) break;
    line++;
    i = next + 1;
  }
  // Custom diffs may have no hunk header. Use exact added text if available.
  if (!offsets.length && diff) {
    for (const added of evenly(diff.addedLines, 8)) {
      if (!added.trim()) continue;
      const i = text.indexOf(added);
      if (i >= 0) {
        offsets.push(i);
        if (added.length > 1000) offsets.push(i + added.length - 1);
      }
    }
  }
  return evenly(offsets.sort((a, b) => a - b), 8);
}

function excerpt(
  text: string, path: string, kind: Truncation['kind'], limit: number,
  anchors: number[], truncations: Truncation[],
): string {
  if (text.length <= limit) return text;
  const points = [...new Set(anchors.length ? anchors : [0, text.length - 1])].sort((a, b) => a - b);
  // Reserve room for the gap labels, including partial lines of minified code.
  const width = Math.floor((limit - (points.length + 1) * 64) / points.length);
  const ranges: Array<[number, number]> = [];
  for (const point of points) {
    let start = Math.max(0, Math.min(text.length - width, point - Math.floor(width / 3)));
    let end = start + width;
    const first = text.indexOf('\n', start);
    if (start && first >= start && first < point) start = first + 1;
    const last = text.lastIndexOf('\n', end - 1);
    if (end < text.length && last > point) end = last + 1;
    if (/[\uDC00-\uDFFF]/.test(text[start]!)) start--;
    if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end]!)) end++;
    const prior = ranges.at(-1);
    if (prior && prior[1] >= start) prior[1] = Math.max(prior[1], end);
    else ranges.push([start, end]);
  }

  const gaps: Truncation['omittedLines'] = [];
  let cursor = 0;
  let line = 1;
  const parts: string[] = [];
  function consume(end: number, omit: boolean) {
    if (cursor === end) return;
    const from = line;
    for (let i = cursor; i < end; i++) if (text[i] === '\n') line++;
    if (omit) {
      const to = text[end - 1] === '\n' ? line - 1 : line;
      gaps.push([from, to]);
      parts.push(`\n[truncated ${kind} · lines ${from}-${to}]\n`);
    } else parts.push(text.slice(cursor, end));
    cursor = end;
  }
  for (const [start, end] of ranges) {
    consume(start, true);
    consume(end, false);
  }
  consume(text.length, true);
  truncations.push({ path, kind, omittedLines: gaps });
  return parts.join('');
}

/** Both export and model prompts preserve complete small inputs and mark gaps. */
export function presentChanges(diffs: GitFileDiff[], snippets?: Snippet[]) {
  const truncations: Truncation[] = [];
  const limit = snippets ? 4000 : 2500;
  const index = new Map(diffs.map((file) => [file.path, file]));
  const focus = new Map<string, Anchor[]>();
  const parts = diffs.map((file) => {
    const anchors = file.rawDiff.length > limit ? changes(file.rawDiff) : [];
    focus.set(file.path, anchors);
    const body = excerpt(file.rawDiff, file.path, 'diff', limit, anchors.map((a) => a.offset), truncations);
    return `${snippets ? 'DIFF' : '###'} ${file.path} (${file.status})\n${body}`;
  });
  for (const { path, content } of snippets ?? []) {
    const diff = index.get(path);
    if (diff?.status === 'A' && diff.rawDiff.length <= limit &&
        content.replace(/\r\n/g, '\n').trimEnd() === diff.addedLines.join('\n').trimEnd() &&
        diff.rawDiff.includes(diff.addedLines.map((line) => '+' + line).join('\n'))) continue;
    const cached = focus.get(path);
    const anchors = cached?.length ? cached : diff ? changes(diff.rawDiff) : [];
    const offsets = content.length > limit ? sourceOffsets(content, anchors, diff) : [];
    parts.push(`FILE ${path}\n${excerpt(content, path, 'source', limit, offsets, truncations)}`);
  }
  return { text: parts.join('\n\n'), truncations };
}
