import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { hostname as osHostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  LocalDataLeaseConflictError,
  MAX_LEASE_LOCK_BYTES,
  type LocalDataLease,
  type LocalDataLeaseDiagnostics,
} from './backup-contracts.ts';
import { ownedByCurrentUser, requireAbsolute } from './backup-fs.ts';

type LeaseDiagnosticsBase = Omit<LocalDataLeaseDiagnostics, 'status'>;

interface AcquireLeaseOptions {
  createRoot?: boolean;
  adjustRootPermissions?: boolean;
}

function hasErrnoCode(error: unknown, code: string): boolean {
  if (!error || typeof error !== 'object') return false;
  return 'code' in error && error.code === code;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  return !Array.isArray(value);
}

function isValidLockStat(stat: Stats): boolean {
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  if (!ownedByCurrentUser(stat.uid)) return false;
  return stat.size <= MAX_LEASE_LOCK_BYTES;
}

function matchesOpenedLockStat(openedStat: Stats, expectedStat: Stats): boolean {
  if (!openedStat.isFile() || openedStat.size > MAX_LEASE_LOCK_BYTES) return false;
  return openedStat.dev === expectedStat.dev && openedStat.ino === expectedStat.ino;
}

function parsePositiveSafeInteger(value: unknown): number | null {
  if (typeof value !== 'number') return null;
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function parseValidHostname(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > 255) return null;
  return value;
}

function parseValidIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

function parseJsonLeaseMetadata(raw: string, base: LeaseDiagnosticsBase): LocalDataLeaseDiagnostics | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return null;
    const pid = parsePositiveSafeInteger(parsed.pid);
    const host = parseValidHostname(parsed.hostname);
    const acquiredAt = parseValidIsoTimestamp(parsed.acquiredAt);
    if ([pid, host, acquiredAt].every((value) => value === null)) return null;
    return { ...base, pid, hostname: host, acquiredAt, status: 'parsed-json' };
  } catch {
    return null;
  }
}

function parseLeasePayload(raw: string, base: LeaseDiagnosticsBase): LocalDataLeaseDiagnostics {
  if (!raw) return { ...base, status: 'malformed-or-unrecognized' };
  if (/^\d{1,10}$/.test(raw)) {
    const pid = parsePositiveSafeInteger(Number(raw));
    return pid !== null
      ? { ...base, pid, status: 'legacy-pid' }
      : { ...base, status: 'malformed-or-unrecognized' };
  }
  return parseJsonLeaseMetadata(raw, base) ?? { ...base, status: 'malformed-or-unrecognized' };
}

function closeQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try { closeSync(fd); } catch { /* ignore close errors during read-only inspection */ }
}

/**
 * Read-only, symlink-safe inspection of an existing lease lock file.
 * Never modifies, breaks, unlinks, or steals the lock.
 */
export function inspectLocalDataLeaseLockFile(lockPath: string): LocalDataLeaseDiagnostics {
  const base: LeaseDiagnosticsBase = {
    code: 'EEXIST',
    lockPath,
    pid: null,
    hostname: null,
    acquiredAt: null,
  };
  let fd: number | undefined;
  try {
    const stat = lstatSync(lockPath);
    if (!isValidLockStat(stat)) return { ...base, status: 'symlink-or-nonregular' };
    fd = openSync(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!matchesOpenedLockStat(fstatSync(fd), stat)) return { ...base, status: 'symlink-or-nonregular' };
    const buf = Buffer.allocUnsafe(MAX_LEASE_LOCK_BYTES);
    const bytesRead = readSync(fd, buf, 0, MAX_LEASE_LOCK_BYTES, 0);
    const raw = buf.subarray(0, bytesRead).toString('utf8').trim();
    return parseLeasePayload(raw, base);
  } catch {
    return { ...base, status: 'unreadable' };
  } finally {
    closeQuietly(fd);
  }
}

async function resolveLeaseParent(root: string, createRoot?: boolean): Promise<string> {
  try {
    return await realpath(dirname(root));
  } catch (error) {
    if (!hasErrnoCode(error, 'ENOENT') || !createRoot) throw error;
    await mkdir(dirname(root), { recursive: true, mode: 0o700 });
    return realpath(dirname(root));
  }
}

async function readOptionalLstat(targetPath: string): Promise<Stats | undefined> {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (!hasErrnoCode(error, 'ENOENT')) throw error;
    return undefined;
  }
}

function isOwnedNonSymlinkDirectory(stat: Stats): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  return ownedByCurrentUser(stat.uid);
}

async function prepareLeaseRootDirectory(canonicalRoot: string, options: AcquireLeaseOptions): Promise<void> {
  let rootStat = await readOptionalLstat(canonicalRoot);
  if (!rootStat && options.createRoot) {
    await mkdir(canonicalRoot, { recursive: false, mode: 0o700 });
    rootStat = await lstat(canonicalRoot);
  }
  if (!rootStat) return;
  if (!isOwnedNonSymlinkDirectory(rootStat)) {
    throw new Error('Data root lease requires an owned, non-symlink directory');
  }
  if (options.adjustRootPermissions !== false && (rootStat.mode & 0o077) !== 0) {
    await chmod(canonicalRoot, 0o700);
  }
}

function openExclusiveLockFile(lockPath: string): number {
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
  try {
    return openSync(lockPath, flags, 0o600);
  } catch (error) {
    if (hasErrnoCode(error, 'EEXIST')) {
      throw new LocalDataLeaseConflictError(inspectLocalDataLeaseLockFile(lockPath));
    }
    throw error;
  }
}

async function writeLeaseMetadata(fd: number, lockPath: string): Promise<void> {
  try {
    const leaseMetadata = JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      hostname: osHostname() || 'unknown',
      acquiredAt: new Date().toISOString(),
      lockPath,
    });
    writeSync(fd, `${leaseMetadata}\n`);
    fsyncSync(fd);
    await chmod(lockPath, 0o600);
  } catch (error) {
    closeSync(fd);
    await unlink(lockPath).catch(() => undefined);
    throw error;
  }
}

function matchesLockIdentity(stat: Stats, identity: Stats): boolean {
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  return stat.dev === identity.dev && stat.ino === identity.ino;
}

function createLeaseReleaser(fd: number, lockPath: string, identity: Stats): () => void {
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    try {
      const current = lstatSync(lockPath);
      if (matchesLockIdentity(current, identity)) {
        unlinkSync(lockPath);
      }
    } catch (error) {
      if (!hasErrnoCode(error, 'ENOENT')) throw error;
    } finally {
      closeSync(fd);
    }
  };
}

/**
 * Cross-process cold-snapshot lease shared by the server entrypoint and backup/restore
 * CLI.
 *
 * Security & consistency boundary (`FW-06-005`, `FW-05-008`):
 * - Single-user local workstation model: `0700`/`0600` owner-only permissions do not
 *   isolate same-OS-account processes, privileged users, or filesystem snapshots.
 * - Local POSIX filesystem coordination only: relies on atomic `O_CREAT | O_EXCL | O_NOFOLLOW`.
 *   Network filesystems (NFS/SMB) or external writers ignoring this lease are unsupported.
 * - Existing locks are never broken or reclaimed automatically: on `EEXIST`, inspect the
 *   structured PID/hostname/timestamp/lockPath diagnostics before removing a stale lock.
 */
export async function acquireLocalDataLease(
  dataRoot: string,
  options: { createRoot?: boolean; adjustRootPermissions?: boolean } = {},
): Promise<LocalDataLease> {
  const root = requireAbsolute(dataRoot, 'data root');
  if (!basename(root)) throw new Error('Data root must not be the filesystem root');
  const parent = await resolveLeaseParent(root, options.createRoot);
  const canonicalRoot = join(parent, basename(root));
  await prepareLeaseRootDirectory(canonicalRoot, options);
  const lockPath = join(parent, `.${basename(canonicalRoot)}.folioweave-active.lock`);
  const fd = openExclusiveLockFile(lockPath);
  const identity = fstatSync(fd);
  await writeLeaseMetadata(fd, lockPath);
  const releaseSync = createLeaseReleaser(fd, lockPath, identity);
  return { lockPath, release: async () => releaseSync(), releaseSync };
}
