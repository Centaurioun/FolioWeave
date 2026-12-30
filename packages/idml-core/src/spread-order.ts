import type { ZipManifestEntry } from '../../contracts/src/index.ts';

export interface CanonicalSpreadEntry {
  readonly path: string;
  readonly spreadType: 'document-spread' | 'master-spread';
}

export interface CanonicalSpreadResolution {
  readonly spreadEntries: readonly CanonicalSpreadEntry[];
  readonly undeclaredSpreadEntries: readonly ZipManifestEntry[];
}

function appendUniqueSpreadEntries(
  refs: readonly string[],
  spreadType: CanonicalSpreadEntry['spreadType'],
  seenDeclaredPaths: Set<string>,
  spreadEntries: CanonicalSpreadEntry[],
): void {
  for (const ref of refs) {
    if (seenDeclaredPaths.has(ref)) continue;
    seenDeclaredPaths.add(ref);
    spreadEntries.push({ path: ref, spreadType });
  }
}

function isUndeclaredSpreadManifestEntry(
  entry: ZipManifestEntry,
  seenDeclaredPaths: ReadonlySet<string>,
): boolean {
  const isSpreadCategory =
    entry.category === 'spread' || entry.category === 'master-spread';
  return isSpreadCategory && !seenDeclaredPaths.has(entry.path);
}

/**
 * Resolves IDML spreads strictly in `designmap.xml` declaration order:
 * `declaredSpreadRefs` (document spreads) followed by `declaredMasterRefs`
 * (master spreads), deduplicated by first-seen path. Any `spread` or
 * `master-spread` entry in `zipManifest` absent from those declarations is
 * returned separately as an undeclared entry for warning diagnostics.
 */
export function resolveCanonicalSpreadEntries(
  declaredSpreadRefs: readonly string[],
  declaredMasterRefs: readonly string[],
  zipManifest: readonly ZipManifestEntry[],
): CanonicalSpreadResolution {
  const spreadEntries: CanonicalSpreadEntry[] = [];
  const seenDeclaredPaths = new Set<string>();

  appendUniqueSpreadEntries(declaredSpreadRefs, 'document-spread', seenDeclaredPaths, spreadEntries);
  appendUniqueSpreadEntries(declaredMasterRefs, 'master-spread', seenDeclaredPaths, spreadEntries);

  const undeclaredSpreadEntries = zipManifest.filter((entry) =>
    isUndeclaredSpreadManifestEntry(entry, seenDeclaredPaths),
  );

  return { spreadEntries, undeclaredSpreadEntries };
}
