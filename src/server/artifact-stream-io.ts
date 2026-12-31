import { createHash, type Hash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises';

const ARTIFACT_STREAM_CHUNK_BYTES = 64 * 1024;

export type ArtifactValidationStatus = 'unverified' | 'structural';

export interface ArtifactPutPayloadInput {
  projectId: string;
  bytes?: Buffer;
  filePath?: string;
  validationStatus?: ArtifactValidationStatus;
}

export function validateArtifactPutInput(input: ArtifactPutPayloadInput): { hasBytes: boolean } {
  const hasBytes = Buffer.isBuffer(input.bytes);
  const hasFilePath = typeof input.filePath === 'string' && input.filePath.length > 0;
  if (!input.projectId || input.projectId.length > 128) {
    throw new Error('Invalid artifact input');
  }
  if (hasBytes === hasFilePath) {
    throw new Error('Invalid artifact input');
  }
  const status = input.validationStatus;
  if (status !== undefined && status !== 'unverified') {
    if (status !== 'structural') {
      throw new Error('Native-app-verified status requires validated native proof evidence');
    }
  }
  return { hasBytes };
}

async function writeAllToHandle(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset);
    if (bytesWritten <= 0) throw new Error('Short write to artifact file');
    offset += bytesWritten;
  }
}

async function writeBufferChunks(handle: FileHandle, bytes: Buffer, hash: Hash): Promise<number> {
  let writtenBytes = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += ARTIFACT_STREAM_CHUNK_BYTES) {
    const end = Math.min(offset + ARTIFACT_STREAM_CHUNK_BYTES, bytes.byteLength);
    const slice = bytes.subarray(offset, end);
    hash.update(slice);
    await writeAllToHandle(handle, slice);
    writtenBytes += slice.byteLength;
  }
  return writtenBytes;
}

async function assertPrivateSourceHandle(handle: FileHandle): Promise<void> {
  const srcStat = await handle.stat();
  if (!srcStat.isFile() || srcStat.nlink !== 1) {
    throw new Error('Unsafe artifact source file');
  }
  if ((srcStat.mode & 0o077) !== 0) {
    throw new Error('Unsafe artifact source file');
  }
}

async function copyFileChunks(sourceHandle: FileHandle, targetHandle: FileHandle, hash: Hash): Promise<number> {
  let writtenBytes = 0;
  const chunk = Buffer.allocUnsafe(ARTIFACT_STREAM_CHUNK_BYTES);
  while (true) {
    const { bytesRead } = await sourceHandle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    const slice = chunk.subarray(0, bytesRead);
    hash.update(slice);
    await writeAllToHandle(targetHandle, slice);
    writtenBytes += bytesRead;
  }
  return writtenBytes;
}

async function writeFilePathChunks(targetHandle: FileHandle, filePath: string, hash: Hash): Promise<number> {
  const sourceHandle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    await assertPrivateSourceHandle(sourceHandle);
    return await copyFileChunks(sourceHandle, targetHandle, hash);
  } finally {
    await sourceHandle.close();
  }
}

export async function writeArtifactTempPayload(params: {
  tempPath: string;
  bytes?: Buffer;
  filePath?: string;
  onAfterWrite: () => Promise<void>;
  onAfterSync: () => Promise<void>;
}): Promise<{ originalHash: string; writtenBytes: number }> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  try {
    const writeHash = createHash('sha256');
    const file = await open(params.tempPath, flags, 0o600);
    try {
      const writtenBytes = Buffer.isBuffer(params.bytes)
        ? await writeBufferChunks(file, params.bytes, writeHash)
        : await writeFilePathChunks(file, params.filePath!, writeHash);
      const originalHash = writeHash.digest('hex');
      await params.onAfterWrite();
      await file.sync();
      await params.onAfterSync();
      return { originalHash, writtenBytes };
    } finally {
      await file.close();
    }
  } catch (error) {
    try { await unlink(params.tempPath); } catch { /* absent after an earlier failure */ }
    throw error;
  }
}

async function streamHashFromHandle(handle: FileHandle): Promise<{ bytes: number; sha256: string }> {
  const readHash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(ARTIFACT_STREAM_CHUNK_BYTES);
  let bytes = 0;
  while (true) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) break;
    readHash.update(chunk.subarray(0, bytesRead));
    bytes += bytesRead;
  }
  return { bytes, sha256: readHash.digest('hex') };
}

export async function verifyPublishedArtifactBlob(
  finalPath: string,
  expectedBytes: number,
  expectedHash: string,
): Promise<number> {
  const stat = await lstat(finalPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new Error('Unsafe published artifact');
  }
  const verifyHandle = await open(finalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let verified: { bytes: number; sha256: string };
  try {
    const opened = await verifyHandle.stat();
    const sameFile = opened.isFile() && opened.nlink === 1;
    const sameInode = opened.dev === stat.dev && opened.ino === stat.ino;
    if (!sameFile || !sameInode) {
      throw new Error('Unsafe published artifact');
    }
    verified = await streamHashFromHandle(verifyHandle);
  } finally {
    await verifyHandle.close();
  }
  if (verified.bytes !== expectedBytes || verified.sha256 !== expectedHash) {
    throw new Error('Published artifact integrity check failed');
  }
  return verified.bytes;
}
