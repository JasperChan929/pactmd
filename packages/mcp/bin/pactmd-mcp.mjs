#!/usr/bin/env node
// pnpm links workspace binaries before TypeScript produces dist/.
import { existsSync } from 'node:fs';

const entry = new URL('../dist/index.js', import.meta.url);
if (!existsSync(entry)) {
  console.error('pactmd-mcp needs a build. Run pnpm build in the workspace root.');
  process.exitCode = 1;
} else {
  await import(entry.href);
}
