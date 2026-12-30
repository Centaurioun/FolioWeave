import { randomBytes, randomUUID } from 'node:crypto';
import { constants, lstatSync, unlinkSync } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { assertWriterFenceToken, isProjectWriterAuthorityError, type WriterFenceToken } from './writer-authority.ts';

export type PrivateFileMode = 0o600 | 0o400;

export interface OwnedFileIdentity {
  readonly path: string;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

export interface AtomicReplaceOptions {
  readonly mode?: PrivateFileMode;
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
  writeOwnedFile(targetPath: string, data: Buffer | string, options?: { readonly mode?: PrivateFileMode }): Promise<OwnedFileIdentity>;
  unlinkOwnedFile(identity: OwnedFileIdentity): Promise<boolean>;
  unlinkOwnedFileSync(identity: OwnedFileIdentity): boolean;
}

export interface OwnedTokenFileController {
  write(token: string): Promise<OwnedFileIdentity>;
  cleanup(): Promise<void>;
  cleanupSync(): void;
}

export class AuxiliaryFileLockError extends Error {
  readonly phase: 'acquire' | 'release';

  constructor(phase: 'acquire' | 'release', message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AuxiliaryFileLockError';
    this.phase = phase;
  }
}

interface InodeIdentity {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

interface StatLike {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  readonly mode: number;
  readonly uid: number;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
  readonly nlink: number;
}

interface AuxiliaryFsContext {
  readonly assertFence: () => void;
}

interface ParentDirectoryPolicy {
  readonly directory: string;
  readonly requireCanonicalParent: boolean;
}

interface TempCleanupTarget {
  readonly tempPath: string;
  readonly identity: InodeIdentity;
  readonly publishedPath?: string;
}

interface TempStageRequest {
  readonly tempPath: string;
  readonly data: Buffer | string;
  readonly mode: PrivateFileMode;
  readonly swallowCleanupError: boolean;
  readonly onFault?: (point: PublishImmutableFaultPoint, tempPath: string) => void | Promise<void>;
}

interface TempPathSpec {
  readonly directory: string;
  readonly targetPath: string;
  readonly tempPrefix?: string;
}

interface RenameStagedRequest {
  readonly tempPath: string;
  readonly targetPath: string;
  readonly identity: InodeIdentity;
  readonly options: AtomicReplaceOptions;
}

interface ImmutableLinkRequest {
  readonly tempPath: string;
  readonly finalPath: string;
  readonly allowExisting: boolean;
}

interface LockRecord {
  readonly path: string;
  readonly identity: InodeIdentity;
  readonly nonce: string;
}

interface LockPayload {
  readonly pid?: number;
  readonly nonce?: string;
}

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const EXCLUSIVE_WRITE_FLAGS = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW;
const IGNORED_DIR_SYNC_CODES = new Set(['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS']);
const facadeTokens = new WeakMap<FencedAuxiliaryFs, WriterFenceToken>();
const noopFault = (): void => undefined;

function assertAbsolutePath(filePath: string): void {
  if (!path.isAbsolute(filePath)) {
    throw new Error('AUXILIARY_FS_PATH_MUST_BE_ABSOLUTE');
  }
}

function assertPrivateMode(mode: number): asserts mode is PrivateFileMode {
  if (mode !== 0o600 && mode !== 0o400) {
    throw new Error('AUXILIARY_FS_MODE_INVALID');
  }
}

function isOwnedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

function isRegularFile(stat: StatLike): boolean {
  return stat.isFile() && !stat.isSymbolicLink();
}

function matchesInode(stat: StatLike, identity: InodeIdentity): boolean {
  return stat.dev === identity.dev && stat.ino === identity.ino;
}

function matchesOwnedFile(stat: StatLike, identity: InodeIdentity): boolean {
  return isRegularFile(stat) && matchesInode(stat, identity);
}

function isPrivateDirectoryStat(stat: StatLike): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if ((stat.mode & 0o077) !== 0) return false;
  return isOwnedByCurrentUser(stat.uid);
}

async function ensurePrivateParentDirectory(
  context: AuxiliaryFsContext,
  policy: ParentDirectoryPolicy,
): Promise<string> {
  context.assertFence();
  await mkdir(policy.directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(policy.directory);
  if (!isPrivateDirectoryStat(stat)) {
    throw new Error('AUXILIARY_FS_DIRECTORY_UNSAFE');
  }
  const canonical = await realpath(policy.directory);
  if (policy.requireCanonicalParent && canonical !== policy.directory) {
    throw new Error('AUXILIARY_FS_DIRECTORY_UNSAFE');
  }
  return canonical;
}

async function syncDirectory(directory: string): Promise<void> {
  const dirHandle = await open(directory, constants.O_RDONLY | NOFOLLOW);
  try {
    await syncDirectoryHandle(dirHandle);
  } finally {
    await dirHandle.close();
  }
}

async function syncDirectoryHandle(dirHandle: FileHandle): Promise<void> {
  try {
    await dirHandle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!IGNORED_DIR_SYNC_CODES.has(String(code))) throw error;
  }
}

async function safeCloseHandle(handle: FileHandle): Promise<void> {
  try {
    await handle.close();
  } catch {
    /* handle may already be closed */
  }
}

async function statIfExists(filePath: string): Promise<StatLike | null> {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return null;
    throw error;
  }
}

function statIfExistsSync(filePath: string): StatLike | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return null;
    throw error;
  }
}

async function unlinkIfExists(filePath: string): Promise<boolean> {
  try {
    await unlink(filePath);
    return true;
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return false;
    throw error;
  }
}

function unlinkIfExistsSync(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return false;
    throw error;
  }
}

async function matchesPublishedTarget(target: TempCleanupTarget): Promise<boolean> {
  if (!target.publishedPath) return false;
  const published = await statIfExists(target.publishedPath);
  return published !== null && matchesOwnedFile(published, target.identity);
}

async function unlinkOwnedTempUnfenced(target: TempCleanupTarget): Promise<void> {
  const current = await statIfExists(target.tempPath);
  if (!current || !matchesOwnedFile(current, target.identity)) return;
  if (current.nlink === 1) {
    await unlinkIfExists(target.tempPath);
    return;
  }
  if (current.nlink === 2 && (await matchesPublishedTarget(target))) {
    await unlinkIfExists(target.tempPath);
  }
}

async function writeAndSyncHandle(handle: FileHandle, request: TempStageRequest): Promise<void> {
  const fault = request.onFault ?? noopFault;
  await fault('before-temp-write', request.tempPath);
  await handle.writeFile(request.data);
  await fault('after-temp-write', request.tempPath);
  await fault('before-temp-chmod', request.tempPath);
  if (request.mode === 0o400) await handle.chmod(0o400);
  await fault('after-temp-chmod', request.tempPath);
  await fault('before-temp-sync', request.tempPath);
  await handle.sync();
  await fault('after-temp-sync', request.tempPath);
  await handle.close();
}

async function cleanupStagedTemp(target: TempCleanupTarget, swallowError: boolean): Promise<void> {
  if (swallowError) {
    await unlinkOwnedTempUnfenced(target).catch(() => undefined);
    return;
  }
  await unlinkOwnedTempUnfenced(target);
}

async function stageTempFile(context: AuxiliaryFsContext, request: TempStageRequest): Promise<InodeIdentity> {
  context.assertFence();
  const handle = await open(request.tempPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
  let identity: InodeIdentity | undefined;
  try {
    const st = await handle.stat();
    identity = { dev: st.dev, ino: st.ino };
    await writeAndSyncHandle(handle, request);
    return identity;
  } catch (error) {
    await safeCloseHandle(handle);
    if (identity) {
      await cleanupStagedTemp({ tempPath: request.tempPath, identity }, request.swallowCleanupError);
    }
    throw error;
  }
}

function buildTempFilePath(spec: TempPathSpec): string {
  const name = spec.tempPrefix
    ? `${spec.tempPrefix}${randomUUID()}.tmp`
    : `${path.basename(spec.targetPath)}.${randomUUID()}.tmp`;
  return path.join(spec.directory, name);
}

async function renameStagedFile(context: AuxiliaryFsContext, request: RenameStagedRequest): Promise<void> {
  try {
    if (request.options.onBeforeRename) await request.options.onBeforeRename(request.tempPath);
    context.assertFence();
    await rename(request.tempPath, request.targetPath);
  } catch (error) {
    await cleanupStagedTemp({ tempPath: request.tempPath, identity: request.identity }, true);
    throw error;
  }
}

async function atomicReplaceFile(
  context: AuxiliaryFsContext,
  targetPath: string,
  data: Buffer | string,
  options: AtomicReplaceOptions = {},
): Promise<OwnedFileIdentity> {
  assertAbsolutePath(targetPath);
  const mode = options.mode ?? 0o600;
  assertPrivateMode(mode);
  const dir = path.dirname(targetPath);
  await ensurePrivateParentDirectory(context, { directory: dir, requireCanonicalParent: false });
  const tempPath = buildTempFilePath({ directory: dir, targetPath, tempPrefix: options.tempPrefix });
  const staged = await stageTempFile(context, { tempPath, data, mode, swallowCleanupError: true });
  await renameStagedFile(context, { tempPath, targetPath, identity: staged, options });
  if (options.onAfterRename) await options.onAfterRename(targetPath);
  await syncDirectory(dir);
  return { path: targetPath, dev: staged.dev, ino: staged.ino };
}

async function linkStagedImmutable(
  context: AuxiliaryFsContext,
  request: ImmutableLinkRequest,
): Promise<boolean> {
  context.assertFence();
  try {
    await link(request.tempPath, request.finalPath);
    return false;
  } catch (error) {
    if (request.allowExisting && isErrnoCode(error, 'EEXIST')) return true;
    throw error;
  }
}

async function publishImmutableFile(
  context: AuxiliaryFsContext,
  targetPath: string,
  data: Buffer,
  options: PublishImmutableOptions = {},
): Promise<PublishImmutableResult> {
  assertAbsolutePath(targetPath);
  const policy: ParentDirectoryPolicy = {
    directory: path.dirname(targetPath),
    requireCanonicalParent: options.requireCanonicalParent === true,
  };
  const canonicalDir = await ensurePrivateParentDirectory(context, policy);
  const finalPath = path.join(canonicalDir, path.basename(targetPath));
  const tempPath = path.join(canonicalDir, `${options.tempPrefix ?? '.'}${randomUUID()}.tmp`);
  const tempIdentity = await stageTempFile(context, {
    tempPath,
    data,
    mode: 0o400,
    swallowCleanupError: false,
    onFault: options.onFault,
  });

  let existed = false;
  try {
    if (options.onFault) await options.onFault('before-link', tempPath);
    existed = await linkStagedImmutable(context, {
      tempPath,
      finalPath,
      allowExisting: options.allowExisting === true,
    });
    const cleanupTarget: TempCleanupTarget = {
      tempPath,
      identity: tempIdentity,
      publishedPath: existed ? undefined : finalPath,
    };
    await unlinkOwnedTempUnfenced(cleanupTarget);
    await syncDirectory(canonicalDir);
    const publishedStat = await lstat(finalPath);
    return { path: finalPath, directory: canonicalDir, dev: publishedStat.dev, ino: publishedStat.ino, existed };
  } catch (error) {
    const cleanupTarget: TempCleanupTarget = {
      tempPath,
      identity: tempIdentity,
      publishedPath: existed ? undefined : finalPath,
    };
    await cleanupStagedTemp(cleanupTarget, true);
    throw error;
  }
}

async function prepareLockDirectory(context: AuxiliaryFsContext, directory: string): Promise<void> {
  try {
    await ensurePrivateParentDirectory(context, { directory, requireCanonicalParent: false });
  } catch (error) {
    if (isProjectWriterAuthorityError(error)) throw error;
    throw new AuxiliaryFileLockError('acquire', 'AUXILIARY_FILE_LOCK_DIRECTORY_UNSAFE', { cause: error });
  }
}

async function openExclusiveLockFile(context: AuxiliaryFsContext, lockPath: string): Promise<FileHandle> {
  context.assertFence();
  try {
    return await open(lockPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
  } catch (error) {
    throw new AuxiliaryFileLockError('acquire', 'AUXILIARY_FILE_LOCK_UNAVAILABLE', { cause: error });
  }
}

async function acquireLockRecord(context: AuxiliaryFsContext, lockPath: string): Promise<LockRecord> {
  const nonce = randomBytes(16).toString('hex');
  const handle = await openExclusiveLockFile(context, lockPath);
  let identity: InodeIdentity | undefined;
  try {
    const st = await handle.stat();
    identity = { dev: st.dev, ino: st.ino };
    await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }));
    await handle.sync();
    await handle.close();
    return { path: lockPath, identity, nonce };
  } catch (error) {
    await safeCloseHandle(handle);
    if (identity) await cleanupStagedTemp({ tempPath: lockPath, identity }, true);
    throw new AuxiliaryFileLockError('acquire', 'AUXILIARY_FILE_LOCK_WRITE_FAILED', { cause: error });
  }
}

async function readOwnedLockPayload(record: LockRecord): Promise<LockPayload> {
  const readHandle = await open(record.path, constants.O_RDONLY | NOFOLLOW);
  try {
    const openedStat = await readHandle.stat();
    if (!matchesInode(openedStat, record.identity)) {
      throw new Error('lock-owner-changed');
    }
    return JSON.parse(await readHandle.readFile('utf8')) as LockPayload;
  } finally {
    await readHandle.close();
  }
}

async function verifyLockOwnership(record: LockRecord): Promise<void> {
  const currentStat = await lstat(record.path);
  if (!matchesOwnedFile(currentStat, record.identity)) {
    throw new Error('lock-owner-changed');
  }
  const payload = await readOwnedLockPayload(record);
  if (payload.pid !== process.pid || payload.nonce !== record.nonce) {
    throw new Error('lock-owner-changed');
  }
}

async function verifyLockOwnershipForRelease(record: LockRecord): Promise<void> {
  try {
    await verifyLockOwnership(record);
  } catch (error) {
    if (isProjectWriterAuthorityError(error)) throw error;
    throw new AuxiliaryFileLockError('release', 'AUXILIARY_FILE_LOCK_RELEASE_FAILED', { cause: error });
  }
}

async function releaseLockRecord(
  context: AuxiliaryFsContext,
  record: LockRecord,
  options: FencedFileLockOptions,
): Promise<void> {
  if (options.onBeforeRelease) await options.onBeforeRelease(record.path);
  await verifyLockOwnershipForRelease(record);
  context.assertFence();
  try {
    await unlink(record.path);
  } catch (error) {
    throw new AuxiliaryFileLockError('release', 'AUXILIARY_FILE_LOCK_UNLINK_FAILED', { cause: error });
  }
}

async function runWithFencedFileLock<T>(
  context: AuxiliaryFsContext,
  lockPath: string,
  fn: () => Promise<T>,
  options: FencedFileLockOptions = {},
): Promise<T> {
  assertAbsolutePath(lockPath);
  await prepareLockDirectory(context, path.dirname(lockPath));
  const record = await acquireLockRecord(context, lockPath);
  if (options.onAfterAcquire) await options.onAfterAcquire(lockPath);
  try {
    return await fn();
  } finally {
    await releaseLockRecord(context, record, options);
  }
}

async function unlinkOwnedFileAsync(context: AuxiliaryFsContext, identity: OwnedFileIdentity): Promise<boolean> {
  assertAbsolutePath(identity.path);
  context.assertFence();
  const current = await statIfExists(identity.path);
  if (!current || !matchesOwnedFile(current, identity)) return false;
  context.assertFence();
  return unlinkIfExists(identity.path);
}

function unlinkOwnedFileBlocking(context: AuxiliaryFsContext, identity: OwnedFileIdentity): boolean {
  assertAbsolutePath(identity.path);
  context.assertFence();
  const current = statIfExistsSync(identity.path);
  if (!current || !matchesOwnedFile(current, identity)) return false;
  context.assertFence();
  return unlinkIfExistsSync(identity.path);
}

function buildAuxiliaryFs(assertFence: () => void): FencedAuxiliaryFs {
  const context: AuxiliaryFsContext = { assertFence };
  const facade: FencedAuxiliaryFs = {
    atomicReplace: (targetPath, data, options) => atomicReplaceFile(context, targetPath, data, options),
    publishImmutable: (targetPath, data, options) => publishImmutableFile(context, targetPath, data, options),
    withFencedFileLock: (lockPath, fn, options) => runWithFencedFileLock(context, lockPath, fn, options),
    writeOwnedFile: (targetPath, data, options = {}) =>
      atomicReplaceFile(context, targetPath, data, { mode: options.mode ?? 0o600 }),
    unlinkOwnedFile: (identity) => unlinkOwnedFileAsync(context, identity),
    unlinkOwnedFileSync: (identity) => unlinkOwnedFileBlocking(context, identity),
  };
  return Object.freeze(facade);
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

function safeUnlinkOwnedSync(auxiliaryFs: FencedAuxiliaryFs, handle: OwnedFileIdentity): void {
  try {
    auxiliaryFs.unlinkOwnedFileSync(handle);
  } catch {
    /* ignore if already removed or invalidated */
  }
}

/** Manage a single owned file (such as local-api-token) with fenced write and idempotent pre-release cleanup. */
export function createOwnedTokenFileController(
  auxiliaryFs: FencedAuxiliaryFs,
  filePath: string,
): OwnedTokenFileController {
  let identity: OwnedFileIdentity | null = null;
  const takeIdentity = (): OwnedFileIdentity | null => {
    const handle = identity;
    identity = null;
    return handle;
  };
  return {
    async write(token: string): Promise<OwnedFileIdentity> {
      identity = await auxiliaryFs.writeOwnedFile(filePath, `${token}\n`, { mode: 0o600 });
      return identity;
    },
    async cleanup(): Promise<void> {
      const handle = takeIdentity();
      if (handle) await auxiliaryFs.unlinkOwnedFile(handle).catch(() => undefined);
    },
    cleanupSync(): void {
      const handle = takeIdentity();
      if (handle) safeUnlinkOwnedSync(auxiliaryFs, handle);
    },
  };
}

/** Narrow unfenced fallback used only when standalone unit tests omit auxiliaryFs. */
export function createStandaloneAuxiliaryFsFallback(): FencedAuxiliaryFs {
  return buildAuxiliaryFs(() => undefined);
}
