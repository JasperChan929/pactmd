import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { createAlongside, updateExisting } from '../adjust/write.js';
import { activeGuidance } from '../doc/guidance.js';
import type { ParsedDocument } from '../doc/types.js';
import { sha256Hex } from '../utils/hash.js';

const FILE = '.pactmd/impact.json';
const LIMIT = 4 * 1024 * 1024;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const mark = z.object({ docPath: z.string().min(1), id: hash }).strict();
const casesSchema = z.array(z.object({
  source: mark, textHash: hash, downstream: z.array(mark), snapshot: hash,
}).strict());
export type ImpactCase = z.infer<typeof casesSchema>[number];
const schema = z.object({ version: z.literal(1), cases: casesSchema, digest: hash }).strict();

export function digest(value: unknown) {
  return sha256Hex(JSON.stringify(value), 64);
}

export function snapshotId(docs: ParsedDocument[]) {
  return digest(docs.filter(activeGuidance).map(doc => [doc.docPath, doc.contentHash]));
}

/** Local decisions contain locations and content digests only. Never resolve
 * paths from the store on disk. Match them against the visible document map. */
export function loadImpacts(root: string) {
  const file = path.join(root, FILE);
  const parent = lstatSync(path.dirname(file), { throwIfNoEntry: false });
  if (parent && !parent.isDirectory()) throw new Error('Unsafe impact state directory.');
  const stat = parent && lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { cases: [] as ImpactCase[], before: undefined };
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > LIMIT) throw new Error('Unsafe or oversized impact state.');
  const before = readFileSync(file);
  try {
    const state = schema.parse(JSON.parse(before.toString('utf8')));
    if (digest(state.cases) === state.digest) return { cases: state.cases, before };
  } catch { /* Never echo or overwrite invalid local data. */ }
  throw new Error('Invalid .pactmd/impact.json. Restore the local review record before continuing.');
}

export function saveImpacts(root: string, before: Buffer | undefined, cases: ImpactCase[]) {
  const text = JSON.stringify({ version: 1, cases, digest: digest(cases) }) + '\n';
  if (Buffer.byteLength(text) > LIMIT) throw new Error('Impact state too large. Review open cases first.');
  if (before) updateExisting(path.join(root, FILE), before, Buffer.from(text));
  else createAlongside(root, FILE, text, () => {});
}
