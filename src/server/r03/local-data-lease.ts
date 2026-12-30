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

/**
 * Read-only, symlink-safe inspection of an existing lease lock file.
 * Never modifies, breaks, unlinks, or steals the lock.
 */
export function inspectLocalDataLeaseLockFile(lockPath: string): LocalDataLeaseDiagnostics {
  const base = {
    code: 'EEXIST' as const,
    lockPath,
    pid: null,
    hostname: null,
    acquiredAt: null,
  };
  let fd: number | undefined;
  try {
    const stat = lstatSync(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink() || !ownedByCurrentUser(stat.uid) || stat.size > MAX_LEASE_LOCK_BYTES) {
      return { ...base, status: 'symlink-or-nonregular' };
    }
    fd = openSync(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const openedStat = fstatSync(fd);
    if (!openedStat.isFile() || openedStat.dev !== stat.dev || openedStat.ino !== stat.ino || openedStat.size > MAX_LEASE_LOCK_BYTES) {
      return { ...base, status: 'symlink-or-nonregular' };
    }
    const buf = Buffer.allocUnsafe(MAX_LEASE_LOCK_BYTES);
    const bytesRead = readSync(fd, buf, 0, MAX_LEASE_LOCK_BYTES, 0);
    const raw = buf.subarray(0, bytesRead).toString('utf8').trim();
    if (!raw) return { ...base, status: 'malformed-or-unrecognized' };

    if (/^\d{1,10}$/.test(raw)) {
      const pid = Number(raw);
      return Number.isSafeInteger(pid) && pid > 0
        ? { ...base, pid, status: 'legacy-pid' }
        : { ...base, status: 'malformed-or-unrecognized' };
    }

    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const pid = typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
        const host = typeof parsed.hostname === 'string' && parsed.hostname.length > 0 && parsed.hostname.length <= 255
          ? parsed.hostname
          : null;
        const acquiredAt = typeof parsed.acquiredAt === 'string' && !Number.isNaN(Date.parse(parsed.acquiredAt))
          ? parsed.acquiredAt
          : null;
        if (pid !== null || host !== null || acquiredAt !== null) {
          return { ...base, pid, hostname: host, acquiredAt, status: 'parsed-json' };
        }
      }
    } catch {
      // Fall through to malformed-or-unrecognized.
    }
    return { ...base, status: 'malformed-or-unrecognized' };
  } catch {
    return { ...base, status: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore close errors during read-only inspection */ }
    }
  }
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
  let parent: string;
  try {
    parent = await realpath(dirname(root));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !options.createRoot) throw error;
    await mkdir(dirname(root), { recursive: true, mode: 0o700 });
    parent = await realpath(dirname(root));
  }
  const canonicalRoot = join(parent, basename(root));
  let rootStat: Stats | undefined;
  try {
    rootStat = await lstat(canonicalRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (!rootStat && options.createRoot) {
    await mkdir(canonicalRoot, { recursive: false, mode: 0o700 });
    rootStat = await lstat(canonicalRoot);
  }
  if (rootStat && (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !ownedByCurrentUser(rootStat.uid))) {
    throw new Error('Data root lease requires an owned, non-symlink directory');
  }
  if (options.adjustRootPermissions !== false && rootStat && (rootStat.mode & 0o077) !== 0) {
    await chmod(canonicalRoot, 0o700);
  }
  const lockPath = join(parent, `.${basename(canonicalRoot)}.folioweave-active.lock`);
  let fd: number;
  try {
    fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new LocalDataLeaseConflictError(inspectLocalDataLeaseLockFile(lockPath));
    }
    throw error;
  }
  const identity = fstatSync(fd);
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
  let released = false;
  const releaseSync = (): void => {
    if (released) return;
    released = true;
    try {
      const current = lstatSync(lockPath);
      if (current.isFile() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino) {
        unlinkSync(lockPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    } finally {
      closeSync(fd);
    }
  };
  return { lockPath, release: async () => releaseSync(), releaseSync };
}
