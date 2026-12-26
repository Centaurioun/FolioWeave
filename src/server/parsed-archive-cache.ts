import {
  BoundedLruByteCache,
  buildArchiveCacheKey,
  computeSha256Hex,
  deepFreeze,
  getOrInspectIdmlSnapshot,
  sharedIdmlSnapshotCache,
  type BoundedLruCacheStats,
  type CachedIdmlSnapshot,
  type IdmlParseOptions,
} from '../../packages/idml-core/src/index.ts';
import {
  getOrLoadValidatedDocx,
  resolveDocxSecurityLimits,
  sharedValidatedDocxCache,
  type ValidatedDocxArchiveSnapshot,
} from '../../packages/docx-core/src/index.ts';
import {
  buildDocxContentLedgerFromEntries,
  type ContentLedgerOptions,
  type DocxContentLedger,
} from '../../packages/docx-core/src/content-ledger.ts';

export interface ParsedArchiveCacheOptions {
  /** Max total cached bytes for IDML snapshots (default 64 MiB). */
  idmlMaxBytes?: number;
  /** Max cached IDML snapshot entries (default 64). */
  idmlMaxEntries?: number;
  /** Max total cached bytes for validated DOCX archives (default 48 MiB). */
  docxArchiveMaxBytes?: number;
  /** Max cached DOCX archive entries (default 64). */
  docxArchiveMaxEntries?: number;
  /** Max total cached bytes for DOCX content ledgers (default 32 MiB). */
  docxLedgerMaxBytes?: number;
  /** Max cached DOCX content ledger entries (default 64). */
  docxLedgerMaxEntries?: number;
  /** When true, shares the underlying package-level IDML/DOCX caches. */
  useSharedPackageCaches?: boolean;
}

export interface ParsedArchiveCacheStats {
  idml: BoundedLruCacheStats;
  docxArchive: BoundedLruCacheStats;
  docxLedger: BoundedLruCacheStats;
  totalCachedBytes: number;
}

/**
 * Bounded LRU content-addressed cache for server-side IDML and DOCX pipelines.
 * Every cache entry is strictly immutable and keyed by full SHA-256 digest plus
 * security limit configuration (and identity qualifiers for DOCX ledgers).
 */
export class ParsedArchiveCache {
  private readonly idmlCache: BoundedLruByteCache<CachedIdmlSnapshot>;
  private readonly docxArchiveCache: BoundedLruByteCache<ValidatedDocxArchiveSnapshot>;
  private readonly docxLedgerCache: BoundedLruByteCache<Readonly<DocxContentLedger>>;

  constructor(options: ParsedArchiveCacheOptions = {}) {
    if (options.useSharedPackageCaches) {
      this.idmlCache = sharedIdmlSnapshotCache;
      this.docxArchiveCache = sharedValidatedDocxCache;
    } else {
      this.idmlCache = new BoundedLruByteCache<CachedIdmlSnapshot>({
        maxBytes: options.idmlMaxBytes ?? 64 * 1024 * 1024,
        maxEntries: options.idmlMaxEntries ?? 64,
      });
      this.docxArchiveCache = new BoundedLruByteCache<ValidatedDocxArchiveSnapshot>({
        maxBytes: options.docxArchiveMaxBytes ?? 48 * 1024 * 1024,
        maxEntries: options.docxArchiveMaxEntries ?? 256,
      });
    }
    this.docxLedgerCache = new BoundedLruByteCache<Readonly<DocxContentLedger>>({
      maxBytes: options.docxLedgerMaxBytes ?? 32 * 1024 * 1024,
      maxEntries: options.docxLedgerMaxEntries ?? 256,
    });
  }

  /**
   * Returns an immutable validated IDML inspection snapshot (with indexed story,
   * style, spread, frame, and raw ZIP metadata maps) keyed by SHA-256 + security limits.
   */
  async getOrInspectIdml(
    buffer: Buffer,
    options: IdmlParseOptions
  ): Promise<Readonly<CachedIdmlSnapshot>> {
    return getOrInspectIdmlSnapshot(buffer, options, this.idmlCache);
  }

  /**
   * Returns an immutable validated DOCX archive snapshot (validated ZIP entries +
   * parsed word/document.xml AST) keyed by SHA-256 + security limits.
   */
  async getOrLoadDocxArchive(
    buffer: Buffer,
    options: ContentLedgerOptions = {}
  ): Promise<Readonly<ValidatedDocxArchiveSnapshot>> {
    const limits = resolveDocxSecurityLimits(options);
    return getOrLoadValidatedDocx(buffer, limits, { cache: this.docxArchiveCache });
  }

  /**
   * Returns an immutable validated DOCX content ledger keyed by SHA-256 + security
   * limits + identity options (`articleId`, `sourceFileId`, `fileName`).
   */
  async getOrBuildDocxLedger(
    buffer: Buffer,
    options: ContentLedgerOptions = {}
  ): Promise<Readonly<DocxContentLedger>> {
    const isolatedInput = Buffer.from(buffer);
    const limits = resolveDocxSecurityLimits(options);
    const sha256 = computeSha256Hex(isolatedInput);
    const qualifier = JSON.stringify([
      options.articleId ?? null,
      options.sourceFileId ?? null,
      options.fileName ?? null,
    ]);
    const cacheKey = buildArchiveCacheKey(sha256, limits, qualifier);

    const cached = this.docxLedgerCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const validatedDocx = await this.getOrLoadDocxArchive(isolatedInput, options);
    const ledger = buildDocxContentLedgerFromEntries(
      {
        entries: validatedDocx.entries,
        sourceBytesSha256: validatedDocx.sha256,
        byteLength: isolatedInput.length,
        parsedDocumentXml: validatedDocx.documentAst,
      },
      options
    );
    const frozen = deepFreeze(ledger);
    const estimatedBytes = Buffer.byteLength(JSON.stringify(ledger), 'utf8') + 2048;
    this.docxLedgerCache.set(cacheKey, frozen, estimatedBytes);
    return frozen;
  }

  clear(): void {
    this.idmlCache.clear();
    this.docxArchiveCache.clear();
    this.docxLedgerCache.clear();
  }

  getStats(): ParsedArchiveCacheStats {
    const idml = this.idmlCache.getStats();
    const docxArchive = this.docxArchiveCache.getStats();
    const docxLedger = this.docxLedgerCache.getStats();
    return {
      idml,
      docxArchive,
      docxLedger,
      totalCachedBytes: idml.totalBytes + docxArchive.totalBytes + docxLedger.totalBytes,
    };
  }
}

/**
 * Default server-wide bounded content-addressed cache sharing package-level
 * IDML and DOCX snapshot caches across composition, QC, and inspection routes.
 */
export const serverParsedArchiveCache = new ParsedArchiveCache({
  useSharedPackageCaches: true,
});
