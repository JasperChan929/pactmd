// Read-only latency probe. Run after building, with a project and task path.
// node scripts/bench-governance.mjs <repo> <relative-path> [repeats]
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { ParseCache, runPackAsync, runScanAsync } from '../packages/core/dist/index.js';

const [, , dir = '.', target = '.', repeat = '7'] = process.argv;
const count = Number(repeat);
if (!Number.isSafeInteger(count) || count < 3) throw new Error('Use at least 3 warm samples.');
const repoRoot = path.resolve(dir);
async function measure(operation) {
  const parseCache = new ParseCache();
  const sample = async () => {
    const start = performance.now();
    const result = await operation({ repoRoot, parseCache, persistIndex: false });
    return [Number((performance.now() - start).toFixed(2)), result];
  };
  const [coldMs, first] = await sample();
  const times = [];
  for (let i = 0; i < count; i++) times.push((await sample())[0]);
  times.sort((a, b) => a - b);
  const median = (times[Math.floor((count - 1) / 2)] + times[Math.floor(count / 2)]) / 2;
  return { coldMs, warmMedianMs: median, warmP95Ms: times[Math.ceil(count * .95) - 1],
    docs: first.scannedDocs, findings: first.findings?.length, sections: first.sections?.length };
}
console.log(JSON.stringify({ node: process.version, count, target,
  pack: await measure(opts => runPackAsync({ ...opts, auto: true, paths: [target] })),
  scan: await measure(runScanAsync),
  deep: await measure(opts => runScanAsync({ ...opts, deep: true })),
}, null, 2));
