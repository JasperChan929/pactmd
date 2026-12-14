import type { ParsedDocument } from './types.js';

/** Per-session, in-memory Markdown cache. Never use mtimes as evidence of equality. */
export class ParseCache {
  private readonly entries = new Map<string, ParsedDocument>();

  get(file: string, raw: string): ParsedDocument | undefined {
    const prior = this.entries.get(file);
    if (!prior || prior.rawContent !== raw.replace(/\r\n/g, '\n')) return undefined;
    // Classification is relative to the current tree. Only share the parse.
    return { ...prior };
  }

  refresh(docs: ParsedDocument[]): void {
    // Retain just the latest workspace, capped for long-lived MCP processes.
    this.entries.clear();
    let remaining = 16 * 1024 * 1024;
    for (const doc of docs) {
      if (this.entries.size >= 2048) break;
      if (doc.rawContent.length > remaining) continue;
      remaining -= doc.rawContent.length;
      this.entries.set(doc.absolutePath, doc);
    }
  }
}
