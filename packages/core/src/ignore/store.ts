import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { GitSnapshot } from '../repo/git-snapshot.js';
import type { Finding } from '../schema/finding.js';
import { IgnoreFileSchema, type IgnoreEntry, type IgnoreFile } from '../schema/ignore.js';

export const IGNORE_FILENAME = '.pactmd-ignore.json';

export function loadIgnoreFile(repoRoot: string, git?: GitSnapshot): IgnoreEntry[] {
  const fullPath = path.join(repoRoot, IGNORE_FILENAME);
  const text = git ? git.read(IGNORE_FILENAME) : existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : null;
  if (text === null) return [];

  try {
    const raw: unknown = JSON.parse(text);
    const parsed = IgnoreFileSchema.safeParse(raw);
    if (!parsed.success) return [];
    return parsed.data.entries;
  } catch {
    return [];
  }
}

export function serializeIgnoreFile(entries: IgnoreEntry[]): string {
  const sorted = [...entries].sort((a, b) => {
    const pathCmp = a.docPath.localeCompare(b.docPath);
    if (pathCmp !== 0) return pathCmp;
    return a.fingerprint.localeCompare(b.fingerprint);
  });

  const payload: IgnoreFile = {
    version: 1,
    entries: sorted,
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function saveIgnoreFile(repoRoot: string, entries: IgnoreEntry[]): void {
  writeFileSync(path.join(repoRoot, IGNORE_FILENAME), serializeIgnoreFile(entries), 'utf8');
}

export function isIgnoreEntryActive(entry: IgnoreEntry, now: Date = new Date()): boolean {
  if (!entry.expiresAt) return true;
  const expires = new Date(entry.expiresAt);
  if (Number.isNaN(expires.getTime())) return true;
  return expires.getTime() > now.getTime();
}

export function filterIgnoredFindings(
  findings: Finding[],
  ignoreEntries: IgnoreEntry[],
  now: Date = new Date(),
): { kept: Finding[]; ignoredCount: number } {
  const activeFingerprints = new Set(
    ignoreEntries
      .filter((entry) => isIgnoreEntryActive(entry, now))
      .map((entry) => entry.fingerprint),
  );

  if (activeFingerprints.size === 0) {
    return { kept: findings, ignoredCount: 0 };
  }

  const kept: Finding[] = [];
  let ignoredCount = 0;

  for (const finding of findings) {
    if (activeFingerprints.has(finding.fingerprint)) {
      ignoredCount += 1;
    } else {
      kept.push(finding);
    }
  }

  return { kept, ignoredCount };
}
