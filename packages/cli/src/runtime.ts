import { readFileSync } from 'node:fs';
import path from 'node:path';

// Both the workspace's dist/ and the package's bin/ sit below their manifest.
const base = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(path.join(base, 'package.json'), 'utf8')) as {
  name: string;
  version: string;
};
export const version = manifest.version;
export const fixturesDir = path.resolve(base, manifest.name === '@pactmd/cli' ? '../../fixtures' : 'fixtures');
