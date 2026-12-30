import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  IdmlInspectionReport,
  IdmlSpreadRecord,
  IdmlStoryRecord,
  IdmlTextFrameRecord,
} from '../../../contracts/src/index.ts';
import type { ValidatedZipArchive, ValidatedZipEntry, ZipSecurityLimits } from '../zip-reader.ts';

export interface IdmlParseOptions {
  fileId: string;
  fileName: string;
  isSampleData?: boolean;
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  maxSingleEntryUncompressedBytes?: number;
  maxEntries?: number;
  maxCompressionRatio?: number;
}

export interface ValidatedArchiveSession {
  readonly sha256: string;
  readonly totalUncompressedBytes: number;
  readonly entries: ReadonlyMap<string, ValidatedZipEntry>;
  readonly report: IdmlInspectionReport;
  readonly storiesById: ReadonlyMap<string, readonly IdmlStoryRecord[]>;
  readonly storyIdByPath: ReadonlyMap<string, string>;
  readonly paragraphStyleIds: ReadonlySet<string>;
  readonly characterStyleIds: ReadonlySet<string>;
  readonly objectStyleIds: ReadonlySet<string>;
  readonly tableStyleIds: ReadonlySet<string>;
  readonly spreadsById: ReadonlyMap<string, IdmlSpreadRecord>;
  readonly textFramesById: ReadonlyMap<string, IdmlTextFrameRecord>;
  readonly pagesById: ReadonlyMap<
    string,
    { readonly page: IdmlSpreadRecord['pages'][number]; readonly spreadId: string }
  >;
  readonly spreadPageTransforms: ReadonlyMap<string, string>;
  readonly duplicateSpreadPageIds: ReadonlySet<string>;
}

const DEFAULT_MAX_COMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MB
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 80 * 1024 * 1024; // 80 MB
const DEFAULT_MAX_SINGLE_ENTRY_BYTES = 25 * 1024 * 1024; // 25 MB per single entry
const DEFAULT_MAX_ENTRIES = 1500;
const DEFAULT_MAX_COMPRESSION_RATIO = 120;
export const MAX_SCOPED_ARCHIVE_SESSIONS = 2;

export interface IdmlArchiveSessionScope {
  readonly sessions: Map<string, ValidatedArchiveSession>;
  readonly archives: Set<ValidatedZipArchive>;
}

const idmlArchiveSessionScopeStorage = new AsyncLocalStorage<IdmlArchiveSessionScope>();

export function resolveIdmlZipLimits(options: IdmlParseOptions): ZipSecurityLimits {
  const maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  return {
    archiveLabel: 'IDML',
    maxCompressedBytes: options.maxCompressedBytes ?? DEFAULT_MAX_COMPRESSED_BYTES,
    maxUncompressedBytes,
    maxSingleEntryUncompressedBytes:
      options.maxSingleEntryUncompressedBytes ??
      Math.min(maxUncompressedBytes, DEFAULT_MAX_SINGLE_ENTRY_BYTES),
    maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    maxCompressionRatio: options.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO,
  };
}

export function buildArchiveSessionCacheKey(sha256: string, limits: ZipSecurityLimits): string {
  return [
    sha256,
    limits.archiveLabel,
    limits.maxCompressedBytes,
    limits.maxUncompressedBytes,
    limits.maxSingleEntryUncompressedBytes,
    limits.maxEntries,
    limits.maxCompressionRatio,
  ].join('|');
}

export function projectCachedSessionForOptions(
  cached: ValidatedArchiveSession,
  options: IdmlParseOptions
): ValidatedArchiveSession {
  const isSampleData = Boolean(options.isSampleData);
  const report = structuredClone({
    ...cached.report,
    fileId: options.fileId,
    fileName: options.fileName,
    isSampleData,
  });
  const entries = new Map<string, ValidatedZipEntry>();
  for (const [entryPath, entry] of cached.entries) {
    entries.set(entryPath, {
      ...entry,
      buffer: Buffer.from(entry.buffer),
    });
  }
  return Object.freeze({
    ...cached,
    entries,
    report,
    storiesById: new Map(
      [...cached.storiesById].map(([storyId, stories]) => [storyId, structuredClone(stories)])
    ),
    storyIdByPath: new Map(cached.storyIdByPath),
    paragraphStyleIds: new Set(cached.paragraphStyleIds),
    characterStyleIds: new Set(cached.characterStyleIds),
    objectStyleIds: new Set(cached.objectStyleIds),
    tableStyleIds: new Set(cached.tableStyleIds),
    spreadsById: new Map(
      [...cached.spreadsById].map(([spreadId, spread]) => [spreadId, structuredClone(spread)])
    ),
    textFramesById: new Map(
      [...cached.textFramesById].map(([frameId, frame]) => [frameId, structuredClone(frame)])
    ),
    pagesById: new Map(
      [...cached.pagesById].map(([pageId, page]) => [pageId, structuredClone(page)])
    ),
    spreadPageTransforms: new Map(cached.spreadPageTransforms),
    duplicateSpreadPageIds: new Set(cached.duplicateSpreadPageIds),
  });
}

export function getActiveIdmlArchiveSessionScope(): IdmlArchiveSessionScope | undefined {
  return idmlArchiveSessionScopeStorage.getStore();
}

export function getActiveArchiveSessionScopeCache(): Map<string, ValidatedArchiveSession> | undefined {
  return idmlArchiveSessionScopeStorage.getStore()?.sessions;
}

/**
 * Runs an async operation inside an isolated, request-scoped IDML archive session cache.
 * Validated sessions are keyed by exact buffer SHA-256 and normalized ZipSecurityLimits,
 * capped at two distinct archives, and all tracked ValidatedZipArchive handles are closed
 * deterministically when the scope settles (resolve or reject).
 */
export async function withIdmlArchiveSessionScope<T>(fn: () => Promise<T>): Promise<T> {
  const scope: IdmlArchiveSessionScope = {
    sessions: new Map<string, ValidatedArchiveSession>(),
    archives: new Set<ValidatedZipArchive>(),
  };
  return idmlArchiveSessionScopeStorage.run(scope, async () => {
    try {
      return await fn();
    } finally {
      for (const archive of scope.archives) {
        archive.close();
      }
      scope.archives.clear();
      scope.sessions.clear();
    }
  });
}

export function buildValidatedArchiveSession(params: {
  sha256: string;
  totalUncompressedBytes: number;
  entries: Map<string, ValidatedZipEntry>;
  validatedReport: IdmlInspectionReport;
  spreadPageTransforms: Map<string, string>;
  duplicateSpreadPageIds: Set<string>;
}): ValidatedArchiveSession {
  const {
    sha256,
    totalUncompressedBytes,
    entries,
    validatedReport,
    spreadPageTransforms,
    duplicateSpreadPageIds,
  } = params;

  const storiesById = new Map<string, IdmlStoryRecord[]>();
  const storyIdByPath = new Map<string, string>();
  for (const story of validatedReport.stories) {
    const bucket = storiesById.get(story.storyId);
    if (bucket) {
      bucket.push(story);
    } else {
      storiesById.set(story.storyId, [story]);
    }
    storyIdByPath.set(story.filePath, story.storyId);
  }

  const paragraphStyleIds = new Set<string>();
  const characterStyleIds = new Set<string>();
  const objectStyleIds = new Set<string>();
  const tableStyleIds = new Set<string>();
  for (const style of validatedReport.styles) {
    if (style.kind === 'paragraph') paragraphStyleIds.add(style.styleId);
    else if (style.kind === 'character') characterStyleIds.add(style.styleId);
    else if (style.kind === 'object') objectStyleIds.add(style.styleId);
    else if (style.kind === 'table') tableStyleIds.add(style.styleId);
  }

  const spreadsById = new Map<string, IdmlSpreadRecord>();
  const pagesById = new Map<
    string,
    { readonly page: IdmlSpreadRecord['pages'][number]; readonly spreadId: string }
  >();
  for (const spread of validatedReport.spreads) {
    spreadsById.set(spread.spreadId, spread);
    for (const page of spread.pages) {
      pagesById.set(page.pageId, Object.freeze({ page, spreadId: spread.spreadId }));
    }
  }

  const textFramesById = new Map<string, IdmlTextFrameRecord>();
  for (const frame of validatedReport.textFrames) {
    textFramesById.set(frame.frameId, frame);
  }

  return Object.freeze({
    sha256,
    totalUncompressedBytes,
    entries,
    report: validatedReport,
    storiesById,
    storyIdByPath,
    paragraphStyleIds,
    characterStyleIds,
    objectStyleIds,
    tableStyleIds,
    spreadsById,
    textFramesById,
    pagesById,
    spreadPageTransforms,
    duplicateSpreadPageIds,
  });
}
