import { randomBytes, randomUUID } from 'node:crypto';
import { constants, lstatSync, unlinkSync } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { assertWriterFenceToken, isProjectWriterAuthorityError, type WriterFenceToken } from './writer-authority.ts';

export interface OwnedFileIdentity {
  readonly path: string;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

export interface AtomicReplaceOptions {
  readonly mode?: 0o600 | 0o400;
  readonly tempPrefix?: string;
  readonly onBeforeRename?: (tempPath: string) => void | Promise<void>;
  readonly onAfterRename?: (targetPath: string) => void | Promise<void>;
}

export type PublishImmutableFaultPoint =
  | 'before-temp-write'
  | 'after-temp-write'
  | 'before-temp-chmod'
  | 'after-temp-chmod'
  | 'before-temp-sync'
  | 'after-temp-sync'
  | 'before-link';

export interface PublishImmutableOptions {
  readonly allowExisting?: boolean;
  readonly requireCanonicalParent?: boolean;
  readonly tempPrefix?: string;
  readonly onFault?: (point: PublishImmutableFaultPoint, tempPath: string) => void | Promise<void>;
}

export interface PublishImmutableResult {
  readonly path: string;
  readonly directory: string;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly existed: boolean;
}

export interface FencedFileLockOptions {
  readonly onAfterAcquire?: (lockPath: string) => void | Promise<void>;
  readonly onBeforeRelease?: (lockPath: string) => void | Promise<void>;
}

export interface FencedAuxiliaryFs {
  atomicReplace(targetPath: string, data: Buffer | string, options?: AtomicReplaceOptions): Promise<OwnedFileIdentity>;
  publishImmutable(targetPath: string, data: Buffer, options?: PublishImmutableOptions): Promise<PublishImmutableResult>;
  withFencedFileLock<T>(lockPath: string, fn: () => Promise<T>, options?: FencedFileLockOptions): Promise<T>;
  writeOwnedFile(targetPath: string, data: Buffer | string, options?: { readonly mode?: 0o600 | 0o400 }): Promise<OwnedFileIdentity>;
  unlinkOwnedFile(identity: OwnedFileIdentity): Promise<boolean>;
  unlinkOwnedFileSync(identity: OwnedFileIdentity): boolean;
}

export class AuxiliaryFileLockError extends Error {
  readonly phase: 'acquire' | 'release';

  constructor(phase: 'acquire' | 'release', message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AuxiliaryFileLockError';
    this.phase = phase;
  }
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const IGNORED_DIR_SYNC_CODES = new Set(['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS']);
const facadeTokens = new WeakMap<FencedAuxiliaryFs, WriterFenceToken>();

function assertAbsolutePath(filePath: string): void {
  if (!path.isAbsolute(filePath)) {
    throw new Error('AUXILIARY_FS_PATH_MUST_BE_ABSOLUTE');
  }
}

function assertPrivateMode(mode: number): asserts mode is 0o600 | 0o400 {
  if (mode !== 0o600 && mode !== 0o400) {
    throw new Error('AUXILIARY_FS_MODE_INVALID');
  }
}

function isOwnedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
}

async function ensurePrivateParentDirectory(
  directory: string,
  assertFence: () => void,
  requireCanonicalParent: boolean,
): Promise<string> {
  assertFence();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || !isOwnedByCurrentUser(stat.uid)) {
    throw new Error('AUXILIARY_FS_DIRECTORY_UNSAFE');
  }
  const canonical = await realpath(directory);
  if (requireCanonicalParent && canonical !== directory) {
    throw new Error('AUXILIARY_FS_DIRECTORY_UNSAFE');
  }
  return canonical;
}

async function syncDirectory(directory: string): Promise<void> {
  const dirHandle = await open(directory, constants.O_RDONLY | NOFOLLOW);
  try {
    try {
      await dirHandle.sync();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!IGNORED_DIR_SYNC_CODES.has(String(code))) throw error;
    }
  } finally {
    await dirHandle.close();
  }
}

async function unlinkOwnedTempUnfenced(
  tempPath: string,
  identity: { readonly dev: number | bigint; readonly ino: number | bigint },
  publishedPath?: string,
): Promise<void> {
  try {
    const current = await lstat(tempPath);
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) {
      return;
    }
    if (current.nlink === 1) {
      await unlink(tempPath);
      return;
    }
    if (current.nlink !== 2 || !publishedPath) return;
    const published = await lstat(publishedPath);
    if (published.isFile() && !published.isSymbolicLink() && published.dev === identity.dev && published.ino === identity.ino) {
      await unlink(tempPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function buildAuxiliaryFs(assertFence: () => void): FencedAuxiliaryFs {
  async function atomicReplace(
    targetPath: string,
    data: Buffer | string,
    options: AtomicReplaceOptions = {},
  ): Promise<OwnedFileIdentity> {
    assertAbsolutePath(targetPath);
    const mode = options.mode ?? 0o600;
    assertPrivateMode(mode);
    const dir = path.dirname(targetPath);
    await ensurePrivateParentDirectory(dir, assertFence, false);
    const tempName = options.tempPrefix
      ? `${options.tempPrefix}${randomUUID()}.tmp`
      : `${path.basename(targetPath)}.${randomUUID()}.tmp`;
    const tempPath = path.join(dir, tempName);

    assertFence();
    const handle = await open(tempPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
    let identity: OwnedFileIdentity | undefined;
    try {
      const st = await handle.stat();
      identity = { path: targetPath, dev: st.dev, ino: st.ino };
      await handle.writeFile(data);
      if (mode === 0o400) await handle.chmod(0o400);
      await handle.sync();
      await handle.close();
    } catch (error) {
      try { await handle.close(); } catch { /* handle may already be closed */ }
      if (identity) await unlinkOwnedTempUnfenced(tempPath, identity).catch(() => undefined);
      throw error;
    }

    try {
      await options.onBeforeRename?.(tempPath);
      assertFence();
      await rename(tempPath, targetPath);
    } catch (error) {
      await unlinkOwnedTempUnfenced(tempPath, identity).catch(() => undefined);
      throw error;
    }

    await options.onAfterRename?.(targetPath);
    await syncDirectory(dir);
    return identity;
  }

  async function publishImmutable(
    targetPath: string,
    data: Buffer,
    options: PublishImmutableOptions = {},
  ): Promise<PublishImmutableResult> {
    assertAbsolutePath(targetPath);
    const rawDir = path.dirname(targetPath);
    const canonicalDir = await ensurePrivateParentDirectory(rawDir, assertFence, options.requireCanonicalParent === true);
    const finalPath = path.join(canonicalDir, path.basename(targetPath));
    const tempName = `${options.tempPrefix ?? '.'}${randomUUID()}.tmp`;
    const tempPath = path.join(canonicalDir, tempName);

    assertFence();
    const handle = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    let tempIdentity: { readonly dev: number | bigint; readonly ino: number | bigint } | undefined;
    try {
      const st = await handle.stat();
      tempIdentity = { dev: st.dev, ino: st.ino };
      await options.onFault?.('before-temp-write', tempPath);
      await handle.writeFile(data);
      await options.onFault?.('after-temp-write', tempPath);
      await options.onFault?.('before-temp-chmod', tempPath);
      await handle.chmod(0o400);
      await options.onFault?.('after-temp-chmod', tempPath);
      await options.onFault?.('before-temp-sync', tempPath);
      await handle.sync();
      await options.onFault?.('after-temp-sync', tempPath);
      await handle.close();
    } catch (error) {
      try { await handle.close(); } catch { /* handle may already be closed */ }
      if (tempIdentity) await unlinkOwnedTempUnfenced(tempPath, tempIdentity);
      throw error;
    }

    let existed = false;
    try {
      await options.onFault?.('before-link', tempPath);
      assertFence();
      try {
        await link(tempPath, finalPath);
      } catch (error) {
        if (options.allowExisting && (error as NodeJS.ErrnoException).code === 'EEXIST') {
          existed = true;
        } else {
          throw error;
        }
      }
      await unlinkOwnedTempUnfenced(tempPath, tempIdentity, existed ? undefined : finalPath);
      await syncDirectory(canonicalDir);
      const publishedStat = await lstat(finalPath);
      return {
        path: finalPath,
        directory: canonicalDir,
        dev: publishedStat.dev,
        ino: publishedStat.ino,
        existed,
      };
    } catch (error) {
      await unlinkOwnedTempUnfenced(tempPath, tempIdentity, existed ? undefined : finalPath).catch(() => undefined);
      throw error;
    }
  }

  async function withFencedFileLock<T>(
    lockPath: string,
    fn: () => Promise<T>,
    options: FencedFileLockOptions = {},
  ): Promise<T> {
    assertAbsolutePath(lockPath);
    const dir = path.dirname(lockPath);
    try {
      await ensurePrivateParentDirectory(dir, assertFence, false);
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      throw new AuxiliaryFileLockError('acquire', 'AUXILIARY_FILE_LOCK_DIRECTORY_UNSAFE', { cause: error });
    }

    const nonce = randomBytes(16).toString('hex');
    assertFence();
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
    } catch (error) {
      throw new AuxiliaryFileLockError('acquire', 'AUXILIARY_FILE_LOCK_UNAVAILABLE', { cause: error });
    }

    let lockIdentity: { readonly dev: number | bigint; readonly ino: number | bigint } | undefined;
    try {
      const st = await handle.stat();
      lockIdentity = { dev: st.dev, ino: st.ino };
      await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }));
      await handle.sync();
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => undefined);
      if (lockIdentity) await unlinkOwnedTempUnfenced(lockPath, lockIdentity).catch(() => undefined);
      throw new AuxiliaryFileLockError('acquire', 'AUXILIARY_FILE_LOCK_WRITE_FAILED', { cause: error });
    }

    await options.onAfterAcquire?.(lockPath);
    try {
      return await fn();
    } finally {
      await options.onBeforeRelease?.(lockPath);
      let currentStat;
      let currentPayload: { pid?: number; nonce?: string };
      try {
        currentStat = await lstat(lockPath);
        if (
          !currentStat.isFile() ||
          currentStat.isSymbolicLink() ||
          currentStat.dev !== lockIdentity.dev ||
          currentStat.ino !== lockIdentity.ino
        ) {
          throw new Error('lock-owner-changed');
        }
        const readHandle = await open(lockPath, constants.O_RDONLY | NOFOLLOW);
        try {
          const openedStat = await readHandle.stat();
          if (openedStat.dev !== lockIdentity.dev || openedStat.ino !== lockIdentity.ino) {
            throw new Error('lock-owner-changed');
          }
          currentPayload = JSON.parse(await readHandle.readFile('utf8')) as { pid?: number; nonce?: string };
        } finally {
          await readHandle.close();
        }
        if (currentPayload.pid !== process.pid || currentPayload.nonce !== nonce) {
          throw new Error('lock-owner-changed');
        }
      } catch (error) {
        if (isProjectWriterAuthorityError(error)) throw error;
        throw new AuxiliaryFileLockError('release', 'AUXILIARY_FILE_LOCK_RELEASE_FAILED', { cause: error });
      }
      assertFence();
      try {
        await unlink(lockPath);
      } catch (error) {
        throw new AuxiliaryFileLockError('release', 'AUXILIARY_FILE_LOCK_UNLINK_FAILED', { cause: error });
      }
    }
  }

  async function writeOwnedFile(
    targetPath: string,
    data: Buffer | string,
    options: { readonly mode?: 0o600 | 0o400 } = {},
  ): Promise<OwnedFileIdentity> {
    return atomicReplace(targetPath, data, { mode: options.mode ?? 0o600 });
  }

  async function unlinkOwnedFile(identity: OwnedFileIdentity): Promise<boolean> {
    assertAbsolutePath(identity.path);
    assertFence();
    let current;
    try {
      current = await lstat(identity.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) {
      return false;
    }
    assertFence();
    try {
      await unlink(identity.path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  function unlinkOwnedFileSync(identity: OwnedFileIdentity): boolean {
    assertAbsolutePath(identity.path);
    assertFence();
    let current;
    try {
      current = lstatSync(identity.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) {
      return false;
    }
    assertFence();
    try {
      unlinkSync(identity.path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  return Object.freeze({
    atomicReplace,
    publishImmutable,
    withFencedFileLock,
    writeOwnedFile,
    unlinkOwnedFile,
    unlinkOwnedFileSync,
  });
}

/** Create a lease-bound auxiliary filesystem facade enforced by WriterFenceToken. */
export function createFencedAuxiliaryFs(fenceToken: WriterFenceToken): FencedAuxiliaryFs {
  if (!fenceToken) {
    throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
  }
  assertWriterFenceToken(fenceToken);
  const facade = buildAuxiliaryFs(() => assertWriterFenceToken(fenceToken));
  facadeTokens.set(facade, fenceToken);
  return facade;
}

/** Verify that an injected FencedAuxiliaryFs instance is bound to the expected WriterFenceToken. */
export function assertAuxiliaryFsFenceBinding(auxiliaryFs: FencedAuxiliaryFs, expectedToken: WriterFenceToken): void {
  const bound = facadeTokens.get(auxiliaryFs);
  if (!bound || bound !== expectedToken) {
    throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
  }
}

/** Create a fail-closed read-only facade for read-only server instances. */
export function createReadOnlyAuxiliaryFs(): FencedAuxiliaryFs {
  return buildAuxiliaryFs(() => {
    throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
  });
}

/** Manage a single owned file (such as local-api-token) with fenced write and idempotent pre-release cleanup. */
export function createOwnedTokenFileController(auxiliaryFs: FencedAuxiliaryFs, filePath: string): {
  write(token: string): Promise<OwnedFileIdentity>;
  cleanup(): Promise<void>;
  cleanupSync(): void;
} {
  let identity: OwnedFileIdentity | null = null;
  return {
    async write(token: string): Promise<OwnedFileIdentity> {
      identity = await auxiliaryFs.writeOwnedFile(filePath, `${token}\n`, { mode: 0o600 });
      return identity;
    },
    async cleanup(): Promise<void> {
      const handle = identity;
      identity = null;
      if (handle) await auxiliaryFs.unlinkOwnedFile(handle).catch(() => undefined);
    },
    cleanupSync(): void {
      const handle = identity;
      identity = null;
      if (handle) {
        try {
          auxiliaryFs.unlinkOwnedFileSync(handle);
        } catch {
          /* ignore if already removed or invalidated */
        }
      }
    },
  };
}

/** Narrow unfenced fallback used only when standalone unit tests omit auxiliaryFs. */
export function createStandaloneAuxiliaryFsFallback(): FencedAuxiliaryFs {
  return buildAuxiliaryFs(() => undefined);
}
