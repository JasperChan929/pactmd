import type { ParsedDocument } from '../doc/types.js';
import type { RadarReport } from '../schema/radar.js';
import type { GitFileDiff } from './git.js';

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.(?:test|spec)\.[a-z0-9]+$)|(?:_test\.py$)|(?:test_[^/]+\.py$)/i;

const STYLE_ONLY_FILE_PATTERN = /\.(?:css|scss|less|svg|png|jpg|jpeg|gif|ico|woff2?)$/i;

const STRUCTURAL_OR_BEHAVIOR_LINE_PATTERN =
  /\b(export|public|class|interface|type|enum|function|def|async|return|throw|raise|const|let|var|default|timeout|ttl|limit|max|min|port|url|secret|token|jwt|auth|sqlite|json|redis|cache|config|schema|route|endpoint)\b|(=>|\bDEFAULT_[A-Z0-9_]+\b)/i;

const COMMENT_LINE_PATTERN = /^\s*(?:\/\/|\/\*|\*|\*\/|#|--|<!--|-->)/;

export interface SignificanceReport {
  significant: boolean;
  significantFiles: string[];
  trivialFiles: string[];
  reasons: string[];
}

function stripLineCommentAndWhitespace(line: string): string {
  return line
    .replace(/\/\/.*$/, '')
    .replace(/#.*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeForAlphaRenameCheck(line: string): string {
  // Replace local variable declaration names while keeping literals, operators, exports, and calls
  return line
    .replace(/\b(const|let|var)\s+[a-zA-Z_$][a-zA-Z0-9_$]*\s*=/g, '$1 _var =')
    .replace(/\s+/g, ' ')
    .trim();
}

function isPurelyTrivialCodeDiff(diff: GitFileDiff): boolean {
  const meaningfulAdded = diff.addedLines
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !COMMENT_LINE_PATTERN.test(l));
  const meaningfulRemoved = diff.removedLines
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !COMMENT_LINE_PATTERN.test(l));

  // Pure comments or whitespace-only edits
  if (meaningfulAdded.length === 0 && meaningfulRemoved.length === 0) {
    return true;
  }

  // Formatting-only edits (same tokens after stripping whitespace & trailing comments)
  const normAdded = meaningfulAdded.map(stripLineCommentAndWhitespace).join('\n');
  const normRemoved = meaningfulRemoved.map(stripLineCommentAndWhitespace).join('\n');
  if (normAdded === normRemoved) {
    return true;
  }

  // Purely internal local variable renaming (no export/signature/literal/default/control-flow change)
  if (meaningfulAdded.length === meaningfulRemoved.length) {
    const touchesExportOrSignature = [...meaningfulAdded, ...meaningfulRemoved].some((line) =>
      /^\s*(export\b|def\b|class\b|interface\b|type\b|public\b|function\b|async\s+function\b)/.test(
        line,
      ),
    );
    if (!touchesExportOrSignature) {
      // Check if literals (numbers/strings/booleans) changed
      const extractLiterals = (lines: string[]): string =>
        lines
          .join('\n')
          .match(/(?:'[^']*'|"[^"]*"|\b\d+(?:\.\d+)?\b|\btrue\b|\bfalse\b|\bnull\b|\bNone\b)/g)
          ?.join('|') ?? '';

      const addedLits = extractLiterals(meaningfulAdded);
      const removedLits = extractLiterals(meaningfulRemoved);

      // Check if function calls changed
      const extractCalls = (lines: string[]): string =>
        lines
          .join('\n')
          .match(/\b[a-zA-Z_][a-zA-Z0-9_]*\s*\(/g)
          ?.join('|') ?? '';

      const addedCalls = extractCalls(meaningfulAdded);
      const removedCalls = extractCalls(meaningfulRemoved);

      if (addedLits === removedLits && addedCalls === removedCalls) {
        const renamedAdded = meaningfulAdded.map(normalizeForAlphaRenameCheck);
        const renamedRemoved = meaningfulRemoved.map(normalizeForAlphaRenameCheck);
        // Check if every changed line is just local variable naming/formatting
        const allStructuralSame = renamedAdded.every((line, idx) => {
          const prev = renamedRemoved[idx] ?? '';
          if (line === prev) return true;
          // Compare structure with identifiers collapsed to `_id`
          const stripIds = (s: string): string =>
            s.replace(/\b(?!return|if|else|for|while|const|let|var|true|false|null|new|await|async|throw|try|catch)[a-zA-Z_$][a-zA-Z0-9_$]*\b/g, '_id');
          return stripIds(line) === stripIds(prev);
        });

        if (allStructuralSame) {
          return true;
        }
      }
    }
  }

  // If none of the changed lines touch structural/behavioral keywords or literals, treat as trivial
  const hasBehavioralSignal = [...meaningfulAdded, ...meaningfulRemoved].some((line) =>
    STRUCTURAL_OR_BEHAVIOR_LINE_PATTERN.test(line),
  );
  return !hasBehavioralSignal;
}

export function assessChangeSignificance(
  diffs: GitFileDiff[],
  docs: ParsedDocument[],
  radar?: RadarReport,
): SignificanceReport {
  const docMap = new Map(docs.map((d) => [d.docPath, d]));
  const significantFiles: string[] = [];
  const trivialFiles: string[] = [];
  const reasons: string[] = [];

  // Radar-discovered new formal docs always pass Gate A
  if (radar && radar.discoveries.length > 0) {
    for (const d of radar.discoveries) {
      if (d.inferredLifecycle === 'evergreen' || d.inferredLifecycle === 'ephemeral') {
        significantFiles.push(d.docPath);
        reasons.push(`radar:new-formal-doc:${d.docPath}`);
      }
    }
  }

  for (const diff of diffs) {
    const doc = docMap.get(diff.path);

    // Non-immutable doc modifications
    if (doc) {
      if (doc.lifecycle === 'immutable' || doc.lifecycle === 'ignore') {
        trivialFiles.push(diff.path);
        continue;
      }
      const substantiveDocEdit = [...diff.addedLines, ...diff.removedLines].some(
        (l) => l.trim().length > 0,
      );
      if (substantiveDocEdit || diff.status === 'A' || diff.status === 'D' || diff.status === 'R') {
        if (!significantFiles.includes(diff.path)) {
          significantFiles.push(diff.path);
          reasons.push(`doc:${diff.status}:${diff.path}`);
        }
      } else {
        trivialFiles.push(diff.path);
      }
      continue;
    }

    // Structural file lifecycle events (add / delete / rename)
    if (diff.status === 'A' || diff.status === 'D' || diff.status === 'R') {
      if (TEST_FILE_PATTERN.test(diff.path) && diff.status !== 'D') {
        trivialFiles.push(diff.path);
        continue;
      }
      significantFiles.push(diff.path);
      reasons.push(`file:${diff.status}:${diff.path}`);
      continue;
    }

    // Skip style assets and internal test tweaks
    if (STYLE_ONLY_FILE_PATTERN.test(diff.path) || TEST_FILE_PATTERN.test(diff.path)) {
      trivialFiles.push(diff.path);
      continue;
    }

    if (isPurelyTrivialCodeDiff(diff)) {
      trivialFiles.push(diff.path);
    } else {
      significantFiles.push(diff.path);
      reasons.push(`code:behavioral-change:${diff.path}`);
    }
  }

  return {
    significant: significantFiles.length > 0,
    significantFiles,
    trivialFiles,
    reasons,
  };
}
