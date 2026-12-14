import { realpathSync, statSync } from 'node:fs';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createPactmdServer } from './server.js';

export interface LaunchOptions {
  cwd: string;
  client?: string;
  entry: string;
  subcommand?: 'mcp';
}

/** Host entry is supplied explicitly so bundling cannot point clients at a shared chunk. */
export function launchMcp({ cwd, client, entry, subcommand }: LaunchOptions): void {
  const root = realpathSync(cwd);
  if (!statSync(root).isDirectory()) throw new Error('--cwd must point to a directory.');
  if (client !== undefined) {
    // Direct Node invocation avoids package-manager banners on the protocol stream.
    const command = process.execPath;
    const args = [realpathSync(entry), ...(subcommand ? [subcommand] : []), '--cwd', root];
    if (client === 'codex') {
      console.log([
        '[mcp_servers.pactmd]',
        `command = ${JSON.stringify(command)}`,
        `args = ${JSON.stringify(args)}`,
      ].join('\n'));
    } else if (client === 'claude' || client === 'cursor') {
      console.log(JSON.stringify({ mcpServers: { pactmd: { command, args } } }, null, 2));
    } else {
      throw new Error('--print-config expects codex, claude or cursor.');
    }
    return;
  }
  serveStdio(() => createPactmdServer(root), {
    onerror: (error) => console.error('pactmd-mcp:', error.message),
  });
}
