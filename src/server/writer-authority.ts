import { lstatSync, realpathSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { acquireLocalDataLease, LocalDataLeaseConflictError, type LocalDataLease } from './local-backup.ts';

type LeaseState = 'active' | 'draining' | 'released' | 'invalidated';

interface OperationContext {
  readonly record: LeaseRecord;
  active: boolean;
}

interface LeaseRecord {
  readonly appDataRoot: string;
  readonly storeRoot: string;
  readonly lockPath: string;
  readonly lockDev: number;
  readonly lockIno: number;
  readonly leaseEpoch: number;
  readonly lease: LocalDataLease;
  state: LeaseState;
  repository: WriterBoundRepository | null;
  activeOperations: number;
  releaseWaiters: Array<() => void>;
  releaseListeners: Array<() => void>;
}

const WRITER_FENCE_TOKEN_BRAND = Symbol('FolioWeaveWriterFenceToken');

/** Opaque, non-serializable fence token tied to a live ProjectWriterLease. */
export interface WriterFenceToken {
  readonly [WRITER_FENCE_TOKEN_BRAND]: true;
  readonly leaseEpoch: number;
  assertWritable(): void;
  toJSON(): never;
}

/** Explicit writer-authority policy required at auxiliary disk-writer boundaries. */
export type WriterFencePolicy =
  | { readonly mode: 'fenced'; readonly token: WriterFenceToken }
  | { readonly mode: 'explicit-unfenced'; readonly reason: 'read-only-server' | 'external-mcp-caller' | 'unit-test' };

const EXPLICIT_UNFENCED_REASONS = new Set<string>(['read-only-server', 'external-mcp-caller', 'unit-test']);

interface FenceTokenBinding {
  readonly record: LeaseRecord;
  readonly leaseEpoch: number;
}

/** Internal repository surface. This type and registry stay inside src/server. */
export interface WriterBoundRepository {
  readonly isInitialized: boolean;
  readonly isReadOnly: boolean;
  writerAuthorityDataRoot(): string;
}

/** Opaque, non-serializable handle returned only by the project-server lease path. */
export interface ProjectWriterLease {
  release(options?: { timeoutMs?: number }): Promise<void>;
  releaseSync(): void;
}

export interface ProjectWriterLockIdentity {
  readonly lockPath: string;
  readonly lockDev: number;
  readonly lockIno: number;
  readonly leaseEpoch: number;
}

export type TryAcquireProjectWriterLeaseResult =
  | { readonly acquired: true; readonly lease: ProjectWriterLease }
  | { readonly acquired: false; readonly reason: 'lock-held' | 'lock-unavailable'; readonly message: string };

let nextLeaseEpoch = 0;

export const PROJECT_WRITER_AUTHORITY_ERROR_CODES = new Set<string>([
  'PROJECT_WRITER_AUTHORITY_RELEASED',
  'PROJECT_WRITER_AUTHORITY_INVALIDATED',
  'PROJECT_WRITER_OPERATION_ENDED',
  'PROJECT_WRITER_AUTHORITY_REQUIRED',
  'PROJECT_WRITER_OPERATION_REPOSITORY_MISMATCH',
]);

export function isProjectWriterAuthorityError(error: unknown): error is Error {
  return error instanceof Error && PROJECT_WRITER_AUTHORITY_ERROR_CODES.has(error.message);
}
const leases = new WeakMap<ProjectWriterLease, LeaseRecord>();
const repositories = new WeakMap<WriterBoundRepository, LeaseRecord>();
const fenceTokens = new WeakMap<WriterFenceToken, FenceTokenBinding>();
const recordTokens = new WeakMap<LeaseRecord, WriterFenceToken>();
const operationContext = new AsyncLocalStorage<OperationContext>();

export async function acquireProjectWriterLease(
  appDataRoot: string,
  options: { createRoot?: boolean; adjustRootPermissions?: boolean } = {},
): Promise<ProjectWriterLease> {
  if (!path.isAbsolute(appDataRoot)) throw new Error('PROJECT_WRITER_DATA_ROOT_MUST_BE_ABSOLUTE');
  const lease = await acquireLocalDataLease(appDataRoot, options);
  try {
    const canonicalRoot = realpathSync(path.resolve(appDataRoot));
    const lock = lstatSync(lease.lockPath);
    if (!lock.isFile() || lock.isSymbolicLink()) throw new Error('PROJECT_WRITER_LOCK_IDENTITY_INVALID');

    const leaseEpoch = ++nextLeaseEpoch;
    const record: LeaseRecord = {
      appDataRoot: canonicalRoot,
      storeRoot: path.resolve(canonicalRoot, 'projects-v1'),
      lockPath: lease.lockPath,
      lockDev: Number(lock.dev),
      lockIno: Number(lock.ino),
      leaseEpoch,
      lease,
      state: 'active',
      repository: null,
      activeOperations: 0,
      releaseWaiters: [],
      releaseListeners: [],
    };
    const handle: ProjectWriterLease = {
      release: async (options = {}) => {
        if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)) {
          throw new Error('PROJECT_WRITER_RELEASE_TIMEOUT_INVALID');
        }
        if (operationContext.getStore()?.record === record) {
          throw new Error('PROJECT_WRITER_RELEASE_FROM_ACTIVE_OPERATION');
        }
        requestDrain(record);
        if (record.state === 'released' || (record.state === 'invalidated' && record.activeOperations === 0)) return;
        await new Promise<void>((resolve, reject) => {
          let timer: NodeJS.Timeout | undefined;
          const done = () => {
            if (timer) clearTimeout(timer);
            resolve();
          };
          record.releaseWaiters.push(done);
          if (options.timeoutMs !== undefined) {
            timer = setTimeout(() => {
              const index = record.releaseWaiters.indexOf(done);
              if (index >= 0) record.releaseWaiters.splice(index, 1);
              reject(new Error('PROJECT_WRITER_RELEASE_DRAIN_TIMEOUT'));
            }, options.timeoutMs);
          }
        });
      },
      releaseSync: () => {
        requestDrain(record);
      },
    };
    leases.set(handle, record);
    return handle;
  } catch (error) {
    lease.releaseSync();
    throw error;
  }
}

/** Bind one exact repository instance to the project store covered by this lease. */
export function bindProjectRepository(lease: ProjectWriterLease, repository: WriterBoundRepository): void {
  const record = leases.get(lease);
  if (!record) throw new Error('PROJECT_WRITER_LEASE_REQUIRED');
  assertLeaseActive(record);
  if (record.repository) throw new Error('PROJECT_WRITER_LEASE_ALREADY_BOUND');
  if (repository.isReadOnly) throw new Error('PROJECT_WRITER_READ_ONLY_REPOSITORY_CANNOT_BIND');
  if (repository.isInitialized) throw new Error('PROJECT_WRITER_REPOSITORY_ALREADY_INITIALIZED');

  const expectedStoreRoot = path.resolve(record.appDataRoot, 'projects-v1');
  const configuredStoreRoot = path.resolve(repository.writerAuthorityDataRoot());
  const actualStoreRoot = path.join(realpathSync(path.dirname(configuredStoreRoot)), path.basename(configuredStoreRoot));
  if (actualStoreRoot !== expectedStoreRoot) throw new Error('PROJECT_WRITER_STORE_ROOT_MISMATCH');

  record.repository = repository;
  repositories.set(repository, record);
}

export function isProjectRepositoryBound(repository: WriterBoundRepository): boolean {
  const record = repositories.get(repository);
  if (!record || record.repository !== repository) return false;
  if (record.state !== 'active') return false;
  if (!leaseIdentityMatches(record)) {
    record.state = 'invalidated';
    notifyReleaseListeners(record);
    finishDrainIfIdle(record);
    return false;
  }
  return true;
}

/** Register a synchronous cleanup hook invoked once when a writer lease begins draining, is released, or is invalidated. */
export function onProjectWriterLeaseRelease(
  target: ProjectWriterLease | WriterBoundRepository,
  listener: () => void,
): () => void {
  const record = leases.get(target as ProjectWriterLease) ?? repositories.get(target as WriterBoundRepository);
  if (!record) {
    throw new Error('release' in target ? 'PROJECT_WRITER_LEASE_REQUIRED' : 'PROJECT_WRITER_AUTHORITY_REQUIRED');
  }
  if (record.state === 'active' && !leaseIdentityMatches(record)) {
    record.state = 'invalidated';
    notifyReleaseListeners(record);
    finishDrainIfIdle(record);
  }
  if (record.state !== 'active') {
    try {
      listener();
    } catch {
      // Release hooks must never break lease release or caller teardown.
    }
    return () => {};
  }
  record.releaseListeners.push(listener);
  return () => {
    const index = record.releaseListeners.indexOf(listener);
    if (index >= 0) record.releaseListeners.splice(index, 1);
  };
}

/** A bound repository cannot be redirected to a store outside its lease root. */
export function assertProjectRepositoryStoreRoot(repository: WriterBoundRepository, candidateRoot: string): void {
  const record = repositories.get(repository);
  if (record?.repository === repository && path.resolve(candidateRoot) !== record.storeRoot) {
    throw new Error('PROJECT_WRITER_STORE_ROOT_MISMATCH');
  }
}

/** Run one admitted async operation through its final awaited side effect. Nested
 * calls for the same repository receive their own counted reservation so an
 * outer request scope may end without releasing active nested work. */
export async function withProjectWriterOperation<T>(
  repository: WriterBoundRepository,
  operation: () => Promise<T>,
): Promise<T> {
  const record = repositories.get(repository);
  if (!record || record.repository !== repository) throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
  const current = operationContext.getStore();
  if (current) {
    if (current.record !== record) throw new Error('PROJECT_WRITER_OPERATION_REPOSITORY_MISMATCH');
    assertOperationWritable(current);
    record.activeOperations += 1;
    const nested: OperationContext = { record, active: true };
    try {
      return await operationContext.run(nested, operation);
    } finally {
      nested.active = false;
      record.activeOperations -= 1;
      finishDrainIfIdle(record);
    }
  }
  assertLeaseActive(record);
  record.activeOperations += 1;
  const context: OperationContext = { record, active: true };
  try {
    return await operationContext.run(context, operation);
  } finally {
    context.active = false;
    record.activeOperations -= 1;
    finishDrainIfIdle(record);
  }
}

/** Called by ProjectRepository at every write and persistent-side-effect boundary. */
export function assertProjectRepositoryWritable(repository: WriterBoundRepository): void {
  const record = repositories.get(repository);
  if (!record || record.repository !== repository) throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
  assertRecordWritable(record, record.leaseEpoch);
}

/** Return the opaque, non-serializable fence token bound to a leased repository. */
export function getProjectWriterFenceToken(repository: WriterBoundRepository): WriterFenceToken {
  const record = repositories.get(repository);
  if (!record || record.repository !== repository) throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
  return getOrCreateFenceToken(record);
}

/** Return the opaque, non-serializable fence token tied to a ProjectWriterLease. */
export function getLeaseWriterFenceToken(lease: ProjectWriterLease): WriterFenceToken {
  const record = leases.get(lease);
  if (!record) throw new Error('PROJECT_WRITER_LEASE_REQUIRED');
  return getOrCreateFenceToken(record);
}

/** Return the physical lock path and inode identity for a live ProjectWriterLease. */
export function getProjectWriterLockIdentity(lease: ProjectWriterLease): ProjectWriterLockIdentity {
  const record = leases.get(lease);
  if (!record) throw new Error('PROJECT_WRITER_LEASE_REQUIRED');
  assertLeaseActive(record);
  return {
    lockPath: record.lockPath,
    lockDev: record.lockDev,
    lockIno: record.lockIno,
    leaseEpoch: record.leaseEpoch,
  };
}

/** Attempt to acquire the single-writer lease without throwing on active lock contention. */
export async function tryAcquireProjectWriterLease(
  appDataRoot: string,
  options: { createRoot?: boolean; adjustRootPermissions?: boolean } = {},
): Promise<TryAcquireProjectWriterLeaseResult> {
  try {
    const lease = await acquireProjectWriterLease(appDataRoot, options);
    return { acquired: true, lease };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isHeld = error instanceof LocalDataLeaseConflictError || /active|held|lease/i.test(message);
    return {
      acquired: false,
      reason: isHeld ? 'lock-held' : 'lock-unavailable',
      message,
    };
  }
}

/** Verify a required WriterFenceToken against its lease epoch, drain state, and lock inode. */
export function requireWriterFenceToken(token: WriterFenceToken): void {
  const binding = token ? fenceTokens.get(token) : undefined;
  if (!binding) throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
  assertRecordWritable(binding.record, binding.leaseEpoch);
}

/** Verify a mandatory WriterFencePolicy at auxiliary disk-writer boundaries. */
export function assertWriterFencePolicy(policy: WriterFencePolicy): void {
  if (!policy || typeof policy !== 'object') {
    throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
  }
  if (policy.mode === 'fenced') {
    requireWriterFenceToken(policy.token);
    return;
  }
  if (policy.mode === 'explicit-unfenced' && EXPLICIT_UNFENCED_REASONS.has(policy.reason)) {
    return;
  }
  throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
}

/** Verify an optional WriterFenceToken against its lease epoch, drain state, and lock inode. */
export function assertWriterFenceToken(token?: WriterFenceToken): void {
  if (token === undefined) return;
  requireWriterFenceToken(token);
}

function getOrCreateFenceToken(record: LeaseRecord): WriterFenceToken {
  const existing = recordTokens.get(record);
  if (existing) return existing;
  const leaseEpoch = record.leaseEpoch;
  const token: WriterFenceToken = Object.freeze({
    [WRITER_FENCE_TOKEN_BRAND]: true as const,
    get leaseEpoch() {
      return leaseEpoch;
    },
    assertWritable() {
      assertRecordWritable(record, leaseEpoch);
    },
    toJSON(): never {
      throw new Error('PROJECT_WRITER_FENCE_TOKEN_NOT_SERIALIZABLE');
    },
  });
  fenceTokens.set(token, { record, leaseEpoch });
  recordTokens.set(record, token);
  return token;
}

function assertRecordWritable(record: LeaseRecord, expectedEpoch: number): void {
  if (record.leaseEpoch !== expectedEpoch) {
    record.state = 'invalidated';
    notifyReleaseListeners(record);
    finishDrainIfIdle(record);
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  }
  const current = operationContext.getStore();
  if (current) {
    if (current.record !== record) throw new Error('PROJECT_WRITER_OPERATION_REPOSITORY_MISMATCH');
    assertOperationWritable(current);
    return;
  }
  if (record.state === 'draining' || record.state === 'released') throw new Error('PROJECT_WRITER_AUTHORITY_RELEASED');
  if (record.state === 'invalidated') throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  if (!leaseIdentityMatches(record)) {
    record.state = 'invalidated';
    notifyReleaseListeners(record);
    finishDrainIfIdle(record);
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  }
}

function assertLeaseActive(record: LeaseRecord): void {
  if (record.state === 'draining') throw new Error('PROJECT_WRITER_AUTHORITY_RELEASED');
  if (record.state === 'released') throw new Error('PROJECT_WRITER_AUTHORITY_RELEASED');
  if (record.state === 'invalidated') throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  if (!leaseIdentityMatches(record)) {
    record.state = 'invalidated';
    notifyReleaseListeners(record);
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  }
}

function assertOperationWritable(context: OperationContext): void {
  if (!context.active) throw new Error('PROJECT_WRITER_OPERATION_ENDED');
  const { record } = context;
  if (record.state === 'invalidated' || !leaseIdentityMatches(record)) {
    record.state = 'invalidated';
    notifyReleaseListeners(record);
    finishDrainIfIdle(record);
    throw new Error('PROJECT_WRITER_AUTHORITY_INVALIDATED');
  }
  if (record.state === 'released') throw new Error('PROJECT_WRITER_AUTHORITY_RELEASED');
  // Draining admits no new contexts, but already-admitted work may finish.
}

function notifyReleaseListeners(record: LeaseRecord): void {
  const listeners = record.releaseListeners.splice(0);
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Release hooks must never prevent lease drain or releaseSync().
    }
  }
}

function requestDrain(record: LeaseRecord): void {
  if (record.state === 'active') record.state = 'draining';
  if (record.state === 'draining' && !leaseIdentityMatches(record)) record.state = 'invalidated';
  notifyReleaseListeners(record);
  finishDrainIfIdle(record);
}

function finishDrainIfIdle(record: LeaseRecord): void {
  if (record.activeOperations !== 0 || (record.state !== 'draining' && record.state !== 'invalidated')) return;
  if (record.state === 'draining' && leaseIdentityMatches(record)) {
    record.lease.releaseSync();
    record.state = 'released';
  } else {
    // The primitive closes its descriptor but only unlinks the exact inode it
    // originally acquired, so this is safe after identity loss as well.
    record.lease.releaseSync();
    record.state = 'invalidated';
  }
  const waiters = record.releaseWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

function leaseIdentityMatches(record: LeaseRecord): boolean {
  try {
    const current = lstatSync(record.lockPath);
    return current.isFile() && !current.isSymbolicLink() &&
      Number(current.dev) === record.lockDev && Number(current.ino) === record.lockIno;
  } catch {
    return false;
  }
}
