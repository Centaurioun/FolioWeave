import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_INDESIGN_APP_NAME, DEFAULT_WORKSPACE_ROOT } from './appleevent-runner.ts';

export type ReservationState =
  | 'unreserved'
  | 'reserved'
  | 'dispatched'
  | 'response-received'
  | 'released'
  | 'unknown-outcome'
  | 'reconciliation-required'
  | 'reconciled';

export interface HostLockPayload {
  readonly lockId: string;
  readonly pid: number;
  readonly worktreePath: string;
  readonly sessionId: string;
  readonly hostIdentity: string;
  readonly jobId: string;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
  readonly state: ReservationState;
  readonly barrier?: boolean;
  readonly details?: Record<string, unknown>;
}

export class HostLockConflictError extends Error {
  readonly existingLock: HostLockPayload;
  constructor(message: string, existingLock: HostLockPayload) {
    super(message);
    this.name = 'HostLockConflictError';
    this.existingLock = existingLock;
  }
}

export class HostLockStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostLockStateError';
  }
}

export interface DurableHostLockOptions {
  readonly workspaceRoot?: string;
  readonly lockFilePath?: string;
  readonly heartbeatIntervalMs?: number;
  readonly staleTimeoutMs?: number;
  readonly hostIdentity?: string;
  readonly reconcileStaleLock?: (existing: HostLockPayload) => Promise<boolean>;
}

const VALID_TRANSITIONS: Record<ReservationState, readonly ReservationState[]> = {
  unreserved: ['reserved'],
  reserved: ['dispatched', 'released'],
  dispatched: ['response-received', 'unknown-outcome'],
  'response-received': ['dispatched', 'released'],
  'unknown-outcome': ['reconciliation-required'],
  'reconciliation-required': ['reconciled'],
  reconciled: ['released'],
  released: [],
};

export class DurableHostLockHandle {
  private _payload: HostLockPayload;
  private readonly _lockFilePath: string;
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _isReleased = false;

  constructor(payload: HostLockPayload, lockFilePath: string, heartbeatIntervalMs: number) {
    this._payload = payload;
    this._lockFilePath = lockFilePath;
    if (heartbeatIntervalMs > 0) {
      this._heartbeatTimer = setInterval(() => {
        void this.heartbeat().catch(() => undefined);
      }, heartbeatIntervalMs);
      if (typeof this._heartbeatTimer.unref === 'function') {
        this._heartbeatTimer.unref();
      }
    }
  }

  get payload(): HostLockPayload {
    return this._payload;
  }

  get state(): ReservationState {
    return this._payload.state;
  }

  get lockFilePath(): string {
    return this._lockFilePath;
  }

  get isReleased(): boolean {
    return this._isReleased;
  }

  async transitionState(nextState: ReservationState, details?: Record<string, unknown>): Promise<void> {
    if (this._isReleased && nextState !== 'released') {
      throw new HostLockStateError(`Cannot transition lock from released state to ${nextState}`);
    }
    const allowed = VALID_TRANSITIONS[this._payload.state] ?? [];
    if (!allowed.includes(nextState)) {
      throw new HostLockStateError(
        `Invalid reservation transition: ${this._payload.state} -> ${nextState} (allowed: ${allowed.join(', ') || 'none'})`,
      );
    }

    const now = new Date().toISOString();
    this._payload = {
      ...this._payload,
      state: nextState,
      heartbeatAt: now,
      details: details ? { ...this._payload.details, ...details } : this._payload.details,
    };

    await this._writeLockFile();
  }

  async heartbeat(details?: Record<string, unknown>): Promise<void> {
    if (this._isReleased) return;
    const now = new Date().toISOString();
    this._payload = {
      ...this._payload,
      heartbeatAt: now,
      details: details ? { ...this._payload.details, ...details } : this._payload.details,
    };
    await this._writeLockFile();
  }

  async release(reason?: string): Promise<void> {
    if (this._isReleased) return;
    if (this._payload.state === 'dispatched' || this._payload.state === 'unknown-outcome' ||
        this._payload.state === 'reconciliation-required') {
      throw new HostLockStateError(`Cannot release host lock while outcome is uncertain (${this._payload.state})`);
    }
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }

    try {
      if (this._payload.state !== 'released') {
        if (
          this._payload.state === 'reserved' ||
          this._payload.state === 'response-received' ||
          this._payload.state === 'reconciled'
        ) {
          this._payload = {
            ...this._payload,
            state: 'released',
            heartbeatAt: new Date().toISOString(),
            details: reason ? { ...this._payload.details, releaseReason: reason } : this._payload.details,
          };
        }
      }
      await unlink(this._lockFilePath).catch(() => undefined);
    } finally {
      this._isReleased = true;
    }
  }

  private async _writeLockFile(): Promise<void> {
    const serialized = `${JSON.stringify(this._payload, null, 2)}\n`;
    const handle = await open(
      this._lockFilePath,
      fsConstants.O_WRONLY | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0),
    );
    try {
      await handle.writeFile(serialized, { encoding: 'utf8' });
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}

export function isProcessRunning(pid: number): boolean {
  if (pid <= 0 || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM'; // running under another user or restricted
  }
}

export function resolveMachineWideLockFilePath(): string {
  if (process.env.FOLIOWEAVE_HOST_LOCK_PATH) {
    return path.resolve(process.env.FOLIOWEAVE_HOST_LOCK_PATH);
  }
  return path.join(tmpdir(), 'folioweave-host-lock', 'native-indesign-host.lock');
}

export function resolveDefaultLockFilePath(workspaceRoot?: string): string {
  // InDesign is a machine-wide singleton. Workspace-local locks permit two
  // worktrees to publish concurrently into the same host process.
  void workspaceRoot;
  return resolveMachineWideLockFilePath();
}

export async function acquireDurableHostLock(
  jobId: string,
  options?: DurableHostLockOptions,
): Promise<DurableHostLockHandle> {
  const lockFilePath = options?.lockFilePath ?? resolveDefaultLockFilePath(options?.workspaceRoot);
  const lockDir = path.dirname(lockFilePath);
  const staleTimeoutMs = options?.staleTimeoutMs ?? 60_000;
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 5_000;
  const hostIdentity = options?.hostIdentity ?? DEFAULT_INDESIGN_APP_NAME;

  await mkdir(lockDir, { recursive: true, mode: 0o700 });

  const now = new Date().toISOString();
  const initialPayload: HostLockPayload = {
    lockId: randomUUID(),
    pid: process.pid,
    worktreePath: process.cwd(),
    sessionId: randomUUID(),
    hostIdentity,
    jobId,
    acquiredAt: now,
    heartbeatAt: now,
    state: 'reserved',
    barrier: false,
  };

  try {
    const handle = await open(
      lockFilePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      await handle.writeFile(`${JSON.stringify(initialPayload, null, 2)}\n`, { encoding: 'utf8' });
      await handle.sync();
    } finally {
      await handle.close();
    }
    const directory = await open(lockDir, fsConstants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
    return new DurableHostLockHandle(initialPayload, lockFilePath, heartbeatIntervalMs);
  } catch (err: any) {
    if (err?.code !== 'EEXIST') {
      throw err;
    }
  }

  // File exists: inspect existing lock
  let existingPayload: HostLockPayload | null = null;
  try {
    const raw = await readFile(lockFilePath, 'utf8');
    existingPayload = JSON.parse(raw) as HostLockPayload;
  } catch (_readErr) {
    // Corrupted lockfile: check stat
    const st = await lstat(lockFilePath).catch(() => null);
    if (!st) {
      // Race: deleted right now, retry acquisition once
      return acquireDurableHostLock(jobId, options);
    }
  }

  if (existingPayload) {
    const pidAlive = isProcessRunning(existingPayload.pid);
    const lastHeartbeatMs = Date.parse(existingPayload.heartbeatAt);
    const elapsedSinceHeartbeat = Number.isFinite(lastHeartbeatMs) ? Date.now() - lastHeartbeatMs : Infinity;
    const isStale = !pidAlive || elapsedSinceHeartbeat > staleTimeoutMs;

    if (!isStale) {
      throw new HostLockConflictError(
        `Host lock currently held by PID ${existingPayload.pid} (job: ${existingPayload.jobId}, state: ${existingPayload.state}, heartbeat: ${existingPayload.heartbeatAt})`,
        existingPayload,
      );
    }

    // A callback returning true is not proof that the durable job record was
    // independently reconciled. Never let it erase a dispatched/ambiguous
    // reservation; recovery barriers require separate verified reconciliation.
    if (existingPayload.state === 'dispatched' || existingPayload.state === 'unknown-outcome' ||
        existingPayload.state === 'reconciliation-required') {
      throw new HostLockConflictError(
        `Stale host lock retained by durable recovery barrier (job: ${existingPayload.jobId}, state: ${existingPayload.state}); caller callbacks cannot clear uncertain outcomes, explicit reconciliation is required.`,
        existingPayload,
      );
    }

    // Stale lock detected: requires reconciliation
    if (options?.reconcileStaleLock) {
      const reconciled = await options.reconcileStaleLock(existingPayload);
      if (reconciled) {
        await unlink(lockFilePath).catch(() => undefined);
        return acquireDurableHostLock(jobId, options);
      }
      throw new HostLockConflictError(
        `Stale host lock reclamation refused by reconciler (previous job: ${existingPayload.jobId}, PID: ${existingPayload.pid}, state: ${existingPayload.state})`,
        existingPayload,
      );
    }

    // MANDATORY RECOVERY BARRIER:
    // A dead PID or expired heartbeat alone NEVER authorizes lock reclamation or command replay.
    throw new HostLockConflictError(
      `Stale host lock retained by durable recovery barrier (PID ${existingPayload.pid} is ${pidAlive ? 'alive' : 'dead'}, heartbeat age: ${Math.round(elapsedSinceHeartbeat / 1000)}s, state: ${existingPayload.state}). A dead PID or expired heartbeat alone never authorizes automatic lock reclamation; explicit reconciliation is required.`,
      existingPayload,
    );
  }

  throw new Error(`Unable to acquire host lock at ${lockFilePath}: lock file in unreadable state`);
}

export async function withDurableHostLock<T>(
  jobId: string,
  fn: (lock: DurableHostLockHandle) => Promise<T>,
  options?: DurableHostLockOptions,
): Promise<T> {
  const lock = await acquireDurableHostLock(jobId, options);
  try {
    return await fn(lock);
  } catch (err) {
    if (lock.state === 'dispatched') {
      try {
        await lock.transitionState('unknown-outcome', { error: String(err) });
        await lock.transitionState('reconciliation-required');
      } catch (_transErr) {
        // preserve original error
      }
    }
    throw err;
  } finally {
    if (lock.state !== 'unknown-outcome' && lock.state !== 'reconciliation-required') {
      await lock.release();
    }
  }
}
