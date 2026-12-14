import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { isMainThread, Worker } from 'node:worker_threads';
import type { DiscoveredFile } from './discover.js';
import { parseMarkdownDocument } from './parser.js';
import type { ParsedDocument } from './types.js';

export interface ParseJob extends DiscoveredFile { raw: string }
type Input = ParseJob | ParsedDocument;
type Prepare = (file: DiscoveredFile, raw: string) => Input | undefined;

// Bound the number of simultaneous file handles even for large repositories.
// Never cache on mtime. Edited ignores and same-length changes matter.
const READ_BATCH = 16;
const WORKER = new URL('./parse-worker.js', import.meta.url);
const MAX_WORKERS = Math.min(4, Math.max(0, availableParallelism() - 1));
let inUse = 0;

async function parseBatch(batch: ParseJob[]): Promise<ParsedDocument[]> {
  let worker: Worker | undefined;
  try {
    worker = new Worker(WORKER, { workerData: batch, env: {}, execArgv: [] });
    const thread = worker;
    return await new Promise<ParsedDocument[]>((resolve, reject) => {
      thread.once('message', resolve);
      thread.once('messageerror', reject);
      thread.once('error', reject);
      thread.once('exit', () => reject(new Error('Markdown worker exited without a result.')));
    });
  } catch {
    // Embedders may disable worker creation. Preserve the same parser and
    // propagate real parse errors instead of silently dropping documents.
    return batch.map(job => parseMarkdownDocument(job.relPath, job.absolutePath, job.raw));
  } finally {
    await worker?.terminate();
  }
}

export async function readLocalDocuments(
  files: DiscoveredFile[], prepare: Prepare, progress?: (done: number, total: number) => void,
): Promise<ParsedDocument[]> {
  const inputs: Input[] = [];
  const jobs: ParseJob[] = [];
  let size = 0;
  for (let i = 0; i < files.length; i += READ_BATCH) {
    progress?.(i - jobs.length, files.length);
    const batch = files.slice(i, i + READ_BATCH);
    const contents = await Promise.all(batch.map(f => readFile(f.absolutePath, 'utf8')));
    for (const [n, file] of batch.entries()) {
      const input = prepare(file, contents[n]!);
      if (!input) continue;
      inputs.push(input);
      if ('raw' in input) {
        jobs.push(input);
        size += input.raw.length;
      }
    }
  }

  // Do not pay worker startup on small or warm runs. Bound transfer and
  // retained memory, including when a host submits overlapping requests.
  const count = Math.min(MAX_WORKERS - inUse, Math.ceil(size / 800_000));
  if (!isMainThread || count < 2 || jobs.length < 32 || size < 1_500_000 ||
      size > 32 * 1024 * 1024 || !existsSync(WORKER)) {
    let processed = files.length - jobs.length;
    return inputs.map(input => {
      if (!('raw' in input)) return input;
      progress?.(processed++, files.length);
      return parseMarkdownDocument(input.relPath, input.absolutePath, input.raw);
    });
  }
  const groups = Array.from({ length: count }, () => ({ size: 0, jobs: [] as ParseJob[] }));
  for (const job of jobs.sort((a, b) => b.raw.length - a.raw.length)) {
    const group = groups.reduce((a, b) => a.size <= b.size ? a : b);
    group.jobs.push(job);
    group.size += job.raw.length;
  }
  let processed = files.length - jobs.length;
  progress?.(processed, files.length);
  const results = new Map<ParseJob, ParsedDocument>();
  inUse += count;
  await Promise.all(groups.map(async group => {
    try {
      const parsed = await parseBatch(group.jobs);
      for (const [i, doc] of parsed.entries()) results.set(group.jobs[i]!, doc);
      processed += parsed.length;
      if (processed < files.length) progress?.(processed, files.length);
    } finally {
      inUse--;
    }
  }));
  // Discovery order decides stable tie breaks and ownership. Never emit in
  // worker completion order.
  return inputs.map(input => 'raw' in input ? results.get(input)! : input);
}
