import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, type Stats } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';
import { verifyAndHashRegularFile, type FileDigestAndStat } from './appleevent-runner.ts';

export type AtomicStageErrorCode = 'UNSAFE_STAGING_DIRECTORY' | 'STAGED_FILE_MISMATCH';

export class AtomicStageError extends Error {
  readonly code: AtomicStageErrorCode;

  constructor(code: AtomicStageErrorCode, message: string) {
    super(message);
    this.name = 'AtomicStageError';
    this.code = code;
  }
}

export interface StageImmutableFileOptions {
  readonly targetPath: string;
  readonly bytes: Buffer;
  readonly expectedSha256: string;
  readonly alignTwoSecondMtime?: boolean;
  readonly writeFile?: (handle: FileHandle, bytes: Buffer) => Promise<void>;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

function isPrivateOwnedDirectory(stat: Stats): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if ((stat.mode & 0o077) !== 0) return false;
  const currentUid = process.getuid?.();
  return currentUid === undefined || stat.uid === currentUid;
}

export async function ensurePrivateStagingDirectory(dirPath: string): Promise<string> {
  if (!path.isAbsolute(dirPath)) {
    throw new AtomicStageError('UNSAFE_STAGING_DIRECTORY', `Staging directory must be absolute: ${dirPath}`);
  }
  const resolved = path.resolve(dirPath);
  await mkdir(resolved, { mode: 0o700, recursive: true }).catch((error: unknown) => {
    if (!isErrnoCode(error, 'EEXIST')) throw error;
  });
  const stat = await lstat(resolved);
  if (!isPrivateOwnedDirectory(stat)) {
    throw new AtomicStageError('UNSAFE_STAGING_DIRECTORY', `Unsafe staging directory: ${resolved}`);
  }
  const canonical = await realpath(resolved);
  if (canonical !== dirPath) {
    throw new AtomicStageError('UNSAFE_STAGING_DIRECTORY', `Staging directory alias mismatch: ${dirPath}`);
  }
  return canonical;
}

async function writeTempPayload(
  tempPath: string,
  options: StageImmutableFileOptions,
): Promise<void> {
  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_WRONLY |
    (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await open(tempPath, flags, 0o600);
  try {
    const writer = options.writeFile ?? ((file, data) => file.writeFile(data));
    await writer(handle, options.bytes);
    if (options.alignTwoSecondMtime) {
      const stamp = new Date(Math.floor(Date.now() / 2000) * 2000);
      await handle.utimes(stamp, stamp);
    }
    await handle.chmod(0o400);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncParentDirectory(dirPath: string): Promise<void> {
  const dirHandle = await open(dirPath, fsConstants.O_RDONLY);
  try {
    await dirHandle.sync();
  } finally {
    await dirHandle.close();
  }
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  await unlink(filePath).catch((error: unknown) => {
    if (!isErrnoCode(error, 'ENOENT')) throw error;
  });
}

export async function stageImmutableFile(
  options: StageImmutableFileOptions,
): Promise<FileDigestAndStat> {
  if (sha256Hex(options.bytes) !== options.expectedSha256) {
    throw new AtomicStageError('STAGED_FILE_MISMATCH', `Source bytes digest mismatch for ${options.targetPath}`);
  }
  const parentDir = path.dirname(options.targetPath);
  const tempPath = path.join(parentDir, `.${path.basename(options.targetPath)}.${randomUUID()}.tmp`);
  try {
    await writeTempPayload(tempPath, options);
    await link(tempPath, options.targetPath).catch((error: unknown) => {
      if (!isErrnoCode(error, 'EEXIST')) throw error;
    });
  } finally {
    await unlinkIfPresent(tempPath);
  }
  await syncParentDirectory(parentDir);
  const verified = await verifyAndHashRegularFile(options.targetPath);
  if (verified.canonicalPath !== options.targetPath || verified.sha256 !== options.expectedSha256) {
    throw new AtomicStageError('STAGED_FILE_MISMATCH', `Staged file digest mismatch for ${options.targetPath}`);
  }
  return verified;
}
