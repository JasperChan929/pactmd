import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const CORE_DIR = path.resolve(import.meta.dirname, '..');

const FORBIDDEN_CORE_DEPS = [
  'commander',
  '@clack/prompts',
  'chalk',
  'picocolors',
  'ora',
  'inquirer',
  'yargs',
  'boxen',
  'ink',
  '@pactmd/cli',
  '@pactmd/mcp',
  '@modelcontextprotocol/server',
  '@modelcontextprotocol/client',
  '@modelcontextprotocol/sdk',
  'tree-sitter',
  'web-tree-sitter',
  'node-gyp',
];

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(abs));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(abs);
    }
  }
  return out;
}

describe('Architecture boundary invariants (INV-01 & INV-02)', () => {
  it('@pactmd/core package.json never depends on CLI/UI or native tree-sitter libraries', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(CORE_DIR, 'package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };

    const allDeps = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ]);

    for (const forbidden of FORBIDDEN_CORE_DEPS) {
      expect(allDeps.has(forbidden), `Forbidden dep found in @pactmd/core: ${forbidden}`).toBe(
        false,
      );
    }
  });

  it('leaves network requests, credentials and concrete model defaults to the host', () => {
    for (const file of collectTsFiles(path.join(CORE_DIR, 'src'))) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(
        /\bfetch\s*\(|\bOpenAICompatibleProvider\b|api\.openai\.com|OPENAI_API_KEY|\/chat\/completions/,
      );
    }
  });

  it('@pactmd/core source files never import CLI/UI libraries or @pactmd/cli', () => {
    const srcFiles = collectTsFiles(path.join(CORE_DIR, 'src'));
    expect(srcFiles.length).toBeGreaterThan(10);

    for (const file of srcFiles) {
      const content = readFileSync(file, 'utf8');
      for (const forbidden of FORBIDDEN_CORE_DEPS) {
        const importPattern = new RegExp(`['"]${forbidden}(?:/[^'"]*)?['"]`);
        expect(
          importPattern.test(content),
          `Forbidden import '${forbidden}' found in ${file}`,
        ).toBe(false);
      }
    }
  });
});
