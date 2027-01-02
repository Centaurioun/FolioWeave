import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  IdmlInddLineageRecordSchema,
  isAllowedNativeJobTransition,
  NativeJobEventSchema,
  NativeJobRecordSchema,
  type NativeJobRecord,
  type NativeJobState,
  type IdmlInddLineageRecord,
} from '../../packages/contracts/src/index.ts';
import { evaluateIdmlInddLineage, idmlInddLineageApprovalScopeDigest, idmlInddLineageScopeDigest } from '../../packages/native-bridge/src/idml-indd-lineage.ts';
import type { LocalApprovalStore } from './approval-store.ts';
import { fencedAppendJournalLine, fencedAtomicReplaceFile } from './fenced-persistence.ts';
import {
  assertOwnedPrivateDirectory,
  DEFAULT_READONLY_MAX_METADATA_BYTES,
  inspectJournalTailSync,
  readOwnedPrivateFile,
} from './readonly-fs-helpers.ts';
import { withStoreWriterLock, type StoreWriterLockErrorMessages } from './store-writer-lock.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

const NATIVE_JOB_WRITER_LOCK_ERRORS: StoreWriterLockErrorMessages = {
  unsafe: 'Native job store writer lock is not private and regular',
  unavailable: 'Native job store writer lock is held; single-process writer required',
  unreadable: 'Native job store writer lock is unreadable; writes are blocked',
  invalid: 'Native job store writer lock has invalid owner; writes are blocked',
  unverifiable: 'Native job store writer lock owner cannot be verified; writes are blocked',
  held: 'Native job store writer lock is held by a live process',
  emptyTimeout: 'Native job store writer lock has invalid owner; writes are blocked',
};
const BIND_SERVER_WRITER_FENCE = Symbol('bind server writer fence');

const ZERO_DIGEST = '0'.repeat(64);
const DiskEventSchema = NativeJobEventSchema.extend({ job: NativeJobRecordSchema }).strict();
const WORKER_PHASE_TRANSITIONS: Readonly<Record<NonNullable<NativeJobRecord['workerSession']>['phase'], readonly NonNullable<NativeJobRecord['workerSession']>['phase'][]>> = {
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
const HOST_CHANNEL_PHASE_TRANSITIONS: Readonly<Record<NonNullable<NativeJobRecord['hostChannelSession']>['phase'], readonly NonNullable<NativeJobRecord['hostChannelSession']>['phase'][]>> = {
  'pairing-active': ['request-dispatched', 'revoked', 'expired', 'refused', 'reconciliation-required'],
  'request-dispatched': ['response-received', 'refused', 'unknown-outcome', 'reconciliation-required'],
  'response-received': [],
  revoked: [],
  expired: [],
  refused: [],
  'unknown-outcome': ['reconciliation-required'],
  'reconciliation-required': [],
};
const ACTIVE_WORKER_JOB_STATES: ReadonlySet<NativeJobState> = new Set(['running', 'unknown-outcome', 'reconciliation-required']);
const RECOVERABLE_HOST_CHANNEL_PHASES: ReadonlySet<NonNullable<NativeJobRecord['hostChannelSession']>['phase']> = new Set([
  'pairing-active',
  'request-dispatched',
  'unknown-outcome',
]);
const TERMINATION_ACKNOWLEDGED_PHASES: ReadonlySet<NonNullable<NativeJobRecord['workerSession']>['phase']> = new Set([
  'termination-acknowledged',
  'worker-exited',
  'worker-exited-unexpectedly',
  'unknown-outcome',
  'reconciliation-required',
]);
const SnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().nonnegative(),
  lastDigest: z.string().regex(/^[a-f0-9]{64}$/),
  jobs: z.array(NativeJobRecordSchema),
}).strict();
type DiskEvent = ReturnType<typeof DiskEventSchema.parse>;
type Snapshot = ReturnType<typeof SnapshotSchema.parse>;

export interface NativeJobStoreOptions {
  now?: () => number;
  snapshotEvery?: number;
  fault?: (point: string) => void | Promise<void>;
  fenceToken?: WriterFenceToken;
  lockTimeoutMs?: number;
}

export class IdempotencyConflictError extends Error {
  constructor() { super('Idempotency key already exists for a different request digest'); this.name = 'IdempotencyConflictError'; }
}

/**
 * Durable local job journal. The journal is authoritative; snapshots only accelerate replay.
 * Writes are serialized and protected by an exclusive per-append lock file. This is local,
 * single-host coordination, not a distributed lock or protection from a hostile same-UID process.
 */
export class NativeJobStore {
  private readonly root: string;
  private readonly options: Required<Pick<NativeJobStoreOptions, 'now' | 'snapshotEvery'>> & NativeJobStoreOptions;
  private readonly jobs = new Map<string, NativeJobRecord>();
  private readonly idempotency = new Map<string, string>();
  private diagnostics: string[] = [];
  private sequence = 0;
  private lastDigest = ZERO_DIGEST;
  private replayedJournal: { dev: number; ino: number; sha256: string } | null | undefined;
  private loaded = false;
  private poisoned = false;
  private writeQueue: Promise<unknown> = Promise.resolve();

  [BIND_SERVER_WRITER_FENCE](token: WriterFenceToken, bind = true): void {
    const current = this.options.fenceToken;
    if (current && current !== token) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
    assertWriterFenceToken(token);
    if (bind) this.options.fenceToken = token;
  }

  constructor(rootDir: string, options: NativeJobStoreOptions = {}) {
    if (!path.isAbsolute(rootDir)) throw new Error('Native job store root must be absolute');
    this.root = path.resolve(rootDir);
    this.options = { now: options.now ?? Date.now, snapshotEvery: options.snapshotEvery ?? 32, ...options };
    if (!Number.isSafeInteger(this.options.snapshotEvery) || this.options.snapshotEvery < 1) throw new Error('snapshotEvery must be a positive integer');
  }

  async load(): Promise<void> {
    return this.enqueue(async () => {
      if (this.loaded) return;
      assertWriterFenceToken(this.options.fenceToken);
      await this.ensurePrivateRoot();
      await this.withWriterLock(async () => {
        assertWriterFenceToken(this.options.fenceToken);
        const staging = new NativeJobStore(this.root, this.options);
        try {
          await staging.loadUnlocked();
          await staging.syncReplayedJournal();
          this.replaceProjection(staging);
        } catch (error) {
          this.diagnostics = [...staging.diagnostics];
          throw error;
        }
      });
    });
  }

  private async loadUnlocked(): Promise<void> {
    if (this.loaded) return;
    await this.ensurePrivateRoot();
    const checkpoint = await this.readSnapshotCheckpoint();
    const journalPath = path.join(this.root, 'jobs.journal');
    const journal = await this.readJournalOrEmptyCheckpoint(journalPath, checkpoint);
    if (!journal) {
      this.replayedJournal = null;
      this.loaded = true;
      return;
    }
    const completeLength = journal.bytes.lastIndexOf(0x0a) + 1;
    const completeBytes = journal.bytes.subarray(0, completeLength);
    const tailBytes = journal.bytes.subarray(completeLength);
    if (tailBytes.length > 0) {
      await this.recoverTornJournalTail(journalPath, completeLength, tailBytes);
    }
    this.replayJournalLines(completeBytes, checkpoint);
    this.replayedJournal = {
      dev: journal.dev,
      ino: journal.ino,
      sha256: createHash('sha256').update(completeBytes).digest('hex'),
    };
    this.loaded = true;
  }

  private async readJournalOrEmptyCheckpoint(journalPath: string, checkpoint?: Snapshot) {
    try {
      return await readPrivateFileWithIdentity(journalPath);
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (checkpoint && checkpoint.sequence > 0) throw new Error('Native job snapshot exists without its journal; writes are blocked');
      return null;
    }
  }

  private async readSnapshotCheckpoint(): Promise<Snapshot | undefined> {
    const snapshotPath = path.join(this.root, 'jobs.snapshot');
    try {
      const raw = (await readPrivateFile(snapshotPath)).toString('utf8');
      let checkpoint: Snapshot;
      try { checkpoint = SnapshotSchema.parse(JSON.parse(raw)); }
      catch { throw new Error('Native job snapshot is corrupt or has an unknown schema'); }
      if (new Set(checkpoint.jobs.map((job) => job.jobId)).size !== checkpoint.jobs.length) {
        throw new Error('Native job snapshot contains duplicate job IDs');
      }
      return checkpoint;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  private async recoverTornJournalTail(journalPath: string, completeLength: number, tailBytes: Buffer): Promise<void> {
    assertWriterFenceToken(this.options.fenceToken);
    this.diagnostics.push('Final unterminated journal bytes were preserved in a private recovery sidecar; only this uncommitted suffix was removed from the active journal.');
    await this.preserveTornTail(tailBytes);
    assertWriterFenceToken(this.options.fenceToken);
    const before = await lstat(journalPath);
    const handle = await open(journalPath, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const after = await handle.stat();
      if (!isPrivateRegularFile(after) || !hasSameDevInode(before, after)) {
        throw new Error('Native job journal changed before torn-tail recovery');
      }
      await handle.truncate(completeLength);
      await handle.sync();
    } finally { await handle.close(); }
    await this.syncRootDirectory();
  }

  private replayJournalLines(completeBytes: Buffer, checkpoint?: Snapshot): void {
    let checkpointMatched = assertGenesisCheckpoint(checkpoint, (msg) => this.corrupt(msg));
    for (const line of completeBytes.toString('utf8').split('\n').filter(Boolean)) {
      const event = this.parseAndVerifyChainEvent(line);
      this.applyEvent(event);
      checkpointMatched = this.checkReplayCheckpoint(checkpoint, checkpointMatched);
    }
    if (checkpoint && !checkpointMatched) throw this.corrupt('snapshot checkpoint is beyond valid journal history');
  }

  private parseAndVerifyChainEvent(line: string): DiskEvent {
    let event: DiskEvent;
    try { event = DiskEventSchema.parse(JSON.parse(line)); }
    catch { throw this.corrupt('complete journal record is invalid'); }
    if (event.sequence !== this.sequence + 1) throw this.corrupt('journal sequence gap');
    if (event.previousDigest !== this.lastDigest) throw this.corrupt('journal hash-chain predecessor mismatch');
    const { digest, ...body } = event;
    if (hash(canonicalJson(body)) !== digest) throw this.corrupt('journal digest mismatch');
    return event;
  }

  private checkReplayCheckpoint(checkpoint: Snapshot | undefined, alreadyMatched: boolean): boolean {
    if (checkpoint?.sequence !== this.sequence) return alreadyMatched;
    const digestMismatch = checkpoint.lastDigest !== this.lastDigest;
    const jobsMismatch = canonicalJobs(checkpoint.jobs) !== canonicalJobs([...this.jobs.values()]);
    if (digestMismatch || jobsMismatch) throw this.corrupt('snapshot does not match journal checkpoint');
    return true;
  }

  async create(input: Omit<NativeJobRecord, 'schemaVersion' | 'jobId' | 'state' | 'jobVersion' | 'createdAt' | 'updatedAt' | 'idmlInddLineage'>): Promise<NativeJobRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      const existing = this.resolveIdempotentJob(input.projectId, input.idempotencyKey, input.requestDigest);
      if (existing) return existing;
      const now = new Date(this.options.now()).toISOString();
      const job = NativeJobRecordSchema.parse({ ...input, schemaVersion: 1, jobId: randomUUID(), state: 'queued', jobVersion: 1, createdAt: now, updatedAt: now });
      await this.options.fault?.('job-create-before-append');
      await this.append('job-created', job);
      // This point models a caller-visible failure after the durable creation event.
      // A retry must discover the existing idempotent record instead of creating another.
      await this.options.fault?.('job-create-after-append');
      return structuredClone(job);
    });
  }

  private resolveIdempotentJob(projectId: string, key: string, requestDigest: string): NativeJobRecord | null {
    const existingId = this.idempotency.get(idempotencyKey(projectId, key));
    if (!existingId) return null;
    const existing = this.jobs.get(existingId)!;
    if (existing.requestDigest !== requestDigest) throw new IdempotencyConflictError();
    return structuredClone(existing);
  }

  async get(jobId: string): Promise<NativeJobRecord | null> {
    this.assertLoaded();
    const job = this.jobs.get(jobId);
    return job ? structuredClone(job) : null;
  }

  async findIdempotent(projectId: string, key: string): Promise<NativeJobRecord | null> {
    this.assertLoaded();
    const jobId = this.idempotency.get(idempotencyKey(projectId, key));
    return jobId ? this.get(jobId) : null;
  }

  async transition(jobId: string, state: NativeJobState, details: { resultArtifactIds?: string[]; failureCode?: string } = {}): Promise<NativeJobRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      const current = this.jobs.get(jobId);
      if (!current) throw new Error(`Unknown native job: ${jobId}`);
      if (!isAllowedNativeJobTransition(current.state, state)) throw new Error(`Illegal native job transition: ${current.state} -> ${state}`);
      const updated = NativeJobRecordSchema.parse({ ...current, ...details, state, jobVersion: current.jobVersion + 1, updatedAt: new Date(this.options.now()).toISOString() });
      await this.options.fault?.(`job-transition-${state}-before-append`);
      await this.append(transitionEventType(state), updated);
      // As above, retry/reconciliation observes the committed transition from the journal.
      await this.options.fault?.(`job-transition-${state}-after-append`);
      return structuredClone(updated);
    });
  }

  async recordWorkerLifecycle(jobId: string, session: NonNullable<NativeJobRecord['workerSession']>): Promise<NativeJobRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      const current = this.jobs.get(jobId);
      if (!current || !ACTIVE_WORKER_JOB_STATES.has(current.state)) throw new Error('Worker lifecycle requires an active native job');
      if (session.hostContacted !== false) throw new Error('Synthetic lifecycle cannot claim native host contact');
      const prior = current.workerSession;
      if (!isValidWorkerSessionUpdate(prior, session)) throw new Error('Worker session identity, evidence or phase transition is invalid');
      const updated = NativeJobRecordSchema.parse({ ...current, workerSession: session, jobVersion: current.jobVersion + 1, updatedAt: session.updatedAt });
      await this.append('worker-lifecycle', updated);
      return structuredClone(updated);
    });
  }

  async recordHostChannelLifecycle(jobId: string, session: NonNullable<NativeJobRecord['hostChannelSession']>): Promise<NativeJobRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      const current = this.jobs.get(jobId);
      if (!current || current.state !== 'succeeded') throw new Error('Host channel lifecycle requires a successfully completed readiness job');
      const prior = current.hostChannelSession;
      if (!isValidHostChannelSessionUpdate(prior, session)) throw new Error('Host channel session identity, evidence or phase transition is invalid');
      const updated = NativeJobRecordSchema.parse({ ...current, hostChannelSession: session, jobVersion: current.jobVersion + 1, updatedAt: session.updatedAt });
      await this.append('host-channel-session', updated);
      return structuredClone(updated);
    });
  }

  async recordIdmlInddLineage(
    jobId: string,
    lineageInput: IdmlInddLineageRecord,
    currentPlan: { issuePlanId: string; issuePlanVersion: number; issuePlanDigest: string },
    approvalStore?: LocalApprovalStore,
  ): Promise<NativeJobRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      const current = this.jobs.get(jobId);
      const lineage = await verifyNewJobLineageRecord({
        current,
        lineageInput,
        currentPlan,
        nowMs: this.options.now(),
        approvalStore,
      });
      const updated = NativeJobRecordSchema.parse({
        ...current!, idmlInddLineage: lineage, jobVersion: current!.jobVersion + 1,
        updatedAt: new Date(this.options.now()).toISOString(),
      });
      await this.append('idml-indd-lineage', updated);
      return structuredClone(updated);
    });
  }

  async list(): Promise<NativeJobRecord[]> {
    this.assertLoaded();
    return [...this.jobs.values()].map((job) => structuredClone(job));
  }

  async readOnlyGet(jobId: string): Promise<NativeJobRecord | null> {
    const snapshot = await this.readOnlySnapshot();
    const job = snapshot.jobs.get(jobId);
    return job ? structuredClone(job) : null;
  }

  async readOnlyFindIdempotent(projectId: string, key: string): Promise<NativeJobRecord | null> {
    const snapshot = await this.readOnlySnapshot();
    const jobId = snapshot.idempotency.get(idempotencyKey(projectId, key));
    if (!jobId) return null;
    const job = snapshot.jobs.get(jobId);
    return job ? structuredClone(job) : null;
  }

  async readOnlyList(): Promise<NativeJobRecord[]> {
    const snapshot = await this.readOnlySnapshot();
    return [...snapshot.jobs.values()].map((job) => structuredClone(job));
  }

  readOnlyGetRecoveryDiagnostics(): readonly string[] {
    return inspectJournalTailSync(this.root, 'jobs.journal', {
      maxBytes: DEFAULT_READONLY_MAX_METADATA_BYTES,
      tornTailDiagnostic: 'Final unterminated journal bytes were observed in read-only mode without modifying disk.',
      unsafeDiagnostic: 'Native job journal could not be verified in read-only mode.',
    });
  }

  private async readOnlySnapshot(): Promise<NativeJobStore> {
    const staging = new NativeJobStore(this.root, { now: this.options.now, snapshotEvery: this.options.snapshotEvery });
    const rootStat = await assertOwnedPrivateDirectory(this.root, 'Native job store root must be a private, non-symlink directory');
    if (!rootStat) return staging;
    const checkpoint = await readOnlyJobSnapshotCheckpoint(this.root);
    const journal = await readOwnedPrivateFile(path.join(this.root, 'jobs.journal'), {
      maxBytes: DEFAULT_READONLY_MAX_METADATA_BYTES,
      unsafeMessage: 'Native job store file is not private and regular: jobs.journal',
      changedMessage: 'Native job store file changed during read: jobs.journal',
      tooLargeMessage: 'Native job journal exceeds read-only size limit',
    });
    if (!journal) {
      if (checkpoint && checkpoint.sequence > 0) throw new Error('Native job snapshot exists without its journal; reads are blocked');
      return staging;
    }
    const completeLength = journal.bytes.lastIndexOf(0x0a) + 1;
    staging.replayJournalLines(journal.bytes.subarray(0, completeLength), checkpoint);
    return staging;
  }

  async recover(): Promise<NativeJobRecord[]> {
    this.assertWritable();
    const recovered: NativeJobRecord[] = [];
    for (const job of [...this.jobs.values()]) {
      const updated = await this.recoverHostChannelSession(job);
      if (updated) recovered.push(updated);
    }
    const active = [...this.jobs.values()].filter((job) => job.state === 'running' || job.state === 'unknown-outcome');
    for (const job of active) {
      recovered.push(await this.recoverActiveJob(job));
    }
    return recovered;
  }

  private async recoverHostChannelSession(job: NativeJobRecord): Promise<NativeJobRecord | null> {
    const session = job.hostChannelSession;
    if (!session || !RECOVERABLE_HOST_CHANNEL_PHASES.has(session.phase)) {
      return null;
    }
    const updatedAt = new Date(this.options.now()).toISOString();
    if (session.phase === 'request-dispatched') {
      const unknown = await this.recordHostChannelLifecycle(job.jobId, { ...session, phase: 'unknown-outcome', updatedAt });
      return this.recordHostChannelLifecycle(job.jobId, {
        ...unknown.hostChannelSession!,
        phase: 'reconciliation-required',
        updatedAt: new Date(this.options.now()).toISOString(),
      });
    }
    return this.recordHostChannelLifecycle(job.jobId, { ...session, phase: 'reconciliation-required', updatedAt });
  }

  private async recoverActiveJob(job: NativeJobRecord): Promise<NativeJobRecord> {
    if (job.workerSession && job.workerSession.phase !== 'reconciliation-required') {
      const session = { ...job.workerSession, phase: 'reconciliation-required' as const, updatedAt: new Date(this.options.now()).toISOString() };
      await this.recordWorkerLifecycle(job.jobId, session);
    }
    if (job.state === 'running') await this.transition(job.jobId, 'unknown-outcome');
    return this.transition(job.jobId, 'reconciliation-required');
  }

  getRecoveryDiagnostics(): readonly string[] { return Object.freeze([...this.diagnostics]); }

  isPoisoned(): boolean { return this.poisoned; }

  getRoot(): string { return this.root; }

  private async ensurePrivateRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(this.root);
    if (!isPrivateDirectoryStat(rootStat)) {
      throw new Error('Native job store root must be a private, non-symlink directory');
    }
  }

  async reload(): Promise<void> {
    return this.enqueue(async () => {
      if (this.poisoned) throw new Error('Native job store writer is poisoned; reload and reconcile before writing');
      await this.reloadUnderWriterLock(false);
    });
  }

  /**
   * Replays and fsyncs the authoritative journal under the writer lock, clearing
   * a poisoned writer state only after full reconciliation succeeds.
   */
  async reloadAndReconcile(): Promise<{ clearedPoisoned: boolean; diagnostics: readonly string[] }> {
    return this.enqueue(async () => {
      const wasPoisoned = this.poisoned;
      await this.reloadUnderWriterLock(true);
      return { clearedPoisoned: wasPoisoned && !this.poisoned, diagnostics: this.getRecoveryDiagnostics() };
    });
  }

  private async reloadUnderWriterLock(clearPoisoned: boolean): Promise<void> {
    assertWriterFenceToken(this.options.fenceToken);
    await this.ensurePrivateRoot();
    await this.withWriterLock(async () => {
      // Readers use the same cross-process lock as append so they cannot replay
      // a complete journal line before its writer has synced it.
      assertWriterFenceToken(this.options.fenceToken);
      const staging = new NativeJobStore(this.root, this.options);
      try {
        await staging.loadUnlocked();
        await staging.syncReplayedJournal();
        this.replaceProjection(staging, clearPoisoned);
      } catch (error) {
        this.diagnostics = [...staging.diagnostics];
        throw error;
      }
    });
  }

  private replaceProjection(staging: NativeJobStore, clearPoisoned = false): void {
    // Swap only after replay and synchronization complete so readers never see
    // an unloaded or partially replaced projection.
    this.jobs.clear();
    for (const [jobId, job] of staging.jobs) this.jobs.set(jobId, job);
    this.idempotency.clear();
    for (const [key, jobId] of staging.idempotency) this.idempotency.set(key, jobId);
    this.diagnostics = [...staging.diagnostics];
    this.sequence = staging.sequence;
    this.lastDigest = staging.lastDigest;
    this.replayedJournal = staging.replayedJournal;
    this.loaded = true;
    if (clearPoisoned) this.poisoned = false;
  }

  private async syncReplayedJournal(): Promise<void> {
    const replayed = this.replayedJournal;
    if (replayed === undefined) throw new Error('Native job store must be loaded before recovery synchronization');
    if (replayed === null) return;

    const journalPath = path.join(this.root, 'jobs.journal');
    const handle = await open(journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await this.verifyOpenedJournalForSync(handle, replayed);
      await this.options.fault?.('recovery-journal-sync');
      await handle.sync();
      await this.options.fault?.('recovery-journal-directory-sync');
      await this.syncRootDirectory();
      await verifyPostSyncJournalStat(journalPath, opened);
    } finally {
      await handle.close();
    }
  }

  private async verifyOpenedJournalForSync(
    handle: Awaited<ReturnType<typeof open>>,
    replayed: { dev: number; ino: number; sha256: string },
  ): Promise<Stats> {
    const opened = await handle.stat();
    if (!isPrivateRegularFile(opened) || !hasSameDevInode(opened, replayed)) {
      throw new Error('Native job journal identity changed after replay');
    }
    const sha256 = createHash('sha256').update(await handle.readFile()).digest('hex');
    if (sha256 !== replayed.sha256) throw new Error('Native job journal content changed after replay');
    return opened;
  }

  private async append(eventType: DiskEvent['eventType'], job: NativeJobRecord): Promise<void> {
    const event = this.buildDiskEvent(eventType, job);
    const line = `${JSON.stringify(event)}\n`;
    assertWriterFenceToken(this.options.fenceToken);
    await this.withWriterLock(async () => {
      await this.options.fault?.('writer-lock-acquired');
      await this.assertJournalHeadMatchesMemory();
      const journalPath = path.join(this.root, 'jobs.journal');
      await fencedAppendJournalLine({
        journalPath,
        line,
        fenceToken: this.options.fenceToken,
        invalidFileMessage: 'Native job journal must be a private regular file',
        changedDuringOpenMessage: 'Native job journal changed during open',
        onBeforeWrite: () => this.options.fault?.('journal-before-write'),
        onAfterWrite: () => this.options.fault?.('journal-write'),
        onAfterSync: () => this.options.fault?.('journal-sync'),
        onWriteOrSyncError: () => { this.poisoned = true; },
      });
      this.applyEvent(event);
      if (this.sequence % this.options.snapshotEvery === 0) {
        try { await this.writeSnapshot(); }
        catch (error) { this.poisoned = true; throw error; }
      }
    });
  }

  private buildDiskEvent(eventType: DiskEvent['eventType'], job: NativeJobRecord): DiskEvent {
    const base = {
      schemaVersion: 1 as const, sequence: this.sequence + 1, eventId: randomUUID(), eventType, jobId: job.jobId,
      jobVersion: job.jobVersion, state: job.state, occurredAt: job.updatedAt, previousDigest: this.lastDigest, job,
    };
    return DiskEventSchema.parse({ ...base, digest: hash(canonicalJson(base)) });
  }

  private async withWriterLock<T>(action: () => Promise<T>): Promise<T> {
    return withStoreWriterLock(
      {
        lockPath: path.join(this.root, 'jobs.writer-lock'),
        fenceToken: this.options.fenceToken,
        lockTimeoutMs: this.options.lockTimeoutMs ?? 300,
        ensureParentDir: false,
        waitWhileHeld: false,
        errors: NATIVE_JOB_WRITER_LOCK_ERRORS,
      },
      action,
    );
  }

  private applyEvent(event: DiskEvent): void {
    if (!matchesEventHeader(event)) {
      throw this.corrupt('event summary does not match job payload');
    }
    const prior = this.jobs.get(event.jobId);
    if (event.eventType === 'job-created') {
      this.validateJobCreatedEvent(prior, event.job);
    } else {
      this.validateJobUpdateEvent(prior, event);
    }
    this.installProjection(event.job);
    this.sequence = event.sequence;
    this.lastDigest = event.digest;
  }

  private validateJobCreatedEvent(prior: NativeJobRecord | undefined, job: NativeJobRecord): void {
    if (!isValidNewCreatedJob(prior, job)) {
      throw this.corrupt('invalid job creation event');
    }
    if (this.idempotency.has(idempotencyKey(job.projectId, job.idempotencyKey))) {
      throw this.corrupt('duplicate idempotency key in journal');
    }
  }

  private validateJobUpdateEvent(prior: NativeJobRecord | undefined, event: DiskEvent): void {
    if (!prior || event.job.jobVersion !== prior.jobVersion + 1) throw this.corrupt('invalid transition event');
    if (lineageMutatedOutsideEvent(prior, event)) {
      throw this.corrupt('lineage record changed outside its immutable lineage event');
    }
    const failure = findEventUpdateFailure(prior, event);
    if (failure) throw this.corrupt(failure);
    if (immutableIdentity(prior) !== immutableIdentity(event.job)) {
      throw this.corrupt('job identity changed across transition');
    }
  }

  private installProjection(job: NativeJobRecord): void {
    this.jobs.set(job.jobId, job);
    this.idempotency.set(idempotencyKey(job.projectId, job.idempotencyKey), job.jobId);
  }

  private async writeSnapshot(): Promise<void> {
    const snapshot = SnapshotSchema.parse({ schemaVersion: 1, sequence: this.sequence, lastDigest: this.lastDigest, jobs: [...this.jobs.values()] });
    const target = path.join(this.root, 'jobs.snapshot');
    const temp = path.join(this.root, `.jobs.snapshot.${randomUUID()}.tmp`);
    await fencedAtomicReplaceFile({
      targetPath: target,
      tempPath: temp,
      content: JSON.stringify(snapshot),
      directoryPath: this.root,
      fenceToken: this.options.fenceToken,
      ignoreUnsupportedDirSync: true,
      onAfterWrite: () => this.options.fault?.('snapshot-write'),
      onAfterSync: () => this.options.fault?.('snapshot-sync'),
      onBeforeRename: () => this.options.fault?.('snapshot-before-rename'),
      onAfterRename: () => this.options.fault?.('snapshot-rename'),
    });
  }

  private async assertJournalHeadMatchesMemory(): Promise<void> {
    const bytes = await this.readJournalBytesForHeadCheck();
    if (!bytes) return;
    if (bytes.at(-1) !== 0x0a) {
      this.poisoned = true;
      throw new Error('Native job journal has an uncommitted tail; writes are blocked');
    }
    const lastLine = bytes.toString('utf8').trimEnd().split('\n').at(-1);
    try {
      const last = DiskEventSchema.parse(JSON.parse(lastLine ?? ''));
      if (last.sequence !== this.sequence || last.digest !== this.lastDigest) throw new Error('head mismatch');
    } catch {
      this.poisoned = true;
      throw new Error('Native job journal head differs from the loaded projection; stale writer is blocked');
    }
  }

  private async readJournalBytesForHeadCheck(): Promise<Buffer | null> {
    const journalPath = path.join(this.root, 'jobs.journal');
    try {
      const bytes = await readPrivateFile(journalPath);
      if (bytes.length > 0) return bytes;
      if (this.sequence === 0) return null;
      this.poisoned = true;
      throw new Error('Native job journal lost its committed history; stale writer is blocked');
    } catch (error) {
      return this.handleHeadReadError(error);
    }
  }

  private handleHeadReadError(error: unknown): null {
    if (isMissing(error) && this.sequence === 0) return null;
    this.poisoned = true;
    if (error instanceof Error && error.message.includes('lost its committed history')) throw error;
    throw new Error('Native job journal changed or disappeared since load; stale writer is blocked');
  }

  private async preserveTornTail(tail: Buffer): Promise<void> {
    const recoveryPath = path.join(this.root, `jobs.recovery-tail.${randomUUID()}`);
    const tempPath = `${recoveryPath}.tmp`;
    await fencedAtomicReplaceFile({
      targetPath: recoveryPath,
      tempPath,
      content: tail,
      directoryPath: this.root,
      fenceToken: this.options.fenceToken,
      ignoreUnsupportedDirSync: true,
      onAfterWrite: () => this.options.fault?.('recovery-tail-write'),
      onAfterSync: () => this.options.fault?.('recovery-tail-sync'),
    });
  }

  private async syncRootDirectory(): Promise<void> {
    const dir = await open(this.root, constants.O_RDONLY);
    try {
      try { await dir.sync(); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS'].includes(String(code))) throw error;
      }
    } finally { await dir.close(); }
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    this.assertLoaded();
    return this.enqueue(work);
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(work);
    this.writeQueue = result.catch(() => undefined);
    return result;
  }
  private assertLoaded(): void { if (!this.loaded) throw new Error('Native job store must be loaded before use'); }
  private assertWritable(): void { this.assertLoaded(); if (this.poisoned) throw new Error('Native job store writer is poisoned; reload and reconcile before writing'); }
  private corrupt(message: string): Error { this.diagnostics.push(`Journal corruption: ${message}`); return new Error(`Native job journal ${message}; writes are blocked`); }
}

function hash(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function idempotencyKey(projectId: string, key: string): string { return `${projectId}\u0000${key}`; }
function transitionEventType(state: NativeJobState): 'job-recovered' | 'job-transitioned' {
  return state === 'unknown-outcome' || state === 'reconciliation-required' ? 'job-recovered' : 'job-transitioned';
}
function isMissing(error: unknown): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'; }
async function lstatOptional(filePath: string) {
  try { return await lstat(filePath); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
}
function assertGenesisCheckpoint(checkpoint: Snapshot | undefined, corrupt: (msg: string) => Error): boolean {
  const matched = checkpoint?.sequence === 0;
  if (matched && checkpoint?.lastDigest !== ZERO_DIGEST) throw corrupt('snapshot genesis digest mismatch');
  return matched;
}

function isPrivateDirectoryStat(st: Stats): boolean {
  return st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o077) === 0;
}

function matchesEventHeader(event: DiskEvent): boolean {
  return event.jobId === event.job.jobId && event.jobVersion === event.job.jobVersion && event.state === event.job.state;
}

function isValidNewCreatedJob(prior: NativeJobRecord | undefined, job: NativeJobRecord): boolean {
  return !prior && job.state === 'queued' && job.jobVersion === 1 && !job.idmlInddLineage;
}

function lineageMutatedOutsideEvent(prior: NativeJobRecord, event: DiskEvent): boolean {
  if (event.eventType === 'idml-indd-lineage') return false;
  return canonicalJson(prior.idmlInddLineage ?? null) !== canonicalJson(event.job.idmlInddLineage ?? null);
}

function findEventUpdateFailure(prior: NativeJobRecord, event: DiskEvent): string | null {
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

function isPrivateRegularFile(st: Stats): boolean {
  return st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && (st.mode & 0o077) === 0;
}

function hasSameDevInode(a: { dev: number | bigint; ino: number | bigint }, b: { dev: number | bigint; ino: number | bigint }): boolean {
  return Number(a.dev) === Number(b.dev) && Number(a.ino) === Number(b.ino);
}

async function verifyPostSyncJournalStat(journalPath: string, opened: Stats): Promise<void> {
  const after = await lstatOptional(journalPath);
  if (!after || !isPrivateRegularFile(after) || !hasSameDevInode(after, opened) || after.size !== opened.size) {
    throw new Error('Native job journal changed during recovery synchronization');
  }
}

async function verifyNewJobLineageRecord(params: {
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

async function readOnlyJobSnapshotCheckpoint(root: string): Promise<Snapshot | undefined> {
  const file = await readOwnedPrivateFile(path.join(root, 'jobs.snapshot'), {
    maxBytes: DEFAULT_READONLY_MAX_METADATA_BYTES,
    unsafeMessage: 'Native job store file is not private and regular: jobs.snapshot',
    changedMessage: 'Native job store file changed during read: jobs.snapshot',
    tooLargeMessage: 'Native job snapshot exceeds read-only size limit',
  });
  if (!file) return undefined;
  let checkpoint: Snapshot;
  try { checkpoint = SnapshotSchema.parse(JSON.parse(file.bytes.toString('utf8'))); }
  catch { throw new Error('Native job snapshot is corrupt or has an unknown schema'); }
  if (new Set(checkpoint.jobs.map((job) => job.jobId)).size !== checkpoint.jobs.length) {
    throw new Error('Native job snapshot contains duplicate job IDs');
  }
  return checkpoint;
}

async function readPrivateFile(filePath: string): Promise<Buffer> {
  return (await readPrivateFileWithIdentity(filePath)).bytes;
}
async function readPrivateFileWithIdentity(filePath: string): Promise<{
  bytes: Buffer;
  dev: number;
  ino: number;
}> {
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
    return { bytes: await handle.readFile(), dev: Number(after.dev), ino: Number(after.ino) };
  } finally { await handle.close(); }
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
function immutableIdentity(job: NativeJobRecord): string {
  return JSON.stringify({ projectId: job.projectId, idempotencyKey: job.idempotencyKey, requestDigest: job.requestDigest, mode: job.mode, documentId: job.documentId, sourceArtifactId: job.sourceArtifactId, sourceSha256: job.sourceSha256, issuePlanId: job.issuePlanId, issuePlanVersion: job.issuePlanVersion, operationDigest: job.operationDigest, approvalId: job.approvalId, createdAt: job.createdAt });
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

function isValidWorkerSessionUpdate(before: NativeJobRecord['workerSession'], after: NonNullable<NativeJobRecord['workerSession']>): boolean {
  if (after.hostContacted !== false || !isValidWorkerTerminationState(after)) return false;
  if (!before) {
    return after.phase === 'starting' && after.terminationAcknowledged !== true && after.exitCode === undefined && after.responseDigest === undefined;
  }
  return matchesImmutableFields(before, after, WORKER_IMMUTABLE_KEYS) &&
    preservesMonotonicWorkerFields(before, after) &&
    WORKER_PHASE_TRANSITIONS[before.phase].includes(after.phase);
}

function isValidHostChannelSessionUpdate(before: NativeJobRecord['hostChannelSession'], after: NonNullable<NativeJobRecord['hostChannelSession']>): boolean {
  if (!after) return false;
  if (after.phase === 'response-received' && after.responseDigest === undefined) return false;
  if (before === undefined) return after.phase === 'pairing-active' && after.responseDigest === undefined;
  const responsePreserved = before.responseDigest === undefined || before.responseDigest === after.responseDigest;
  return matchesImmutableFields(before, after, HOST_CHANNEL_IMMUTABLE_KEYS) &&
    responsePreserved &&
    HOST_CHANNEL_PHASE_TRANSITIONS[before.phase].includes(after.phase);
}
function canonicalJobs(jobs: NativeJobRecord[]): string {
  return JSON.stringify([...jobs].sort((a, b) => a.jobId.localeCompare(b.jobId)));
}
export { unlinkIfSameInode as unlinkOwnedLock } from './store-writer-lock.ts';

export function bindNativeJobStoreWriterFence(store: NativeJobStore, token: WriterFenceToken): void {
  if (!(store instanceof NativeJobStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, true);
}

export function assertNativeJobStoreWriterFenceBinding(store: NativeJobStore, token: WriterFenceToken): void {
  if (!(store instanceof NativeJobStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, false);
}

export {reloadNativeJobStore,type NativeJobStoreReloadPolicy,type NativeJobStoreReloadResult} from './native-job-reload.ts';
