import crypto from 'node:crypto';
import path from 'node:path';
import { constants as fsConstants, openSync, closeSync, readFileSync, lstatSync, fstatSync, readdirSync } from 'node:fs';
import { lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { type UploadedFileRecord } from '../../packages/contracts/src/index.ts';
import { isSourceBlobRequired } from './project-store-contract.ts';
import type {
  ProjectRepositoryFaultStage,
  SourceStorageAccountingUnreliableReason,
} from './repository.ts';

export const STREAM_CHUNK_BYTES = 64 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

export class BoundedBlobLruCache {
  private entries = new Map<string, Buffer>();
  private totalBytes = 0;
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  get(fileId: string): Buffer | undefined {
    const existing = this.entries.get(fileId);
    if (!existing) return undefined;
    // Refresh LRU recency by moving to end of Map iteration order.
    this.entries.delete(fileId);
    this.entries.set(fileId, existing);
    return existing;
  }

  set(fileId: string, bytes: Buffer): boolean {
    if (this.maxBytes <= 0 || bytes.byteLength > this.maxBytes) {
      return false;
    }
    const existing = this.entries.get(fileId);
    if (existing) {
      this.totalBytes -= existing.byteLength;
      this.entries.delete(fileId);
    }
    while (this.totalBytes + bytes.byteLength > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.byteLength;
    }
    this.entries.set(fileId, bytes);
    this.totalBytes += bytes.byteLength;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  getStats(): { entryCount: number; totalBytes: number; maxBytes: number } {
    return {
      entryCount: this.entries.size,
      totalBytes: this.totalBytes,
      maxBytes: this.maxBytes,
    };
  }
}

export function validateHeaderMagic(lower: string, header: Buffer): void {
  if (lower.endsWith('.pdf') && (header.length < 5 || header.subarray(0, 5).toString('ascii') !== '%PDF-')) {
    throw new Error('GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.');
  }
  if (lower.endsWith('.png') && (header.length < PNG_MAGIC.length || !header.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC))) {
    throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.');
  }
  if ((lower.endsWith('.jpg') || lower.endsWith('.jpeg')) && (header.length < JPEG_MAGIC.length || !header.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC))) {
    throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.');
  }
}

export async function syncDirectory(directoryPath: string): Promise<void> {
  const dirHandle = await open(directoryPath, fsConstants.O_RDONLY);
  try {
    await dirHandle.sync();
  } finally {
    await dirHandle.close();
  }
}

export async function writeAllToHandle(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset);
    if (bytesWritten <= 0) throw new Error('Short write to persisted blob');
    offset += bytesWritten;
  }
}

export async function verifyBlobOnDisk(
  blobPath: string,
  file: Pick<UploadedFileRecord, 'fileId' | 'sizeBytes' | 'sha256'>,
  chunk: Buffer,
): Promise<void> {
  const handle = await open(blobPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
      throw new Error('Unsafe persisted source file');
    }
    const hash = crypto.createHash('sha256');
    let totalBytes = 0;
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }
    if (totalBytes !== file.sizeBytes || hash.digest('hex') !== file.sha256) {
      throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
    }
  } finally {
    await handle.close();
  }
}

export function readVerifiedBlobSync(
  dataRoot: string,
  fileId: string,
  expectedSizeBytes: number,
  expectedSha256: string,
): Buffer {
  const blobPath = path.join(dataRoot, 'source-bytes', `${fileId}.blob`);
  const blobFd = openSync(blobPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    const st = fstatSync(blobFd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
      throw new Error('Unsafe persisted source file');
    }
    bytes = readFileSync(blobFd);
  } finally {
    closeSync(blobFd);
  }
  if (bytes.length !== expectedSizeBytes || crypto.createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
    throw new Error(`Persisted source integrity check failed: ${fileId}`);
  }
  return bytes;
}

export async function readVerifiedBlobAsync(
  dataRoot: string,
  fileId: string,
  expectedSizeBytes: number,
  expectedSha256: string,
): Promise<Buffer> {
  const blobPath = path.join(dataRoot, 'source-bytes', `${fileId}.blob`);
  const handle = await open(blobPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
      throw new Error('Unsafe persisted source file');
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }
  if (bytes.length !== expectedSizeBytes || crypto.createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
    throw new Error(`Persisted source integrity check failed: ${fileId}`);
  }
  return bytes;
}

export async function readPrivateUploadFileBuffer(sourceFilePath: string): Promise<Buffer> {
  const handle = await open(sourceFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
      throw new Error('Unsafe temporary upload source file');
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function hashPrivateUploadFile(
  sourceFilePath: string,
): Promise<{ sha256: string; sizeBytes: number }> {
  const handle = await open(sourceFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
      throw new Error('Unsafe temporary upload source file');
    }
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let sizeBytes = 0;
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      sizeBytes += bytesRead;
    }
    return { sha256: hash.digest('hex'), sizeBytes };
  } finally {
    await handle.close();
  }
}

export async function writeWorkspaceManifestAtomically(params: {
  dataRoot: string;
  serializedManifest: Buffer;
  fault?: (stage: ProjectRepositoryFaultStage) => void | Promise<void>;
  onRenamed: () => void;
}): Promise<void> {
  const { dataRoot, serializedManifest, fault, onRenamed } = params;
  const target = path.join(dataRoot, 'workspace-v1.json');
  const temporary = path.join(dataRoot, `.workspace-${crypto.randomUUID()}.tmp`);
  let renamed = false;
  try {
    await fault?.('manifest-write');
    const handle = await open(
      temporary,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      await handle.writeFile(serializedManifest);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fault?.('manifest-rename');
    await rename(temporary, target);
    renamed = true;
    const dirHandle = await open(dataRoot, fsConstants.O_RDONLY);
    try {
      await fault?.('manifest-directory-fsync');
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch (error) {
    if (!renamed) {
      try { await unlink(temporary); } catch { /* best effort temp cleanup */ }
    } else {
      onRenamed();
    }
    throw error;
  }
}

export async function writeBlobFileFromBuffer(params: {
  blobPath: string;
  buffer: Buffer;
  onCleanupUnreferenced: (blobPath: string, fallbackBytes: number) => Promise<void>;
}): Promise<{ blobPath: string; byteLength: number; sha256: string }> {
  const { blobPath, buffer, onCleanupUnreferenced } = params;
  const hash = crypto.createHash('sha256');
  let handle: FileHandle | null = null;
  let fileCreated = false;
  try {
    handle = await open(
      blobPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    fileCreated = true;
    for (let offset = 0; offset < buffer.byteLength; offset += STREAM_CHUNK_BYTES) {
      const slice = buffer.subarray(offset, Math.min(offset + STREAM_CHUNK_BYTES, buffer.byteLength));
      hash.update(slice);
      await writeAllToHandle(handle, slice);
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await syncDirectory(path.dirname(blobPath));
  } catch (error) {
    if (handle !== null) {
      try { await handle.close(); } catch { /* ignore close error */ }
    }
    if (fileCreated) {
      await onCleanupUnreferenced(blobPath, buffer.byteLength);
    }
    throw error;
  }
  return { blobPath, byteLength: buffer.byteLength, sha256: hash.digest('hex') };
}

export async function writeBlobFileFromPrivateSource(params: {
  blobPath: string;
  sourceFilePath: string;
  expectedBytes: number;
  assertQuota: (bytes: number) => void;
  onCleanupUnreferenced: (blobPath: string, fallbackBytes: number) => Promise<void>;
}): Promise<{ blobPath: string; byteLength: number; sha256: string }> {
  const { blobPath, sourceFilePath, expectedBytes, assertQuota, onCleanupUnreferenced } = params;
  const srcHandle = await open(sourceFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const srcStat = await srcHandle.stat();
    if (!srcStat.isFile() || srcStat.nlink !== 1 || (srcStat.mode & 0o077) !== 0) {
      throw new Error('Unsafe temporary upload source file');
    }
    if (srcStat.size !== expectedBytes) {
      assertQuota(srcStat.size);
    }
    const hash = crypto.createHash('sha256');
    let sizeBytes = 0;
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let outHandle: FileHandle | null = null;
    let fileCreated = false;
    try {
      outHandle = await open(
        blobPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
        0o600,
      );
      fileCreated = true;
      while (true) {
        const { bytesRead } = await srcHandle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        const slice = chunk.subarray(0, bytesRead);
        hash.update(slice);
        await writeAllToHandle(outHandle, slice);
        sizeBytes += bytesRead;
      }
      await outHandle.sync();
      await outHandle.close();
      outHandle = null;
      await syncDirectory(path.dirname(blobPath));
    } catch (error) {
      if (outHandle !== null) {
        try { await outHandle.close(); } catch { /* ignore close error */ }
      }
      if (fileCreated) {
        await onCleanupUnreferenced(blobPath, Math.max(sizeBytes, srcStat.size));
      }
      throw error;
    }
    return { blobPath, byteLength: sizeBytes, sha256: hash.digest('hex') };
  } finally {
    await srcHandle.close();
  }
}

export async function unlinkOrMeasureUnreferencedBlob(
  blobPath: string,
  fallbackBytes: number,
  fault?: (stage: ProjectRepositoryFaultStage) => void | Promise<void>,
): Promise<{ unlinked: boolean; retainedBytes: number }> {
  try {
    await fault?.('blob-cleanup');
    await unlink(blobPath);
    return { unlinked: true, retainedBytes: 0 };
  } catch (cleanupError) {
    if ((cleanupError as NodeJS.ErrnoException).code === 'ENOENT') {
      return { unlinked: true, retainedBytes: 0 };
    }
  }
  let retainedBytes = fallbackBytes;
  try {
    const st = await lstat(blobPath);
    if (st.isFile() && !st.isSymbolicLink() && Number.isSafeInteger(st.size) && st.size >= 0) {
      retainedBytes = Math.max(st.size, fallbackBytes);
    }
  } catch {
    // Retain conservative fallbackBytes when stat cannot confirm length.
  }
  return { unlinked: false, retainedBytes };
}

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

export function scanSourceStorageDirectory(
  blobsDir: string,
  activeFileIds: ReadonlySet<string>,
  files: ReadonlyMap<string, UploadedFileRecord>,
): SourceStorageDirectoryScanResult {
  let entries: string[];
  try {
    entries = readdirSync(blobsDir);
  } catch {
    return {
      readable: false,
      activeBlobBytes: 0,
      retainedLegacyBlobBytes: 0,
      retainedLegacyBlobCount: 0,
      unreferencedBlobBytes: 0,
      unreferencedBlobCount: 0,
      accountingReliable: false,
      accountingUnreliableReason: 'SOURCE_STORAGE_DIRECTORY_UNREADABLE',
    };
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

  const seenActiveIds = new Set<string>();
  const seenInodes = new Set<string>();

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
    if (activeFileIds.has(stem)) {
      const manifestRecord = files.get(stem);
      if (!manifestRecord || st.size !== manifestRecord.sizeBytes) {
        recordUnreliable('ACTIVE_BLOB_METADATA_INCONSISTENCY');
      }
      activeBytes += st.size;
      seenActiveIds.add(stem);
      continue;
    }

    const manifestRecord = files.get(stem);
    if (manifestRecord !== undefined) {
      if (!isSourceBlobRequired(manifestRecord.status)) {
        retainedLegacyBytes += st.size;
        retainedLegacyBlobCount += 1;
        if (st.size !== manifestRecord.sizeBytes) {
          recordUnreliable('RETAINED_LEGACY_BLOB_SIZE_MISMATCH');
        }
      } else {
        unreferencedBytes += st.size;
        unreferencedBlobCount += 1;
        recordUnreliable('MANIFEST_ACTIVE_BLOB_STATE_MISMATCH');
      }
      continue;
    }

    unreferencedBytes += st.size;
    unreferencedBlobCount += 1;
  }

  if (seenActiveIds.size !== activeFileIds.size) {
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
    readable: true,
    activeBlobBytes: activeBytes,
    retainedLegacyBlobBytes: retainedLegacyBytes,
    retainedLegacyBlobCount,
    unreferencedBlobBytes: unreferencedBytes,
    unreferencedBlobCount,
    accountingReliable: unreliableReason === null,
    accountingUnreliableReason: unreliableReason,
  };
}

export async function requireExistingPrivateDirectory(
  directory: string,
  label: string,
  createNotInitializedError: (message: string) => Error,
): Promise<void> {
  let metadata;
  try {
    metadata = await lstat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw createNotInitializedError(
        `WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (${label} is missing); start the application once before launching MCP.`,
      );
    }
    throw error;
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error(`Unsafe ${label}`);
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error(`Unsafe ${label} permissions (read-only initialization will not repair permissions)`);
  }
}
