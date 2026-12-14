import picomatch from 'picomatch';
import type { PactmdConfig } from '../schema/config.js';
import type { RepoFileTree } from '../repo/file-tree.js';
import { isAgentEntryDoc } from './filters.js';
import { activeGuidance, historicalSection } from './guidance.js';
import type { ParsedDocument } from './types.js';

/** Only high-confidence copies. Check provenance before parsing potentially
 * thousands of third-party Markdown files; never execute importer scripts. */
export function referenceFilter(config: PactmdConfig, tree: RepoFileTree) {
  const explicit = config.lifecycleRules.map((r) => picomatch(r.pattern, { dot: true }));
  return (file: string, raw: string): boolean => {
    if (explicit.some((match) => match(file))) return false;
    const meta = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
    if (/^(?:pactmd|authority|scope|owner_of):/m.test(meta)) return false;
    if (/^(?:\.work|\.cache)\/[^/]+\/sources\/[^/]+__[^/]+\//.test(file) ||
        /^(?:\.work|\.cache)\/[^/]+\/original[-_][^/]+\.mdx?$/i.test(file)) return true;
    const bundled = file.match(/^(.*\/)originals\//);
    if (bundled && tree.hasFile(bundled[1] + 'PACKAGE_MANIFEST.json')) return true;
    if (/^(?:source_url|sourceUrl):\s*["']?https?:\/\//mi.test(meta) &&
        /^(?:source_type|fetched_at|extraction_mode|crawled_at):/mi.test(meta) &&
        /(?:^|\/)(?:raw|corpus|imports?|snapshots?)\//i.test(file)) return true;
    if (/\/raw\/[^/]+\.digest\.md$/i.test(file)) return true;
    return /^<!--[^>]{0,180}\bcompiled\b[^>]{0,180}\bcorpus\s*=/i.test(raw);
  };
}

/** Read explicit navigation statements, not a hard-coded list of "current" filenames. */
export function markGuidanceRoles(docs: ParsedDocument[], config: PactmdConfig): void {
  const byPath = new Map(docs.map((doc) => [doc.docPath, doc]));
  const configured = config.lifecycleRules.map((rule) => picomatch(rule.pattern, { dot: true }));
  for (const doc of docs) {
    const fm = doc.frontmatter;
    if (!activeGuidance(doc) || doc.guidanceRole || fm.pactmd || fm.authority || fm.scope.length ||
        fm.owner_of.length || configured.some((match) => match(doc.docPath))) continue;
    const intro = doc.rawContent.slice(0, 700);
    if ((/(?:^|\/)(?:ideas|hypotheses|failures)\//i.test(doc.docPath) &&
          /\b(?:hypothesis|hypotheses|failure record|unverified idea)\b|待验证假设|失败记录/i.test(intro)) ||
        (/(?:^|\/)experiments?\//i.test(doc.docPath) &&
          /^# .*(?:report|results|实验报告|实验结果)/im.test(intro)) ||
        /(?:不是|不代表).{0,30}新增功能授权|建议未经确认.{0,12}不自动变成需求/.test(intro) &&
          /(?:review|审查)/i.test(doc.sections[0]?.headingPath[0] ?? '')) {
      doc.guidanceRole = 'evidence';
    }
  }
  for (const entry of docs.filter((d) => isAgentEntryDoc(d.docPath) && activeGuidance(d))) {
    for (const section of entry.sections) {
      if (section.inlineIgnore || historicalSection(section)) continue;
      for (const line of section.proseLines) {
        if (section.ignoredLines.includes(line.line)) continue;
        for (const match of line.text.matchAll(/(?:`|\]\()(?:\.\/)?([^`()]+\.mdx?)(?:`|\))/gi)) {
          // Only the referenced subject of the routing instruction has this role.
          const before = line.text.slice(0, match.index);
          const after = line.text.slice(match.index! + match[0].length);
          const subject = /^\s*(?:(?:defines|controls|determines) (?:the )?(?:active phase|current (?:phase|scope)|implementation scope)\b|决定当前范围|定义当前阶段)/i;
          if (!subject.test(after) &&
              !(/按\s*$/.test(before) && /^[^`。；，\[\]]{0,28}执行/.test(after))) continue;
          const target = byPath.get(match[1]!);
          if (target && !target.guidanceRole && activeGuidance(target) && !target.frontmatter.scope.length) {
            target.guidanceRole = 'scope';
          }
        }
      }
    }
  }
}
