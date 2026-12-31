import crypto from 'node:crypto';
import path from 'node:path';
import {
  constants as fsConstants,
  openSync,
  closeSync,
  readFileSync,
  fstatSync,
  type Stats,
} from 'node:fs';
import { lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { type UploadedFileRecord } from '../../packages/contracts/src/index.ts';
import type { ProjectRepositoryFaultStage } from './repository.ts';

export const STREAM_CHUNK_BYTES = 64 * 1024;
const READ_NOFOLLOW_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
const WRITE_EXCLUSIVE_FLAGS =
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);

const HEADER_MAGIC_RULES: ReadonlyArray<{
  extensions: readonly string[];
  magic: Buffer;
  errorMessage: string;
}> = [
  {
    extensions: ['.pdf'],
    magic: Buffer.from('%PDF-', 'ascii'),
    errorMessage: 'GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.',
  },
  {
    extensions: ['.png'],
    magic: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    errorMessage: 'GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.',
  },
  {
    extensions: ['.jpg', '.jpeg'],
    magic: Buffer.from([0xff, 0xd8, 0xff]),
    errorMessage: 'GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.',
  },
];

export type BlobIntegrityDescriptor = Pick<UploadedFileRecord, 'fileId' | 'sizeBytes' | 'sha256'>;

export interface VerifiedBlobReadSpec {
  dataRoot: string;
  file: BlobIntegrityDescriptor;
}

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
    if (this.maxBytes <= 0) return false;
    if (bytes.byteLength > this.maxBytes) return false;
    this.removeExisting(fileId);
    this.evictUntilFits(bytes.byteLength);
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

  private removeExisting(fileId: string): void {
    const existing = this.entries.get(fileId);
    if (!existing) return;
    this.totalBytes -= existing.byteLength;
    this.entries.delete(fileId);
  }

  private evictUntilFits(incomingBytes: number): void {
    while (this.totalBytes + incomingBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeExisting(oldestKey);
    }
  }
}

function hasMagicPrefix(header: Buffer, magic: Buffer): boolean {
  if (header.length < magic.length) return false;
  return header.subarray(0, magic.length).equals(magic);
}

export function validateHeaderMagic(lower: string, header: Buffer): void {
  const rule = HEADER_MAGIC_RULES.find((entry) => entry.extensions.some((ext) => lower.endsWith(ext)));
  if (!rule) return;
  if (!hasMagicPrefix(header, rule.magic)) {
    throw new Error(rule.errorMessage);
  }
}

function assertSafePrivateFileStat(st: Stats, errorMessage: string): void {
  if (!st.isFile()) throw new Error(errorMessage);
  if (st.nlink !== 1) throw new Error(errorMessage);
  if ((st.mode & 0o077) !== 0) throw new Error(errorMessage);
}

function assertBlobIntegrity(
  file: BlobIntegrityDescriptor,
  actualSizeBytes: number,
  actualSha256: string,
): void {
  if (actualSizeBytes !== file.sizeBytes) {
    throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
  }
  if (actualSha256 !== file.sha256) {
    throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
  }
}

async function withSafePrivateReadHandle<T>(
  filePath: string,
  unsafeMessage: string,
  action: (handle: FileHandle, st: Stats) => Promise<T>,
): Promise<T> {
  const handle = await open(filePath, READ_NOFOLLOW_FLAGS);
  try {
    const st = await handle.stat();
    assertSafePrivateFileStat(st, unsafeMessage);
    return await action(handle, st);
  } finally {
    await handle.close();
  }
}

async function streamReadHandleWithSha256(
  handle: FileHandle,
  chunk: Buffer,
  onChunk?: (slice: Buffer, totalBytes: number) => Promise<void>,
): Promise<{ sha256: string; sizeBytes: number }> {
  const hash = crypto.createHash('sha256');
  let sizeBytes = 0;
  while (true) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    const slice = chunk.subarray(0, bytesRead);
    hash.update(slice);
    sizeBytes += bytesRead;
    if (onChunk) await onChunk(slice, sizeBytes);
  }
  return { sha256: hash.digest('hex'), sizeBytes };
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
  file: BlobIntegrityDescriptor,
  chunk: Buffer,
): Promise<void> {
  const { sha256, sizeBytes } = await withSafePrivateReadHandle(
    blobPath,
    'Unsafe persisted source file',
    (handle) => streamReadHandleWithSha256(handle, chunk),
  );
  assertBlobIntegrity(file, sizeBytes, sha256);
}

export function readVerifiedBlobSync(spec: VerifiedBlobReadSpec): Buffer {
  const blobPath = path.join(spec.dataRoot, 'source-bytes', `${spec.file.fileId}.blob`);
  const blobFd = openSync(blobPath, READ_NOFOLLOW_FLAGS);
  let bytes: Buffer;
  try {
    assertSafePrivateFileStat(fstatSync(blobFd), 'Unsafe persisted source file');
    bytes = readFileSync(blobFd);
  } finally {
    closeSync(blobFd);
  }
  const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  assertBlobIntegrity(spec.file, bytes.length, actualSha256);
  return bytes;
}

export async function readVerifiedBlobAsync(spec: VerifiedBlobReadSpec): Promise<Buffer> {
  const blobPath = path.join(spec.dataRoot, 'source-bytes', `${spec.file.fileId}.blob`);
  const bytes = await withSafePrivateReadHandle(
    blobPath,
    'Unsafe persisted source file',
    (handle) => handle.readFile(),
  );
  const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  assertBlobIntegrity(spec.file, bytes.length, actualSha256);
  return bytes;
}

export async function readPrivateUploadFileBuffer(sourceFilePath: string): Promise<Buffer> {
  return withSafePrivateReadHandle(
    sourceFilePath,
    'Unsafe temporary upload source file',
    (handle) => handle.readFile(),
  );
}

export async function hashPrivateUploadFile(
  sourceFilePath: string,
): Promise<{ sha256: string; sizeBytes: number }> {
  const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  return withSafePrivateReadHandle(
    sourceFilePath,
    'Unsafe temporary upload source file',
    (handle) => streamReadHandleWithSha256(handle, chunk),
  );
}

async function writeTempManifestFile(temporaryPath: string, serializedManifest: Buffer): Promise<void> {
  const handle = await open(temporaryPath, WRITE_EXCLUSIVE_FLAGS, 0o600);
  try {
    await handle.writeFile(serializedManifest);
    await handle.sync();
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
    await writeTempManifestFile(temporary, serializedManifest);
    await fault?.('manifest-rename');
    await rename(temporary, target);
    renamed = true;
    await fault?.('manifest-directory-fsync');
    await syncDirectory(dataRoot);
  } catch (error) {
    if (!renamed) {
      try { await unlink(temporary); } catch { /* best effort temp cleanup */ }
    } else {
      onRenamed();
    }
    throw error;
  }
}

async function writeExclusivePrivateBlob(params: {
  blobPath: string;
  writeBody: (handle: FileHandle) => Promise<{ byteLength: number; sha256: string }>;
  getFallbackBytes: () => number;
  onCleanupUnreferenced: (blobPath: string, fallbackBytes: number) => Promise<void>;
}): Promise<{ blobPath: string; byteLength: number; sha256: string }> {
  const { blobPath, writeBody, getFallbackBytes, onCleanupUnreferenced } = params;
  let handle: FileHandle | null = null;
  let fileCreated = false;
  try {
    handle = await open(blobPath, WRITE_EXCLUSIVE_FLAGS, 0o600);
    fileCreated = true;
    const summary = await writeBody(handle);
    await handle.sync();
    await handle.close();
    handle = null;
    await syncDirectory(path.dirname(blobPath));
    return { blobPath, ...summary };
  } catch (error) {
    if (handle !== null) {
      try { await handle.close(); } catch { /* ignore close error */ }
    }
    if (fileCreated) {
      await onCleanupUnreferenced(blobPath, getFallbackBytes());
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
  return writeExclusivePrivateBlob({
    blobPath,
    getFallbackBytes: () => buffer.byteLength,
    onCleanupUnreferenced,
    writeBody: async (handle) => {
      const hash = crypto.createHash('sha256');
      for (let offset = 0; offset < buffer.byteLength; offset += STREAM_CHUNK_BYTES) {
        const slice = buffer.subarray(offset, Math.min(offset + STREAM_CHUNK_BYTES, buffer.byteLength));
        hash.update(slice);
        await writeAllToHandle(handle, slice);
      }
      return { byteLength: buffer.byteLength, sha256: hash.digest('hex') };
    },
  });
}

async function copyHandleWithSha256(
  srcHandle: FileHandle,
  outHandle: FileHandle,
  onProgress: (bytes: number) => void,
): Promise<{ byteLength: number; sha256: string }> {
  const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const { sha256, sizeBytes } = await streamReadHandleWithSha256(
    srcHandle,
    chunk,
    async (slice, totalBytes) => {
      await writeAllToHandle(outHandle, slice);
      onProgress(totalBytes);
    },
  );
  return { byteLength: sizeBytes, sha256 };
}

export async function writeBlobFileFromPrivateSource(params: {
  blobPath: string;
  sourceFilePath: string;
  expectedBytes: number;
  assertQuota: (bytes: number) => void;
  onCleanupUnreferenced: (blobPath: string, fallbackBytes: number) => Promise<void>;
}): Promise<{ blobPath: string; byteLength: number; sha256: string }> {
  const { blobPath, sourceFilePath, expectedBytes, assertQuota, onCleanupUnreferenced } = params;
  return withSafePrivateReadHandle(
    sourceFilePath,
    'Unsafe temporary upload source file',
    async (srcHandle, srcStat) => {
      if (srcStat.size !== expectedBytes) {
        assertQuota(srcStat.size);
      }
      let writtenBytes = 0;
      return writeExclusivePrivateBlob({
        blobPath,
        getFallbackBytes: () => Math.max(writtenBytes, srcStat.size),
        onCleanupUnreferenced,
        writeBody: (outHandle) =>
          copyHandleWithSha256(srcHandle, outHandle, (bytes) => {
            writtenBytes = bytes;
          }),
      });
    },
  );
}

function isMeasurableRegularFile(st: Stats): boolean {
  if (!st.isFile()) return false;
  if (st.isSymbolicLink()) return false;
  if (!Number.isSafeInteger(st.size)) return false;
  return st.size >= 0;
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
    if (isMeasurableRegularFile(st)) {
      retainedBytes = Math.max(st.size, fallbackBytes);
    }
  } catch {
    // Retain conservative fallbackBytes when stat cannot confirm length.
  }
  return { unlinked: false, retainedBytes };
}

function assertPrivateDirectoryStat(metadata: Stats, label: string): void {
  if (!metadata.isDirectory()) throw new Error(`Unsafe ${label}`);
  if (metadata.isSymbolicLink()) throw new Error(`Unsafe ${label}`);
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error(`Unsafe ${label} permissions (read-only initialization will not repair permissions)`);
  }
}

export async function requireExistingPrivateDirectory(params: {
  directory: string;
  label: string;
  createNotInitializedError: (message: string) => Error;
}): Promise<void> {
  const { directory, label, createNotInitializedError } = params;
  let metadata: Stats;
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
  assertPrivateDirectoryStat(metadata, label);
}
