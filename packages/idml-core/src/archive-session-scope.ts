import { AsyncLocalStorage } from 'node:async_hooks';
import type { IdmlParseOptions, ValidatedArchiveSession } from './index.ts';
import type { ValidatedZipArchive, ValidatedZipEntry, ZipSecurityLimits } from './zip-reader.ts';

export const MAX_SCOPED_ARCHIVE_SESSIONS = 2;

export interface IdmlArchiveSessionScope {
  readonly sessions: Map<string, ValidatedArchiveSession>;
  readonly archives: Set<ValidatedZipArchive>;
}

const idmlArchiveSessionScopeStorage = new AsyncLocalStorage<IdmlArchiveSessionScope>();

export function getActiveIdmlArchiveSessionScope(): IdmlArchiveSessionScope | undefined {
  return idmlArchiveSessionScopeStorage.getStore();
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
