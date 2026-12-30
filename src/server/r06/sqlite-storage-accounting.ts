import path from 'node:path';
import { lstatSync, readdirSync } from 'node:fs';
import { type UploadedFileRecord } from '../../../packages/contracts/src/index.ts';
import type { SourceStorageAccountingUnreliableReason } from '../repository.ts';
import { type DbRow, type PreparedStatements } from './sqlite-schema.ts';

export interface ReconciledStorageAccounting {
  activeBlobBytes: number;
  activeFileCount: number;
  retainedLegacyBlobBytes: number;
  retainedLegacyBlobCount: number;
  unreferencedBlobBytes: number;
  unreferencedBlobCount: number;
  accountingReliable: boolean;
  accountingUnreliableReason: SourceStorageAccountingUnreliableReason | null;
}

export function reconcileSourceStorageDirectoryImpl(
  stmts: PreparedStatements | null,
  sourceDirs: string[],
): ReconciledStorageAccounting | { accountingReliable: false; accountingUnreliableReason: SourceStorageAccountingUnreliableReason } {
  if (!stmts) {
    return {
      accountingReliable: false,
      accountingUnreliableReason: 'REPOSITORY_NOT_INITIALIZED',
    };
  }

  const fileRows = stmts.listAllFiles.all() as DbRow[];
  const activeByArtifactId = new Map<string, { fileId: string; sizeBytes: number }>();
  const activeByFileId = new Map<string, { artifactId: string; sizeBytes: number }>();
  const inactiveByFileId = new Map<string, { sizeBytes: number }>();
  for (const row of fileRows) {
    const fileId = String(row.file_id);
    const sizeBytes = Number(row.size_bytes);
    const artifactId = row.artifact_id === null || row.artifact_id === undefined ? null : String(row.artifact_id);
    const record = JSON.parse(String(row.record_json)) as UploadedFileRecord;
    if (record.status === 'rejected' || record.status === 'unsupported' || artifactId === null) {
      inactiveByFileId.set(fileId, { sizeBytes });
    } else {
      activeByArtifactId.set(artifactId, { fileId, sizeBytes });
      activeByFileId.set(fileId, { artifactId, sizeBytes });
    }
  }

  let activeBytes = 0;
  let retainedLegacyBytes = 0;
  let retainedLegacyBlobCount = 0;
  let unreferencedBytes = 0;
  let unreferencedBlobCount = 0;
  let unreliableReason: SourceStorageAccountingUnreliableReason | null = null;
  const recordUnreliable = (reason: SourceStorageAccountingUnreliableReason) => {
    if (unreliableReason === null) unreliableReason = reason;
  };

  const seenActiveArtifactIds = new Set<string>();
  const seenInodes = new Set<string>();

  for (const blobsDir of sourceDirs) {
    let entries: string[];
    try {
      entries = readdirSync(blobsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && activeByArtifactId.size === 0) {
        continue;
      }
      return {
        accountingReliable: false,
        accountingUnreliableReason: 'SOURCE_STORAGE_DIRECTORY_UNREADABLE',
      };
    }

    for (const entryName of entries) {
      const entryPath = path.join(blobsDir, entryName);
      let st;
      try {
        st = lstatSync(entryPath);
      } catch {
        recordUnreliable('SOURCE_STORAGE_ENTRY_STAT_FAILED');
        continue;
      }

      if (st.isSymbolicLink()) {
        recordUnreliable('UNEXPECTED_SYMLINK_IN_SOURCE_STORAGE');
        continue;
      }
      if (!st.isFile()) {
        recordUnreliable('UNEXPECTED_NON_REGULAR_ENTRY_IN_SOURCE_STORAGE');
        continue;
      }
      if (!entryName.endsWith('.blob')) {
        recordUnreliable('UNEXPECTED_NON_BLOB_ENTRY_IN_SOURCE_STORAGE');
        continue;
      }
      if (st.nlink !== 1) {
        recordUnreliable('HARD_LINKED_SOURCE_BLOB_DETECTED');
        continue;
      }
      if (!Number.isSafeInteger(st.size) || st.size < 0) {
        recordUnreliable('INVALID_SOURCE_BLOB_SIZE_METADATA');
        continue;
      }
      if (st.ino !== 0) {
        const inodeKey = `${st.dev}:${st.ino}`;
        if (seenInodes.has(inodeKey)) {
          recordUnreliable('DUPLICATE_INODE_SOURCE_BLOB_DETECTED');
          continue;
        }
        seenInodes.add(inodeKey);
      }

      const stem = entryName.slice(0, -'.blob'.length);
      const activeByArt = activeByArtifactId.get(stem);
      if (activeByArt !== undefined) {
        if (st.size !== activeByArt.sizeBytes) {
          recordUnreliable('ACTIVE_BLOB_METADATA_INCONSISTENCY');
        }
        activeBytes += st.size;
        seenActiveArtifactIds.add(stem);
        continue;
      }

      const inactiveRecord = inactiveByFileId.get(stem);
      if (inactiveRecord !== undefined) {
        retainedLegacyBytes += st.size;
        retainedLegacyBlobCount += 1;
        if (st.size !== inactiveRecord.sizeBytes) {
          recordUnreliable('RETAINED_LEGACY_BLOB_SIZE_MISMATCH');
        }
        continue;
      }

      if (activeByFileId.has(stem)) {
        unreferencedBytes += st.size;
        unreferencedBlobCount += 1;
        recordUnreliable('MANIFEST_ACTIVE_BLOB_STATE_MISMATCH');
        continue;
      }

      unreferencedBytes += st.size;
      unreferencedBlobCount += 1;
    }
  }

  if (seenActiveArtifactIds.size !== activeByArtifactId.size) {
    recordUnreliable('ACTIVE_BLOB_MISSING_ON_DISK');
  }

  const total = activeBytes + retainedLegacyBytes + unreferencedBytes;
  if (
    !Number.isSafeInteger(activeBytes) ||
    !Number.isSafeInteger(retainedLegacyBytes) ||
    !Number.isSafeInteger(unreferencedBytes) ||
    !Number.isSafeInteger(total)
  ) {
    recordUnreliable('STORAGE_ACCOUNTING_OVERFLOW');
  }

  return {
    activeBlobBytes: activeBytes,
    activeFileCount: activeByArtifactId.size,
    retainedLegacyBlobBytes: retainedLegacyBytes,
    retainedLegacyBlobCount,
    unreferencedBlobBytes: unreferencedBytes,
    unreferencedBlobCount,
    accountingReliable: unreliableReason === null,
    accountingUnreliableReason: unreliableReason,
  };
}

export function assertWorkspaceQuotaImpl(state: {
  persistenceUncertain: boolean;
  accountingReliable: boolean;
  accountingUnreliableReason: SourceStorageAccountingUnreliableReason | null;
  activeFileCount: number;
  activeBlobBytes: number;
  retainedLegacyBlobBytes: number;
  unreferencedBlobBytes: number;
  maxStoredFiles: number;
  maxStoredBytes: number;
  onOverflow: () => void;
}, incomingBytes: number): void {
  if (state.persistenceUncertain) {
    throw new Error('PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED');
  }
  if (!state.accountingReliable) {
    throw new Error(
      `CALISMA_ALANI_DEPOLAMA_MUHASEBESI_GUVENILIR_DEGIL: Kaynak depolama muhasebesi doğrulanamadı (${state.accountingUnreliableReason ?? 'UNKNOWN'}); yeni depolama artıran yazmalar durduruldu.`,
    );
  }
  if (state.activeFileCount + 1 > state.maxStoredFiles) {
    throw new Error(
      `CALISMA_ALANI_DOSYA_LIMITI_ASILDI: Çalışma alanında en fazla ${state.maxStoredFiles} kaynak dosya saklanabilir.`,
    );
  }
  const totalAccountedBytes = state.activeBlobBytes + state.retainedLegacyBlobBytes + state.unreferencedBlobBytes;
  if (
    !Number.isSafeInteger(totalAccountedBytes) ||
    !Number.isSafeInteger(incomingBytes) ||
    incomingBytes < 0 ||
    totalAccountedBytes > Number.MAX_SAFE_INTEGER - incomingBytes
  ) {
    state.onOverflow();
    throw new Error(
      'CALISMA_ALANI_DEPOLAMA_MUHASEBESI_GUVENILIR_DEGIL: Kaynak depolama muhasebesi doğrulanamadı (STORAGE_ACCOUNTING_OVERFLOW); yeni depolama artıran yazmalar durduruldu.',
    );
  }
  if (totalAccountedBytes + incomingBytes > state.maxStoredBytes) {
    throw new Error(
      `CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI: Çalışma alanı depolama kotası (${state.maxStoredBytes} bayt) aşıldı.`,
    );
  }
}
