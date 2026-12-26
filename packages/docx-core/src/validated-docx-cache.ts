import { XMLParser } from 'fast-xml-parser';
import {
  assertXmlSafeNoEntities,
  BoundedLruByteCache,
  buildArchiveCacheKey,
  buildSecurityLimitKey,
  computeSha256Hex,
  createImmutableMap,
  deepFreeze,
  loadAndValidateZipArchive,
  type BoundedLruCacheStats,
  type ValidatedZipEntry,
  type ZipSecurityLimits,
} from '../../idml-core/src/index.ts';

export type DocxOrderedXmlNode = Record<string, any> & { ':@'?: Record<string, string> };

export interface ValidatedDocxArchiveSnapshot {
  readonly sha256: string;
  readonly limitsKey: string;
  readonly entries: ReadonlyMap<string, Readonly<ValidatedZipEntry>>;
  readonly documentAst: readonly DocxOrderedXmlNode[];
  readonly totalUncompressedBytes: number;
  readonly estimatedBytes: number;
}

const docxOrderedParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  processEntities: false,
  trimValues: false,
  parseTagValue: false,
});

export const DEFAULT_DOCX_CACHE_MAX_BYTES = 48 * 1024 * 1024; // 48 MB
export const DEFAULT_DOCX_CACHE_MAX_ENTRIES = 256;

export const sharedValidatedDocxCache = new BoundedLruByteCache<ValidatedDocxArchiveSnapshot>({
  maxBytes: DEFAULT_DOCX_CACHE_MAX_BYTES,
  maxEntries: DEFAULT_DOCX_CACHE_MAX_ENTRIES,
});

export function clearSharedValidatedDocxCache(): void {
  sharedValidatedDocxCache.clear();
}

export function getSharedValidatedDocxCacheStats(): BoundedLruCacheStats {
  return sharedValidatedDocxCache.getStats();
}

export interface ResolveDocxLimitsInput {
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  maxSingleEntryUncompressedBytes?: number;
  maxEntries?: number;
  maxCompressionRatio?: number;
}

export function resolveDocxSecurityLimits(options: ResolveDocxLimitsInput = {}): ZipSecurityLimits {
  const maxUncompressed = options.maxUncompressedBytes ?? 60 * 1024 * 1024;
  return {
    archiveLabel: 'DOCX',
    maxCompressedBytes: options.maxCompressedBytes ?? 25 * 1024 * 1024,
    maxUncompressedBytes: maxUncompressed,
    maxSingleEntryUncompressedBytes:
      options.maxSingleEntryUncompressedBytes ?? Math.min(maxUncompressed, 25 * 1024 * 1024),
    maxEntries: options.maxEntries ?? 1000,
    maxCompressionRatio: options.maxCompressionRatio ?? 120,
  };
}

/**
 * Unpacks, validates (ZIP security bounds + XML/RELS entity checks), parses
 * `word/document.xml` once, and caches the immutable validated DOCX snapshot
 * keyed by full SHA-256 digest and ZipSecurityLimits.
 */
export async function getOrLoadValidatedDocx(
  buffer: Buffer,
  limits: ZipSecurityLimits,
  options?: {
    missingDocumentError?: string;
    cache?: BoundedLruByteCache<ValidatedDocxArchiveSnapshot>;
  }
): Promise<Readonly<ValidatedDocxArchiveSnapshot>> {
  // Copy caller input up front so mutating the original Buffer cannot poison validation or cache state.
  const isolatedInput = Buffer.from(buffer);
  const cache = options?.cache ?? sharedValidatedDocxCache;
  const sha256 = computeSha256Hex(isolatedInput);
  const limitsKey = buildSecurityLimitKey(limits);
  const cacheKey = buildArchiveCacheKey(sha256, limits);

  const cached = cache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const { entries, totalUncompressedBytes } = await loadAndValidateZipArchive(isolatedInput, limits);
  if (!entries.has('word/document.xml')) {
    throw new Error(options?.missingDocumentError ?? 'Invalid DOCX: word/document.xml is missing.');
  }

  for (const [name, entry] of entries) {
    const lowerName = name.toLowerCase();
    if (lowerName.endsWith('.xml') || lowerName.endsWith('.rels')) {
      assertXmlSafeNoEntities(entry.buffer.toString('utf8'), name);
    }
  }

  const docXml = entries.get('word/document.xml')!.buffer.toString('utf8');
  const documentAst = deepFreeze(docxOrderedParser.parse(docXml) as DocxOrderedXmlNode[]);

  // Store isolated entry copies internally and return fresh Buffer copies on every read so
  // mutating any returned entry.buffer or casting entries to Map cannot poison the cache.
  const isolatedEntries: Array<[string, Readonly<ValidatedZipEntry>]> = [];
  for (const [name, entry] of entries.entries()) {
    isolatedEntries.push([
      name,
      Object.freeze({
        path: entry.path,
        compressedBytes: entry.compressedBytes,
        uncompressedBytes: entry.uncompressedBytes,
        compressionRatio: entry.compressionRatio,
        buffer: Buffer.from(entry.buffer),
      }),
    ]);
  }
  const immutableEntries = createImmutableMap(isolatedEntries, (entry) =>
    Object.freeze({
      path: entry.path,
      compressedBytes: entry.compressedBytes,
      uncompressedBytes: entry.uncompressedBytes,
      compressionRatio: entry.compressionRatio,
      buffer: Buffer.from(entry.buffer),
    })
  );

  // Estimate memory footprint: uncompressed entries + parsed AST overhead
  const estimatedBytes = totalUncompressedBytes * 2 + docXml.length * 4 + 4096;

  const snapshot: Readonly<ValidatedDocxArchiveSnapshot> = Object.freeze({
    sha256,
    limitsKey,
    entries: immutableEntries,
    documentAst,
    totalUncompressedBytes,
    estimatedBytes,
  });

  cache.set(cacheKey, snapshot, estimatedBytes);
  return snapshot;
}
