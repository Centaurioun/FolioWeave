import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  IdmlInddLineageRecordSchema,
  isAllowedNativeJobTransition,
  NativeJobEventSchema,
  NativeJobRecordSchema,
  type IdmlInddLineageRecord,
  type NativeJobRecord,
  type NativeJobState,
} from '../../packages/contracts/src/index.ts';
import {
  evaluateIdmlInddLineage,
  idmlInddLineageApprovalScopeDigest,
  idmlInddLineageScopeDigest,
} from '../../packages/native-bridge/src/idml-indd-lineage.ts';
import type { LocalApprovalStore } from './approval-store.ts';

export const ZERO_DIGEST = '0'.repeat(64);
export const DiskEventSchema = NativeJobEventSchema.extend({ job: NativeJobRecordSchema }).strict();
export const SnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().nonnegative(),
  lastDigest: z.string().regex(/^[a-f0-9]{64}$/),
  journalByteOffset: z.number().int().nonnegative().optional(),
  lastLineByteLength: z.number().int().nonnegative().optional(),
  jobs: z.array(NativeJobRecordSchema),
}).strict();
export type DiskEvent = ReturnType<typeof DiskEventSchema.parse>;
export type Snapshot = ReturnType<typeof SnapshotSchema.parse>;

const WORKER_PHASE_TRANSITIONS: Readonly<
  Record<NonNullable<NativeJobRecord['workerSession']>['phase'], readonly NonNullable<NativeJobRecord['workerSession']>['phase'][]>
> = {
  starting: ['ready', 'dispatched', 'worker-exited-unexpectedly', 'unknown-outcome', 'reconciliation-required'],
  ready: ['dispatched', 'cancellation-requested', 'worker-exited', 'worker-exited-unexpectedly', 'unknown-outcome', 'reconciliation-required'],
  dispatched: ['cancellation-requested', 'termination-acknowledged', 'worker-exited', 'worker-exited-unexpectedly', 'response-received', 'unknown-outcome', 'reconciliation-required'],
  'cancellation-requested': ['termination-acknowledged', 'worker-exited-unexpectedly', 'unknown-outcome', 'reconciliation-required'],
  'termination-acknowledged': ['worker-exited', 'worker-exited-unexpectedly', 'unknown-outcome', 'reconciliation-required'],
  'worker-exited': ['response-received', 'unknown-outcome', 'reconciliation-required'],
  'worker-exited-unexpectedly': ['unknown-outcome', 'reconciliation-required'],
  'response-received': ['worker-exited', 'cancellation-requested', 'unknown-outcome', 'reconciliation-required'],
  'unknown-outcome': ['reconciliation-required'],
  'reconciliation-required': [],
};

const HOST_CHANNEL_PHASE_TRANSITIONS: Readonly<
  Record<NonNullable<NativeJobRecord['hostChannelSession']>['phase'], readonly NonNullable<NativeJobRecord['hostChannelSession']>['phase'][]>
> = {
  'pairing-active': ['request-dispatched', 'revoked', 'expired', 'refused', 'reconciliation-required'],
  'request-dispatched': ['response-received', 'refused', 'unknown-outcome', 'reconciliation-required'],
  'response-received': [],
  revoked: [],
  expired: [],
  refused: [],
  'unknown-outcome': ['reconciliation-required'],
  'reconciliation-required': [],
};

const TERMINATION_ACKNOWLEDGED_PHASES: ReadonlySet<NonNullable<NativeJobRecord['workerSession']>['phase']> = new Set([
  'termination-acknowledged',
  'worker-exited',
  'worker-exited-unexpectedly',
  'unknown-outcome',
  'reconciliation-required',
]);

export function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function idempotencyKey(projectId: string, key: string): string {
  return `${projectId}\u0000${key}`;
}

export function transitionEventType(state: NativeJobState): 'job-recovered' | 'job-transitioned' {
  return state === 'unknown-outcome' || state === 'reconciliation-required' ? 'job-recovered' : 'job-transitioned';
}

export function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

export async function lstatOptional(filePath: string) {
  try { return await lstat(filePath); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
}

export function assertGenesisCheckpoint(checkpoint: Snapshot | undefined, corrupt: (msg: string) => Error): boolean {
  const matched = checkpoint?.sequence === 0;
  if (matched && checkpoint?.lastDigest !== ZERO_DIGEST) throw corrupt('snapshot genesis digest mismatch');
  return matched;
}

export function hasSnapshotByteOffsets(
  checkpoint: Snapshot | undefined,
): checkpoint is Snapshot & { journalByteOffset: number; lastLineByteLength: number } {
  return Boolean(
    checkpoint &&
    checkpoint.sequence > 0 &&
    checkpoint.journalByteOffset !== undefined &&
    checkpoint.lastLineByteLength !== undefined,
  );
}

export function isPrivateDirectoryStat(st: Stats): boolean {
  return st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o077) === 0;
}

export function matchesEventHeader(event: DiskEvent): boolean {
  return event.jobId === event.job.jobId && event.jobVersion === event.job.jobVersion && event.state === event.job.state;
}

export function isValidNewCreatedJob(prior: NativeJobRecord | undefined, job: NativeJobRecord): boolean {
  return !prior && job.state === 'queued' && job.jobVersion === 1 && !job.idmlInddLineage;
}

export function lineageMutatedOutsideEvent(prior: NativeJobRecord, event: DiskEvent): boolean {
  if (event.eventType === 'idml-indd-lineage') return false;
  return canonicalJson(prior.idmlInddLineage ?? null) !== canonicalJson(event.job.idmlInddLineage ?? null);
}

export function findEventUpdateFailure(prior: NativeJobRecord, event: DiskEvent): string | null {
  if (event.eventType === 'idml-indd-lineage') {
    return isValidLineageAttachmentEvent(prior, event.job.idmlInddLineage)
      ? null
      : 'invalid, duplicate or job-unbound IDML-to-INDD lineage event';
  }
  if (event.eventType === 'worker-lifecycle') {
    const after = event.job.workerSession;
    return after && event.job.state === prior.state && isValidWorkerSessionUpdate(prior.workerSession, after)
      ? null
      : 'invalid worker lifecycle event';
  }
  if (event.eventType === 'host-channel-session') {
    return event.job.state === prior.state && isValidHostChannelSessionUpdate(prior.hostChannelSession, event.job.hostChannelSession!)
      ? null
      : 'invalid host channel session event';
  }
  return isAllowedNativeJobTransition(prior.state, event.job.state) ? null : 'invalid transition event';
}

export function isPrivateRegularFile(st: Stats): boolean {
  return st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && (st.mode & 0o077) === 0;
}

export function hasSameDevInode(a: { dev: number | bigint; ino: number | bigint }, b: { dev: number | bigint; ino: number | bigint }): boolean {
  return Number(a.dev) === Number(b.dev) && Number(a.ino) === Number(b.ino);
}

export async function verifyPostSyncJournalStat(journalPath: string, opened: Stats): Promise<void> {
  const after = await lstatOptional(journalPath);
  if (!after || !isPrivateRegularFile(after) || !hasSameDevInode(after, opened) || after.size !== opened.size) {
    throw new Error('Native job journal changed during recovery synchronization');
  }
}

export async function verifyNewJobLineageRecord(params: {
  current: NativeJobRecord | undefined;
  lineageInput: IdmlInddLineageRecord;
  currentPlan: { issuePlanId: string; issuePlanVersion: number; issuePlanDigest: string };
  nowMs: number;
  approvalStore?: LocalApprovalStore;
}): Promise<IdmlInddLineageRecord> {
  const { current, lineageInput, currentPlan, nowMs, approvalStore } = params;
  if (!current || current.state !== 'succeeded') throw new Error('IDML-to-INDD lineage requires a succeeded native job');
  if (current.idmlInddLineage) throw new Error('IDML-to-INDD lineage is already attached and immutable');
  const lineage = IdmlInddLineageRecordSchema.parse(lineageInput);
  assertLineageMatchesJobAndScope(current, lineage);
  await assertConsumedLineageApproval(current, lineage, approvalStore);
  const validation = evaluateIdmlInddLineage(lineage, {
    now: nowMs,
    currentIssuePlanId: currentPlan.issuePlanId,
    currentIssuePlanVersion: currentPlan.issuePlanVersion,
    currentIssuePlanDigest: currentPlan.issuePlanDigest,
  });
  if (validation.status !== 'valid-untrusted-lineage') throw new Error(`IDML-to-INDD lineage is invalid: ${validation.reason}`);
  return lineage;
}

function assertLineageMatchesJobAndScope(current: NativeJobRecord, lineage: IdmlInddLineageRecord): void {
  if (!matchesJobLineageIdentity(current, lineage)) {
    throw new Error('IDML-to-INDD lineage does not match immutable job identity or approval');
  }
  const lineageScopeDigest = idmlInddLineageScopeDigest(lineage.scope);
  if (lineage.approval.approvalScopeDigest !== idmlInddLineageApprovalScopeDigest(lineage.approval.scope)) {
    throw new Error('IDML-to-INDD lineage approval scope digest mismatch');
  }
  if (!matchesJobLineageApprovalScope(current, lineage, lineageScopeDigest)) {
    throw new Error('IDML-to-INDD lineage approval scope does not match the immutable job and lineage');
  }
}

async function assertConsumedLineageApproval(
  current: NativeJobRecord,
  lineage: IdmlInddLineageRecord,
  approvalStore?: LocalApprovalStore,
): Promise<void> {
  const verified = approvalStore && current.approvalId && current.operationDigest &&
    await approvalStore.verifyConsumedLineageApproval({
      approvalId: lineage.approval.approvalId,
      actorId: lineage.approval.actorId,
      approvedAt: lineage.approval.approvedAt,
      expiresAt: lineage.approval.expiresAt,
      consumedAt: lineage.approval.consumedAt,
      scope: lineage.approval.scope,
    });
  if (!verified) {
    throw new Error('Persisted consumed lineage approval is missing or does not match the job and lineage scope');
  }
}

export async function openPrivateReadHandle(filePath: string) {
  const before = await lstat(filePath);
  if (!isPrivateRegularFile(before)) {
    throw new Error(`Native job store file is not private and regular: ${path.basename(filePath)}`);
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (!isPrivateRegularFile(after) || !hasSameDevInode(before, after)) {
      throw new Error(`Native job store file changed during read: ${path.basename(filePath)}`);
    }
    return { handle, stat: after };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function readExact(handle: Awaited<ReturnType<typeof open>>, offset: number, length: number): Promise<Buffer> {
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
    if (bytesRead <= 0) throw new Error('Unexpected EOF while reading native job journal');
    total += bytesRead;
  }
  return buffer;
}

export async function findCompleteJournalLength(
  handle: Awaited<ReturnType<typeof open>>,
  fileSize: number,
): Promise<{ completeLength: number; tailBytes: Buffer }> {
  if (fileSize === 0) return { completeLength: 0, tailBytes: Buffer.alloc(0) };
  const lastByte = await readExact(handle, fileSize - 1, 1);
  if (lastByte[0] === 0x0a) return { completeLength: fileSize, tailBytes: Buffer.alloc(0) };
  const chunkSize = 65536;
  let cursor = fileSize;
  while (cursor > 0) {
    const start = Math.max(0, cursor - chunkSize);
    const chunk = await readExact(handle, start, cursor - start);
    const nl = chunk.lastIndexOf(0x0a);
    if (nl !== -1) {
      const completeLength = start + nl + 1;
      const tailBytes = await readExact(handle, completeLength, fileSize - completeLength);
      return { completeLength, tailBytes };
    }
    cursor = start;
  }
  const tailBytes = await readExact(handle, 0, fileSize);
  return { completeLength: 0, tailBytes };
}

export async function readAndVerifyBoundaryEvent(
  handle: Awaited<ReturnType<typeof open>>,
  byteOffset: number,
  lineByteLength: number,
  expectedSequence: number,
  expectedDigest: string,
  onMismatch: () => Error,
  onUncommittedTail?: () => Error,
): Promise<DiskEvent> {
  if (lineByteLength <= 0 || lineByteLength > byteOffset) throw onMismatch();
  const lineStart = byteOffset - lineByteLength;
  const readStart = lineStart > 0 ? lineStart - 1 : 0;
  const readLen = lineByteLength + (lineStart > 0 ? 1 : 0);
  const slice = await readExact(handle, readStart, readLen);
  if (slice.at(-1) !== 0x0a) throw (onUncommittedTail ?? onMismatch)();
  if (lineStart > 0 && slice[0] !== 0x0a) throw onMismatch();
  const lineBytes = slice.subarray(lineStart > 0 ? 1 : 0, slice.length - 1);
  let event: DiskEvent;
  try {
    event = DiskEventSchema.parse(JSON.parse(lineBytes.toString('utf8')));
  } catch {
    throw onMismatch();
  }
  if (event.sequence !== expectedSequence || event.digest !== expectedDigest) throw onMismatch();
  const { digest, ...body } = event;
  if (hash(canonicalJson(body)) !== digest) throw onMismatch();
  return event;
}

export async function openPrivateReadHandleOptional(filePath: string) {
  try { return await openPrivateReadHandle(filePath); }
  catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export async function readPrivateFile(filePath: string): Promise<Buffer> {
  const { handle } = await openPrivateReadHandle(filePath);
  try {
    return await handle.readFile();
  } finally { await handle.close(); }
}

export async function readPrivateFileOptional(filePath: string): Promise<Buffer | null> {
  try { return await readPrivateFile(filePath); }
  catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function matchesJobLineageIdentity(job: NativeJobRecord, lineage: IdmlInddLineageRecord): boolean {
  return lineage.jobId === job.jobId &&
    lineage.scope.projectId === job.projectId &&
    lineage.scope.sourceArtifactId === job.sourceArtifactId &&
    lineage.scope.sourceSha256 === job.sourceSha256 &&
    lineage.scope.issuePlanId === job.issuePlanId &&
    lineage.scope.issuePlanVersion === job.issuePlanVersion &&
    lineage.scope.operationDigest === job.operationDigest &&
    lineage.approval.approvalId === job.approvalId;
}

function matchesJobLineageApprovalScope(
  job: NativeJobRecord,
  lineage: IdmlInddLineageRecord,
  lineageScopeDigest: string,
): boolean {
  const approvalScope = lineage.approval.scope;
  return approvalScope.projectId === job.projectId &&
    approvalScope.documentId === job.documentId &&
    approvalScope.sourceSha256 === job.sourceSha256 &&
    approvalScope.operationDigest === job.operationDigest &&
    approvalScope.planId === job.issuePlanId &&
    approvalScope.planVersion === job.issuePlanVersion &&
    approvalScope.idmlInddLineageScopeDigest === lineageScopeDigest &&
    lineage.approval.scopeDigest === lineageScopeDigest;
}

function isValidLineageAttachmentEvent(
  prior: NativeJobRecord,
  lineage: NativeJobRecord['idmlInddLineage'],
): boolean {
  if (prior.state !== 'succeeded' || prior.idmlInddLineage || !lineage) return false;
  if (!matchesJobLineageIdentity(prior, lineage)) return false;
  if (lineage.approval.approvalScopeDigest !== idmlInddLineageApprovalScopeDigest(lineage.approval.scope)) return false;
  return matchesJobLineageApprovalScope(prior, lineage, idmlInddLineageScopeDigest(lineage.scope));
}

export function immutableIdentity(job: NativeJobRecord): string {
  return JSON.stringify({
    projectId: job.projectId,
    idempotencyKey: job.idempotencyKey,
    requestDigest: job.requestDigest,
    mode: job.mode,
    documentId: job.documentId,
    sourceArtifactId: job.sourceArtifactId,
    sourceSha256: job.sourceSha256,
    issuePlanId: job.issuePlanId,
    issuePlanVersion: job.issuePlanVersion,
    operationDigest: job.operationDigest,
    approvalId: job.approvalId,
    createdAt: job.createdAt,
  });
}

const WORKER_IMMUTABLE_KEYS = ['sessionId', 'requestDigest', 'nonceDigest', 'deadlineAt'] as const;
const WORKER_MONOTONIC_OPT_KEYS = ['childPid', 'responseDigest'] as const;
const WORKER_MONOTONIC_DEF_KEYS = ['exitCode', 'exitSignal'] as const;
const HOST_CHANNEL_IMMUTABLE_KEYS = [
  'sessionId', 'requestId', 'credentialDigest', 'nonceDigest', 'targetScopeDigest',
  'activationScopeDigest', 'expectedHostVersion', 'expectedUxpVersion', 'pluginSha256', 'issuedAt', 'expiresAt',
] as const;

function matchesImmutableFields<T extends object>(before: T, after: T, keys: readonly (keyof T)[]): boolean {
  return keys.every((key) => before[key] === after[key]);
}

function isValidWorkerTerminationState(after: NonNullable<NativeJobRecord['workerSession']>): boolean {
  const hasExitEvidence = after.exitCode != null || after.exitSignal !== undefined;
  if (after.phase === 'termination-acknowledged') return after.terminationAcknowledged === true && hasExitEvidence;
  return after.terminationAcknowledged !== true || (hasExitEvidence && TERMINATION_ACKNOWLEDGED_PHASES.has(after.phase));
}

function preservesMonotonicWorkerFields(
  before: NonNullable<NativeJobRecord['workerSession']>,
  after: NonNullable<NativeJobRecord['workerSession']>,
): boolean {
  const optOk = WORKER_MONOTONIC_OPT_KEYS.every((k) => !before[k] || before[k] === after[k]);
  const defOk = WORKER_MONOTONIC_DEF_KEYS.every((k) => before[k] === undefined || before[k] === after[k]);
  const ackOk = before.terminationAcknowledged !== true || after.terminationAcknowledged === true;
  return optOk && defOk && ackOk;
}

export function isValidWorkerSessionUpdate(
  before: NativeJobRecord['workerSession'],
  after: NonNullable<NativeJobRecord['workerSession']>,
): boolean {
  if (after.hostContacted !== false || !isValidWorkerTerminationState(after)) return false;
  if (!before) {
    return after.phase === 'starting' && after.terminationAcknowledged !== true && after.exitCode === undefined && after.responseDigest === undefined;
  }
  return matchesImmutableFields(before, after, WORKER_IMMUTABLE_KEYS) &&
    preservesMonotonicWorkerFields(before, after) &&
    WORKER_PHASE_TRANSITIONS[before.phase].includes(after.phase);
}

export function isValidHostChannelSessionUpdate(
  before: NativeJobRecord['hostChannelSession'],
  after: NonNullable<NativeJobRecord['hostChannelSession']>,
): boolean {
  if (!after) return false;
  if (after.phase === 'response-received' && after.responseDigest === undefined) return false;
  if (before === undefined) return after.phase === 'pairing-active' && after.responseDigest === undefined;
  const responsePreserved = before.responseDigest === undefined || before.responseDigest === after.responseDigest;
  return matchesImmutableFields(before, after, HOST_CHANNEL_IMMUTABLE_KEYS) &&
    responsePreserved &&
    HOST_CHANNEL_PHASE_TRANSITIONS[before.phase].includes(after.phase);
}

export function canonicalJobs(jobs: NativeJobRecord[]): string {
  return JSON.stringify([...jobs].sort((a, b) => a.jobId.localeCompare(b.jobId)));
}

export async function writeLockOwnerPid(lock: Awaited<ReturnType<typeof acquireWriterLock>>): Promise<void> {
  await lock.writeFile(`${process.pid}\n`);
  await lock.sync();
}

function isMissingProcessError(probeError: unknown): boolean {
  return typeof probeError === 'object' && probeError !== null && 'code' in probeError && probeError.code === 'ESRCH';
}

function assertProcessNotRunning(ownerPid: number): void {
  try {
    process.kill(ownerPid, 0);
    throw new Error('Native job store writer lock is held by a live process');
  } catch (probeError) {
    if (probeError instanceof Error && probeError.message.includes('held by a live process')) throw probeError;
    if (!isMissingProcessError(probeError)) {
      throw new Error('Cannot verify writer lock owner; writes are blocked');
    }
  }
}

async function clearStaleWriterLock(lockPath: string): Promise<void> {
  let ownerPid: number;
  try { ownerPid = Number((await readPrivateFile(lockPath)).toString('utf8').trim()); }
  catch { throw new Error('Native job store writer lock is unreadable; writes are blocked'); }
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
    throw new Error('Native job store writer lock has invalid owner; writes are blocked');
  }
  assertProcessNotRunning(ownerPid);
  await rm(lockPath);
}

async function openExclusivePrivateLock(lockPath: string) {
  const handle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
  const stat = await handle.stat();
  if (!isPrivateRegularFile(stat)) {
    await handle.close();
    throw new Error('Native job store lock file is not private and regular');
  }
  return handle;
}

export async function acquireWriterLock(lockPath: string) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await openExclusivePrivateLock(lockPath);
    } catch (error) {
      if (attempt > 0 || !isAlreadyExists(error)) throw new Error('Native job store writer lock is held; single-process writer required');
      await clearStaleWriterLock(lockPath);
    }
  }
  throw new Error('Unable to acquire native job writer lock');
}

function isAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST';
}

export async function unlinkOwnedLock(lockPath: string, expected: { dev: number; ino: number }): Promise<void> {
  try {
    const current = await lstat(lockPath);
    const sameRegularFile = current.isFile() && !current.isSymbolicLink() && hasSameDevInode(current, expected);
    if (sameRegularFile) {
      await rm(lockPath, { force: true });
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}
