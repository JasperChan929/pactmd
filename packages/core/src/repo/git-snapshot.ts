import { execFileSync } from 'node:child_process';
import { dirnamePosix } from '../utils/paths.js';

/** Read regular Git blobs without checkout, filters, temporary files, or worktree fallbacks. */
export class GitSnapshot {
  private readonly objects = new Map<string, string>();
  private readonly directories = new Set<string>();
  private readonly texts = new Map<string, string>();

  constructor(private readonly root: string, source: string) {
    if (source !== 'index' && source !== 'HEAD' && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(source)) {
      throw new Error('Expected a resolved Git object ID.');
    }
    const records = this.git(source === 'index'
      ? ['ls-files', '--stage', '-z']
      : ['ls-tree', '-r', '-z', source]).toString('utf8').split('\0');
    for (const entry of records) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      const [mode, second, third] = entry.slice(0, tab).split(' ');
      if (source === 'index' && third !== '0') throw new Error('Unresolved Git index conflicts.');
      if (mode === '100644' || mode === '100755') {
        const file = entry.slice(tab + 1);
        this.objects.set(file, (source === 'index' ? second : third)!);
        let dir = dirnamePosix(file);
        while (dir && !this.directories.has(dir)) {
          this.directories.add(dir);
          dir = dirnamePosix(dir);
        }
      }
    }
  }

  private git(args: string[], input?: string): Buffer {
    return execFileSync('git', args, {
      cwd: this.root, input, maxBuffer: 256 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  paths(): string[] {
    return Array.from(this.objects.keys());
  }

  has(file: string): boolean {
    return this.objects.has(file);
  }

  exists(file: string): boolean {
    return this.has(file) || this.directories.has(file);
  }

  // Hashes include deletions and both sides of a rename, including on an unborn branch.
  changedFrom(previous?: GitSnapshot): Set<string> {
    const paths = new Set([...this.paths(), ...(previous?.paths() ?? [])]);
    for (const file of paths) {
      if (previous?.objects.get(file) === this.objects.get(file)) paths.delete(file);
    }
    return paths;
  }

  /** Apply both limits to blobs before transferring their contents. */
  preloadSources(files: string[], perFile: number, total: number): string[] {
    if (!files.length) return [];
    const input = files.map((file) => this.objects.get(file)).join('\n') + '\n';
    const sizes = this.git(['cat-file', '--batch-check=%(objectsize)'], input).toString('ascii').trim().split('\n');
    const selected = files.filter((_, i) => {
      const size = Number(sizes[i]);
      if (!Number.isSafeInteger(size) || size < 0 || size > perFile || size > total) return false;
      total -= size;
      return true;
    });
    this.preload(selected);
    return selected;
  }

  preload(files: string[]): void {
    const missing = files.filter((f) => this.has(f) && !this.texts.has(f));
    if (!missing.length) return;
    const data = this.git(['cat-file', '--batch'], missing.map((f) => this.objects.get(f)).join('\n') + '\n');
    let offset = 0;
    for (const file of missing) {
      const end = data.indexOf(10, offset);
      const [oid, type, size] = data.toString('ascii', offset, end).split(' ');
      if (oid !== this.objects.get(file) || type !== 'blob' || !size) {
        throw new Error(`Cannot read Git blob for ${file}`);
      }
      offset = end + 1;
      this.texts.set(file, data.toString('utf8', offset, offset + Number(size)));
      offset += Number(size) + 1;
    }
  }

  read(file: string): string | null {
    if (!this.has(file)) return null;
    this.preload([file]);
    return this.texts.get(file)!;
  }
}
