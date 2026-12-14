import path from 'node:path';

export function toPosixPath(filePath: string): string {
  return filePath.replaceAll('\\', '/').replace(/^\.\//, '');
}

export function normalizeRepoPath(repoRoot: string, absolutePath: string): string {
  return toPosixPath(path.relative(repoRoot, absolutePath));
}

export function resolvePosixRelative(fromDocPath: string, target: string): string {
  const docDir = path.posix.dirname(toPosixPath(fromDocPath));
  const resolved = path.posix.normalize(path.posix.join(docDir, toPosixPath(target)));
  return resolved.replace(/^\.\//, '');
}

export function dirnamePosix(filePath: string): string {
  const dir = path.posix.dirname(toPosixPath(filePath));
  return dir === '.' ? '' : dir;
}

export function basenamePosix(filePath: string): string {
  return path.posix.basename(toPosixPath(filePath));
}
