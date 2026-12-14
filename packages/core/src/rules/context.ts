import type { ParsedDocument } from '../doc/types.js';
import type { RepoFileTree } from '../repo/file-tree.js';
import type { PactmdConfig } from '../schema/config.js';

export interface L1RuleContext {
  repoRoot: string;
  config: PactmdConfig;
  docs: ParsedDocument[];
  docMap: Map<string, ParsedDocument>;
  fileTree: RepoFileTree;
  renameMap: Map<string, string>;
  now: Date;
  deep?: boolean;
}

// Some multilingual sites overlay translated pages onto an English source tree.
// Require evidence of that layout before consulting any other language.
export function sourcePage(ctx: L1RuleContext, doc: ParsedDocument) {
  const locale = doc.docPath.match(/^((?:[^/]+\/)*)([a-z]{2}(?:-[a-z]+)?)\/docs\//i);
  if (!locale || locale[2] === 'en' || !ctx.docMap.has(locale[1] + 'missing-translation.md')) {
    return undefined;
  }
  const source = locale[1] + 'en/docs/';
  const page = ctx.docMap.get(source + doc.docPath.slice(locale[0].length));
  if (!page || page.lifecycle === 'ignore' || page.lifecycle === 'immutable') return undefined;
  return { page, source, local: locale[0] };
}
