import { randomUUID } from 'node:crypto';
import {
  closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { ParsedDocument } from '../doc/types.js';
import type { AdjustmentEdit } from '../schema/adjustment.js';
import { sha256Hex } from '../utils/hash.js';

interface Change {
  file: string;
  before: Buffer;
  after: Buffer;
  mode: number;
}

function prepare(root: string, doc: ParsedDocument, edits: AdjustmentEdit[]): Change {
  const file = path.resolve(root, doc.docPath);
  const relative = path.relative(root, file);
  const stat = lstatSync(file);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      !stat.isFile() || stat.nlink !== 1 || path.relative(file, realpathSync(file)) !== '') {
    throw new Error(`Unsafe adjustment path: ${doc.docPath}`);
  }
  const before = readFileSync(file);
  const original = before.toString('utf8');
  if (!Buffer.from(original).equals(before) ||
      sha256Hex(original.replace(/\r\n/g, '\n')) !== doc.contentHash) {
    throw new Error(`Document changed or is not UTF-8: ${doc.docPath}`);
  }

  // Retain CRs and BOM. Apply right to left so edits never move later anchors.
  const lines = original.split('\n');
  edits.sort((a, b) => b.line - a.line || b.column - a.column);
  for (const edit of edits) {
    const offset = edit.column - 1;
    const count = edit.before.split('\n').length;
    const text = lines.slice(edit.line - 1, edit.line - 1 + count).join('\n');
    const newline = text.includes('\r\n') || (count === 1 && original.includes('\r\n')) ? '\r\n' : '\n';
    const prior = edit.before.replaceAll('\n', newline);
    if (!text || !text.startsWith(prior, offset)) {
      throw new Error(`Stale adjustment at ${doc.docPath}:${edit.line}`);
    }
    const replacement = edit.after.replace(/\r?\n/g, newline);
    const result = text.slice(0, offset) + replacement + text.slice(offset + prior.length);
    if (!edit.after && (result === '' || result === '\r')) lines.splice(edit.line - 1, count);
    else lines.splice(edit.line - 1, count, ...result.split('\n'));
  }
  return { file, before, after: Buffer.from(lines.join('\n')), mode: stat.mode };
}

/** Create a new archive or ignore store without overwriting existing content. */
export function createAlongside<T>(
  repoRoot: string, relative: string, content: string, commit: () => T, movedFrom?: string,
): T {
  const root = realpathSync(repoRoot);
  const parts = relative.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\\:]/.test(part))) {
    throw new Error('Unsafe destination.');
  }
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    if (!lstatSync(parent, { throwIfNoEntry: false })) mkdirSync(parent);
    if (!lstatSync(parent).isDirectory() || path.relative(parent, realpathSync(parent))) {
      throw new Error('Unsafe destination directory.');
    }
  }
  const file = path.join(root, relative);
  writeFileSync(file, content, { flag: 'wx' });
  try {
    return commit();
  } catch (error) {
    // If restoring a moved document failed, preserve the only recoverable copy.
    if (movedFrom && (!lstatSync(movedFrom, { throwIfNoEntry: false }) ||
        readFileSync(movedFrom, 'utf8') !== content)) {
      throw new Error(`Recovery copy retained in ${relative}`, { cause: error });
    }
    if (readFileSync(file, 'utf8') === content) unlinkSync(file);
    throw error;
  }
}

export function updateExisting(file: string, before: Buffer, after: Buffer): void {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || path.relative(file, realpathSync(file))) {
    throw new Error('Unsafe destination.');
  }
  replace({ file, before, after, mode: stat.mode }, before, after);
}

function replace(change: Change, previous: Buffer, next: Buffer): void {
  const temp = path.join(path.dirname(change.file), `.pactmd-${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  let replaced = false;
  try {
    try {
      writeFileSync(fd, next);
      fchmodSync(fd, change.mode & 0o777);
    } finally {
      closeSync(fd);
    }
    if (path.relative(change.file, realpathSync(change.file)) !== '' ||
        !readFileSync(change.file).equals(previous)) {
      throw new Error(`Document changed before replacement: ${change.file}`);
    }
    renameSync(temp, change.file);
    replaced = true;
  } finally {
    if (!replaced) unlinkSync(temp);
  }
}

export function applyEdits<T>(
  repoRoot: string,
  docs: Map<string, ParsedDocument>,
  edits: AdjustmentEdit[],
  validate: () => T,
): T {
  const root = realpathSync(repoRoot);
  const grouped = new Map<string, AdjustmentEdit[]>();
  for (const edit of edits) {
    const group = grouped.get(edit.docPath) ?? [];
    group.push(edit);
    grouped.set(edit.docPath, group);
  }
  // Preflight every document before touching any of them.
  const changes = Array.from(grouped, ([name, group]) => {
    const doc = docs.get(name);
    if (!doc || doc.lifecycle === 'ignore' || doc.lifecycle === 'immutable') {
      throw new Error(`Not an active document: ${name}`);
    }
    return prepare(root, doc, group);
  });
  const applied: Change[] = [];
  try {
    for (const change of changes) {
      replace(change, change.before, change.after);
      applied.push(change);
    }
    return validate();
  } catch (error) {
    const failures: string[] = [];
    for (const change of applied.reverse()) {
      try {
        replace(change, change.after, change.before);
      } catch {
        failures.push(change.file);
      }
    }
    if (failures.length) throw new Error(`Cannot safely roll back: ${failures.join(', ')}`, { cause: error });
    throw error;
  }
}
