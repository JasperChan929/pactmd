import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyDocument,
  discoverDocuments,
  loadConfig,
  parseMarkdownDocument,
  RepoFileTree,
  runScan,
} from '../src/index.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pactmd-doc-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Broad doc discovery, AST parsing, lifecycle inference, and New-Doc Radar', () => {
  it('discovers universal markdown and mainstream AI agent files (Claude, Codex/GPT, Gemini, Copilot, Cline, Roo, Windsurf, Cursor) while excluding .pactmd/ and node_modules/', () => {
    const repo = createTempRepo();
    mkdirSync(path.join(repo, '.claude/rules'), { recursive: true });
    mkdirSync(path.join(repo, '.github'), { recursive: true });
    mkdirSync(path.join(repo, '.cursor/rules'), { recursive: true });
    mkdirSync(path.join(repo, '.pactmd/scratch'), { recursive: true });
    mkdirSync(path.join(repo, 'node_modules/pkg'), { recursive: true });
    mkdirSync(path.join(repo, 'notes'), { recursive: true });

    writeFileSync(path.join(repo, 'README.md'), '# Repo\n');
    writeFileSync(path.join(repo, 'CLAUDE.md'), '# Claude Rules\n');
    writeFileSync(path.join(repo, '.claude/rules/security.md'), '# Security\n');
    writeFileSync(path.join(repo, 'AGENTS.md'), '# Codex / Universal Agents\n');
    writeFileSync(path.join(repo, 'GEMINI.md'), '# Gemini Rules\n');
    writeFileSync(path.join(repo, '.github/copilot-instructions.md'), '# Copilot\n');
    writeFileSync(path.join(repo, '.clinerules'), 'Always verify builds.\n');
    writeFileSync(path.join(repo, '.roorules'), 'Keep modules pure.\n');
    writeFileSync(path.join(repo, '.cursorrules'), 'Always run tests.\n');
    writeFileSync(path.join(repo, '.cursor/rules/api.mdc'), '# API Rule\n');
    writeFileSync(path.join(repo, '.windsurfrules'), 'Keep functions small.\n');
    writeFileSync(path.join(repo, 'notes/custom.mdx'), '# Custom Guide\n');
    writeFileSync(path.join(repo, '.pactmd/scratch/draft.md'), '# Scratch\n');
    writeFileSync(path.join(repo, 'node_modules/pkg/README.md'), '# Dep\n');

    const config = loadConfig(repo);
    const docs = discoverDocuments(repo, config).map((d) => d.relPath).sort();

    expect(docs).toEqual([
      '.claude/rules/security.md',
      '.clinerules',
      '.cursor/rules/api.mdc',
      '.cursorrules',
      '.github/copilot-instructions.md',
      '.roorules',
      '.windsurfrules',
      'AGENTS.md',
      'CLAUDE.md',
      'GEMINI.md',
      'README.md',
      'notes/custom.mdx',
    ]);
  });

  it('splits sections with remark AST, extracts tokens, tasks, INV-xx, codeBlocks, and inlineIgnore', () => {
    const md = `---
pactmd: evergreen
scope: ["src/core/**"]
owner_of: ["auth-flow"]
---

# Service Spec

## Invariants

- **INV-01**: Never skip JWT checks.

\`\`\`ts
// fenced block should be stripped from proseText
const example = 'path/to/fake.ts';
\`\`\`

## Tasks

- [x] Done task
- [ ] Open task

<!-- pactmd-ignore: legacy rationale -->
## Ignored Legacy Section

Old path \`src/old/deleted.ts\` lives here.
`;
    const parsed = parseMarkdownDocument('docs/spec.md', '/tmp/docs/spec.md', md);
    expect(parsed.frontmatter.pactmd).toBe('evergreen');
    expect(parsed.frontmatter.scope).toEqual(['src/core/**']);
    expect(parsed.frontmatter.owner_of).toEqual(['auth-flow']);
    expect(parsed.estimatedTokens).toBeGreaterThan(20);

    const invSection = parsed.sections.find((s) =>
      s.headingPath.includes('Invariants'),
    );
    expect(invSection).toBeDefined();
    expect(invSection?.invariants).toHaveLength(1);
    expect(invSection?.invariants[0]).toContain('INV-01');
    expect(invSection?.codeBlocks).toHaveLength(1);
    expect(invSection?.proseText).not.toContain('path/to/fake.ts');

    const taskSection = parsed.sections.find((s) =>
      s.headingPath.includes('Tasks'),
    );
    expect(taskSection?.taskItems).toHaveLength(2);
    expect(taskSection?.taskItems[0]?.checked).toBe(true);
    expect(taskSection?.taskItems[1]?.checked).toBe(false);

    const ignoredSection = parsed.sections.find((s) =>
      s.headingPath.includes('Ignored Legacy Section'),
    );
    expect(ignoredSection?.inlineIgnore).toBe('legacy rationale');
  });

  it('infers lifecycle from content and code context without fixed filenames', () => {
    const repo = createTempRepo();
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    mkdirSync(path.join(repo, 'notes'), { recursive: true });
    writeFileSync(path.join(repo, 'src/cache.ts'), 'export const TTL = 300;\n');

    const config = loadConfig(repo);
    const tree = new RepoFileTree(repo, config.exclude);
    const ctx = {
      config,
      codePathResolver: (c: string, from: string) => tree.resolvePath(c, from),
    };

    // Non-standard filename linked to active code -> evergreen
    const cacheDoc = parseMarkdownDocument(
      'notes/random-memo.md',
      path.join(repo, 'notes/random-memo.md'),
      '# Cache Memo\n\n`src/cache.ts` caches hot items for 300 seconds.\n',
    );
    const cacheClass = classifyDocument(cacheDoc, ctx);
    expect(cacheClass.lifecycle).toBe('evergreen');
    expect(cacheClass.linkedModules).toContain('src');

    // Prose mentioning `status: deprecated` mid-sentence stays evergreen
    const metaDoc = parseMarkdownDocument(
      'docs/guide.md',
      path.join(repo, 'docs/guide.md'),
      '# Guide\n\nYou may configure frontmatter (`status: deprecated`) when archiving.\n',
    );
    expect(classifyDocument(metaDoc, ctx).lifecycle).toBe('evergreen');

    // ADR with standalone Status: Superseded -> immutable
    const adrDoc = parseMarkdownDocument(
      'notes/decision-01.md',
      path.join(repo, 'notes/decision-01.md'),
      '# Decision 01\n\nStatus: Superseded\n\nOld design notes.\n',
    );
    expect(classifyDocument(adrDoc, ctx).lifecycle).toBe('immutable');

    // Checklist-heavy file -> ephemeral
    const tasksDoc = parseMarkdownDocument(
      'notes/sprint.md',
      path.join(repo, 'notes/sprint.md'),
      '# Sprint\n\n- [ ] Task A\n- [ ] Task B\n- [x] Task C\n- [x] Task D\n',
    );
    expect(classifyDocument(tasksDoc, ctx).lifecycle).toBe('ephemeral');
  });

  it('0-Token New-Doc Radar stays silent on cold start and reports new docs + routing hints on second run', () => {
    const repo = createTempRepo();
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src/app.ts'), 'export const app = true;\n');
    writeFileSync(
      path.join(repo, 'AGENTS.md'),
      '# Entry\n\n- [README.md](./README.md)\n',
    );
    writeFileSync(
      path.join(repo, 'README.md'),
      '# App\n\nEntry is `src/app.ts`.\n',
    );

    // Explicitly create a baseline, then read it without updating it.
    const first = runScan({ repoRoot: repo, persistIndex: true });
    expect(first.radar.baselineInitialized).toBe(true);
    expect(first.radar.discoveries).toEqual([]);

    // Add a new evergreen doc not listed in AGENTS.md
    mkdirSync(path.join(repo, 'docs'), { recursive: true });
    writeFileSync(
      path.join(repo, 'docs/payments.md'),
      '# Payments\n\nModule `src/app.ts` MUST validate amounts.\n',
    );

    // Run 2: Radar catches the new doc and suggests AGENTS.md routing pointer
    const second = runScan({ repoRoot: repo });
    expect(second.radar.baselineInitialized).toBe(false);
    expect(second.radar.discoveries).toHaveLength(1);
    expect(second.radar.discoveries[0]?.docPath).toBe('docs/payments.md');
    expect(second.radar.discoveries[0]?.inferredLifecycle).toBe('evergreen');
    expect(second.radar.discoveries[0]?.routingHint).toContain('AGENTS.md');
  });
});
