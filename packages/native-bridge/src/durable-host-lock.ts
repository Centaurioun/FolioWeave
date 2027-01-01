import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_INDESIGN_APP_NAME } from './appleevent-runner.ts';

/** Fixed lease domain for coordinated execution, independent of TMPDIR and legacy overrides. */
export const COORDINATED_HOST_LOCK_PATH = '/tmp/folioweave-host-lock/native-indesign-host.lock' as const;

/**
 * Serialize path-based mutations across cooperating processes. An abandoned
 * guard is never stolen. Operators must stop all writers and inspect it
 * explicitly before removing it.
 */
export async function withHostLockMutationGuard<T>(lockFilePath: string, action: () => Promise<T>): Promise<T> {
  const guardPath = lockFilePath + '.mutation-guard';
  await assertNoUnsafeSymlinkPrefix(path.dirname(lockFilePath));
  await mkdir(path.dirname(lockFilePath), { recursive: true, mode: 0o700 });
  await verifySafeLockDirectory(path.dirname(lockFilePath));
  let guard: Awaited<ReturnType<typeof open>> | undefined;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      guard = await open(guardPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY |
        (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  if (!guard) throw new HostLockStateError('HOST_LOCK_MUTATION_GUARD_BUSY_OR_ORPHANED');
  try {
    const identity = await guard.stat();
    if (!identity.isFile() || identity.nlink !== 1) throw new HostLockStateError('UNSAFE_HOST_LOCK_MUTATION_GUARD');
    try {
      await guard.writeFile(String(process.pid) + '\n');
      await guard.sync();
      return await action();
    } finally {
      const current = await lstat(guardPath);
      if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 ||
          current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new HostLockStateError('HOST_LOCK_MUTATION_GUARD_CHANGED');
      }
      await unlink(guardPath);
    }
  } finally { await guard.close(); }
}

export async function withCoordinatedHostLockMutation<T>(lockFilePath: string, action: () => Promise<T>): Promise<T> {
  // Every supported writer uses the guard adjacent to its actual lock. System
  // aliases such as /tmp and /private/tmp resolve to the same guard in the OS.
  // Keeping the same protocol on explicit paths also permits isolated tests.
  if (!path.isAbsolute(lockFilePath) || /[\u0000-\u001f\u007f]/.test(lockFilePath)) {
    throw new HostLockStateError('INVALID_HOST_LOCK_PATH');
  }
  return withHostLockMutationGuard(lockFilePath, action);
}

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

export type ProcessProbeState = 'alive' | 'dead' | 'unknown';

export type HostLockConflictReason =
  | 'active-owner'
  | 'stale-dead-pid-barrier'
  | 'stale-heartbeat-barrier'
  | 'dispatched-recovery-barrier'
  | 'corrupt-lock-file'
  | 'unsafe-lock-file'
  | 'host-identity-mismatch';

export class HostLockConflictError extends Error {
  readonly existingLock: HostLockPayload;
  readonly reason: HostLockConflictReason;
  constructor(
    message: string,
    existingLock: HostLockPayload,
    reason: HostLockConflictReason = 'active-owner',
  ) {
    super(message);
    this.name = 'HostLockConflictError';
    this.existingLock = existingLock;
    this.reason = reason;
  }
}

export interface HostLockEscalationDiagnostics {
  readonly attempted: boolean;
  readonly escalated: boolean;
  readonly previousState: ReservationState;
  readonly finalState: ReservationState;
  readonly error?: string;
}

export class HostLockStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostLockStateError';
  }
}

export interface HostRecoveryBarrierErrorOptions {
  readonly stage: string;
  readonly reason: string;
  readonly details?: Record<string, unknown>;
}

export class HostRecoveryBarrierError extends Error {
  readonly stage: string;
  readonly reason: string;
  readonly details?: Record<string, unknown>;

  constructor(message: string, options: HostRecoveryBarrierErrorOptions) {
    super(message);
    this.name = 'HostRecoveryBarrierError';
    this.stage = options.stage;
    this.reason = options.reason;
    this.details = options.details;
  }
}

// Internal handoff. Reconciliation callbacks run outside the mutation guard,
// and their decisions are checked against the original file identity on return.
class StaleLockDecisionRequired extends Error {
  constructor(readonly payload: HostLockPayload, readonly identity: LockFileIdentity) {
    super('STALE_LOCK_DECISION_REQUIRED');
  }
}

export interface DurableHostLockOptions {
  readonly workspaceRoot?: string;
  readonly lockFilePath?: string;
  readonly heartbeatIntervalMs?: number;
  readonly staleTimeoutMs?: number;
  readonly hostIdentity?: string;
  /** Optional allowlist of approved host identities (fail-closed when supplied). */
  readonly allowedHostIdentities?: readonly string[];
  readonly reconcileStaleLock?: (existing: HostLockPayload) => Promise<boolean>;
}

const VALID_TRANSITIONS: Record<ReservationState, readonly ReservationState[]> = {
  unreserved: ['reserved'],
  reserved: ['dispatched', 'released'],
  dispatched: ['response-received', 'unknown-outcome'],
  'response-received': ['dispatched', 'unknown-outcome', 'released'],
  'unknown-outcome': ['reconciliation-required'],
  'reconciliation-required': ['reconciled'],
  reconciled: ['released'],
  released: [],
};

function isUncertainOutcomeLockState(state: ReservationState): boolean {
  return state === 'dispatched' || state === 'unknown-outcome' || state === 'reconciliation-required';
}

function isPostDispatchLockState(state: ReservationState): boolean {
  return isUncertainOutcomeLockState(state) || state === 'response-received';
}

function isReleasableLockState(state: ReservationState): boolean {
  return state === 'reserved' || state === 'response-received' || state === 'reconciled';
}

export interface LockFileIdentity {
  readonly dev: number;
  readonly ino: number;
}

type LockFileVerificationResult = 'match' | 'missing' | 'mismatch' | 'unsafe';

async function isAllowedSystemDirSymlink(candidatePath: string, uid: number): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const expectedTarget =
    candidatePath === '/tmp' ? '/private/tmp' :
    candidatePath === '/var' ? '/private/var' :
    null;
  if (!expectedTarget) return false;
  if (typeof process.getuid === 'function' && uid !== 0) return false;
  const resolved = await realpath(candidatePath).catch(() => null);
  return resolved === expectedTarget;
}

async function normalizeAllowedSystemPrefix(absolutePath: string): Promise<string> {
  if (process.platform === 'darwin') {
    if (absolutePath === '/tmp' || absolutePath.startsWith('/tmp/')) {
      const tmpStat = await lstat('/tmp').catch(() => null);
      if (tmpStat?.isSymbolicLink() && (await isAllowedSystemDirSymlink('/tmp', tmpStat.uid))) {
        return `/private${absolutePath}`;
      }
    }
    if (absolutePath === '/var' || absolutePath.startsWith('/var/')) {
      const varStat = await lstat('/var').catch(() => null);
      if (varStat?.isSymbolicLink() && (await isAllowedSystemDirSymlink('/var', varStat.uid))) {
        return `/private${absolutePath}`;
      }
    }
  }
  return absolutePath;
}

function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

async function assertNoUnsafeSymlinkPrefix(targetDir: string): Promise<void> {
  const resolved = path.resolve(targetDir);
  const root = path.parse(resolved).root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    let st;
    try {
      st = await lstat(current);
    } catch (err: unknown) {
      if (getErrnoCode(err) === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      if (!(await isAllowedSystemDirSymlink(current, st.uid))) {
        throw new HostLockStateError(
          `UNSAFE_HOST_LOCK_DIRECTORY: symlink component disallowed at ${current}.`,
        );
      }
      continue;
    }
    if (!st.isDirectory()) {
      throw new HostLockStateError(
        `UNSAFE_HOST_LOCK_DIRECTORY: ${current} must be a real non-symlink directory.`,
      );
    }
  }
}

async function verifySafeLockDirectory(lockDir: string): Promise<void> {
  await assertNoUnsafeSymlinkPrefix(lockDir);
  const dirStat = await lstat(lockDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new HostLockStateError(
      `UNSAFE_HOST_LOCK_DIRECTORY: ${lockDir} must be a real non-symlink directory.`,
    );
  }
  if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
    throw new HostLockStateError(
      `UNSAFE_HOST_LOCK_DIRECTORY: ${lockDir} must be owned by current uid (${process.getuid()}), got ${dirStat.uid}.`,
    );
  }
  if ((dirStat.mode & 0o077) !== 0) {
    throw new HostLockStateError(
      `UNSAFE_HOST_LOCK_DIRECTORY: ${lockDir} must not grant group/other permissions (mode=${(dirStat.mode & 0o777).toString(8)}).`,
    );
  }
  const canonicalLockDir = await realpath(lockDir);
  const expectedCanonical = await normalizeAllowedSystemPrefix(path.resolve(lockDir));
  if (canonicalLockDir !== expectedCanonical) {
    throw new HostLockStateError(
      `UNSAFE_HOST_LOCK_DIRECTORY: ${lockDir} resolved to unexpected path ${canonicalLockDir} (expected ${expectedCanonical}).`,
    );
  }
}

async function verifyLockFileIdentityAndLockId(
  lockFilePath: string,
  expectedIdentity: LockFileIdentity | undefined,
  expectedLockId: string,
): Promise<LockFileVerificationResult> {
  const before = await lstat(lockFilePath).catch((err: unknown) => {
    if (getErrnoCode(err) === 'ENOENT') return null;
    throw err;
  });
  if (!before) {
    return 'missing';
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
    return 'unsafe';
  }
  if (expectedIdentity && (before.dev !== expectedIdentity.dev || before.ino !== expectedIdentity.ino)) {
    return 'mismatch';
  }

  let handle;
  try {
    handle = await open(lockFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (err: unknown) {
    if (getErrnoCode(err) === 'ENOENT') return 'missing';
    if (getErrnoCode(err) === 'ELOOP') return 'unsafe';
    throw err;
  }

  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1) {
      return 'unsafe';
    }
    if (expectedIdentity && (opened.dev !== expectedIdentity.dev || opened.ino !== expectedIdentity.ino)) {
      return 'mismatch';
    }
    const raw = await handle.readFile('utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!isValidHostLockPayload(parsed)) {
      return 'mismatch';
    }
    return parsed.lockId === expectedLockId ? 'match' : 'mismatch';
  } catch (err) {
    if (err instanceof SyntaxError) {
      return 'mismatch';
    }
    throw err;
  } finally {
    await handle.close();
  }
}

export class DurableHostLockHandle {
  private _payload: HostLockPayload;
  private readonly _lockFilePath: string;
  private _fileIdentity?: LockFileIdentity;
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _isReleased = false;
  private _writeFailed = false;

  constructor(
    payload: HostLockPayload,
    lockFilePath: string,
    heartbeatIntervalMs: number,
    fileIdentity?: LockFileIdentity,
  ) {
    this._payload = payload;
    this._lockFilePath = lockFilePath;
    this._fileIdentity = fileIdentity;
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
    const nextPayload: HostLockPayload = {
      ...this._payload,
      state: nextState,
      heartbeatAt: now,
      details: details ? { ...this._payload.details, ...details } : this._payload.details,
    };

    await this._writeLockFile(nextPayload);
    this._payload = nextPayload;
  }

  async heartbeat(details?: Record<string, unknown>): Promise<void> {
    if (this._isReleased) return;
    const now = new Date().toISOString();
    const nextPayload: HostLockPayload = {
      ...this._payload,
      heartbeatAt: now,
      details: details ? { ...this._payload.details, ...details } : this._payload.details,
    };
    await this._writeLockFile(nextPayload);
    this._payload = nextPayload;
  }

  async release(reason?: string): Promise<void> {
    return withCoordinatedHostLockMutation(this._lockFilePath, () => this._release(reason));
  }

  private async _release(reason?: string): Promise<void> {
    if (this._isReleased) return;
    if (this._writeFailed) throw new HostLockStateError('HOST_LOCK_UPDATE_FAILED_RECONCILIATION_REQUIRED');
    if (isUncertainOutcomeLockState(this._payload.state)) {
      throw new HostLockStateError(`Cannot release host lock while outcome is uncertain (${this._payload.state})`);
    }
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }

    try {
      const verification = await verifyLockFileIdentityAndLockId(
        this._lockFilePath,
        this._fileIdentity,
        this._payload.lockId,
      );
      if (verification === 'mismatch' || verification === 'unsafe') {
        throw new HostLockStateError(
          `Refusing to unlink lock file at ${this._lockFilePath}: file identity or lockId mismatch (${verification})`,
        );
      }

      if (isReleasableLockState(this._payload.state)) {
        this._payload = {
          ...this._payload,
          state: 'released',
          heartbeatAt: new Date().toISOString(),
          details: reason ? { ...this._payload.details, releaseReason: reason } : this._payload.details,
        };
      }
      if (verification === 'match') {
        await unlink(this._lockFilePath).catch((err: unknown) => {
          if (getErrnoCode(err) !== 'ENOENT') throw err;
        });
      }
    } finally {
      this._isReleased = true;
    }
  }

  private async _writeLockFile(payload: HostLockPayload): Promise<void> {
    if (this._writeFailed) throw new HostLockStateError('HOST_LOCK_UPDATE_FAILED_RECONCILIATION_REQUIRED');
    try {
      await withCoordinatedHostLockMutation(this._lockFilePath, () => this._writeLockFileGuarded(payload));
    } catch (error) {
      // The durable state may differ from memory after a failed sync or rename.
      // Never allow this handle to release the lease on that assumption.
      this._writeFailed = true;
      throw error;
    }
  }

  private async _writeLockFileGuarded(payload: HostLockPayload): Promise<void> {
    const verified = await verifyLockFileIdentityAndLockId(this._lockFilePath, this._fileIdentity, payload.lockId);
    if (verified !== 'match') throw new HostLockStateError('HOST_LOCK_UPDATE_IDENTITY_MISMATCH');
    const before = await lstat(this._lockFilePath).catch(() => null);
    if (!before || !before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
      throw new HostLockStateError(
        `Refusing to update lock file at ${this._lockFilePath}: file is missing, symlinked, or multi-linked`,
      );
    }
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    // Publish a fully synced replacement. A crash before rename leaves the
    // previous lock intact. A crash after rename leaves a complete new lock.
    // An interrupted writer can leave an .update-* file and the mutation guard.
    // Neither is automatically removed after a crash. Operators must stop all
    // writers and inspect the guard, lock and orphan before manual cleanup.
    const temporaryPath = this._lockFilePath + '.update-' + randomUUID();
    const handle = await open(temporaryPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    let published = false;
    let replacementIdentity: LockFileIdentity;
    try {
      const replacement = await handle.stat();
      if (!replacement.isFile() || replacement.nlink !== 1) {
        throw new HostLockStateError('UNSAFE_HOST_LOCK_REPLACEMENT');
      }
      replacementIdentity = { dev: replacement.dev, ino: replacement.ino };
      await handle.writeFile(serialized, { encoding: 'utf8' });
      await handle.sync();
      // Cooperating writers hold the guard. Recheck immediately before
      // replacement to reject external changes during preparation.
      const current = await verifyLockFileIdentityAndLockId(
        this._lockFilePath, { dev: before.dev, ino: before.ino }, payload.lockId);
      if (current !== 'match') throw new HostLockStateError('HOST_LOCK_UPDATE_IDENTITY_MISMATCH');
      await rename(temporaryPath, this._lockFilePath);
      published = true;
      // The path now names the new inode even if directory sync fails.
      this._fileIdentity = replacementIdentity;
      const directory = await open(path.dirname(this._lockFilePath), fsConstants.O_RDONLY);
      try { await directory.sync(); } finally { await directory.close(); }
    } finally {
      try { await handle.close(); } finally {
        if (!published) await unlink(temporaryPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    }
  }
}

export function validateHostIdentity(
  hostIdentity: string,
  allowedHostIdentities?: readonly string[],
): string {
  if (
    typeof hostIdentity !== 'string' ||
    hostIdentity.trim().length === 0 ||
    hostIdentity.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(hostIdentity)
  ) {
    throw new HostLockStateError('Invalid hostIdentity: must be a non-empty printable string (max 256 chars).');
  }
  const normalized = hostIdentity.trim();
  if (allowedHostIdentities && !allowedHostIdentities.includes(normalized)) {
    throw new HostLockStateError(
      `HOST_IDENTITY_NOT_ALLOWLISTED: "${normalized}" is not in the approved host allowlist.`,
    );
  }
  return normalized;
}

export function probeProcessState(pid: number): ProcessProbeState {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'dead';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err: unknown) {
    if (getErrnoCode(err) === 'ESRCH') return 'dead';
    if (getErrnoCode(err) === 'EPERM') return 'alive';
    return 'unknown';
  }
}

export function isProcessRunning(pid: number): boolean {
  const probe = probeProcessState(pid);
  // Fail closed: treat 'unknown' as running so we never steal an uncertain lock.
  return probe !== 'dead';
}

function isValidHostLockPayload(value: unknown): value is HostLockPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const validStates = new Set<ReservationState>([
    'unreserved',
    'reserved',
    'dispatched',
    'response-received',
    'released',
    'unknown-outcome',
    'reconciliation-required',
    'reconciled',
  ]);
  return (
    typeof candidate.lockId === 'string' && candidate.lockId.length > 0 &&
    typeof candidate.pid === 'number' && Number.isSafeInteger(candidate.pid) && candidate.pid > 0 &&
    typeof candidate.worktreePath === 'string' &&
    typeof candidate.sessionId === 'string' && candidate.sessionId.length > 0 &&
    typeof candidate.hostIdentity === 'string' && candidate.hostIdentity.trim().length > 0 &&
    !/[\u0000-\u001f\u007f]/.test(candidate.hostIdentity) &&
    typeof candidate.jobId === 'string' && candidate.jobId.length > 0 &&
    typeof candidate.acquiredAt === 'string' && Number.isFinite(Date.parse(candidate.acquiredAt)) &&
    typeof candidate.heartbeatAt === 'string' && Number.isFinite(Date.parse(candidate.heartbeatAt)) &&
    typeof candidate.state === 'string' && validStates.has(candidate.state as ReservationState)
  );
}

export function resolveMachineWideLockFilePath(): string {
  return COORDINATED_HOST_LOCK_PATH;
}

export function resolveDefaultLockFilePath(workspaceRoot?: string): string {
  // InDesign is a machine-wide singleton. Workspace-local locks permit two
  // worktrees to publish concurrently into the same host process.
  void workspaceRoot;
  return resolveMachineWideLockFilePath();
}

const DEFAULT_LOCK_RACE_RETRIES = 4;

/** Explicit operator recovery only, after the authority has fenced the original
 * reservation. A dead owner and an exact reserved lock are required. An absent
 * lock is evidence only after the bound owner is confirmed dead. */
function isStoppedOwnerPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0 && probeProcessState(pid) === 'dead';
}

function isMatchingPreIntentReservedLock(
  payload: unknown,
  binding: { jobId: string; hostLockId: string; ownerPid: number },
): payload is HostLockPayload {
  return isValidHostLockPayload(payload) &&
    payload.lockId === binding.hostLockId &&
    payload.jobId === binding.jobId &&
    payload.pid === binding.ownerPid &&
    payload.state === 'reserved' &&
    !payload.barrier;
}

export async function releaseStoppedPreIntentHostLock(binding: {
  jobId: string; hostLockId: string; ownerPid: number; lockPath: string;
}): Promise<{ disposition: 'absent' | 'released-reserved'; ownerPid: number; hostLockId: string; lockPath: string }> {
  if (binding.lockPath !== COORDINATED_HOST_LOCK_PATH) throw new HostLockStateError('INVALID_PRE_INTENT_LOCK_PATH');
  if (!isStoppedOwnerPid(binding.ownerPid)) {
    throw new HostLockStateError('PRE_INTENT_OWNER_NOT_CONFIRMED_STOPPED');
  }
  return withCoordinatedHostLockMutation(binding.lockPath, () => releaseStoppedPreIntentHostLockGuarded(binding));
}

async function releaseStoppedPreIntentHostLockGuarded(binding: {
  jobId: string; hostLockId: string; ownerPid: number; lockPath: string;
}): Promise<{ disposition: 'absent' | 'released-reserved'; ownerPid: number; hostLockId: string; lockPath: string }> {
  if (binding.lockPath !== COORDINATED_HOST_LOCK_PATH || !isStoppedOwnerPid(binding.ownerPid)) {
    throw new HostLockStateError('PRE_INTENT_OWNER_NOT_CONFIRMED_STOPPED');
  }
  const result = (disposition: 'absent' | 'released-reserved') => ({ disposition,
    ownerPid: binding.ownerPid, hostLockId: binding.hostLockId, lockPath: binding.lockPath });
  const before = await lstat(binding.lockPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!before) return result('absent');
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new HostLockStateError('UNSAFE_PRE_INTENT_LOCK');
  const handle = await open(binding.lockPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let payload: unknown;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino) {
      throw new HostLockStateError('PRE_INTENT_LOCK_CHANGED');
    }
    payload = JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
  if (!isMatchingPreIntentReservedLock(payload, binding)) {
    throw new HostLockStateError('PRE_INTENT_LOCK_BINDING_MISMATCH');
  }
  const verification = await verifyLockFileIdentityAndLockId(binding.lockPath, { dev: before.dev, ino: before.ino }, binding.hostLockId);
  if (verification !== 'match' || probeProcessState(binding.ownerPid) !== 'dead') throw new HostLockStateError('PRE_INTENT_LOCK_CHANGED');
  await unlink(binding.lockPath);
  const directory = await open(path.dirname(binding.lockPath), fsConstants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
  return result('released-reserved');
}

export async function acquireDurableHostLock(
  jobId: string,
  options?: DurableHostLockOptions,
  reservedLockId?: string,
): Promise<DurableHostLockHandle> {
  if (reservedLockId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(reservedLockId)) {
    throw new HostLockStateError('INVALID_RESERVED_LOCK_ID');
  }
  const lockFilePath = options?.lockFilePath ?? resolveDefaultLockFilePath(options?.workspaceRoot);
  if (options?.reconcileStaleLock) {
    const actual = await normalizeAllowedSystemPrefix(path.resolve(lockFilePath));
    const coordinated = await normalizeAllowedSystemPrefix(COORDINATED_HOST_LOCK_PATH);
    if (actual.toLowerCase() === coordinated.toLowerCase()) {
      throw new HostLockStateError('COORDINATED_LOCK_REQUIRES_AUTHENTICATED_RECOVERY');
    }
  }
  try {
    return await withCoordinatedHostLockMutation(lockFilePath, () =>
      acquireDurableHostLockInternal(jobId, options, DEFAULT_LOCK_RACE_RETRIES, reservedLockId));
  } catch (error) {
    if (!(error instanceof StaleLockDecisionRequired) || !options?.reconcileStaleLock) throw error;
    const accepted = await options.reconcileStaleLock(error.payload);
    if (!accepted) {
      throw new HostLockConflictError('Stale host lock reclamation refused by reconciler', error.payload,
        probeProcessState(error.payload.pid) === 'dead' ? 'stale-dead-pid-barrier' : 'stale-heartbeat-barrier');
    }
    return withCoordinatedHostLockMutation(lockFilePath, async () => {
      const verification = await verifyLockFileIdentityAndLockId(lockFilePath, error.identity, error.payload.lockId);
      if (verification !== 'match') throw new HostLockConflictError(
        `Stale host lock changed during reconciliation at ${lockFilePath} (${verification}); refusing to unlink replacement lock.`,
        error.payload, 'active-owner');
      await unlink(lockFilePath);
      // Do not invoke another callback while holding the guard.
      return acquireDurableHostLockInternal(jobId, { ...options, reconcileStaleLock: undefined },
        DEFAULT_LOCK_RACE_RETRIES, reservedLockId);
    });
  }
}

async function acquireDurableHostLockInternal(
  jobId: string,
  options: DurableHostLockOptions | undefined,
  raceRetriesRemaining: number,
  reservedLockId?: string,
): Promise<DurableHostLockHandle> {
  if (typeof jobId !== 'string' || jobId.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(jobId)) {
    throw new HostLockStateError('Invalid jobId: must be a non-empty printable string.');
  }
  const lockFilePath = options?.lockFilePath ?? resolveDefaultLockFilePath(options?.workspaceRoot);
  if (/[\u0000-\u001f\u007f]/.test(lockFilePath) || !path.isAbsolute(lockFilePath)) {
    throw new HostLockStateError(`Invalid lockFilePath: must be an absolute printable path.`);
  }
  const lockDir = path.dirname(lockFilePath);
  const staleTimeoutMs = options?.staleTimeoutMs ?? 60_000;
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 5_000;
  const hostIdentity = validateHostIdentity(
    options?.hostIdentity ?? DEFAULT_INDESIGN_APP_NAME,
    options?.allowedHostIdentities,
  );

  await assertNoUnsafeSymlinkPrefix(lockDir);
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  await verifySafeLockDirectory(lockDir);

  const now = new Date().toISOString();
  const initialPayload: HostLockPayload = {
    lockId: reservedLockId ?? randomUUID(),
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
    let fileIdentity: LockFileIdentity;
    const handle = await open(
      lockFilePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1) {
        throw new HostLockStateError(
          `UNSAFE_HOST_LOCK_FILE: newly created lock at ${lockFilePath} is not a single-link regular file.`,
        );
      }
      fileIdentity = { dev: opened.dev, ino: opened.ino };
      await handle.writeFile(`${JSON.stringify(initialPayload, null, 2)}\n`, { encoding: 'utf8' });
      await handle.sync();
    } finally {
      await handle.close();
    }
    const directory = await open(lockDir, fsConstants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
    return new DurableHostLockHandle(initialPayload, lockFilePath, heartbeatIntervalMs, fileIdentity);
  } catch (err: unknown) {
    if (getErrnoCode(err) !== 'EEXIST') {
      throw err;
    }
  }

  // File exists: strictly verify it is a single-link regular non-symlink file before reading.
  const inspected = await inspectExistingLockFile(lockFilePath);
  if (inspected.kind === 'retryable') {
    if (raceRetriesRemaining > 0) {
      return acquireDurableHostLockInternal(jobId, options, raceRetriesRemaining - 1, reservedLockId);
    }
    throw new HostLockStateError(inspected.exhaustedMessage);
  }
  if (inspected.kind === 'corrupt') {
    throw new HostLockStateError(
      `CORRUPT_HOST_LOCK_FILE: Unable to acquire host lock at ${lockFilePath}: ${inspected.detail}. Corrupt locks are never auto-reclaimed; explicit inspection is required.`,
    );
  }
  throwConflictForExistingLock(
    inspected.payload,
    inspected.identity,
    hostIdentity,
    staleTimeoutMs,
    Boolean(options?.reconcileStaleLock),
  );
}

type ExistingLockInspectionResult =
  | { readonly kind: 'retryable'; readonly exhaustedMessage: string }
  | { readonly kind: 'corrupt'; readonly detail: string }
  | { readonly kind: 'valid'; readonly payload: HostLockPayload; readonly identity: LockFileIdentity };

async function inspectExistingLockFile(lockFilePath: string): Promise<ExistingLockInspectionResult> {
  const before = await lstat(lockFilePath).catch(() => null);
  if (!before) {
    return {
      kind: 'retryable',
      exhaustedMessage: `UNSAFE_HOST_LOCK_FILE: existing lock at ${lockFilePath} disappeared repeatedly during acquisition.`,
    };
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
    throw new HostLockStateError(
      `UNSAFE_HOST_LOCK_FILE: existing lock at ${lockFilePath} is a symlink, special file, or multi-linked (nlink=${before.nlink}); refusing to acquire or reclaim.`,
    );
  }

  try {
    const handle = await open(lockFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1) {
        throw new HostLockStateError(
          `UNSAFE_HOST_LOCK_FILE: existing lock at ${lockFilePath} is not a single-link regular file.`,
        );
      }
      if (opened.dev !== before.dev || opened.ino !== before.ino) {
        return {
          kind: 'retryable',
          exhaustedMessage: `UNSAFE_HOST_LOCK_FILE: existing lock at ${lockFilePath} changed during inspection.`,
        };
      }
      const raw = await handle.readFile('utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!isValidHostLockPayload(parsed)) {
        return { kind: 'corrupt', detail: 'lock payload failed schema validation' };
      }
      return { kind: 'valid', payload: parsed, identity: { dev: opened.dev, ino: opened.ino } };
    } finally {
      await handle.close();
    }
  } catch (readErr) {
    if (readErr instanceof HostLockStateError) throw readErr;
    const code = (readErr as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return {
        kind: 'retryable',
        exhaustedMessage: `UNSAFE_HOST_LOCK_FILE: existing lock at ${lockFilePath} disappeared repeatedly during inspection.`,
      };
    }
    if (code === 'ELOOP') {
      throw new HostLockStateError(
        `UNSAFE_HOST_LOCK_FILE: existing lock at ${lockFilePath} is a symlink; refusing to follow.`,
      );
    }
    return {
      kind: 'corrupt',
      detail: readErr instanceof SyntaxError ? 'lock payload is not valid JSON' : String(readErr),
    };
  }
}

function throwConflictForExistingLock(
  existingPayload: HostLockPayload,
  observedIdentity: LockFileIdentity,
  hostIdentity: string,
  staleTimeoutMs: number,
  hasReconciler: boolean,
): never {
  const probe = probeProcessState(existingPayload.pid);
  const pidAlive = probe !== 'dead';
  const lastHeartbeatMs = Date.parse(existingPayload.heartbeatAt);
  const elapsedSinceHeartbeat = Number.isFinite(lastHeartbeatMs) ? Date.now() - lastHeartbeatMs : Infinity;
  const isStale = probe === 'dead' || elapsedSinceHeartbeat > staleTimeoutMs;

  if (!isStale) {
    throw new HostLockConflictError(
      `Host lock currently held by PID ${existingPayload.pid} (job: ${existingPayload.jobId}, state: ${existingPayload.state}, host: ${existingPayload.hostIdentity}, heartbeat: ${existingPayload.heartbeatAt})`,
      existingPayload,
      'active-owner',
    );
  }

  // A callback returning true is not proof that the durable job record was
  // independently reconciled. Never let it erase a dispatched/ambiguous
  // reservation; recovery barriers require separate verified reconciliation.
  if (isPostDispatchLockState(existingPayload.state)) {
    throw new HostLockConflictError(
      `Stale host lock retained by durable recovery barrier (job: ${existingPayload.jobId}, state: ${existingPayload.state}, pidState: ${probe}); caller callbacks cannot clear uncertain outcomes, explicit reconciliation is required.`,
      existingPayload,
      'dispatched-recovery-barrier',
    );
  }

  if (existingPayload.hostIdentity !== hostIdentity) {
    throw new HostLockConflictError(
      `Stale host lock belongs to a different host identity (existing: "${existingPayload.hostIdentity}", requested: "${hostIdentity}"); explicit reconciliation is required.`,
      existingPayload,
      'host-identity-mismatch',
    );
  }

  // Stale lock detected: requires explicit reconciler (never auto-steals)
  if (hasReconciler) {
    throw new StaleLockDecisionRequired(existingPayload, observedIdentity);
  }

  // MANDATORY RECOVERY BARRIER:
  // A dead PID (ESRCH) or expired heartbeat alone NEVER authorizes lock reclamation or command replay.
  throw new HostLockConflictError(
    `Stale host lock retained by durable recovery barrier (PID ${existingPayload.pid} is ${pidAlive ? probe : 'dead/ESRCH'}, heartbeat age: ${Math.round(elapsedSinceHeartbeat / 1000)}s, state: ${existingPayload.state}). A dead PID or expired heartbeat alone never authorizes automatic lock reclamation; explicit reconciliation is required.`,
    existingPayload,
    probe === 'dead' ? 'stale-dead-pid-barrier' : 'stale-heartbeat-barrier',
  );
}

async function escalateLockOnPrimaryError(
  lock: DurableHostLockHandle,
  previousState: ReservationState,
  err: unknown,
): Promise<void> {
  const isBarrierError = err instanceof HostRecoveryBarrierError;
  const transitionDetails: Record<string, unknown> = isBarrierError
    ? {
        error: err.message,
        stage: err.stage,
        reason: err.reason,
        ...(err.details ? { barrierDetails: err.details } : {}),
      }
    : { error: String(err) };
  try {
    if (lock.state === 'dispatched' || lock.state === 'response-received') {
      await lock.transitionState('unknown-outcome', transitionDetails);
    }
    if (lock.state === 'unknown-outcome') {
      await lock.transitionState('reconciliation-required', transitionDetails);
    }
  } catch (transErr) {
    // Preserve original error and retain escalation failure as secondary diagnostics.
    if (!err || typeof err !== 'object') return;
    const target = err as Record<string, unknown>;
    if (target.hostLockEscalationDiagnostics) return;
    target.hostLockEscalationDiagnostics = {
      attempted: true,
      escalated: false,
      previousState,
      finalState: lock.state,
      error: transErr instanceof Error ? transErr.message : String(transErr),
    } satisfies HostLockEscalationDiagnostics;
  }
}

export async function withDurableHostLock<T>(
  jobId: string,
  fn: (lock: DurableHostLockHandle) => Promise<T>,
  options?: DurableHostLockOptions,
  reservedLockId?: string,
): Promise<T> {
  const lock = await acquireDurableHostLock(jobId, options, reservedLockId);
  let hasPrimaryError = false;
  let retainLockOnError = false;
  try {
    return await fn(lock);
  } catch (err) {
    hasPrimaryError = true;
    const previousState = lock.state;
    if (previousState === 'reconciliation-required') {
      retainLockOnError = true;
    } else if (err instanceof HostRecoveryBarrierError || isPostDispatchLockState(previousState)) {
      retainLockOnError = true;
      await escalateLockOnPrimaryError(lock, previousState, err);
    }
    throw err;
  } finally {
    if (!retainLockOnError && !isUncertainOutcomeLockState(lock.state)) {
      try {
        await lock.release();
      } catch (releaseErr) {
        if (!hasPrimaryError) {
          throw releaseErr;
        }
      }
    }
  }
}
