import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

// The 0.2.2 tarball gives the grant URL in Readme.md and format.js, but
// ships no standalone license. Preserve both original copyright notices.
// https://github.com/samsonjs/format/tree/0.2.2
const reviewed = new Map([
  ['format@0.2.2', { type: 'MIT', file: 'format-0.2.2.txt' }],
]);

function text(file) {
  return readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
}

function licenseName(pkg) {
  const licenses = pkg.license ?? pkg.licenses;
  const entries = Array.isArray(licenses) ? licenses : [licenses];
  // A list with multiple entries needs an explicit interpretation.
  const first = entries[0];
  const id = typeof first === 'string' ? first : first?.type;
  if (entries.length !== 1 || typeof id !== 'string' || !id.trim() || /[\r\n]/.test(id)) {
    throw new Error(`Review license metadata for ${pkg.name}@${pkg.version}.`);
  }
  return id.trim();
}

export function dependencyNotices(root, inputs) {
  const notices = new Map();
  const dirs = new Set();
  for (const input of inputs) {
    const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match) dirs.add(path.resolve(root, match[1]));
  }
  for (const dir of dirs) {
    const pkg = JSON.parse(text(path.join(dir, 'package.json')));
    if (!pkg.name || !pkg.version) throw new Error('Missing dependency identity in ' + dir);
    const id = pkg.name + '@' + pkg.version;
    const type = licenseName(pkg);
    const files = readdirSync(dir, { withFileTypes: true })
      .filter(file => file.isFile() && /^(?:licen[sc]e|copying|notice)(?:$|[-.])/i.test(file.name))
      .map(file => file.name).sort();
    const parts = files.map(file => text(path.join(dir, file)));
    if (!files.some((file, i) => !/^notice/i.test(file) && parts[i])) {
      const fallback = reviewed.get(id);
      if (!fallback || fallback.type !== type) throw new Error('Missing license text for ' + id);
      parts.push(text(path.join(import.meta.dirname, 'licenses', fallback.file)));
    }
    const body = parts.filter(Boolean).join('\n');
    if (!body) throw new Error('Empty license text for ' + id);
    const entry = id + ' · ' + type + '\n' + body;
    if (notices.has(id) && notices.get(id) !== entry) throw new Error('Conflicting notices for ' + id);
    notices.set(id, entry);
  }
  if (!notices.size) throw new Error('No dependency notices collected. Check bundle metadata.');
  return [...notices.values()].sort().join('\n\n') + '\n';
}
