import type { DocSection } from '../doc/types.js';
import type { ExtractedPathCandidate } from '../doc/filters.js';

const OUTPUT_HEADER = /落盘产物|生成文件|输出(?:路径|文件|产物)|\b(?:generated (?:files?|artifacts?)|output (?:paths?|files?|artifacts?)|artifacts?)\b/i;
const REQUIRED_INPUT = /必须(?:已|预先)?存在|仓库(?:内|中)已有|读取源码|\b(?:must (?:already )?exist|checked[- ]in|repository source)\b/i;

function cells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/);
}

/** Bind output metadata to the relevant column only, never the entire row. */
export function artifactCells(section: DocSection): Map<number, string[]> {
  const result = new Map<number, string[]>();
  let output: number[] = [];
  let previous: string[] = [];
  let last = 0;
  for (const { line, text } of section.proseLines) {
    if (line !== last + 1 || !text.includes('|')) {
      previous = [];
      output = [];
    }
    last = line;
    if (!text.includes('|')) continue;
    const row = cells(text);
    if (row.length > 1 && row.every((value) => /^\s*:?-{2,}:?\s*$/.test(value))) {
      output = previous.flatMap((header, i) => OUTPUT_HEADER.test(header) ? [i] : []);
    } else if (output.length) {
      result.set(line, output.map((i) => row[i] ?? ''));
    }
    previous = row;
  }
  return result;
}

export function isGeneratedReference(
  candidate: ExtractedPathCandidate, text: string, outputs?: string[],
): boolean {
  const at = text.indexOf(candidate.rawToken);
  if (at < 0 || REQUIRED_INPUT.test(text)) return false;
  if (outputs?.some((cell) => cell.includes(candidate.rawToken))) return true;

  const before = text.slice(0, at).split(/[`，,；;。]/).at(-1)!.trim();
  const after = text.slice(at + candidate.rawToken.length).split(/[`，,；;。]/)[0]!.trim();
  if (candidate.path.endsWith('/') && /\bignored\b/i.test(text) &&
      /(?:local (?:scratch|runs?|outputs?)|本地输出|临时输出)/i.test(text)) return true;
  if (/(?:落盘|写入|保存|生成|封存|导出|输出|存储)(?:到|至|在|于|为)?\s*[:：]?$/.test(before)) return true;
  if (/\.gitignore/.test(text) &&
      /(?:自动维护|自动加入|自动追加|自动忽略|默认自动|自动.*忽略|automatically (?:add|ignore))/i.test(text) &&
      (candidate.path.endsWith('/') || /(?:运行|日志|runtime)/i.test(before))) return true;
  if (/(?:原件层|运行层|归档层)[（(:：]$/.test(before)) return true;
  if (/(?:自动维护|自动合并|合并.{0,20}配置至)/.test(text) &&
      /(?:配置至|\/)$/.test(before) && candidate.path.startsWith('.')) return true;
  if (/activated .{0,50} via$/i.test(before) && candidate.path.startsWith('.')) return true;
  if (/(?:原件归档层|本地运行层|运行时目录|运行时日志|缓存目录|输出目录).{0,6}$/.test(before)) return true;
  if (/^(?:暂存目录|临时目录|路径隔离|运行时产物|自动生成|[（(]自动.*gitignore)/i.test(after)) return true;
  if (/(?:本地运行|运行时|落盘产物)/.test(text) && /^(?:上传原件|实际看过的?样例|存放|存储)/.test(after)) return true;
  if (/(?:→|->)\s*$/.test(before) && /初始化|生成|扫描|自动|启用|输出/.test(text)) return true;
  if (/\b(?:runtime (?:logs?|files?|data)|build (?:outputs?|artifacts?)|generated (?:files?|artifacts?))\b.*\b(?:in|to|under|at)$/i.test(before)) return true;
  return /^(?:is |are )?(?:a )?(?:runtime|temporary|staging|generated) (?:directory|folder|file|output)\b/i.test(after);
}
