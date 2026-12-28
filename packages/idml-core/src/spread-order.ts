import type { ZipManifestEntry } from '../../contracts/src/index.ts';

export interface CanonicalSpreadEntry {
  readonly path: string;
  readonly spreadType: 'document-spread' | 'master-spread';
}

export interface CanonicalSpreadResolution {
  readonly spreadEntries: readonly CanonicalSpreadEntry[];
  readonly undeclaredSpreadEntries: readonly ZipManifestEntry[];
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

  for (const ref of declaredSpreadRefs) {
    if (seenDeclaredPaths.has(ref)) continue;
    seenDeclaredPaths.add(ref);
    spreadEntries.push({ path: ref, spreadType: 'document-spread' });
  }

  for (const ref of declaredMasterRefs) {
    if (seenDeclaredPaths.has(ref)) continue;
    seenDeclaredPaths.add(ref);
    spreadEntries.push({ path: ref, spreadType: 'master-spread' });
  }

  const undeclaredSpreadEntries = zipManifest.filter(
    (entry) =>
      (entry.category === 'spread' || entry.category === 'master-spread') &&
      !seenDeclaredPaths.has(entry.path),
  );

  return { spreadEntries, undeclaredSpreadEntries };
}
