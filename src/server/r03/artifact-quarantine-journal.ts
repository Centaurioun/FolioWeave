import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ownedByCurrentUser, syncDirectory } from './backup-fs.ts';

export const QUARANTINE_MANIFEST_FILE = 'quarantine-manifest-v1.json';
export const QUARANTINE_JOURNAL_FILE = 'quarantine-journal-v1.ndjson';
export const QUARANTINE_MANIFEST_FORMAT = 'folioweave-orphan-quarantine-v1';

export type QuarantineArtifactKind = 'source' | 'derivative' | 'report';

/**
 * Lifecycle status recorded in `quarantine-manifest-v1.json` for downstream forensic inspectors:
 * - `"in_progress"`: Quarantine tree has been initialized and moves are underway or were
 *   interrupted before completion. Inspect `entries` and `quarantine-journal-v1.ndjson` for
 *   every blob durably moved into `objects/`, and compare against `plannedEntries` to identify
 *   remaining work.
 * - `"complete"`: All planned orphan blobs were moved, directories were synced, and
 *   `observeLocalArtifactRoot` confirmed zero remaining orphans in `artifacts-v1`.
 */
export type QuarantineManifestStatus = 'in_progress' | 'complete';

export interface QuarantinedArtifactEntry {
  readonly artifactId: string;
  readonly kind: QuarantineArtifactKind;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface QuarantineManifestDocument {
  readonly schemaVersion: 1;
  readonly format: typeof QUARANTINE_MANIFEST_FORMAT;
  readonly status: QuarantineManifestStatus;
  readonly quarantineId: string;
  readonly createdAt: string;
  readonly completedAt?: string;
  readonly dataRoot: string;
  readonly journalFile: typeof QUARANTINE_JOURNAL_FILE;
  readonly plannedCount: number;
  readonly plannedTotalBytes: number;
  readonly plannedEntries: readonly QuarantinedArtifactEntry[];
  readonly quarantinedCount: number;
  readonly totalBytes: number;
  readonly entries: readonly QuarantinedArtifactEntry[];
}

export interface QuarantineJournalRecord {
  readonly schemaVersion: 1;
  readonly event: 'blob_moved';
  readonly quarantineId: string;
  readonly recordedAt: string;
  readonly entry: QuarantinedArtifactEntry;
}

export interface BuildManifestParams {
  readonly quarantineId: string;
  readonly createdAt: string;
  readonly completedAt?: string;
  readonly dataRoot: string;
  readonly plannedEntries: readonly QuarantinedArtifactEntry[];
  readonly plannedTotalBytes: number;
  readonly entries: readonly QuarantinedArtifactEntry[];
  readonly totalBytes: number;
}

function isSafeJournalStat(stat: Stats): boolean {
  if (!stat.isFile() || stat.nlink !== 1) return false;
  return ownedByCurrentUser(stat.uid) && (stat.mode & 0o077) === 0;
}

export function buildInProgressManifest(params: BuildManifestParams): QuarantineManifestDocument {
  return {
    schemaVersion: 1,
    format: QUARANTINE_MANIFEST_FORMAT,
    status: 'in_progress',
    quarantineId: params.quarantineId,
    createdAt: params.createdAt,
    dataRoot: params.dataRoot,
    journalFile: QUARANTINE_JOURNAL_FILE,
    plannedCount: params.plannedEntries.length,
    plannedTotalBytes: params.plannedTotalBytes,
    plannedEntries: params.plannedEntries,
    quarantinedCount: params.entries.length,
    totalBytes: params.totalBytes,
    entries: params.entries,
  };
}

export function buildCompleteManifest(params: BuildManifestParams): QuarantineManifestDocument {
  return {
    schemaVersion: 1,
    format: QUARANTINE_MANIFEST_FORMAT,
    status: 'complete',
    quarantineId: params.quarantineId,
    createdAt: params.createdAt,
    completedAt: params.completedAt,
    dataRoot: params.dataRoot,
    journalFile: QUARANTINE_JOURNAL_FILE,
    plannedCount: params.plannedEntries.length,
    plannedTotalBytes: params.plannedTotalBytes,
    plannedEntries: params.plannedEntries,
    quarantinedCount: params.entries.length,
    totalBytes: params.totalBytes,
    entries: params.entries,
  };
}

async function writeAndSyncPrivateTempFile(tempPath: string, bytes: Buffer): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(tempPath, flags, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(tempPath, 0o600);
}

export async function writeQuarantineManifestAtomic(
  manifestPath: string,
  document: QuarantineManifestDocument,
): Promise<void> {
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
  const tempPath = `${manifestPath}.${randomUUID()}.tmp`;
  try {
    await writeAndSyncPrivateTempFile(tempPath, bytes);
    await rename(tempPath, manifestPath);
    await chmod(manifestPath, 0o600);
    await syncDirectory(dirname(manifestPath));
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function appendQuarantineJournalEntry(params: {
  readonly journalPath: string;
  readonly quarantineId: string;
  readonly recordedAt: string;
  readonly entry: QuarantinedArtifactEntry;
}): Promise<void> {
  const { journalPath, quarantineId, recordedAt, entry } = params;
  const record: QuarantineJournalRecord = {
    schemaVersion: 1,
    event: 'blob_moved',
    quarantineId,
    recordedAt,
    entry,
  };
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(journalPath, flags, 0o600);
  try {
    await chmod(journalPath, 0o600);
    const stat = await handle.stat();
    if (!isSafeJournalStat(stat)) {
      throw new Error('Quarantine journal file is unsafe');
    }
    await handle.writeFile(Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(dirname(journalPath));
}
