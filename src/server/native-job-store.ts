import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import {
  isAllowedNativeJobTransition,
  NativeJobRecordSchema,
  type NativeJobRecord,
  type NativeJobState,
  type IdmlInddLineageRecord,
} from '../../packages/contracts/src/index.ts';
import type { LocalApprovalStore } from './approval-store.ts';
import { fencedAppendJournalLine, fencedAtomicReplaceFile } from './fenced-persistence.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';
import {
  acquireWriterLock,
  assertGenesisCheckpoint,
  canonicalJobs,
  canonicalJson,
  DiskEventSchema,
  findCompleteJournalLength,
  findEventUpdateFailure,
  hash,
  hasSameDevInode,
  idempotencyKey,
  immutableIdentity,
  isMissing,
  isPrivateDirectoryStat,
  isPrivateRegularFile,
  isValidHostChannelSessionUpdate,
  isValidNewCreatedJob,
  isValidWorkerSessionUpdate,
  lineageMutatedOutsideEvent,
  matchesEventHeader,
  openPrivateReadHandle,
  readAndVerifyBoundaryEvent,
  readExact,
  readPrivateFile,
  SnapshotSchema,
  transitionEventType,
  unlinkOwnedLock,
  verifyNewJobLineageRecord,
  verifyPostSyncJournalStat,
  writeLockOwnerPid,
  ZERO_DIGEST,
  type DiskEvent,
  type Snapshot,
} from './native-job-store-helpers.ts';
const BIND_SERVER_WRITER_FENCE = Symbol('bind server writer fence');

const ACTIVE_WORKER_JOB_STATES: ReadonlySet<NativeJobState> = new Set(['running', 'unknown-outcome', 'reconciliation-required']);
const RECOVERABLE_HOST_CHANNEL_PHASES: ReadonlySet<NonNullable<NativeJobRecord['hostChannelSession']>['phase']> = new Set([
  'pairing-active',
  'request-dispatched',
  'unknown-outcome',
]);

export interface NativeJobStoreOptions {
  now?: () => number;
  snapshotEvery?: number;
  fault?: (point: string) => void | Promise<void>;
  fenceToken?: WriterFenceToken;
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
  private journalDev: number | null = null;
  private journalIno: number | null = null;
  private journalByteOffset = 0;
  private lastLineByteLength = 0;
  private replayedJournal: {
    dev: number;
    ino: number;
    size: number;
    sequence: number;
    lastDigest: string;
    lastLineByteLength: number;
  } | null | undefined;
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
      await this.loadUnderLock();
    });
  }

  private async loadUnderLock(): Promise<void> {
    assertWriterFenceToken(this.options.fenceToken);
    await this.ensurePrivateRoot();
    await this.withWriterLock(async (lock) => {
      assertWriterFenceToken(this.options.fenceToken);
      await writeLockOwnerPid(lock);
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
  }

  private async loadUnlocked(): Promise<void> {
    if (this.loaded) return;
    await this.ensurePrivateRoot();
    const checkpoint = await this.readSnapshotCheckpoint();
    const journalPath = path.join(this.root, 'jobs.journal');
    let opened: Awaited<ReturnType<typeof openPrivateReadHandle>>;
    try { opened = await openPrivateReadHandle(journalPath); }
    catch (error) {
      if (isMissing(error)) {
        if (checkpoint && checkpoint.sequence > 0) throw new Error('Native job snapshot exists without its journal; writes are blocked');
        this.replayedJournal = null;
        this.loaded = true;
        return;
      }
      throw error;
    }
    try {
      const { completeLength, tailBytes } = await findCompleteJournalLength(opened.handle, opened.stat.size);
      if (tailBytes.length > 0) {
        await this.recoverTornJournalTail(journalPath, completeLength, tailBytes);
      }

      const canAnchorFromSnapshot = Boolean(
        checkpoint &&
        checkpoint.sequence > 0 &&
        checkpoint.journalByteOffset !== undefined &&
        checkpoint.lastLineByteLength !== undefined,
      );

      if (canAnchorFromSnapshot && checkpoint) {
        const snapOffset = checkpoint.journalByteOffset!;
        const snapLineLen = checkpoint.lastLineByteLength!;
        if (snapOffset > completeLength) throw this.corrupt('snapshot checkpoint is beyond valid journal history');
        if (snapLineLen <= 0 || snapLineLen > snapOffset) throw this.corrupt('snapshot does not match journal checkpoint');
        const boundaryEvent = await readAndVerifyBoundaryEvent(
          opened.handle,
          snapOffset,
          snapLineLen,
          checkpoint.sequence,
          checkpoint.lastDigest,
          () => this.corrupt('snapshot does not match journal checkpoint'),
        );
        const checkpointJob = checkpoint.jobs.find((job) => job.jobId === boundaryEvent.jobId);
        if (!checkpointJob || canonicalJson(checkpointJob) !== canonicalJson(boundaryEvent.job)) {
          throw this.corrupt('snapshot does not match journal checkpoint');
        }
        for (const job of checkpoint.jobs) this.installProjection(job);
        this.sequence = checkpoint.sequence;
        this.lastDigest = checkpoint.lastDigest;
        this.journalByteOffset = snapOffset;
        this.lastLineByteLength = snapLineLen;

        if (completeLength > snapOffset) {
          const tailRegion = await readExact(opened.handle, snapOffset, completeLength - snapOffset);
          this.replayBufferLines(tailRegion, snapOffset);
        }
      } else {
        let checkpointMatched = assertGenesisCheckpoint(checkpoint, (msg) => this.corrupt(msg));
        const completeBytes = completeLength > 0 ? await readExact(opened.handle, 0, completeLength) : Buffer.alloc(0);
        this.replayBufferLines(completeBytes, 0, (sequence) => {
          if (checkpoint?.sequence === sequence) {
            if (checkpoint.lastDigest !== this.lastDigest || canonicalJobs(checkpoint.jobs) !== canonicalJobs([...this.jobs.values()])) {
              throw this.corrupt('snapshot does not match journal checkpoint');
            }
            checkpointMatched = true;
          }
        });
        if (checkpoint && !checkpointMatched) throw this.corrupt('snapshot checkpoint is beyond valid journal history');
      }

      this.journalDev = opened.stat.dev;
      this.journalIno = opened.stat.ino;
      this.replayedJournal = {
        dev: opened.stat.dev,
        ino: opened.stat.ino,
        size: completeLength,
        sequence: this.sequence,
        lastDigest: this.lastDigest,
        lastLineByteLength: this.lastLineByteLength,
      };
      this.loaded = true;
    } finally {
      await opened.handle.close();
    }
  }

  /**
   * Explicitly audits the full journal hash chain from sequence 1 (genesis) and
   * cross-checks `jobs.snapshot` if present. Intended for offline integrity audits.
   */
  async auditFullChain(): Promise<{ sequence: number; lastDigest: string; eventCount: number; journalByteOffset: number }> {
    const auditStore = new NativeJobStore(this.root, this.options);
    await auditStore.ensurePrivateRoot();
    const checkpoint = await auditStore.readSnapshotCheckpoint();
    const journalPath = path.join(auditStore.root, 'jobs.journal');
    let bytes: Buffer;
    try { bytes = await readPrivateFile(journalPath); }
    catch (error) {
      if (isMissing(error)) {
        if (checkpoint && checkpoint.sequence > 0) throw new Error('Native job snapshot exists without its journal; writes are blocked');
        return { sequence: 0, lastDigest: ZERO_DIGEST, eventCount: 0, journalByteOffset: 0 };
      }
      throw error;
    }
    if (bytes.length > 0 && bytes.at(-1) !== 0x0a) {
      throw auditStore.corrupt('unterminated trailing bytes detected during full-chain audit');
    }
    let checkpointMatched = assertGenesisCheckpoint(checkpoint, (msg) => auditStore.corrupt(msg));
    auditStore.replayBufferLines(bytes, 0, (sequence) => {
      if (checkpoint?.sequence === sequence) {
        if (checkpoint.lastDigest !== auditStore.lastDigest ||
            canonicalJobs(checkpoint.jobs) !== canonicalJobs([...auditStore.jobs.values()]) ||
            (checkpoint.journalByteOffset !== undefined && checkpoint.journalByteOffset !== auditStore.journalByteOffset) ||
            (checkpoint.lastLineByteLength !== undefined && checkpoint.lastLineByteLength !== auditStore.lastLineByteLength)) {
          throw auditStore.corrupt('snapshot does not match journal checkpoint');
        }
        checkpointMatched = true;
      }
    });
    if (checkpoint && !checkpointMatched) throw auditStore.corrupt('snapshot checkpoint is beyond valid journal history');
    return {
      sequence: auditStore.sequence,
      lastDigest: auditStore.lastDigest,
      eventCount: auditStore.sequence,
      journalByteOffset: auditStore.journalByteOffset,
    };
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
   * Incrementally synchronizes any newly appended events from `jobs.journal` since the
   * last verified byte offset. Fails closed and poisons on truncation, inode replacement,
   * boundary digest mismatch, or uncommitted non-newline tail.
   */
  async syncTail(): Promise<void> {
    return this.enqueue(async () => {
      if (this.poisoned) throw new Error('Native job store writer is poisoned; reload and reconcile before writing');
      if (!this.loaded) {
        await this.loadUnderLock();
        return;
      }
      const journalPath = path.join(this.root, 'jobs.journal');
      let opened: Awaited<ReturnType<typeof openPrivateReadHandle>>;
      try { opened = await openPrivateReadHandle(journalPath); }
      catch (error) {
        if (isMissing(error) && this.sequence === 0) return;
        this.poisoned = true;
        throw new Error('Native job journal changed or disappeared since load; stale writer is blocked');
      }
      try {
        const size = opened.stat.size;
        if (size === 0) {
          if (this.sequence === 0) return;
          this.poisoned = true;
          throw new Error('Native job journal lost its committed history; stale writer is blocked');
        }
        if (this.sequence > 0) {
          if (this.journalIno !== null && (opened.stat.dev !== this.journalDev || opened.stat.ino !== this.journalIno)) {
            this.poisoned = true;
            throw new Error('Native job journal changed or disappeared since load; stale writer is blocked');
          }
          if (size < this.journalByteOffset) {
            this.poisoned = true;
            throw new Error('Native job journal lost its committed history; stale writer is blocked');
          }
          try {
            await readAndVerifyBoundaryEvent(
              opened.handle,
              this.journalByteOffset,
              this.lastLineByteLength,
              this.sequence,
              this.lastDigest,
              () => new Error('head mismatch'),
            );
          } catch {
            this.poisoned = true;
            throw new Error('Native job journal head differs from the loaded projection; stale writer is blocked');
          }
        }
        if (size === this.journalByteOffset) return;
        const lastByte = await readExact(opened.handle, size - 1, 1);
        if (lastByte[0] !== 0x0a) {
          this.poisoned = true;
          throw new Error('Native job journal has an uncommitted tail; writes are blocked');
        }
        const tailBytes = await readExact(opened.handle, this.journalByteOffset, size - this.journalByteOffset);
        try {
          this.replayBufferLines(tailBytes, this.journalByteOffset);
        } catch (error) {
          this.poisoned = true;
          throw error;
        }
        this.journalDev = opened.stat.dev;
        this.journalIno = opened.stat.ino;
      } finally {
        await opened.handle.close();
      }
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
    await this.withWriterLock(async (lock) => {
      // Readers use the same cross-process lock as append so they cannot replay
      // a complete journal line before its writer has synced it.
      assertWriterFenceToken(this.options.fenceToken);
      await writeLockOwnerPid(lock);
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
    this.journalDev = staging.journalDev;
    this.journalIno = staging.journalIno;
    this.journalByteOffset = staging.journalByteOffset;
    this.lastLineByteLength = staging.lastLineByteLength;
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
      // A complete record may be visible after its writer's sync failed. Recovery
      // can establish durability later, but only for the exact validated journal
      // held stable under the existing writer lock.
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
    replayed: NonNullable<NativeJobStore['replayedJournal']>,
  ): Promise<Stats> {
    const opened = await handle.stat();
    if (!isPrivateRegularFile(opened) || !hasSameDevInode(opened, replayed)) {
      throw new Error('Native job journal identity changed after replay');
    }
    if (opened.size !== replayed.size) {
      throw new Error('Native job journal content changed after replay');
    }
    if (replayed.sequence > 0) {
      await readAndVerifyBoundaryEvent(
        handle,
        replayed.size,
        replayed.lastLineByteLength,
        replayed.sequence,
        replayed.lastDigest,
        () => new Error('Native job journal content changed after replay'),
      );
    }
    return opened;
  }

  private async append(eventType: DiskEvent['eventType'], job: NativeJobRecord): Promise<void> {
    const event = this.buildDiskEvent(eventType, job);
    const lineBuf = Buffer.from(`${JSON.stringify(event)}\n`, 'utf8');
    assertWriterFenceToken(this.options.fenceToken);
    await this.withWriterLock(async (lock) => {
      await this.assertJournalHeadMatchesMemory();
      await writeLockOwnerPid(lock);
      const journalPath = path.join(this.root, 'jobs.journal');
      const { dev: openedDev, ino: openedIno } = await fencedAppendJournalLine({
        journalPath,
        line: lineBuf,
        expectedSize: this.journalByteOffset,
        fenceToken: this.options.fenceToken,
        invalidFileMessage: 'Native job journal must be a private regular file',
        changedDuringOpenMessage: 'Native job journal changed during open',
        onBeforeWrite: () => this.options.fault?.('journal-before-write'),
        onAfterWrite: () => this.options.fault?.('journal-write'),
        onAfterSync: () => this.options.fault?.('journal-sync'),
        onWriteOrSyncError: () => { this.poisoned = true; },
      });
      this.applyEvent(event);
      this.journalDev = openedDev;
      this.journalIno = openedIno;
      this.journalByteOffset += lineBuf.length;
      this.lastLineByteLength = lineBuf.length;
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

  private async withWriterLock<T>(work: (lock: Awaited<ReturnType<typeof acquireWriterLock>>) => Promise<T>): Promise<T> {
    const lockPath = path.join(this.root, 'jobs.writer-lock');
    const lock = await acquireWriterLock(lockPath);
    const lockStat = await lock.stat();
    try {
      return await work(lock);
    } finally {
      await lock.close();
      await unlinkOwnedLock(lockPath, lockStat);
    }
  }

  private replayBufferLines(buf: Buffer, baseOffset: number, onEvent?: (sequence: number) => void): void {
    let offset = 0;
    while (offset < buf.length) {
      const nlIndex = buf.indexOf(0x0a, offset);
      const lineEnd = nlIndex === -1 ? buf.length : nlIndex;
      const lineByteLength = (nlIndex === -1 ? buf.length : nlIndex + 1) - offset;
      if (lineEnd > offset) {
        const line = buf.subarray(offset, lineEnd).toString('utf8');
        let event: DiskEvent;
        try { event = DiskEventSchema.parse(JSON.parse(line)); }
        catch { throw this.corrupt('complete journal record is invalid'); }
        if (event.sequence !== this.sequence + 1) throw this.corrupt('journal sequence gap');
        if (event.previousDigest !== this.lastDigest) throw this.corrupt('journal hash-chain predecessor mismatch');
        const { digest, ...body } = event;
        if (hash(canonicalJson(body)) !== digest) throw this.corrupt('journal digest mismatch');
        this.applyEvent(event);
        this.journalByteOffset = baseOffset + offset + lineByteLength;
        this.lastLineByteLength = lineByteLength;
        onEvent?.(this.sequence);
      } else {
        this.journalByteOffset = baseOffset + offset + lineByteLength;
      }
      offset += lineByteLength;
    }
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
    const snapshot = SnapshotSchema.parse({
      schemaVersion: 1,
      sequence: this.sequence,
      lastDigest: this.lastDigest,
      journalByteOffset: this.journalByteOffset,
      lastLineByteLength: this.lastLineByteLength,
      jobs: [...this.jobs.values()],
    });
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
    const journalPath = path.join(this.root, 'jobs.journal');
    let opened: Awaited<ReturnType<typeof openPrivateReadHandle>>;
    try { opened = await openPrivateReadHandle(journalPath); }
    catch (error) {
      if (isMissing(error) && this.sequence === 0) return;
      this.poisoned = true;
      throw new Error('Native job journal changed or disappeared since load; stale writer is blocked');
    }
    try {
      const size = opened.stat.size;
      if (size === 0) {
        if (this.sequence === 0) return;
        this.poisoned = true;
        throw new Error('Native job journal lost its committed history; stale writer is blocked');
      }
      if (this.sequence === 0) {
        const lastByte = await readExact(opened.handle, size - 1, 1);
        this.poisoned = true;
        if (lastByte[0] !== 0x0a) {
          throw new Error('Native job journal has an uncommitted tail; writes are blocked');
        }
        throw new Error('Native job journal head differs from the loaded projection; stale writer is blocked');
      }
      if (this.journalIno !== null && (opened.stat.dev !== this.journalDev || opened.stat.ino !== this.journalIno)) {
        this.poisoned = true;
        throw new Error('Native job journal changed or disappeared since load; stale writer is blocked');
      }
      if (size < this.journalByteOffset) {
        this.poisoned = true;
        throw new Error('Native job journal lost its committed history; stale writer is blocked');
      }
      if (size !== this.journalByteOffset) {
        const lastByte = await readExact(opened.handle, size - 1, 1);
        this.poisoned = true;
        if (lastByte[0] !== 0x0a) {
          throw new Error('Native job journal has an uncommitted tail; writes are blocked');
        }
        throw new Error('Native job journal head differs from the loaded projection; stale writer is blocked');
      }
      try {
        await readAndVerifyBoundaryEvent(
          opened.handle,
          this.journalByteOffset,
          this.lastLineByteLength,
          this.sequence,
          this.lastDigest,
          () => new Error('head mismatch'),
          () => new Error('uncommitted tail'),
        );
      } catch (error) {
        this.poisoned = true;
        if (error instanceof Error && error.message === 'uncommitted tail') {
          throw new Error('Native job journal has an uncommitted tail; writes are blocked');
        }
        throw new Error('Native job journal head differs from the loaded projection; stale writer is blocked');
      }
    } finally {
      await opened.handle.close();
    }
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

export function bindNativeJobStoreWriterFence(store: NativeJobStore, token: WriterFenceToken): void {
  if (!(store instanceof NativeJobStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, true);
}

export function assertNativeJobStoreWriterFenceBinding(store: NativeJobStore, token: WriterFenceToken): void {
  if (!(store instanceof NativeJobStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, false);
}
