import crypto from 'node:crypto';
import path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import multer from 'multer';
import type { UploadedFileRecord } from '../../packages/contracts/src/index.ts';
import type { LocalArtifactStore } from './artifact-store.ts';

export const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024; // 25 MB max upload size
export const MAX_UPLOAD_FILES = 5;

async function writeAllToHandle(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset);
    if (bytesWritten <= 0) throw new Error('Short write to temporary upload file');
    offset += bytesWritten;
  }
}

export async function ensurePrivateUploadDir(dirPath: string): Promise<string> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const stat = await lstat(dirPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Unsafe upload temporary directory');
  }
  if ((stat.mode & 0o077) !== 0) {
    await chmod(dirPath, 0o700);
  }
  return dirPath;
}

export function createPrivateDiskUploadStorage(uploadTmpDir: string): multer.StorageEngine {
  return {
    _handleFile(_req, file, cb) {
      const filename = `.upload-${crypto.randomUUID()}.tmp`;
      const tempPath = path.join(uploadTmpDir, filename);
      void (async () => {
        let handle: FileHandle | null = null;
        try {
          await ensurePrivateUploadDir(uploadTmpDir);
          handle = await open(
            tempPath,
            fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
            0o600,
          );
          let size = 0;
          for await (const rawChunk of file.stream) {
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            await writeAllToHandle(handle, chunk);
            size += chunk.byteLength;
          }
          await handle.close();
          handle = null;
          cb(null, {
            destination: uploadTmpDir,
            filename,
            path: tempPath,
            size,
          });
        } catch (error) {
          if (handle) {
            try { await handle.close(); } catch { /* ignore */ }
          }
          try { await unlink(tempPath); } catch { /* ignore */ }
          cb(error as Error);
        }
      })();
    },
    _removeFile(_req, file, cb) {
      const filePath = file.path;
      if (!filePath) {
        cb(null);
        return;
      }
      void unlink(filePath).then(
        () => cb(null),
        (err) => {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') cb(null);
          else cb(err);
        },
      );
    },
  };
}

export async function createPrivateDiskUploader(
  dataRoot: string,
  readOnly: boolean,
): Promise<multer.Multer> {
  const uploadTmpDir = readOnly
    ? path.join(dataRoot, 'upload-tmp')
    : await ensurePrivateUploadDir(path.join(dataRoot, 'upload-tmp'));
  return multer({
    storage: createPrivateDiskUploadStorage(uploadTmpDir),
    limits: {
      fileSize: MAX_UPLOAD_FILE_BYTES,
      files: MAX_UPLOAD_FILES,
    },
  });
}

export async function cleanupUploadTempFile(tempPath: string | undefined): Promise<void> {
  if (!tempPath) return;
  try {
    await unlink(tempPath);
  } catch {
    /* already cleaned up */
  }
}

export async function persistCommittedSourceArtifactHelper(params: {
  artifactStore: LocalArtifactStore;
  assertWritable: () => void;
  isWriterAuthorityError: (err: unknown) => boolean;
  projectId: string;
  file: UploadedFileRecord;
  source: Buffer | { filePath: string };
}): Promise<{
  artifact: Awaited<ReturnType<LocalArtifactStore['putSource']>> | null;
  artifactStorage:
    | { status: 'stored'; artifactId: string; alreadyPresent?: boolean }
    | { status: 'failed'; retryable: boolean; error: string };
}> {
  const { artifactStore, assertWritable, isWriterAuthorityError, projectId, file, source } = params;
  try {
    const existing = (await artifactStore.list()).find(
      (item) =>
        item.kind === 'source' &&
        item.projectId === projectId &&
        item.sha256 === file.sha256 &&
        item.sizeBytes === file.sizeBytes,
    );
    if (existing) {
      return {
        artifact: existing,
        artifactStorage: {
          status: 'stored',
          artifactId: existing.artifactId,
          alreadyPresent: true,
        },
      };
    }
    assertWritable();
    const artifact = Buffer.isBuffer(source)
      ? await artifactStore.putSource({ projectId, bytes: source })
      : await artifactStore.putSource({ projectId, filePath: source.filePath });
    if (artifact.sha256 !== file.sha256 || artifact.sizeBytes !== file.sizeBytes) {
      throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
    }
    return {
      artifact,
      artifactStorage: {
        status: 'stored',
        artifactId: artifact.artifactId,
        alreadyPresent: false,
      },
    };
  } catch (err) {
    if (isWriterAuthorityError(err)) throw err;
    const message = (err as Error).message;
    return {
      artifact: null,
      artifactStorage: {
        status: 'failed',
        retryable: !/poisoned/i.test(message),
        error: message,
      },
    };
  }
}
