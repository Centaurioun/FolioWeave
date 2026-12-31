import { createHash, type Hash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from 'node:fs';
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const STREAM_CHUNK_BYTES = 64 * 1024;
const HASH = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function validatePutArtifactInput(input: {
  projectId: string;
  bytes?: Buffer;
  sourceFilePath?: string;
  validationStatus?: 'unverified' | 'structural';
}): { hasBytes: boolean } {
  const hasBytes = Buffer.isBuffer(input.bytes);
  const hasSourceFile = typeof input.sourceFilePath === 'string' && input.sourceFilePath.length > 0;
  if (!input.projectId || input.projectId.length > 128) throw new Error('Invalid artifact input');
  if (hasBytes === hasSourceFile) throw new Error('Invalid artifact input');
  if (hasSourceFile && !isAbsolute(input.sourceFilePath!)) {
    throw new Error('Artifact source file path must be absolute');
  }
  const status = input.validationStatus;
  if (status !== undefined && status !== 'unverified' && status !== 'structural') {
    throw new Error('Native-app-verified status requires validated native proof evidence');
  }
  return { hasBytes };
}

export async function unlinkQuietly(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // Ignore absent temp file after earlier failure.
  }
}

export function isSafeRegularFileStat(stat: Stats, requirePrivateMode = false): boolean {
  if (!stat.isFile()) return false;
  if (stat.isSymbolicLink()) return false;
  if (stat.nlink !== 1) return false;
  if (requirePrivateMode && (stat.mode & 0o077) !== 0) return false;
  return true;
}

export function hasMatchingOpenFileIdentity(before: Stats, after: Stats): boolean {
  if (!after.isFile()) return false;
  if (after.nlink !== 1) return false;
  if (before.dev !== after.dev) return false;
  return before.ino === after.ino;
}

export async function streamBufferToHandle(
  file: FileHandle,
  bytes: Buffer,
  hasher: Hash,
): Promise<number> {
  let writtenBytes = 0;
  for (let offset = 0; offset < bytes.length; offset += STREAM_CHUNK_BYTES) {
    const end = Math.min(offset + STREAM_CHUNK_BYTES, bytes.length);
    const chunk = bytes.subarray(offset, end);
    hasher.update(chunk);
    await file.write(chunk, 0, chunk.length);
    writtenBytes += chunk.length;
  }
  return writtenBytes;
}

async function copyHandleChunks(
  srcHandle: FileHandle,
  dstHandle: FileHandle,
  hasher: Hash,
): Promise<number> {
  const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  let writtenBytes = 0;
  while (true) {
    const { bytesRead } = await srcHandle.read(chunkBuf, 0, STREAM_CHUNK_BYTES, null);
    if (bytesRead === 0) break;
    const slice = chunkBuf.subarray(0, bytesRead);
    hasher.update(slice);
    await dstHandle.write(slice, 0, bytesRead);
    writtenBytes += bytesRead;
  }
  return writtenBytes;
}

export async function streamSourceFileToHandle(
  dstHandle: FileHandle,
  sourcePath: string,
  hasher: Hash,
): Promise<number> {
  const srcBefore = await lstat(sourcePath);
  if (!isSafeRegularFileStat(srcBefore, true)) {
    throw new Error('Unsafe artifact upload source file');
  }
  const srcHandle = await open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const srcAfter = await srcHandle.stat();
    if (!hasMatchingOpenFileIdentity(srcBefore, srcAfter)) {
      throw new Error('Artifact upload source file changed during read');
    }
    return await copyHandleChunks(srcHandle, dstHandle, hasher);
  } finally {
    await srcHandle.close();
  }
}

async function hashHandleStreaming(handle: FileHandle): Promise<{ sizeBytes: number; sha256: string }> {
  const hasher = createHash('sha256');
  const chunkBuf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  let totalBytes = 0;
  while (true) {
    const { bytesRead } = await handle.read(chunkBuf, 0, STREAM_CHUNK_BYTES, null);
    if (bytesRead === 0) break;
    hasher.update(chunkBuf.subarray(0, bytesRead));
    totalBytes += bytesRead;
  }
  return { sizeBytes: totalBytes, sha256: hasher.digest('hex') };
}

export async function verifyFileStreaming(
  filePath: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<{ sizeBytes: number; sha256: string }> {
  const before = await lstat(filePath);
  if (!isSafeRegularFileStat(before, false)) {
    throw new Error('Unsafe published artifact');
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (!hasMatchingOpenFileIdentity(before, after)) {
      throw new Error('Artifact object changed during verification');
    }
    const actual = await hashHandleStreaming(handle);
    if (actual.sizeBytes !== expectedSize || actual.sha256 !== expectedSha256) {
      throw new Error('Published artifact integrity check failed');
    }
    return actual;
  } finally {
    await handle.close();
  }
}

export function readVerifiedObjectSync(
  objectFilePath: string,
  expectedSize: number,
  expectedSha256: string,
): Buffer {
  const before = lstatSync(objectFilePath);
  if (!isSafeRegularFileStat(before, true)) {
    throw new Error('Unsafe artifact object');
  }
  const fd = openSync(objectFilePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    const after = fstatSync(fd);
    if (!hasMatchingOpenFileIdentity(before, after)) {
      throw new Error('Artifact object changed during read');
    }
    bytes = readFileSync(fd);
  } finally {
    closeSync(fd);
  }
  if (bytes.length !== expectedSize || HASH(bytes) !== expectedSha256) {
    throw new Error('Artifact integrity check failed');
  }
  return bytes;
}

function isValidRegularSize(st: Stats): boolean {
  if (!st.isFile() || st.isSymbolicLink()) return false;
  return Number.isSafeInteger(st.size) && st.size >= 0;
}

function measureRetainedFileBytes(objectFilePath: string, fallbackSizeBytes: number): number {
  try {
    const st = lstatSync(objectFilePath);
    if (isValidRegularSize(st)) return Math.max(st.size, fallbackSizeBytes);
  } catch {
    // Keep conservative fallbackSizeBytes when stat fails.
  }
  return fallbackSizeBytes;
}

export async function unlinkArtifactObjectBestEffort(
  objectFilePath: string,
  fallbackSizeBytes: number,
  beforeUnlink?: () => void,
): Promise<{ unlinked: boolean; retainedBytes: number }> {
  try {
    beforeUnlink?.();
    await unlink(objectFilePath);
    return { unlinked: true, retainedBytes: 0 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { unlinked: true, retainedBytes: 0 };
    }
    return {
      unlinked: false,
      retainedBytes: measureRetainedFileBytes(objectFilePath, fallbackSizeBytes),
    };
  }
}
