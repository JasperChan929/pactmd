import type { DocAuthority, DocLifecycle } from '../schema/finding.js';

export interface ParsedFrontmatter {
  pactmd?: DocLifecycle;
  authority?: DocAuthority;
  status?: string;
  scope: string[];
  owner_of: string[];
  review_by?: string;
  raw: Record<string, unknown>;
}

export interface CodeBlock {
  lang: string | null;
  value: string;
  lineRange: [number, number];
}

export interface TaskItem {
  checked: boolean;
  text: string;
  line: number;
  endLine?: number;
  rawLine: string;
}

export interface MarkdownLink {
  text: string;
  imageOnly?: boolean;
  url: string;
  line: number;
  rawMarkdown: string;
}

export interface ProseLine {
  line: number;
  text: string;
}

export interface DocSection {
  sectionKey: string;
  docPath: string;
  headingPath: string[];
  headingLevel: number;
  lineRange: [number, number];
  estimatedTokens: number;
  rawText: string;
  proseText: string;
  proseLines: ProseLine[];
  codeBlocks: CodeBlock[];
  taskItems: TaskItem[];
  invariants: string[];
  links: MarkdownLink[];
  inlineIgnore?: string;
  ignoredLines: number[];
}

export interface ParsedDocument {
  docPath: string;
  absolutePath: string;
  rawContent: string;
  contentHash: string;
  lineCount: number;
  estimatedTokens: number;
  frontmatter: ParsedFrontmatter;
  headingSlugs: Set<string>;
  sections: DocSection[];
  lifecycle: DocLifecycle;
  authority: DocAuthority;
  linkedModules: string[];
  /** Per-snapshot routing metadata. Never persisted back to the source file. */
  guidanceRole?: 'current' | 'alternative' | 'evidence' | 'scope';
}
