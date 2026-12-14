import type { DocSection, ParsedDocument } from '../doc/types.js';
import { activeGuidance, historicalSection } from '../doc/guidance.js';
import { computeFingerprint } from '../ignore/fingerprint.js';
import { isIgnoreEntryActive } from '../ignore/store.js';
import type { RepoFileTree } from '../repo/file-tree.js';
import type { Finding } from '../schema/finding.js';
import type { IgnoreEntry } from '../schema/ignore.js';
import type { RawSemanticFinding, SemanticJudgeId } from '../schema/semantic.js';
import { toPosixPath } from '../utils/paths.js';
import { JUDGE_CATEGORIES, JUDGE_RULE_IDS } from './judges/common.js';

export type GuardRejectionReason =
  | 'wrong_judge_category'
  | 'missing_doc'
  | 'quote_not_found'
  | 'hallucinated_evidence_path'
  | 'unapplicable_patch'
  | 'low_confidence'
  | 'ignored_fingerprint';

export interface GuardRejection {
  raw: RawSemanticFinding;
  reason: GuardRejectionReason;
  detail: string;
}

export interface HallucinationGuardInput {
  judgeId: SemanticJudgeId;
  rawFindings: RawSemanticFinding[];
  docs: ParsedDocument[];
  /** Only sections actually sent to this judge can support a finding. */
  allowedSections?: ReadonlySet<string>;
  fileTree: RepoFileTree;
  diffPaths: Set<string>;
  confidenceThreshold: number;
  ignoreEntries: IgnoreEntry[];
  now?: Date;
}

export interface HallucinationGuardResult {
  verified: Finding[];
  rejected: GuardRejection[];
}

function findQuoteLineRange(
  section: DocSection,
  quote: string,
): [number, number] | null {
  const trimmedQuote = quote.trim();
  if (!trimmedQuote) return null;

  const rawText = section.rawText;
  const startLine = section.lineRange[0];

  // Exact match
  const exactIdx = rawText.indexOf(trimmedQuote);
  if (exactIdx !== -1) {
    const before = rawText.slice(0, exactIdx);
    const startOffset = before.split('\n').length - 1;
    const spanLines = trimmedQuote.split('\n').length - 1;
    const start = startLine + startOffset;
    if (section.ignoredLines.some((line) => line >= start && line <= start + spanLines)) return null;
    return [start, start + spanLines];
  }

  return null;
}

const EVIDENCE_PATH_EXTRACT_REGEX =
  /`((?:\.\.?\/)?(?:[\w.-]+\/)*[\w.-]+\.[a-zA-Z][a-zA-Z0-9]{0,7})(?::\d+(?:-\d+)?)?`/g;

function extractEvidencePaths(raw: RawSemanticFinding): string[] {
  const paths = new Set<string>();

  if (raw.evidencePaths.length > 0) {
    for (const p of raw.evidencePaths) {
      const clean = toPosixPath(p.trim());
      if (clean) paths.add(clean);
    }
  }

  EVIDENCE_PATH_EXTRACT_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EVIDENCE_PATH_EXTRACT_REGEX.exec(raw.codeEvidence)) !== null) {
    const found = match[1];
    if (found && (found.includes('/') || /\.(?:mdx?|[cm]?[jt]sx?|py|go|rs|java|rb|yml|yaml|json|toml)$/i.test(found))) {
      paths.add(toPosixPath(found));
    }
  }

  return Array.from(paths);
}

/**
 * 4-Step Deterministic Post-Hallucination Guard (DESIGN.md §5.2):
 * 1. Exact docQuote match in target docPath section (leading/trailing whitespace normalized)
 * 2. Code/doc evidence path existence in repo file tree or current git diff
 * 3. Patchability verification if replacementText is provided
 * 4. Confidence threshold & .pactmd-ignore.json drift-resistant fingerprint gate
 */
export function verifySemanticFindings(
  input: HallucinationGuardInput,
): HallucinationGuardResult {
  const docMap = new Map(input.docs.map((d) => [toPosixPath(d.docPath), d]));
  const ruleId = JUDGE_RULE_IDS[input.judgeId];
  const now = input.now ?? new Date();
  const activeIgnores = new Set(
    input.ignoreEntries
      .filter((entry) => isIgnoreEntryActive(entry, now))
      .map((entry) => entry.fingerprint),
  );

  const verified: Finding[] = [];
  const rejected: GuardRejection[] = [];

  for (const raw of input.rawFindings) {
    if (!JUDGE_CATEGORIES[input.judgeId].includes(raw.category)) {
      rejected.push({ raw, reason: 'wrong_judge_category', detail: `Unexpected category for ${input.judgeId}.` });
      continue;
    }
    const normalizedDocPath = toPosixPath(raw.docPath);
    const doc = docMap.get(normalizedDocPath);
    if (!doc || !activeGuidance(doc)) {
      rejected.push({
        raw,
        reason: 'missing_doc',
        detail: `Document '${normalizedDocPath}' is missing or inactive.`,
      });
      continue;
    }

    // Never relocate a quote from an incorrect heading or an unreviewed section.
    let matchedSection: DocSection | null = null;
    let quoteMatch: [number, number] | null = null;
    for (const sec of doc.sections) {
      if (sec.inlineIgnore || historicalSection(sec)) continue;
      if (input.allowedSections && !input.allowedSections.has(sec.sectionKey)) continue;
      if (raw.headingPath.length && (raw.headingPath.length !== sec.headingPath.length ||
          raw.headingPath.some((h, i) => sec.headingPath[i] !== h))) continue;
      const m = findQuoteLineRange(sec, raw.docQuote);
      if (m) {
        if (matchedSection) {
          matchedSection = null; // Ambiguous across sections.
          break;
        }
        matchedSection = sec;
        quoteMatch = m;
      }
    }

    // Step 1: Original quote verification
    if (!matchedSection || !quoteMatch) {
      rejected.push({
        raw,
        reason: 'quote_not_found',
        detail: `docQuote not found in '${normalizedDocPath}'.`,
      });
      continue;
    }

    // Step 2: Code / doc evidence path existence verification
    const citedPaths = extractEvidencePaths(raw);
    let hallucinatedPath: string | null =
      input.judgeId !== 'spec-challenge' && citedPaths.length === 0 ? '(missing)' : null;
    for (const cited of citedPaths) {
      const resolved = input.fileTree.resolvePath(cited, normalizedDocPath);
      const existsInTree = resolved !== null && input.fileTree.hasFile(resolved);
      const existsInDiff = input.diffPaths.has(cited);
      const existsInDocs = docMap.has(cited);
      const codeJudge = input.judgeId === 'behavior-drift' || input.judgeId === 'plan-sync';
      const offered = codeJudge
        ? !docMap.has(resolved ?? cited) && (input.diffPaths.has(resolved ?? cited) || existsInDiff)
        : docMap.get(resolved ?? cited)?.sections.some((s) => input.allowedSections?.has(s.sectionKey));
      if ((!existsInTree && !existsInDiff && !existsInDocs) || (input.allowedSections && !offered)) {
        hallucinatedPath = cited;
        break;
      }
    }
    if (hallucinatedPath) {
      rejected.push({
        raw,
        reason: 'hallucinated_evidence_path',
        detail: `Evidence path '${hallucinatedPath}' is missing or outside the reviewed material.`,
      });
      continue;
    }

    // Step 3: Patchability check when replacementText is provided
    if (raw.suggestedAction.replacementText !== undefined) {
      const trimmedQuote = raw.docQuote.trim();
      const replacement = raw.suggestedAction.replacementText;
      const occurrences =
        trimmedQuote.length > 0
          ? matchedSection.rawText.split(trimmedQuote).length - 1
          : 0;
      const canReplace =
        occurrences === 1 &&
        replacement !== trimmedQuote &&
        (replacement.trim().length > 0 || raw.suggestedAction.type === 'delete');

      if (!canReplace) {
        rejected.push({
          raw,
          reason: 'unapplicable_patch',
          detail:
            occurrences === 0
              ? 'docQuote does not match verbatim in target section for clean replacement.'
              : occurrences > 1
                ? 'docQuote matches multiple locations in target section (ambiguous patch).'
                : 'replacementText is identical to docQuote or empty for non-delete action.',
        });
        continue;
      }
    }

    // Step 4: Confidence threshold & ignore fingerprint gate
    if (raw.confidence < input.confidenceThreshold) {
      rejected.push({
        raw,
        reason: 'low_confidence',
        detail: `Confidence ${raw.confidence} below threshold ${input.confidenceThreshold}.`,
      });
      continue;
    }

    const headingPath = matchedSection.headingPath;

    const fingerprint = computeFingerprint({
      ruleId,
      docPath: normalizedDocPath,
      headingPath,
      anchorOrQuote: raw.docQuote,
    });

    if (activeIgnores.has(fingerprint)) {
      rejected.push({
        raw,
        reason: 'ignored_fingerprint',
        detail: `Fingerprint ${fingerprint} is actively ignored.`,
      });
      continue;
    }

    const verdict = input.judgeId === 'behavior-drift'
      ? raw.category === 'spec_violation' ? 'code_drift' : raw.verdict ?? 'needs_decision'
      : undefined;
    const action = verdict === 'needs_decision' ||
      (verdict === 'code_drift' && raw.suggestedAction.type !== 'fix_code')
      ? { type: 'manual_review' as const, summary: 'Resolve the intended behavior before changing the document.' }
      : raw.suggestedAction;
    verified.push({
      id: `${ruleId}:${fingerprint.slice(7)}`,
      fingerprint,
      ruleId,
      source: 'llm',
      verdict,
      severity: raw.severity,
      confidence: raw.confidence,
      category: raw.category,
      docPath: normalizedDocPath,
      docLifecycle: doc.lifecycle,
      headingPath,
      lineRange: quoteMatch,
      docQuote: raw.docQuote.trim(),
      codeEvidence: raw.codeEvidence,
      evidencePaths: citedPaths,
      reason: raw.reason,
      suggestedAction: action,
    });
  }

  return { verified, rejected };
}
