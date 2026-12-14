import type { RadarDiscovery, RadarReport } from '../schema/radar.js';
import type { ReverseIndex } from '../schema/reverse-index.js';
import { isAgentEntryDoc } from './filters.js';
import type { ParsedDocument } from './types.js';

function isReferencedInEntryDoc(docPath: string, entryDocs: ParsedDocument[]): boolean {
  for (const entry of entryDocs) {
    if (entry.docPath === docPath) return true;
    if (entry.rawContent.includes(docPath)) return true;
    // Also check relative link with ./ prefix
    if (entry.rawContent.includes(`./${docPath}`)) return true;
  }
  return false;
}

export function runNewDocRadar(
  docs: ParsedDocument[],
  previousIndex: Pick<ReverseIndex, 'managedDocs'> | null,
): RadarReport {
  // Cold start: silently establish baseline without flooding the user
  if (!previousIndex) {
    return {
      baselineInitialized: true,
      discoveries: [],
    };
  }

  const knownDocs = new Set(previousIndex.managedDocs);
  const entryDocs = docs.filter((d) => isAgentEntryDoc(d.docPath));

  const discoveries: RadarDiscovery[] = [];

  for (const doc of docs) {
    if (knownDocs.has(doc.docPath)) continue;

    let routingHint: string | undefined;
    if (
      doc.lifecycle === 'evergreen' &&
      entryDocs.length > 0 &&
      !isReferencedInEntryDoc(doc.docPath, entryDocs)
    ) {
      const targetEntry = entryDocs[0]!.docPath;
      routingHint = `New evergreen doc '${doc.docPath}' is not routed in ${targetEntry}; consider adding a routing pointer.`;
    }

    discoveries.push({
      docPath: doc.docPath,
      inferredLifecycle: doc.lifecycle,
      linkedModules: doc.linkedModules,
      routingHint,
    });
  }

  discoveries.sort((a, b) => a.docPath.localeCompare(b.docPath));

  return {
    baselineInitialized: false,
    discoveries,
  };
}
