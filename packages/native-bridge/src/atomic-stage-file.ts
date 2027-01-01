import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import path from 'node:path';

const UNSUPPORTED_DIR_SYNC_CODES = new Set(['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS']);

export async function syncDirectory(directoryPath: string): Promise<void> {
  const dir = await open(directoryPath, fsConstants.O_RDONLY);
  try {
    try {
      await dir.sync();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!UNSUPPORTED_DIR_SYNC_CODES.has(String(code))) {
        throw error;
      }
    }
  } finally {
    await dir.close();
  }
}

export interface AtomicReadOnlyStageOptions {
  targetPath: string;
  tempPrefix: string;
  bytes: Buffer;
  alignZipMtime?: boolean;
  onAfterWrite?: () => void | Promise<void>;
}

/**
 * Stages immutable bytes into a unique hidden temporary file (0o600, O_EXCL | O_NOFOLLOW)
 * in the target's parent directory, optionally aligns mtime to two-second ZIP precision,
 * tightens permissions to 0o400, fsyncs the file, atomically publishes via link()
 * (ignoring EEXIST so retries are idempotent), unlinks the temp file in finally, and
 * fsyncs the parent directory.
 */
export async function stageReadOnlyFileAtomic(options: AtomicReadOnlyStageOptions): Promise<void> {
  const directoryPath = path.dirname(options.targetPath);
  const tempPath = path.join(directoryPath, `.${options.tempPrefix}-${process.pid}-${randomUUID()}.tmp`);
  const handle = await open(
    tempPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  let handleClosed = false;
  try {
    try {
      await handle.writeFile(options.bytes);
      await options.onAfterWrite?.();
      if (options.alignZipMtime) {
        // ZIP timestamps have two-second precision. Align before InDesign records the link.
        const stamp = new Date(Math.floor(Date.now() / 2000) * 2000);
        await handle.utimes(stamp, stamp);
      }
      await handle.chmod(0o400);
      await handle.sync();
    } finally {
      await handle.close();
      handleClosed = true;
    }
    await link(tempPath, options.targetPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') return;
      throw error;
    });
  } finally {
    if (!handleClosed) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tempPath).catch(() => undefined);
  }
  await syncDirectory(directoryPath);
}
