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

export type FileHandle = Awaited<ReturnType<typeof open>>;

export interface FileIdentity {
  dev: number | bigint;
  ino: number | bigint;
}

export interface PrivateReadHandle {
  handle: FileHandle;
  stat: Stats;
}

export interface ByteRange {
  offset: number;
  length: number;
}

export interface JobIdempotencyScope {
  projectId: string;
  key: string;
}

export interface BoundarySpan {
  byteOffset: number;
  lineByteLength: number;
}

export interface BoundaryEventExpectation {
  sequence: number;
  digest: string;
}

export interface BoundaryEventReadRequest {
  handle: FileHandle;
  span: BoundarySpan;
  expected: BoundaryEventExpectation;
  onMismatch: () => Error;
  onUncommittedTail?: () => Error;
}

export interface LineagePlanContext {
  issuePlanId: string;
  issuePlanVersion: number;
  issuePlanDigest: string;
}

export interface LineageVerificationRequest {
  current: NativeJobRecord | undefined;
  lineageInput: IdmlInddLineageRecord;
  currentPlan: LineagePlanContext;
  nowMs: number;
  approvalStore?: LocalApprovalStore;
}

type WorkerSession = NonNullable<NativeJobRecord['workerSession']>;
type HostChannelSession = NonNullable<NativeJobRecord['hostChannelSession']>;
type EventUpdateValidator = (prior: NativeJobRecord, event: DiskEvent) => string | null;

interface BoundaryReadWindow {
  range: ByteRange;
  prefixBytes: 0 | 1;
}

const NOFOLLOW_FLAG = constants.O_NOFOLLOW ?? 0;
const TAIL_SCAN_CHUNK_BYTES = 65536;
const LINEAGE_APPROVAL_MISMATCH_ERROR =
  'Persisted consumed lineage approval is missing or does not match the job and lineage scope';

const WORKER_PHASE_TRANSITIONS: Readonly<Record<WorkerSession['phase'], readonly WorkerSession['phase'][]>> = {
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

const HOST_CHANNEL_PHASE_TRANSITIONS: Readonly<Record<HostChannelSession['phase'], readonly HostChannelSession['phase'][]>> = {
  'pairing-active': ['request-dispatched', 'revoked', 'expired', 'refused', 'reconciliation-required'],
  'request-dispatched': ['response-received', 'refused', 'unknown-outcome', 'reconciliation-required'],
  'response-received': [],
  revoked: [],
  expired: [],
  refused: [],
  'unknown-outcome': ['reconciliation-required'],
  'reconciliation-required': [],
};

const TERMINATION_ACKNOWLEDGED_PHASES: ReadonlySet<WorkerSession['phase']> = new Set([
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

export function idempotencyKey(scope: JobIdempotencyScope): string {
  return `${scope.projectId}\u0000${scope.key}`;
}

export function transitionEventType(state: NativeJobState): 'job-recovered' | 'job-transitioned' {
  return state === 'unknown-outcome' || state === 'reconciliation-required' ? 'job-recovered' : 'job-transitioned';
}

function hasErrorCode(error: unknown, code: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  return 'code' in error && error.code === code;
}

export function isMissing(error: unknown): boolean {
  return hasErrorCode(error, 'ENOENT');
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
  if (!checkpoint || checkpoint.sequence <= 0) return false;
  return checkpoint.journalByteOffset !== undefined && checkpoint.lastLineByteLength !== undefined;
}

export function isPrivateDirectoryStat(st: Stats): boolean {
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  return (st.mode & 0o077) === 0;
}

export function matchesEventHeader(event: DiskEvent): boolean {
  if (event.jobId !== event.job.jobId) return false;
  return event.jobVersion === event.job.jobVersion && event.state === event.job.state;
}

export function isValidNewCreatedJob(prior: NativeJobRecord | undefined, job: NativeJobRecord): boolean {
  if (prior || job.idmlInddLineage) return false;
  return job.state === 'queued' && job.jobVersion === 1;
}

export function lineageMutatedOutsideEvent(prior: NativeJobRecord, event: DiskEvent): boolean {
  if (event.eventType === 'idml-indd-lineage') return false;
  return canonicalJson(prior.idmlInddLineage ?? null) !== canonicalJson(event.job.idmlInddLineage ?? null);
}

function validateLineageUpdate(prior: NativeJobRecord, event: DiskEvent): string | null {
  return isValidLineageAttachmentEvent(prior, event.job.idmlInddLineage)
    ? null
    : 'invalid, duplicate or job-unbound IDML-to-INDD lineage event';
}

function validateWorkerLifecycleUpdate(prior: NativeJobRecord, event: DiskEvent): string | null {
  const after = event.job.workerSession;
  if (!after || event.job.state !== prior.state) return 'invalid worker lifecycle event';
  return isValidWorkerSessionUpdate(prior.workerSession, after) ? null : 'invalid worker lifecycle event';
}

function validateHostChannelUpdate(prior: NativeJobRecord, event: DiskEvent): string | null {
  const after = event.job.hostChannelSession;
  if (!after || event.job.state !== prior.state) return 'invalid host channel session event';
  return isValidHostChannelSessionUpdate(prior.hostChannelSession, after)
    ? null
    : 'invalid host channel session event';
}

const EVENT_UPDATE_VALIDATORS: Partial<Record<DiskEvent['eventType'], EventUpdateValidator>> = {
  'idml-indd-lineage': validateLineageUpdate,
  'worker-lifecycle': validateWorkerLifecycleUpdate,
  'host-channel-session': validateHostChannelUpdate,
};

export function findEventUpdateFailure(prior: NativeJobRecord, event: DiskEvent): string | null {
  const validator = EVENT_UPDATE_VALIDATORS[event.eventType];
  if (validator) return validator(prior, event);
  return isAllowedNativeJobTransition(prior.state, event.job.state) ? null : 'invalid transition event';
}

export function isPrivateRegularFile(st: Stats): boolean {
  if (!st.isFile() || st.isSymbolicLink()) return false;
  return st.nlink === 1 && (st.mode & 0o077) === 0;
}

export function hasSameDevInode(a: FileIdentity, b: FileIdentity): boolean {
  return Number(a.dev) === Number(b.dev) && Number(a.ino) === Number(b.ino);
}

function matchesOpenedJournalStat(after: Stats | undefined, opened: Stats): boolean {
  if (!after) return false;
  if (!isPrivateRegularFile(after)) return false;
  if (!hasSameDevInode(after, opened)) return false;
  return after.size === opened.size;
}

export async function verifyPostSyncJournalStat(journalPath: string, opened: Stats): Promise<void> {
  const after = await lstatOptional(journalPath);
  if (!matchesOpenedJournalStat(after, opened)) {
    throw new Error('Native job journal changed during recovery synchronization');
  }
}

export async function verifyNewJobLineageRecord(params: LineageVerificationRequest): Promise<IdmlInddLineageRecord> {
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
  if (lineage.approval.approvalScopeDigest !== idmlInddLineageApprovalScopeDigest(lineage.approval.scope)) {
    throw new Error('IDML-to-INDD lineage approval scope digest mismatch');
  }
  if (!matchesJobLineageApprovalScope(current, lineage)) {
    throw new Error('IDML-to-INDD lineage approval scope does not match the immutable job and lineage');
  }
}

async function assertConsumedLineageApproval(
  current: NativeJobRecord,
  lineage: IdmlInddLineageRecord,
  approvalStore?: LocalApprovalStore,
): Promise<void> {
  if (!approvalStore) throw new Error(LINEAGE_APPROVAL_MISMATCH_ERROR);
  if (!current.approvalId || !current.operationDigest) throw new Error(LINEAGE_APPROVAL_MISMATCH_ERROR);
  const verified = await approvalStore.verifyConsumedLineageApproval({
    approvalId: lineage.approval.approvalId,
    actorId: lineage.approval.actorId,
    approvedAt: lineage.approval.approvedAt,
    expiresAt: lineage.approval.expiresAt,
    consumedAt: lineage.approval.consumedAt,
    scope: lineage.approval.scope,
  });
  if (!verified) throw new Error(LINEAGE_APPROVAL_MISMATCH_ERROR);
}

function assertPrivateRegularBeforeOpen(filePath: string, stat: Stats): void {
  if (!isPrivateRegularFile(stat)) {
    throw new Error(`Native job store file is not private and regular: ${path.basename(filePath)}`);
  }
}

async function verifyOpenedReadHandle(
  filePath: string,
  before: Stats,
  handle: FileHandle,
): Promise<PrivateReadHandle> {
  const after = await handle.stat();
  if (!isPrivateRegularFile(after) || !hasSameDevInode(before, after)) {
    throw new Error(`Native job store file changed during read: ${path.basename(filePath)}`);
  }
  return { handle, stat: after };
}

export async function openPrivateReadHandle(filePath: string): Promise<PrivateReadHandle> {
  const before = await lstat(filePath);
  assertPrivateRegularBeforeOpen(filePath, before);
  const handle = await open(filePath, constants.O_RDONLY | NOFOLLOW_FLAG);
  try {
    return await verifyOpenedReadHandle(filePath, before, handle);
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function readExact(handle: FileHandle, range: ByteRange): Promise<Buffer> {
  if (range.length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(range.length);
  let total = 0;
  while (total < range.length) {
    const { bytesRead } = await handle.read(buffer, total, range.length - total, range.offset + total);
    if (bytesRead <= 0) throw new Error('Unexpected EOF while reading native job journal');
    total += bytesRead;
  }
  return buffer;
}

async function findLastNewlineEndOffset(opened: PrivateReadHandle): Promise<number> {
  let cursor = opened.stat.size;
  while (cursor > 0) {
    const start = Math.max(0, cursor - TAIL_SCAN_CHUNK_BYTES);
    const chunk = await readExact(opened.handle, { offset: start, length: cursor - start });
    const nl = chunk.lastIndexOf(0x0a);
    if (nl !== -1) return start + nl + 1;
    cursor = start;
  }
  return 0;
}

export async function findCompleteJournalLength(
  opened: PrivateReadHandle,
): Promise<{ completeLength: number; tailBytes: Buffer }> {
  const fileSize = opened.stat.size;
  if (fileSize === 0) return { completeLength: 0, tailBytes: Buffer.alloc(0) };
  const lastByte = await readExact(opened.handle, { offset: fileSize - 1, length: 1 });
  if (lastByte[0] === 0x0a) return { completeLength: fileSize, tailBytes: Buffer.alloc(0) };
  const completeLength = await findLastNewlineEndOffset(opened);
  const tailBytes = await readExact(opened.handle, {
    offset: completeLength,
    length: fileSize - completeLength,
  });
  return { completeLength, tailBytes };
}

function computeBoundaryReadWindow(span: BoundarySpan, onMismatch: () => Error): BoundaryReadWindow {
  if (span.lineByteLength <= 0 || span.lineByteLength > span.byteOffset) {
    throw onMismatch();
  }
  const lineStart = span.byteOffset - span.lineByteLength;
  const prefixBytes: 0 | 1 = lineStart > 0 ? 1 : 0;
  return {
    prefixBytes,
    range: { offset: lineStart - prefixBytes, length: span.lineByteLength + prefixBytes },
  };
}

function extractBoundaryLineBytes(
  slice: Buffer,
  window: BoundaryReadWindow,
  request: BoundaryEventReadRequest,
): Buffer {
  if (slice.at(-1) !== 0x0a) {
    const makeError = request.onUncommittedTail ?? request.onMismatch;
    throw makeError();
  }
  if (window.prefixBytes === 1 && slice[0] !== 0x0a) {
    throw request.onMismatch();
  }
  return slice.subarray(window.prefixBytes, slice.length - 1);
}

function parseBoundaryEvent(lineBytes: Buffer, onMismatch: () => Error): DiskEvent {
  try {
    return DiskEventSchema.parse(JSON.parse(lineBytes.toString('utf8')));
  } catch {
    throw onMismatch();
  }
}

function assertBoundaryEventMatches(
  event: DiskEvent,
  expected: BoundaryEventExpectation,
  onMismatch: () => Error,
): void {
  if (event.sequence !== expected.sequence) throw onMismatch();
  if (event.digest !== expected.digest) throw onMismatch();
  const { digest, ...body } = event;
  if (hash(canonicalJson(body)) !== digest) throw onMismatch();
}

export async function readAndVerifyBoundaryEvent(request: BoundaryEventReadRequest): Promise<DiskEvent> {
  const window = computeBoundaryReadWindow(request.span, request.onMismatch);
  const slice = await readExact(request.handle, window.range);
  const lineBytes = extractBoundaryLineBytes(slice, window, request);
  const event = parseBoundaryEvent(lineBytes, request.onMismatch);
  assertBoundaryEventMatches(event, request.expected, request.onMismatch);
  return event;
}

export async function openPrivateReadHandleOptional(filePath: string): Promise<PrivateReadHandle | null> {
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
  const checks: readonly [unknown, unknown][] = [
    [lineage.jobId, job.jobId],
    [lineage.scope.projectId, job.projectId],
    [lineage.scope.sourceArtifactId, job.sourceArtifactId],
    [lineage.scope.sourceSha256, job.sourceSha256],
    [lineage.scope.issuePlanId, job.issuePlanId],
    [lineage.scope.issuePlanVersion, job.issuePlanVersion],
    [lineage.scope.operationDigest, job.operationDigest],
    [lineage.approval.approvalId, job.approvalId],
  ];
  return checks.every(([actual, expected]) => actual === expected);
}

function matchesJobLineageApprovalScope(job: NativeJobRecord, lineage: IdmlInddLineageRecord): boolean {
  const lineageScopeDigest = idmlInddLineageScopeDigest(lineage.scope);
  const approvalScope = lineage.approval.scope;
  const checks: readonly [unknown, unknown][] = [
    [approvalScope.projectId, job.projectId],
    [approvalScope.documentId, job.documentId],
    [approvalScope.sourceSha256, job.sourceSha256],
    [approvalScope.operationDigest, job.operationDigest],
    [approvalScope.planId, job.issuePlanId],
    [approvalScope.planVersion, job.issuePlanVersion],
    [approvalScope.idmlInddLineageScopeDigest, lineageScopeDigest],
    [lineage.approval.scopeDigest, lineageScopeDigest],
  ];
  return checks.every(([actual, expected]) => actual === expected);
}

function isValidLineageAttachmentEvent(
  prior: NativeJobRecord,
  lineage: NativeJobRecord['idmlInddLineage'],
): boolean {
  if (prior.state !== 'succeeded') return false;
  if (prior.idmlInddLineage || !lineage) return false;
  if (!matchesJobLineageIdentity(prior, lineage)) return false;
  if (lineage.approval.approvalScopeDigest !== idmlInddLineageApprovalScopeDigest(lineage.approval.scope)) {
    return false;
  }
  return matchesJobLineageApprovalScope(prior, lineage);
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

function isValidWorkerTerminationState(after: WorkerSession): boolean {
  const hasExitEvidence = after.exitCode != null || after.exitSignal !== undefined;
  if (after.phase === 'termination-acknowledged') {
    return after.terminationAcknowledged === true && hasExitEvidence;
  }
  if (after.terminationAcknowledged !== true) return true;
  return hasExitEvidence && TERMINATION_ACKNOWLEDGED_PHASES.has(after.phase);
}

function preservesMonotonicWorkerFields(before: WorkerSession, after: WorkerSession): boolean {
  if (!WORKER_MONOTONIC_OPT_KEYS.every((k) => !before[k] || before[k] === after[k])) return false;
  if (!WORKER_MONOTONIC_DEF_KEYS.every((k) => before[k] === undefined || before[k] === after[k])) return false;
  return before.terminationAcknowledged !== true || after.terminationAcknowledged === true;
}

function isValidInitialWorkerSession(after: WorkerSession): boolean {
  if (after.phase !== 'starting') return false;
  if (after.terminationAcknowledged === true) return false;
  return after.exitCode === undefined && after.responseDigest === undefined;
}

function isValidWorkerSessionTransition(before: WorkerSession, after: WorkerSession): boolean {
  if (!matchesImmutableFields(before, after, WORKER_IMMUTABLE_KEYS)) return false;
  if (!preservesMonotonicWorkerFields(before, after)) return false;
  return WORKER_PHASE_TRANSITIONS[before.phase].includes(after.phase);
}

export function isValidWorkerSessionUpdate(
  before: NativeJobRecord['workerSession'],
  after: WorkerSession,
): boolean {
  if (after.hostContacted !== false) return false;
  if (!isValidWorkerTerminationState(after)) return false;
  return before ? isValidWorkerSessionTransition(before, after) : isValidInitialWorkerSession(after);
}

function isValidInitialHostChannelSession(after: HostChannelSession): boolean {
  return after.phase === 'pairing-active' && after.responseDigest === undefined;
}

function isValidHostChannelSessionTransition(before: HostChannelSession, after: HostChannelSession): boolean {
  if (!matchesImmutableFields(before, after, HOST_CHANNEL_IMMUTABLE_KEYS)) return false;
  if (before.responseDigest !== undefined && before.responseDigest !== after.responseDigest) return false;
  return HOST_CHANNEL_PHASE_TRANSITIONS[before.phase].includes(after.phase);
}

export function isValidHostChannelSessionUpdate(
  before: NativeJobRecord['hostChannelSession'],
  after: HostChannelSession,
): boolean {
  if (!after) return false;
  if (after.phase === 'response-received' && after.responseDigest === undefined) return false;
  return before === undefined
    ? isValidInitialHostChannelSession(after)
    : isValidHostChannelSessionTransition(before, after);
}

export function canonicalJobs(jobs: NativeJobRecord[]): string {
  return JSON.stringify([...jobs].sort((a, b) => a.jobId.localeCompare(b.jobId)));
}

export async function writeLockOwnerPid(lock: FileHandle): Promise<void> {
  await lock.writeFile(`${process.pid}\n`);
  await lock.sync();
}

function isMissingProcessError(probeError: unknown): boolean {
  return hasErrorCode(probeError, 'ESRCH');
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

async function openExclusivePrivateLock(lockPath: string): Promise<FileHandle> {
  const handle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG, 0o600);
  const stat = await handle.stat();
  if (!isPrivateRegularFile(stat)) {
    await handle.close();
    throw new Error('Native job store lock file is not private and regular');
  }
  return handle;
}

export async function acquireWriterLock(lockPath: string): Promise<FileHandle> {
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
  return hasErrorCode(error, 'EEXIST');
}

export async function unlinkOwnedLock(lockPath: string, expected: FileIdentity): Promise<void> {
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
