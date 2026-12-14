import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { JudgeCandidatesSchema, type JudgeCandidates } from '../schema/semantic.js';
import {
  ReverseIndexSchema,
  type ReverseIndex,
  type VerificationCacheEntry,
} from '../schema/reverse-index.js';
import { sha256Hex } from '../utils/hash.js';

export const INDEX_REL_PATH = '.pactmd/index.json';

export function loadReverseIndex(repoRoot: string): ReverseIndex | null {
  const fullPath = path.join(repoRoot, INDEX_REL_PATH);
  if (!existsSync(fullPath)) return null;

  try {
    const raw: unknown = JSON.parse(readFileSync(fullPath, 'utf8'));
    const parsed = ReverseIndexSchema.safeParse(raw);
    if (!parsed.success) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function saveReverseIndex(repoRoot: string, index: ReverseIndex): void {
  const fullPath = path.join(repoRoot, INDEX_REL_PATH);
  const dir = path.dirname(fullPath);
  const existing = lstatSync(fullPath, { throwIfNoEntry: false });
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() ||
      (existing && (!existing.isFile() || existing.nlink !== 1))) {
    throw new Error('Cannot persist the index through a link or non-regular path.');
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(fullPath, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
}

export function computeVerificationCacheKey(
  diffHash: string,
  sectionHashes: string[],
  judgeIds: string[],
): string {
  const sortedSections = [...sectionHashes].sort();
  const sortedJudges = [...judgeIds].sort();
  return sha256Hex(JSON.stringify(['verification-v10', diffHash, sortedSections, sortedJudges]), 64);
}

export function getCachedVerification(
  index: ReverseIndex | null,
  cacheKey: string,
): VerificationCacheEntry | null {
  if (!index) return null;
  const entry = index.verificationCache[cacheKey];
  if (!entry?.digest || entry.cacheKey !== cacheKey || !entry.candidates?.length) return null;
  return entry.digest === entryDigest(entry) ? entry : null;
}

export function putCachedVerification(
  index: ReverseIndex,
  entry: VerificationCacheEntry,
  maxEntries = 100,
): void {
  index.verificationCache[entry.cacheKey] = entry;
  const keys = Object.keys(index.verificationCache);
  if (keys.length > maxEntries) {
    const sorted = keys.sort((a, b) => {
      const aTime = index.verificationCache[a]?.createdAt ?? '';
      const bTime = index.verificationCache[b]?.createdAt ?? '';
      return aTime.localeCompare(bTime);
    });
    const toRemove = sorted.slice(0, keys.length - maxEntries);
    for (const k of toRemove) {
      delete index.verificationCache[k];
    }
  }
}

function entryDigest(entry: VerificationCacheEntry): string {
  return sha256Hex(JSON.stringify([entry.cacheKey, entry.diffHash, entry.sectionHash, entry.candidates]), 64);
}

export function createCacheEntry(
  cacheKey: string,
  diffHash: string,
  sectionHash: string,
  candidates: JudgeCandidates[],
): VerificationCacheEntry {
  const entry: VerificationCacheEntry = {
    cacheKey,
    diffHash,
    sectionHash,
    createdAt: new Date().toISOString(),
    candidates: JudgeCandidatesSchema.array().parse(candidates),
  };
  return { ...entry, digest: entryDigest(entry) };
}
