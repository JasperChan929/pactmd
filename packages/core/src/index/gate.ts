import type { ParsedDocument } from '../doc/types.js';
import { activeGuidance } from '../doc/guidance.js';
import { assessChangeSignificance, type SignificanceReport } from '../repo/change-significance.js';
import type { GitFileDiff } from '../repo/git.js';
import type { RadarReport } from '../schema/radar.js';
import type { ReverseIndex } from '../schema/reverse-index.js';
import { sha256Hex } from '../utils/hash.js';
import {
  extractSemanticTokens,
  queryRelevantSections,
  type MatchedSectionResult,
} from './reverse-index.js';
import { computeVerificationCacheKey, getCachedVerification } from './store.js';

export type GateBlockReason =
  | 'gate_a_trivial_change'
  | 'gate_a_untracked_only'
  | 'gate_b_no_doc_match'
  | 'gate_c_cache_hit';

export interface GateDecision {
  passed: boolean;
  blockedBy?: GateBlockReason;
  significance: SignificanceReport;
  matchedSections: MatchedSectionResult[];
  compareDocs?: boolean;
  diffHash: string;
  sectionHash: string;
  cacheKey: string;
  selectedTokens: number;
  fullRepoDocTokens: number;
  tokenReductionRatio: number;
}

export interface EvaluateGateInput {
  diffs: GitFileDiff[];
  diffHash: string;
  docs: ParsedDocument[];
  index: ReverseIndex;
  radar?: RadarReport;
  judgeIds: string[];
  maxSections?: number;
  bypassCache?: boolean;
  cacheContext?: string;
}

export function evaluateTriggerGate(input: EvaluateGateInput): GateDecision {
  return checkVerificationCache(selectVerificationSections(input), input);
}

function sampleLines(lines: string[]): string[] {
  if (lines.length <= 30) return lines;
  return Array.from({ length: 30 }, (_, i) => lines[Math.round(i * (lines.length - 1) / 29)]!);
}

// A and B run before rendering judge prompts or reading source files.
export function selectVerificationSections(
  input: Omit<EvaluateGateInput, 'judgeIds' | 'cacheContext' | 'bypassCache'>,
): GateDecision {
  const fullRepoDocTokens = input.docs
    .filter(activeGuidance)
    .reduce((sum, d) => sum + d.estimatedTokens, 0);

  // Gate A: Change Significance
  const significance = assessChangeSignificance(input.diffs, input.docs, input.radar);
  if (!significance.significant) {
    return {
      passed: false,
      blockedBy: 'gate_a_trivial_change',
      significance,
      matchedSections: [],
      diffHash: input.diffHash,
      sectionHash: '',
      cacheKey: '',
      selectedTokens: 0,
      fullRepoDocTokens,
      tokenReductionRatio: fullRepoDocTokens > 0 ? 1 : 0,
    };
  }

  // Extract extra tokens from added/removed lines of significant diffs
  const diffTokens = new Set<string>();
  for (const d of input.diffs) {
    if (!significance.significantFiles.includes(d.path)) continue;
    const sampleText = [...sampleLines(d.addedLines), ...sampleLines(d.removedLines)].join(' ');
    for (const token of extractSemanticTokens(sampleText)) {
      if (Object.hasOwn(input.index.tokenToSections, token)) diffTokens.add(token);
    }
  }

  // Gate B: Reverse Index Hit
  const limit = input.maxSections ?? 5;
  const matchedSections = queryRelevantSections(
    input.index,
    significance.significantFiles,
    input.docs,
    limit,
    Array.from(diffTokens).slice(0, 20),
  );

  // Editing a document previously awarded the same score to every heading.
  // Retain the changed paragraph when an exact added line identifies it.
  const edited: MatchedSectionResult[] = [];
  const documents = new Map(input.docs.map((doc) => [doc.docPath, doc]));
  for (const diff of input.diffs) {
    const doc = documents.get(diff.path);
    if (!doc) continue;
    const added = new Set(diff.addedLines.map((line) => line.trim()).filter((line) => line.length >= 8));
    if (!added.size) continue;
    const strongest = doc.sections
      .filter((section) => input.index.sections[section.sectionKey])
      .map((section) => ({
        section,
        matches: section.proseLines.filter((line) =>
          !section.ignoredLines.includes(line.line) && added.has(line.text.trim())).length,
      }))
      .sort((a, b) => b.matches - a.matches)[0];
    if (strongest?.matches) {
      edited.push({
        doc, section: strongest.section, score: strongest.matches,
        matchReasons: [`edited-lines:${doc.docPath}`],
      });
    }
  }
  if (edited.length) {
    const anchors = edited.sort((a, b) => b.score - a.score).slice(0, Math.min(2, limit));
    const others = matchedSections.filter((hit) => !anchors.some((a) => a.section === hit.section));
    matchedSections.splice(0, matchedSections.length, ...anchors, ...others.slice(0, limit - anchors.length));
  }

  if (matchedSections.length === 0) {
    return {
      passed: false,
      blockedBy: 'gate_b_no_doc_match',
      significance,
      matchedSections: [],
      diffHash: input.diffHash,
      sectionHash: '',
      cacheKey: '',
      selectedTokens: 0,
      fullRepoDocTokens,
      tokenReductionRatio: fullRepoDocTokens > 0 ? 1 : 0,
    };
  }

  // Reserve a pair within the same budget, even when a long new document
  // would otherwise fill all slots before any existing guidance is retrieved.
  const newPaths = new Set([
    ...(input.radar?.discoveries.map((d) => d.docPath) ?? []),
    ...input.diffs.filter((f) => f.status === 'A').map((f) => f.path),
  ]);
  let compareDocs = false;
  if (limit >= 2 && newPaths.size) {
    for (const doc of input.docs) {
      if (!activeGuidance(doc) || !newPaths.has(doc.docPath) || !doc.linkedModules.length) continue;
      const peer = input.docs.find((other) =>
        other !== doc && activeGuidance(other) && !newPaths.has(other.docPath) && other.lifecycle === 'evergreen' &&
        other.authority !== 'derived' && other.linkedModules.some((m) => doc.linkedModules.includes(m)));
      if (!peer) continue;
      const pair: MatchedSectionResult[] = [];
      for (const member of [doc, peer]) {
        const selected = matchedSections.find((m) => m.doc === member &&
          m.section.proseLines.some((line) => line.text.trim() && !line.text.startsWith('#')));
        const section = selected?.section ?? member.sections.find((s) =>
          input.index.sections[s.sectionKey] && s.proseLines.some((line) =>
            line.text.trim() && !line.text.startsWith('#')));
        if (section) pair.push(selected ?? {
          doc: member, section, score: 0, matchReasons: ['radar:shared-module'],
        });
      }
      if (pair.length === 2) {
        const keys = new Set(pair.map((m) => m.section.sectionKey));
        const rest = matchedSections.filter((m) => !keys.has(m.section.sectionKey));
        matchedSections.splice(0, matchedSections.length, ...pair, ...rest.slice(0, limit - 2));
        compareDocs = true;
        break;
      }
    }
  }

  const sectionHashes = matchedSections.map((m) =>
    input.index.sections[m.section.sectionKey]?.contentHash ?? sha256Hex(m.section.rawText, 16));
  const combinedSectionHash = sha256Hex(sectionHashes.sort().join('|'), 16);

  const selectedTokens = matchedSections.reduce(
    (sum, m) => sum + m.section.estimatedTokens,
    0,
  );
  const tokenReductionRatio =
    fullRepoDocTokens > 0
      ? Math.max(0, Math.min(1, 1 - selectedTokens / fullRepoDocTokens))
      : 0;

  return {
    passed: true, compareDocs, significance, matchedSections,
    diffHash: input.diffHash, sectionHash: combinedSectionHash, cacheKey: '',
    selectedTokens, fullRepoDocTokens, tokenReductionRatio,
  };
}

// Gate C runs only after we know the ordered, concrete model requests.
export function checkVerificationCache(
  gate: GateDecision,
  input: Pick<EvaluateGateInput, 'index' | 'judgeIds' | 'cacheContext' | 'bypassCache'>,
): GateDecision {
  if (!gate.passed) return gate;
  const cacheKey = computeVerificationCacheKey(
    gate.diffHash, [gate.sectionHash],
    [...input.judgeIds, input.cacheContext ?? '', String(gate.compareDocs),
      ...gate.matchedSections.map((m) => m.section.sectionKey + ':' + m.doc.lifecycle + ':' + m.doc.authority)],
  );
  const entry = input.bypassCache ? null : getCachedVerification(input.index, cacheKey);
  if (!entry || entry.diffHash !== gate.diffHash || entry.sectionHash !== gate.sectionHash ||
      entry.candidates?.length !== input.judgeIds.length ||
      entry.candidates.some((c, i) => c.judgeId !== input.judgeIds[i])) return { ...gate, cacheKey };
  return {
    ...gate, cacheKey, passed: false, blockedBy: 'gate_c_cache_hit', selectedTokens: 0,
    tokenReductionRatio: gate.fullRepoDocTokens > 0 ? 1 : 0,
  };
}
