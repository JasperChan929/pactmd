import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { GitSnapshot } from '../repo/git-snapshot.js';
import {
  DEFAULT_DOC_PATTERNS,
  DEFAULT_EXCLUDE_PATTERNS,
  PactmdConfigSchema,
  RulesConfigSchema,
  LlmConfigSchema,
  LifecycleRuleSchema,
  type PactmdConfig,
} from '../schema/config.js';

export const CONFIG_FILENAMES = [
  'pactmd.config.yaml',
  'pactmd.config.yml',
  'pactmd.config.json',
] as const;

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (const letter of a.toLowerCase()) {
    const next = [row[0]! + 1];
    for (let j = 0; j < b.length; j++) {
      next.push(Math.min(next[j]! + 1, row[j + 1]! + 1, row[j]! + Number(letter !== b[j]!.toLowerCase())));
    }
    row = next;
  }
  return row[b.length]!;
}

function unknownOption(path: (string | number)[], key: string): Error {
  const shape = path[0] === 'rules' ? RulesConfigSchema.shape
    : path[0] === 'llm' ? LlmConfigSchema.shape
      : path[0] === 'lifecycleRules' ? LifecycleRuleSchema.shape : PactmdConfigSchema.shape;
  const prefix = path.length ? path.join('.') + '.' : '';
  // Never echo values, multiline text, URLs or arbitrary secret-sized keys.
  const safe = /^[a-zA-Z][\w-]{0,47}$/.test(key);
  const closest = safe ? Object.keys(shape).map((name) => ({ name, diff: distance(key, name) }))
    .sort((a, b) => a.diff - b.diff)[0] : undefined;
  const hint = closest && closest.diff <= 2 ? ` Did you mean ${prefix}${closest.name}?` : '';
  return new Error(`Invalid pactmd configuration. Unknown option ${prefix}${safe ? key : '<key>'}.${hint}`);
}

export function loadConfig(repoRoot: string, git?: GitSnapshot): PactmdConfig {
  let raw: Record<string, unknown> = {};

  for (const filename of CONFIG_FILENAMES) {
    const fullPath = path.join(repoRoot, filename);
    const text = git ? git.read(filename) : existsSync(fullPath) ? readFileSync(fullPath, 'utf8') : null;
    if (text === null) continue;
    // Keep raw source and values out of diagnostics, including parser snippets.
    let parsed: unknown;
    try {
      const body = text.replace(/^\uFEFF/, '');
      parsed = filename.endsWith('.json') ? JSON.parse(body) : parseYaml(body);
      if (parsed === null && !body.replace(/^\s*#.*$/gm, '').trim()) parsed = {};
    } catch {
      throw new Error(`Cannot parse ${filename}. Check ${filename.endsWith('.json') ? 'JSON' : 'YAML'} syntax.`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Expected a configuration object in ${filename}.`);
    }
    raw = parsed as Record<string, unknown>;
    break;
  }

  const merged: Record<string, unknown> = {
    ...raw,
  };

  if (Array.isArray(raw.exclude)) {
    merged.exclude = Array.from(
      new Set([...DEFAULT_EXCLUDE_PATTERNS, ...(raw.exclude as string[])]),
    );
  }
  if (Array.isArray(raw.docPatterns)) {
    merged.docPatterns = Array.from(
      new Set([...DEFAULT_DOC_PATTERNS, ...(raw.docPatterns as string[])]),
    );
  }

  const result = PactmdConfigSchema.safeParse(merged);
  if (!result.success) {
    const issue = result.error.issues.find((item) => item.code === 'unrecognized_keys') ?? result.error.issues[0]!;
    if (issue.code === 'unrecognized_keys') throw unknownOption(issue.path, issue.keys[0]!);
    throw new Error(`Invalid pactmd configuration at ${issue.path.join('.') || 'root'} (${issue.code}).`);
  }
  return result.data;
}
