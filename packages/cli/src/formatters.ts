import type {
  BenchResult,
  EngineBenchResult,
  ChallengeResult,
  Finding,
  RadarReport,
  ScanResult,
  VerifyResult,
} from '@pactmd/core';

export type OutputFormat = 'text' | 'json' | 'md';

export function parseOutputFormat(raw?: string): OutputFormat {
  if (raw === 'json' || raw === 'md' || raw === 'text') {
    return raw;
  }
  return 'text';
}

export function formatFindingsText(findings: Finding[]): string[] {
  if (findings.length === 0) {
    return ['  No findings detected.'];
  }
  const lines: string[] = [];
  for (const f of findings) {
    const loc = `${f.docPath}:${f.lineRange[0]}`;
    lines.push(
      `  [${f.severity}] ${f.ruleId} (${f.category}) @ ${loc} (conf=${f.confidence.toFixed(2)})`,
    );
    if (f.verdict) lines.push(`    Verdict:  ${f.verdict}`);
    lines.push(`    Quote:    ${f.docQuote}`);
    if (f.codeEvidence) {
      lines.push(`    Evidence: ${f.codeEvidence}`);
    }
    lines.push(`    Reason:   ${f.reason}`);
    lines.push(`    Action:   [${f.suggestedAction.type}] ${f.suggestedAction.summary}`);
    if (f.suggestedAction.replacementText) {
      lines.push(`    Replace:  ${f.suggestedAction.replacementText}`);
    }
    lines.push(`    FP:       ${f.fingerprint}`);
  }
  return lines;
}

export function formatFindingsMd(findings: Finding[]): string[] {
  if (findings.length === 0) {
    return ['_No findings detected._'];
  }
  const lines: string[] = [
    '| Severity | Rule | Category | Location | Reason | Suggested Action |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ];
  for (const f of findings) {
    const esc = (s: string) => s.replaceAll('|', '\\|').replaceAll('\n', ' ');
    lines.push(
      `| **${f.severity}** | \`${f.ruleId}\` | \`${f.category}\`${f.verdict ? ` (${f.verdict})` : ''} | \`${f.docPath}:${f.lineRange[0]}\` | ${esc(f.reason)} | \`${f.suggestedAction.type}\`: ${esc(f.suggestedAction.summary)} |`,
    );
  }
  return lines;
}

function formatRadarText(radar: RadarReport): string[] {
  if (radar.baselineInitialized) {
    return ['Radar: Cold start — no previous baseline available.'];
  }
  if (radar.discoveries.length === 0) {
    return [];
  }
  const lines = [`Radar: ${radar.discoveries.length} new document(s) discovered:`];
  for (const d of radar.discoveries) {
    const mods = d.linkedModules.length > 0 ? ` [modules: ${d.linkedModules.join(', ')}]` : '';
    lines.push(`  + ${d.docPath} (${d.inferredLifecycle})${mods}`);
    if (d.routingHint) {
      lines.push(`    Hint: ${d.routingHint}`);
    }
  }
  return lines;
}

function formatAdjustments({ adjustments }: ScanResult, format: OutputFormat): string[] {
  if (!adjustments) return [];
  const { edits, skipped, mode } = adjustments;
  const label = mode === 'preview' ? 'Preview' : 'Applied';
  const lines = [`${label} · ${edits.length} rename fix(es), ${skipped.length} skipped`];
  for (const edit of edits) {
    lines.push(`@@ ${edit.docPath}:${edit.line}:${edit.column} @@`, `- ${edit.before}`, `+ ${edit.after}`);
  }
  for (const skip of skipped) lines.push(`Skipped ${skip.docPath} — ${skip.reason}`);
  return format === 'md' ? ['## Adjustments', '', ...lines.map((line) => '    ' + line), ''] : lines;
}

function formatScope(result: ScanResult): string[] {
  const lines: string[] = [];
  for (const gap of result.coverageGaps ?? []) {
    lines.push(`Partial scan · ${gap.ruleId} skipped. Checked ${gap.checkedFiles} source file(s), ${gap.skippedFiles} unreadable or over limits.`);
  }
  if (result.referenceDocs) lines.push(
    `Reference material excluded: ${result.referenceDocs} doc(s), including ${result.referenceCopies ?? 0} identical copies`,
  );
  for (const group of result.versionGroups ?? []) {
    if (!group.current || !group.evidence) {
      lines.push(`Version authority unresolved: ${group.members.join(', ')}`);
      continue;
    }
    const { docPath, line } = group.evidence;
    lines.push(`Current: ${group.current} (from ${docPath}:${line})`);
    if (group.excluded.length) lines.push(`Other editions outside daily context: ${group.excluded.join(', ')}`);
    for (const pair of group.priorityReview) {
      lines.push(`Review ${pair.phase} priority: ${pair.alternative.docPath}:${pair.alternative.line} → ${pair.current.docPath}:${pair.current.line}`);
    }
  }
  return lines;
}

export function formatScanResult(result: ScanResult, format: OutputFormat): string {
  if (format === 'json') {
    return JSON.stringify(result, null, 2);
  }

  if (format === 'md') {
    const lines: string[] = [
      '# pactmd scan report',
      '',
      `- Scanned documents: **${result.scannedDocs}**`,
      `- Findings: **${result.findings.length}** (ignored: ${result.ignoredCount})`,
      `- Duration: ${result.durationMs}ms`,
      ...formatScope(result).map((line) => '- ' + line),
      '',
      ...formatAdjustments(result, format),
      '## Findings',
      '',
      ...(result.coverageGaps?.length && !result.findings.length
        ? ['No findings in completed checks.'] : formatFindingsMd(result.findings)),
    ];
    if (result.radar.discoveries.length > 0) {
      lines.push('', '## New-Doc Radar', '');
      for (const d of result.radar.discoveries) {
        lines.push(`- \`${d.docPath}\` (${d.inferredLifecycle})${d.routingHint ? ` — ${d.routingHint}` : ''}`);
      }
    }
    return lines.join('\n');
  }

  const lines: string[] = [
    `pactmd scan — ${result.scannedDocs} doc(s), ${result.findings.length} finding(s), ${result.ignoredCount} ignored (${result.durationMs}ms)`,
    ...formatRadarText(result.radar),
    ...formatScope(result),
    ...formatAdjustments(result, format),
    ...(result.coverageGaps?.length && !result.findings.length
      ? ['  No findings in completed checks.'] : formatFindingsText(result.findings)),
  ];
  return lines.join('\n');
}

function omittedLines(result: VerifyResult): string[] {
  return (result.truncations ?? []).map((item) => {
    const ranges = item.omittedLines.map(([start, end]) => start === end ? start : `${start}-${end}`).join(', ');
    return `- ${item.path} · ${item.kind} lines omitted in whole or in part · ${ranges}`;
  });
}

function rejectionSummary(result: VerifyResult | ChallengeResult): string[] {
  if (!result.rejections.length) return [];
  const reasons = new Set(result.rejections.map((r) => r.reason));
  return [`Rejected ${result.rejections.length} candidate(s): ${[...reasons].join(', ')}. See JSON for details.`];
}

export function formatVerifyResult(result: VerifyResult, format: OutputFormat): string {
  if (format === 'json') {
    // Do not serialize a copy of the entire parsed document for every hit.
    const { matchedSections, ...gate } = result.gate;
    return JSON.stringify({
      ...result,
      gate: {
        ...gate,
        matchedSections: matchedSections.map(({ section, score, matchReasons }) => ({
          docPath: section.docPath,
          headingPath: section.headingPath,
          lineRange: section.lineRange,
          score,
          matchReasons,
        })),
      },
    }, null, 2);
  }

  if (format === 'md') {
    if (result.mode === 'context' && result.contextBundle) {
      return result.contextBundle.reviewPrompt;
    }
    const lines: string[] = [
      '# pactmd verify report',
      '',
      `- Mode: \`${result.mode}\``,
      `- Trigger Gate: ${result.gate.passed ? 'PASSED' : `BLOCKED (${result.gate.blockedBy})`}`,
      `- Document token reduction: ${Math.round(result.gate.tokenReductionRatio * 100)}% (${result.gate.selectedTokens} / ${result.gate.fullRepoDocTokens} tokens)`,
    ];
    if (result.note) {
      lines.push(`- Note: ${result.note}`);
    }
    lines.push(...omittedLines(result), ...rejectionSummary(result), '', '## Findings', '', ...formatFindingsMd(result.findings));
    return lines.join('\n');
  }

  if (result.mode === 'context' && result.contextBundle) {
    return result.contextBundle.reviewPrompt;
  }

  const lines: string[] = [
    `pactmd verify (${result.mode}) — gate=${result.gate.passed ? 'PASS' : result.gate.blockedBy}, findings=${result.findings.length}`,
    `  Tokens: ${result.gate.selectedTokens} selected vs ${result.gate.fullRepoDocTokens} full repo (${Math.round(result.gate.tokenReductionRatio * 100)}% reduction)`,
  ];
  if (result.note) {
    lines.push(`  Note: ${result.note}`);
  }
  lines.push(...omittedLines(result), ...rejectionSummary(result), ...formatFindingsText(result.findings));
  return lines.join('\n');
}

export function formatChallengeResult(
  result: ChallengeResult,
  format: OutputFormat,
): string {
  if (format === 'json') {
    return JSON.stringify(result, null, 2);
  }

  if (format === 'md') {
    if (result.mode === 'context' && result.contextBundle) {
      return result.contextBundle.reviewPrompt;
    }
    const lines: string[] = [
      '# pactmd challenge report',
      '',
      `- Mode: \`${result.mode}\``,
      `- Target docs: ${result.targetDocs.length}`,
    ];
    if (result.note) {
      lines.push(`- Note: ${result.note}`);
    }
    lines.push(...rejectionSummary(result), '', '## Findings', '', ...formatFindingsMd(result.findings));
    return lines.join('\n');
  }

  if (result.mode === 'context' && result.contextBundle) {
    return result.contextBundle.reviewPrompt;
  }

  const lines: string[] = [
    `pactmd challenge (${result.mode}) — ${result.targetDocs.length} doc(s), ${result.findings.length} finding(s)`,
  ];
  if (result.note) {
    lines.push(`  Note: ${result.note}`);
  }
  lines.push(...rejectionSummary(result), ...formatFindingsText(result.findings));
  return lines.join('\n');
}

export function formatBenchResult(result: BenchResult | EngineBenchResult, format: OutputFormat): string {
  if (format === 'json') {
    return JSON.stringify(result, null, 2);
  }

  const routing = `Routing: ${result.routing.filter((c) => c.passed).length}/${result.routing.length} passed`;
  const engineLines = [routing, ...result.routing.filter((c) => !c.passed).map((c) => `FAIL ${c.id}, expected ${c.expected}`)];
  if (result.semanticMode === 'none') {
    const metrics = result.deterministic;
    return [
      `${format === 'md' ? '# ' : ''}pactmd engine benchmark [${result.passed ? 'PASS' : 'FAIL'}]`,
      'Local only. No model calls or replay.',
      `Deterministic: TP=${metrics.truePositives} FN=${metrics.falseNegatives} FP=${metrics.falsePositives} TN=${metrics.trueNegatives}`,
      ...engineLines,
      `Document selection reduction: ${(result.tokenComparison.tokenReductionRatio * 100).toFixed(1)}%`,
      ...result.cases.filter((c) => !c.passed).map((c) => `FAIL ${c.id}: ${c.detail}`),
    ].join('\n');
  }
  const { verifyUsage, challengeUsage, verifyRuns } = result.tokenComparison;
  const { fullReviewInputEstimate, contextInputEstimate } = result.tokenComparison;
  const controlSummary = `Estimated verify input across ${verifyRuns} diffs: full review ${fullReviewInputEstimate}, --context ${contextInputEstimate}`;
  const usage = (value: typeof verifyUsage) => value
    ? `${value.totalTokens} (${value.promptTokens} input + ${value.completionTokens} output)`
    : 'unavailable';
  const usageSummary = `Judge tokens (${result.semanticMode === 'offline-replay' ? 'estimated' : 'provider-reported'}): ${verifyRuns} verify runs ${usage(verifyUsage)}, challenge ${usage(challengeUsage)}`;
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  const info = [
    `Engine: ${result.enginePassed ? 'PASS' : 'FAIL'} · ${engineLines.join(' ')}`,
    result.semanticMode === 'offline-replay'
      ? 'Offline replay tests the pipeline. Live model quality was not measured.'
      : `Provider: ${result.providerName}`,
    `Assisted: ${result.assisted.calls} calls, ${result.assisted.rejected} rejected candidates, ${result.assisted.durationMs} ms, tokens ${usage(result.assisted.usage)}`,
  ];
  const baseline = result.modelControl;
  if (baseline) {
    const m = baseline.metrics;
    info.push(`Full context (raw): Recall=${pct(m.recall)} Precision=${pct(m.precision)} FPR=${pct(m.fpr)} · ${baseline.calls} calls, ${baseline.durationMs} ms, tokens ${usage(baseline.usage)}`);
  }

  if (format === 'md') {
    const lines: string[] = [
      '# pactmd benchmark report',
      '',
      `- Status: **${result.passed ? 'PASS' : 'FAIL'}**`,
      `- Semantic Mode: \`${result.semanticMode}\``,
      ...info.map((line) => '- ' + line),
      `- Duration: ${result.durationMs}ms`,
      '',
      '## Metrics Summary',
      '',
      '| Layer | TP | FN | FP | TN | Precision | Recall | FPR |',
      '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
      `| Deterministic (0-Token) | ${result.deterministic.truePositives} | ${result.deterministic.falseNegatives} | ${result.deterministic.falsePositives} | ${result.deterministic.trueNegatives} | ${pct(result.deterministic.precision)} | ${pct(result.deterministic.recall)} | ${pct(result.deterministic.fpr)} |`,
      `| Semantic (${result.semanticMode}) | ${result.semantic.truePositives} | ${result.semantic.falseNegatives} | ${result.semantic.falsePositives} | ${result.semantic.trueNegatives} | ${pct(result.semantic.precision)} | ${pct(result.semantic.recall)} | ${pct(result.semantic.fpr)} |`,
      '',
      '## Token Comparison',
      '',
      usageSummary,
      '',
      controlSummary,
      '',
      `- Full repo doc tokens: **${result.tokenComparison.fullRepoDocTokens}**`,
      `- Avg selected document tokens: **${result.tokenComparison.avgSelectedDocTokens}**`,
      `- Document selection reduction: **${pct(result.tokenComparison.tokenReductionRatio)}**`,
      '',
      '## Case Breakdown',
      '',
      '| Case | Kind | Layer | Status | Detail |',
      '| :--- | :--- | :--- | :--- | :--- |',
      ...result.cases.map(
        (c) =>
          `| \`${c.id}\` | ${c.kind} | ${c.layer} | ${c.passed ? 'PASS' : 'FAIL'} | ${c.detail.replaceAll('|', '\\|')} |`,
      ),
    ];
    return lines.join('\n');
  }

  const lines: string[] = [
    `pactmd bench [${result.passed ? 'PASS' : 'FAIL'}] (semantic=${result.semanticMode}, ${result.durationMs}ms)`,
    `  Deterministic: Recall=${pct(result.deterministic.recall)} Precision=${pct(result.deterministic.precision)} FPR=${pct(result.deterministic.fpr)} (TP=${result.deterministic.truePositives} FN=${result.deterministic.falseNegatives} FP=${result.deterministic.falsePositives} TN=${result.deterministic.trueNegatives})`,
    `  Semantic:      Recall=${pct(result.semantic.recall)} Precision=${pct(result.semantic.precision)} FPR=${pct(result.semantic.fpr)} (TP=${result.semantic.truePositives} FN=${result.semantic.falseNegatives} FP=${result.semantic.falsePositives} TN=${result.semantic.trueNegatives})`,
    ...info.map((line) => '  ' + line),
    `  ${usageSummary}`,
    `  ${controlSummary}`,
    `  Doc tokens:    avg selected=${result.tokenComparison.avgSelectedDocTokens} vs full repo=${result.tokenComparison.fullRepoDocTokens} (reduction=${pct(result.tokenComparison.tokenReductionRatio)})`,
    '  Cases:',
    ...result.cases.map(
      (c) => `    [${c.passed ? 'PASS' : 'FAIL'}] ${c.id} (${c.layer}/${c.kind}): ${c.detail}`,
    ),
  ];
  return lines.join('\n');
}
