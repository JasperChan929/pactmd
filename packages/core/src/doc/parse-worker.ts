import { parentPort, workerData } from 'node:worker_threads';
import { parseMarkdownDocument } from './parser.js';
import type { ParseJob } from './parallel.js';

// Only parse bytes supplied by the host. The worker never opens repo paths.
const jobs: ParseJob[] = workerData;
parentPort!.postMessage(jobs.map(job =>
  parseMarkdownDocument(job.relPath, job.absolutePath, job.raw)));
