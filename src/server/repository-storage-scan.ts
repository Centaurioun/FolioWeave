import path from 'node:path';
import { lstatSync, readdirSync, type Stats } from 'node:fs';
import { type UploadedFileRecord } from '../../packages/contracts/src/index.ts';
import { isSourceBlobRequired } from './project-store-contract.ts';
import type { SourceStorageAccountingUnreliableReason } from './repository.ts';

export interface SourceStorageDirectoryScanResult {
  readable: boolean;
  activeBlobBytes: number;
  retainedLegacyBlobBytes: number;
  retainedLegacyBlobCount: number;
  unreferencedBlobBytes: number;
  unreferencedBlobCount: number;
  accountingReliable: boolean;
  accountingUnreliableReason: SourceStorageAccountingUnreliableReason | null;
}

interface StorageScanAccumulator {
  activeBytes: number;
  retainedLegacyBytes: number;
  retainedLegacyBlobCount: number;
  unreferencedBytes: number;
  unreferencedBlobCount: number;
  unreliableReason: SourceStorageAccountingUnreliableReason | null;
  seenActiveIds: Set<string>;
  seenInodes: Set<string>;
}

const UNREADABLE_SCAN_RESULT: SourceStorageDirectoryScanResult = {
  readable: false,
  activeBlobBytes: 0,
  retainedLegacyBlobBytes: 0,
  retainedLegacyBlobCount: 0,
  unreferencedBlobBytes: 0,
  unreferencedBlobCount: 0,
  accountingReliable: false,
  accountingUnreliableReason: 'SOURCE_STORAGE_DIRECTORY_UNREADABLE',
};

function recordUnreliable(
  acc: StorageScanAccumulator,
  reason: SourceStorageAccountingUnreliableReason,
): void {
  if (acc.unreliableReason === null) {
    acc.unreliableReason = reason;
  }
}

function isValidByteSize(size: number): boolean {
  if (!Number.isSafeInteger(size)) return false;
  return size >= 0;
}

function trackEntryInode(
  st: Stats,
  seenInodes: Set<string>,
): SourceStorageAccountingUnreliableReason | null {
  if (st.ino === 0) return null;
  const inodeKey = `${st.dev}:${st.ino}`;
  if (seenInodes.has(inodeKey)) {
    return 'DUPLICATE_INODE_SOURCE_BLOB_DETECTED';
  }
  seenInodes.add(inodeKey);
  return null;
}

function validateStorageEntryStat(
  entryName: string,
  st: Stats,
  seenInodes: Set<string>,
): SourceStorageAccountingUnreliableReason | null {
  if (st.isSymbolicLink()) return 'UNEXPECTED_SYMLINK_IN_SOURCE_STORAGE';
  if (!st.isFile()) return 'UNEXPECTED_NON_REGULAR_ENTRY_IN_SOURCE_STORAGE';
  if (!entryName.endsWith('.blob')) return 'UNEXPECTED_NON_BLOB_ENTRY_IN_SOURCE_STORAGE';
  if (st.nlink !== 1) return 'HARD_LINKED_SOURCE_BLOB_DETECTED';
  if (!isValidByteSize(st.size)) return 'INVALID_SOURCE_BLOB_SIZE_METADATA';
  return trackEntryInode(st, seenInodes);
}

function recordActiveBlobEntry(
  stem: string,
  size: number,
  manifestRecord: UploadedFileRecord | undefined,
  acc: StorageScanAccumulator,
): void {
  if (!manifestRecord) {
    recordUnreliable(acc, 'ACTIVE_BLOB_METADATA_INCONSISTENCY');
  } else if (size !== manifestRecord.sizeBytes) {
    recordUnreliable(acc, 'ACTIVE_BLOB_METADATA_INCONSISTENCY');
  }
  acc.activeBytes += size;
  acc.seenActiveIds.add(stem);
}

function recordInactiveManifestBlobEntry(
  size: number,
  manifestRecord: UploadedFileRecord,
  acc: StorageScanAccumulator,
): void {
  if (isSourceBlobRequired(manifestRecord.status)) {
    acc.unreferencedBytes += size;
    acc.unreferencedBlobCount += 1;
    recordUnreliable(acc, 'MANIFEST_ACTIVE_BLOB_STATE_MISMATCH');
    return;
  }
  acc.retainedLegacyBytes += size;
  acc.retainedLegacyBlobCount += 1;
  if (size !== manifestRecord.sizeBytes) {
    recordUnreliable(acc, 'RETAINED_LEGACY_BLOB_SIZE_MISMATCH');
  }
}

function classifyBlobEntry(
  entryName: string,
  size: number,
  activeFileIds: ReadonlySet<string>,
  files: ReadonlyMap<string, UploadedFileRecord>,
  acc: StorageScanAccumulator,
): void {
  const stem = entryName.slice(0, -'.blob'.length);
  const manifestRecord = files.get(stem);
  if (activeFileIds.has(stem)) {
    recordActiveBlobEntry(stem, size, manifestRecord, acc);
    return;
  }
  if (manifestRecord !== undefined) {
    recordInactiveManifestBlobEntry(size, manifestRecord, acc);
    return;
  }
  acc.unreferencedBytes += size;
  acc.unreferencedBlobCount += 1;
}

function processStorageEntry(
  blobsDir: string,
  entryName: string,
  activeFileIds: ReadonlySet<string>,
  files: ReadonlyMap<string, UploadedFileRecord>,
  acc: StorageScanAccumulator,
): void {
  let st: Stats;
  try {
    st = lstatSync(path.join(blobsDir, entryName));
  } catch {
    recordUnreliable(acc, 'SOURCE_STORAGE_ENTRY_STAT_FAILED');
    return;
  }
  const statError = validateStorageEntryStat(entryName, st, acc.seenInodes);
  if (statError !== null) {
    recordUnreliable(acc, statError);
    return;
  }
  classifyBlobEntry(entryName, st.size, activeFileIds, files, acc);
}

function hasAccountingOverflow(acc: StorageScanAccumulator): boolean {
  const total = acc.activeBytes + acc.retainedLegacyBytes + acc.unreferencedBytes;
  const values = [acc.activeBytes, acc.retainedLegacyBytes, acc.unreferencedBytes, total];
  return !values.every(Number.isSafeInteger);
}

export function scanSourceStorageDirectory(
  blobsDir: string,
  activeFileIds: ReadonlySet<string>,
  files: ReadonlyMap<string, UploadedFileRecord>,
): SourceStorageDirectoryScanResult {
  let entries: string[];
  try {
    entries = readdirSync(blobsDir);
  } catch {
    return { ...UNREADABLE_SCAN_RESULT };
  }

  const acc: StorageScanAccumulator = {
    activeBytes: 0,
    retainedLegacyBytes: 0,
    retainedLegacyBlobCount: 0,
    unreferencedBytes: 0,
    unreferencedBlobCount: 0,
    unreliableReason: null,
    seenActiveIds: new Set<string>(),
    seenInodes: new Set<string>(),
  };

  for (const entryName of entries) {
    processStorageEntry(blobsDir, entryName, activeFileIds, files, acc);
  }
  if (acc.seenActiveIds.size !== activeFileIds.size) {
    recordUnreliable(acc, 'ACTIVE_BLOB_MISSING_ON_DISK');
  }
  if (hasAccountingOverflow(acc)) {
    recordUnreliable(acc, 'STORAGE_ACCOUNTING_OVERFLOW');
  }

  return {
    readable: true,
    activeBlobBytes: acc.activeBytes,
    retainedLegacyBlobBytes: acc.retainedLegacyBytes,
    retainedLegacyBlobCount: acc.retainedLegacyBlobCount,
    unreferencedBlobBytes: acc.unreferencedBytes,
    unreferencedBlobCount: acc.unreferencedBlobCount,
    accountingReliable: acc.unreliableReason === null,
    accountingUnreliableReason: acc.unreliableReason,
  };
}
