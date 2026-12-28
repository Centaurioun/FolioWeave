import {
  isXmlOrRelsPath,
  scanArchiveXmlEntries,
  type ValidatedZipArchive,
  type ValidatedZipEntry,
} from '../../idml-core/src/index.ts';
import {
  IMAGE_RELATIONSHIP_TYPE,
  parseRelationships,
  resolvePartTarget,
} from './ooxml-traversal.ts';

const LEDGER_RELATIONSHIP_SOURCE_PARTS = [
  'word/document.xml',
  'word/footnotes.xml',
  'word/endnotes.xml',
] as const;

/**
 * Extracts only `.xml` and `.rels` entries from a `ValidatedZipArchive` and runs
 * the archive-wide XML security scan without decompressing or copying `word/media/*`.
 */
export async function loadDocxXmlEntries(archive: ValidatedZipArchive): Promise<{
  entries: Map<string, ValidatedZipEntry>;
  decodedXmlEntries: Map<string, string>;
}> {
  const entries = new Map<string, ValidatedZipEntry>();
  for (const name of archive.listEntries()) {
    if (!isXmlOrRelsPath(name)) continue;
    const entry = await archive.readEntry(name);
    if (entry) entries.set(name, entry);
  }
  const decodedXmlEntries = scanArchiveXmlEntries(entries);
  return { entries, decodedXmlEntries };
}

/**
 * Extracts `.xml`/`.rels` entries, validates XML security, and lazily extracts only
 * media assets explicitly targeted by image relationships in document/footnote/endnote parts.
 */
export async function loadDocxLedgerEntries(archive: ValidatedZipArchive): Promise<{
  entries: Map<string, ValidatedZipEntry>;
  decodedXmlEntries: Map<string, string>;
}> {
  const { entries, decodedXmlEntries } = await loadDocxXmlEntries(archive);

  const referencedMediaTargets = new Set<string>();
  for (const partPath of LEDGER_RELATIONSHIP_SOURCE_PARTS) {
    if (!entries.has(partPath)) continue;
    const rels = parseRelationships(entries, partPath);
    for (const rel of rels.values()) {
      if (rel.type !== IMAGE_RELATIONSHIP_TYPE || rel.external || rel.ambiguous) continue;
      const target = resolvePartTarget(partPath, rel.target);
      if (target && !entries.has(target) && archive.has(target)) {
        referencedMediaTargets.add(target);
      }
    }
  }

  for (const target of referencedMediaTargets) {
    const mediaEntry = await archive.readEntry(target);
    if (mediaEntry) entries.set(target, mediaEntry);
  }

  return { entries, decodedXmlEntries };
}
