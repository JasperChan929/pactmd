import picomatch from 'picomatch';
import { activeGuidance, historicalSection } from '../doc/guidance.js';
import type { ParsedDocument } from '../doc/types.js';
import type { WorkspaceSnapshot } from '../pipeline.js';
import type { GitFileDiff } from '../repo/git.js';
import type { GitSnapshot } from '../repo/git-snapshot.js';
import { reviewText } from './context-export.js';

type Materials = Pick<WorkspaceSnapshot, 'docs' | 'docMap' | 'fileTree' | 'references' | 'config' | 'repoRoot'>;

const POLICY = /(?:^|\/)(?:\.gitignore|\.pactmd-ignore\.json|pactmd\.config\.(?:ya?ml|json))$/i;
const MARKER = /<!--\s*pactmd-ignore\b/i;

function hidden(doc: ParsedDocument | undefined) {
  return doc?.sections.some((s) => s.inlineIgnore || s.ignoredLines.length || historicalSection(s));
}

function visibleLines(doc: ParsedDocument) {
  return new Set(doc.sections.filter((s) => !historicalSection(s) && !s.inlineIgnore)
    .flatMap((s) => reviewText(s).split('\n')).map((line) => line.trim()).filter(Boolean));
}

// Ignore removal is not permission to send the previous private text in the
// comparison that removed it. Quarantine the document if the same line is
// now present in an otherwise visible section (including INV/non-goals).
function exposesPreviousLine(before: ParsedDocument, after: ParsedDocument): boolean {
  const exposed = [...visibleLines(after)].join('\n');
  for (const section of before.sections) {
    const whole = section.inlineIgnore || historicalSection(section);
    const blocked = new Set(section.ignoredLines);
    for (const [offset, raw] of section.rawText.split('\n').entries()) {
      if (!whole && !blocked.has(section.lineRange[0] + offset)) continue;
      const text = raw.replace(/<!--\s*pactmd-ignore\b.*?-->/gi, '').trim();
      if (text && exposed.includes(text)) return true;
    }
  }
  return false;
}

function inactive(snapshot: Materials, file: string) {
  const doc = snapshot.docMap.get(file);
  return snapshot.references.has(file) || (doc && !activeGuidance(doc) && doc.guidanceRole !== 'evidence');
}

export function selectReviewMaterial(
  snapshot: Materials, files: GitFileDiff[],
  previous?: { snapshot: Materials; git: GitSnapshot },
) {
  const excluded = snapshot.fileTree.isExcluded;
  const withheld = new Set<string>();
  const docs = picomatch(snapshot.config.docPatterns, { dot: true });
  const before = previous?.snapshot;
  const previouslyExcluded = (name: string) => before && previous.git.has(name) &&
    (!before.fileTree.hasFile(name) || inactive(before, name));

  // A changed ignore file alone can expose a previously excluded, unchanged
  // tracked document to routing. Apply the intersection before indexing.
  if (before) {
    for (const doc of snapshot.docs) {
      if (activeGuidance(doc) && previouslyExcluded(doc.docPath)) withheld.add(doc.docPath);
    }
  }
  const review: GitFileDiff[] = [];
  let omitted = 0;
  for (const file of files) {
    const oldName = file.oldPath ?? file.path;
    const oldDoc = before?.docMap.get(oldName);
    const doc = snapshot.docMap.get(file.path);
    if (POLICY.test(file.path) || POLICY.test(oldName) || excluded(file.path) || excluded(oldName) ||
        inactive(snapshot, file.path) || inactive(snapshot, oldName) ||
        previouslyExcluded(oldName) || previouslyExcluded(file.path) ||
        (oldDoc && hidden(oldDoc) && (!doc || exposesPreviousLine(oldDoc, doc)))) {
      if (doc) withheld.add(file.path);
      omitted++;
      continue;
    }

    // Only intact, verifiably visible revisions may supply raw document
    // diffs. For synthetic document diffs without a prior snapshot, use the
    // visible current text instead. Code diffs remain available to judges.
    const document = doc || oldDoc || docs(file.path) || docs(oldName);
    const unknownOld = file.status !== 'A' && !oldDoc;
    if (MARKER.test(file.rawDiff) || hidden(oldDoc) || hidden(doc) ||
        (document && (unknownOld || (!doc && file.status !== 'D')))) {
      omitted++;
      if (doc) {
        const visible = visibleLines(doc);
        review.push({ ...file, rawDiff: '', removedLines: [],
          addedLines: file.addedLines.filter((line) => visible.has(line.trim())) });
      }
      continue;
    }
    review.push(file);
  }
  return { review, withheld, omitted };
}

// Full-context benchmark controls use the same policy for simulated diffs.
export function reviewableFiles(snapshot: WorkspaceSnapshot, files: GitFileDiff[]) {
  return selectReviewMaterial(snapshot, files).review;
}

export function visibleDiffs(snapshot: WorkspaceSnapshot, files: GitFileDiff[]) {
  return files.filter((file) => file.rawDiff.length > 0 || !snapshot.docMap.has(file.path));
}

export function readCodeSnippets(snapshot: WorkspaceSnapshot, paths: string[], git?: GitSnapshot) {
  const sources = paths.filter((file) =>
    !snapshot.docMap.has(file) && !snapshot.references.has(file) && snapshot.fileTree.hasFile(file));
  git?.preload(sources);
  return sources.flatMap((path) => {
    const content = snapshot.fileTree.readTextFile(path);
    return content === null ? [] : [{ path, content }];
  });
}
