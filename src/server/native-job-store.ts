import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rm } from 'node:fs/promises';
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
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';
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
const SnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().nonnegative(),
  lastDigest: z.string().regex(/^[a-f0-9]{64}$/),
  journalByteOffset: z.number().int().nonnegative().optional(),
  lastLineByteLength: z.number().int().nonnegative().optional(),
  jobs: z.array(NativeJobRecordSchema),
}).strict();
type DiskEvent = ReturnType<typeof DiskEventSchema.parse>;
type Snapshot = ReturnType<typeof SnapshotSchema.parse>;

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
    const work = async () => {
      if (this.loaded) return;
      await this.loadUnderLock();
    };
    const result = this.writeQueue.then(work);
    this.writeQueue = result.catch(() => undefined);
    return result;
  }

  private async loadUnderLock(): Promise<void> {
    await this.ensurePrivateRoot();
    const lockPath = path.join(this.root, 'jobs.writer-lock');
    const lock = await acquireWriterLock(lockPath);
    try {
      await lock.writeFile(`${process.pid}\n`);
      await lock.sync();
      const staging = new NativeJobStore(this.root, this.options);
      try {
        await staging.loadUnlocked();
        await staging.syncReplayedJournal();
        this.replaceProjection(staging);
      } catch (error) {
        this.diagnostics = [...staging.diagnostics];
        throw error;
      }
    } finally {
      await lock.close();
      await rm(lockPath, { force: true });
    }
  }

  private async loadUnlocked(): Promise<void> {
    if (this.loaded) return;
    await this.ensurePrivateRoot();
    const snapshotPath = path.join(this.root, 'jobs.snapshot');
    let checkpoint: Snapshot | undefined;
    try {
      const raw = (await readPrivateFile(snapshotPath)).toString('utf8');
      try { checkpoint = SnapshotSchema.parse(JSON.parse(raw)); }
      catch { throw new Error('Native job snapshot is corrupt or has an unknown schema'); }
      if (new Set(checkpoint.jobs.map((job) => job.jobId)).size !== checkpoint.jobs.length) throw new Error('Native job snapshot contains duplicate job IDs');
    } catch (error) {
      if (!isMissing(error)) throw error;
    }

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
      let completeLength: number;
      let tailBytes: Buffer;
      ({ completeLength, tailBytes } = await findCompleteJournalLength(opened.handle, opened.stat.size));
      if (tailBytes.length > 0) {
        assertWriterFenceToken(this.options.fenceToken);
        this.diagnostics.push('Final unterminated journal bytes were preserved in a private recovery sidecar; only this uncommitted suffix was removed from the active journal.');
        await this.preserveTornTail(tailBytes);
        assertWriterFenceToken(this.options.fenceToken);
        const before = await lstat(journalPath);
        const writeHandle = await open(journalPath, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const after = await writeHandle.stat();
          if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || after.nlink !== 1 || (after.mode & 0o077) !== 0) {
            throw new Error('Native job journal changed before torn-tail recovery');
          }
          await writeHandle.truncate(completeLength);
          await writeHandle.sync();
        } finally { await writeHandle.close(); }
        await this.syncRootDirectory();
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
        let checkpointMatched = checkpoint?.sequence === 0;
        if (checkpointMatched && checkpoint?.lastDigest !== ZERO_DIGEST) throw this.corrupt('snapshot genesis digest mismatch');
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
    await mkdir(auditStore.root, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(auditStore.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0) {
      throw new Error('Native job store root must be a private, non-symlink directory');
    }
    const snapshotPath = path.join(auditStore.root, 'jobs.snapshot');
    let checkpoint: Snapshot | undefined;
    try {
      const raw = (await readPrivateFile(snapshotPath)).toString('utf8');
      try { checkpoint = SnapshotSchema.parse(JSON.parse(raw)); }
      catch { throw new Error('Native job snapshot is corrupt or has an unknown schema'); }
      if (new Set(checkpoint.jobs.map((job) => job.jobId)).size !== checkpoint.jobs.length) throw new Error('Native job snapshot contains duplicate job IDs');
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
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
    let checkpointMatched = checkpoint?.sequence === 0;
    if (checkpointMatched && checkpoint?.lastDigest !== ZERO_DIGEST) throw auditStore.corrupt('snapshot genesis digest mismatch');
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

  async create(input: Omit<NativeJobRecord, 'schemaVersion' | 'jobId' | 'state' | 'jobVersion' | 'createdAt' | 'updatedAt' | 'idmlInddLineage'>): Promise<NativeJobRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      const key = idempotencyKey(input.projectId, input.idempotencyKey);
      const existingId = this.idempotency.get(key);
      if (existingId) {
        const existing = this.jobs.get(existingId)!;
        if (existing.requestDigest !== input.requestDigest) throw new IdempotencyConflictError();
        return structuredClone(existing);
      }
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
      await this.append(state === 'unknown-outcome' || state === 'reconciliation-required' ? 'job-recovered' : 'job-transitioned', updated);
      // As above, retry/reconciliation observes the committed transition from the journal.
      await this.options.fault?.(`job-transition-${state}-after-append`);
      return structuredClone(updated);
    });
  }

  async recordWorkerLifecycle(jobId: string, session: NonNullable<NativeJobRecord['workerSession']>): Promise<NativeJobRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      const current = this.jobs.get(jobId);
      if (!current || (current.state !== 'running' && current.state !== 'unknown-outcome' && current.state !== 'reconciliation-required')) throw new Error('Worker lifecycle requires an active native job');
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
      if (!current || current.state !== 'succeeded') throw new Error('IDML-to-INDD lineage requires a succeeded native job');
      if (current.idmlInddLineage) throw new Error('IDML-to-INDD lineage is already attached and immutable');
      const lineage = IdmlInddLineageRecordSchema.parse(lineageInput);
      if (lineage.jobId !== current.jobId || lineage.scope.projectId !== current.projectId ||
          lineage.scope.sourceArtifactId !== current.sourceArtifactId || lineage.scope.sourceSha256 !== current.sourceSha256 ||
          lineage.scope.issuePlanId !== current.issuePlanId || lineage.scope.issuePlanVersion !== current.issuePlanVersion ||
          lineage.scope.operationDigest !== current.operationDigest || lineage.approval.approvalId !== current.approvalId) {
        throw new Error('IDML-to-INDD lineage does not match immutable job identity or approval');
      }
      const approvalScope = lineage.approval.scope;
      const lineageScopeDigest = idmlInddLineageScopeDigest(lineage.scope);
      if (lineage.approval.approvalScopeDigest !== idmlInddLineageApprovalScopeDigest(approvalScope)) {
        throw new Error('IDML-to-INDD lineage approval scope digest mismatch');
      }
      if (approvalScope.projectId !== current.projectId || approvalScope.documentId !== current.documentId ||
          approvalScope.sourceSha256 !== current.sourceSha256 || approvalScope.operationDigest !== current.operationDigest ||
          approvalScope.planId !== current.issuePlanId || approvalScope.planVersion !== current.issuePlanVersion ||
          approvalScope.idmlInddLineageScopeDigest !== lineageScopeDigest || lineage.approval.scopeDigest !== lineageScopeDigest) {
        throw new Error('IDML-to-INDD lineage approval scope does not match the immutable job and lineage');
      }
      if (!approvalStore || !current.approvalId || !current.operationDigest ||
          !await approvalStore.verifyConsumedLineageApproval({
            approvalId: lineage.approval.approvalId,
            actorId: lineage.approval.actorId,
            approvedAt: lineage.approval.approvedAt,
            expiresAt: lineage.approval.expiresAt,
            consumedAt: lineage.approval.consumedAt,
            scope: approvalScope,
          })) {
        throw new Error('Persisted consumed lineage approval is missing or does not match the job and lineage scope');
      }
      const validation = evaluateIdmlInddLineage(lineage, {
        now: this.options.now(), currentIssuePlanId: currentPlan.issuePlanId,
        currentIssuePlanVersion: currentPlan.issuePlanVersion, currentIssuePlanDigest: currentPlan.issuePlanDigest,
      });
      if (validation.status !== 'valid-untrusted-lineage') throw new Error(`IDML-to-INDD lineage is invalid: ${validation.reason}`);
      const updated = NativeJobRecordSchema.parse({
        ...current, idmlInddLineage: lineage, jobVersion: current.jobVersion + 1,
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
      const session = job.hostChannelSession;
      if (!session || !['pairing-active', 'request-dispatched', 'unknown-outcome'].includes(session.phase)) continue;
      const updatedAt = new Date(this.options.now()).toISOString();
      if (session.phase === 'pairing-active') {
        recovered.push(await this.recordHostChannelLifecycle(job.jobId, { ...session, phase: 'reconciliation-required', updatedAt }));
      } else if (session.phase === 'request-dispatched') {
        const unknown = await this.recordHostChannelLifecycle(job.jobId, { ...session, phase: 'unknown-outcome', updatedAt });
        recovered.push(await this.recordHostChannelLifecycle(job.jobId, { ...unknown.hostChannelSession!, phase: 'reconciliation-required', updatedAt: new Date(this.options.now()).toISOString() }));
      } else {
        recovered.push(await this.recordHostChannelLifecycle(job.jobId, { ...session, phase: 'reconciliation-required', updatedAt }));
      }
    }
    const active = [...this.jobs.values()].filter((job) => job.state === 'running' || job.state === 'unknown-outcome');
    for (const job of active) {
      if (job.workerSession && job.workerSession.phase !== 'reconciliation-required') {
        const session = { ...job.workerSession, phase: 'reconciliation-required' as const, updatedAt: new Date(this.options.now()).toISOString() };
        await this.recordWorkerLifecycle(job.jobId, session);
      }
      if (job.state === 'running') await this.transition(job.jobId, 'unknown-outcome');
      recovered.push(await this.transition(job.jobId, 'reconciliation-required'));
    }
    return recovered;
  }

  getRecoveryDiagnostics(): readonly string[] { return Object.freeze([...this.diagnostics]); }

  isPoisoned(): boolean { return this.poisoned; }

  getRoot(): string { return this.root; }

  private async ensurePrivateRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(this.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0) {
      throw new Error('Native job store root must be a private, non-symlink directory');
    }
  }

  async reload(): Promise<void> {
    const work = async () => {
      if (this.poisoned) throw new Error('Native job store writer is poisoned; reload and reconcile before writing');
      const lockPath = path.join(this.root, 'jobs.writer-lock');
      const lock = await acquireWriterLock(lockPath);
      try {
        // Readers use the same cross-process lock as append so they cannot replay
        // a complete journal line before its writer has synced it.
        await lock.writeFile(`${process.pid}\n`);
        await lock.sync();
        const staging = new NativeJobStore(this.root, this.options);
        await staging.loadUnlocked();
        await staging.syncReplayedJournal();
        this.replaceProjection(staging);
      } finally {
        await lock.close();
        await rm(lockPath, { force: true });
      }
    };
    const result = this.writeQueue.then(work);
    this.writeQueue = result.catch(() => undefined);
    return result;
  }

  /**
   * Incrementally synchronizes any newly appended events from `jobs.journal` since the
   * last verified byte offset. Fails closed and poisons on truncation, inode replacement,
   * boundary digest mismatch, or uncommitted non-newline tail.
   */
  async syncTail(): Promise<void> {
    const work = async () => {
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
    };
    const result = this.writeQueue.then(work);
    this.writeQueue = result.catch(() => undefined);
    return result;
  }

  private replaceProjection(staging: NativeJobStore): void {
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
  }

  private async syncReplayedJournal(): Promise<void> {
    const replayed = this.replayedJournal;
    if (replayed === undefined) throw new Error('Native job store must be loaded before recovery synchronization');
    if (replayed === null) return;

    const journalPath = path.join(this.root, 'jobs.journal');
    const handle = await open(journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || (opened.mode & 0o077) !== 0 ||
          opened.dev !== replayed.dev || opened.ino !== replayed.ino) {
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

      // A complete record may be visible after its writer's sync failed. Recovery
      // can establish durability later, but only for the exact validated journal
      // held stable under the existing writer lock.
      await this.options.fault?.('recovery-journal-sync');
      await handle.sync();
      await this.options.fault?.('recovery-journal-directory-sync');
      await this.syncRootDirectory();

      const after = await lstatOptional(journalPath);
      if (!after || !after.isFile() || after.isSymbolicLink() || after.nlink !== 1 ||
          after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size) {
        throw new Error('Native job journal changed during recovery synchronization');
      }
    } finally {
      await handle.close();
    }
  }

  private async append(eventType: DiskEvent['eventType'], job: NativeJobRecord): Promise<void> {
    const sequence = this.sequence + 1;
    const base = {
      schemaVersion: 1 as const, sequence, eventId: randomUUID(), eventType, jobId: job.jobId,
      jobVersion: job.jobVersion, state: job.state, occurredAt: job.updatedAt, previousDigest: this.lastDigest, job,
    };
    const event = DiskEventSchema.parse({ ...base, digest: hash(canonicalJson(base)) });
    const lineBuf = Buffer.from(`${JSON.stringify(event)}\n`, 'utf8');
    assertWriterFenceToken(this.options.fenceToken);
    const lockPath = path.join(this.root, 'jobs.writer-lock');
    const lock = await acquireWriterLock(lockPath);
    try {
      await this.assertJournalHeadMatchesMemory();
      await lock.writeFile(`${process.pid}\n`);
      await lock.sync();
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
    } finally {
      await lock.close();
      await rm(lockPath, { force: true });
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
    if (event.jobId !== event.job.jobId || event.jobVersion !== event.job.jobVersion || event.state !== event.job.state) throw this.corrupt('event summary does not match job payload');
    const prior = this.jobs.get(event.jobId);
    if (event.eventType === 'job-created') {
      if (prior || event.job.state !== 'queued' || event.job.jobVersion !== 1 || event.job.idmlInddLineage) throw this.corrupt('invalid job creation event');
      const collision = this.idempotency.get(idempotencyKey(event.job.projectId, event.job.idempotencyKey));
      if (collision) throw this.corrupt('duplicate idempotency key in journal');
    } else {
      if (!prior || event.job.jobVersion !== prior.jobVersion + 1) throw this.corrupt('invalid transition event');
      if (event.eventType !== 'idml-indd-lineage' && canonicalJson(prior.idmlInddLineage ?? null) !== canonicalJson(event.job.idmlInddLineage ?? null)) {
        throw this.corrupt('lineage record changed outside its immutable lineage event');
      }
      if (event.eventType === 'idml-indd-lineage') {
        const lineage = event.job.idmlInddLineage;
        if (prior.state !== 'succeeded' || prior.idmlInddLineage || !lineage ||
            lineage.jobId !== event.jobId || lineage.scope.projectId !== prior.projectId ||
            lineage.scope.sourceArtifactId !== prior.sourceArtifactId || lineage.scope.sourceSha256 !== prior.sourceSha256 ||
            lineage.scope.issuePlanId !== prior.issuePlanId || lineage.scope.issuePlanVersion !== prior.issuePlanVersion ||
            lineage.scope.operationDigest !== prior.operationDigest || lineage.approval.approvalId !== prior.approvalId ||
            lineage.approval.scope.projectId !== prior.projectId || lineage.approval.scope.documentId !== prior.documentId ||
            lineage.approval.scope.sourceSha256 !== prior.sourceSha256 ||
            lineage.approval.scope.operationDigest !== prior.operationDigest ||
            lineage.approval.scope.planId !== prior.issuePlanId || lineage.approval.scope.planVersion !== prior.issuePlanVersion ||
            lineage.approval.approvalScopeDigest !== idmlInddLineageApprovalScopeDigest(lineage.approval.scope) ||
            lineage.approval.scope.idmlInddLineageScopeDigest !== idmlInddLineageScopeDigest(lineage.scope) ||
            idmlInddLineageScopeDigest(lineage.scope) !== lineage.approval.scopeDigest) {
          throw this.corrupt('invalid, duplicate or job-unbound IDML-to-INDD lineage event');
        }
      } else if (event.eventType === 'worker-lifecycle') {
        const before = prior.workerSession;
        const after = event.job.workerSession;
        if (!after || event.job.state !== prior.state || !isValidWorkerSessionUpdate(before, after)) {
          throw this.corrupt('invalid worker lifecycle event');
        }
      } else if (event.eventType === 'host-channel-session') {
        if (event.job.state !== prior.state || !isValidHostChannelSessionUpdate(prior.hostChannelSession, event.job.hostChannelSession!)) {
          throw this.corrupt('invalid host channel session event');
        }
      } else if (!isAllowedNativeJobTransition(prior.state, event.job.state)) throw this.corrupt('invalid transition event');
      if (immutableIdentity(prior) !== immutableIdentity(event.job)) throw this.corrupt('job identity changed across transition');
    }
    this.installProjection(event.job);
    this.sequence = event.sequence;
    this.lastDigest = event.digest;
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
function isMissing(error: unknown): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'; }
async function lstatOptional(filePath: string) {
  try { return await lstat(filePath); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
}
async function openPrivateReadHandle(filePath: string) {
  const before = await lstat(filePath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
    throw new Error(`Native job store file is not private and regular: ${path.basename(filePath)}`);
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (!after.isFile() || after.nlink !== 1 || (after.mode & 0o077) !== 0 || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error(`Native job store file changed during read: ${path.basename(filePath)}`);
    }
    return { handle, stat: after };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}
async function readExact(handle: Awaited<ReturnType<typeof open>>, offset: number, length: number): Promise<Buffer> {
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
async function findCompleteJournalLength(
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
async function readAndVerifyBoundaryEvent(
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
async function readPrivateFile(filePath: string): Promise<Buffer> {
  const { handle } = await openPrivateReadHandle(filePath);
  try {
    return await handle.readFile();
  } finally { await handle.close(); }
}
function immutableIdentity(job: NativeJobRecord): string {
  return JSON.stringify({ projectId: job.projectId, idempotencyKey: job.idempotencyKey, requestDigest: job.requestDigest, mode: job.mode, documentId: job.documentId, sourceArtifactId: job.sourceArtifactId, sourceSha256: job.sourceSha256, issuePlanId: job.issuePlanId, issuePlanVersion: job.issuePlanVersion, operationDigest: job.operationDigest, approvalId: job.approvalId, createdAt: job.createdAt });
}
function isValidWorkerSessionUpdate(before: NativeJobRecord['workerSession'], after: NonNullable<NativeJobRecord['workerSession']>): boolean {
  if (after.hostContacted !== false) return false;
  if (after.phase === 'termination-acknowledged' && (after.terminationAcknowledged !== true || (after.exitCode == null && after.exitSignal === undefined))) return false;
  if (after.terminationAcknowledged === true && ((after.exitCode == null && after.exitSignal === undefined) ||
      !['termination-acknowledged', 'worker-exited', 'worker-exited-unexpectedly', 'unknown-outcome', 'reconciliation-required'].includes(after.phase))) return false;
  if (!before) return after.phase === 'starting' && after.terminationAcknowledged !== true && after.exitCode === undefined && after.responseDigest === undefined;
  return before.sessionId === after.sessionId && before.requestDigest === after.requestDigest && before.nonceDigest === after.nonceDigest &&
    before.deadlineAt === after.deadlineAt && (!before.childPid || before.childPid === after.childPid) &&
    (!before.responseDigest || before.responseDigest === after.responseDigest) &&
    (before.exitCode === undefined || before.exitCode === after.exitCode) &&
    (before.exitSignal === undefined || before.exitSignal === after.exitSignal) &&
    (before.terminationAcknowledged !== true || after.terminationAcknowledged === true) &&
    WORKER_PHASE_TRANSITIONS[before.phase].includes(after.phase);
}
function isValidHostChannelSessionUpdate(before: NativeJobRecord['hostChannelSession'], after: NonNullable<NativeJobRecord['hostChannelSession']>): boolean {
  if (!after) return false;
  if (after.phase === 'response-received' && after.responseDigest === undefined) return false;
  if (before === undefined) return after.phase === 'pairing-active' && after.responseDigest === undefined;
  return before.sessionId === after.sessionId && before.requestId === after.requestId &&
    before.credentialDigest === after.credentialDigest && before.nonceDigest === after.nonceDigest &&
    before.targetScopeDigest === after.targetScopeDigest && before.activationScopeDigest === after.activationScopeDigest &&
    before.expectedHostVersion === after.expectedHostVersion && before.expectedUxpVersion === after.expectedUxpVersion &&
    before.pluginSha256 === after.pluginSha256 &&
    before.issuedAt === after.issuedAt && before.expiresAt === after.expiresAt &&
    (before.responseDigest === undefined || before.responseDigest === after.responseDigest) &&
    HOST_CHANNEL_PHASE_TRANSITIONS[before.phase].includes(after.phase);
}
function canonicalJobs(jobs: NativeJobRecord[]): string {
  return JSON.stringify([...jobs].sort((a, b) => a.jobId.localeCompare(b.jobId)));
}
async function acquireWriterLock(lockPath: string) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
        await handle.close();
        throw new Error('Native job store lock file is not private and regular');
      }
      return handle;
    }
    catch (error) {
      if (attempt > 0 || !isAlreadyExists(error)) throw new Error('Native job store writer lock is held; single-process writer required');
      let ownerPid: number;
      try { ownerPid = Number((await readPrivateFile(lockPath)).toString('utf8').trim()); }
      catch { throw new Error('Native job store writer lock is unreadable; writes are blocked'); }
      if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) throw new Error('Native job store writer lock has invalid owner; writes are blocked');
      try { process.kill(ownerPid, 0); throw new Error('Native job store writer lock is held by a live process'); }
      catch (probeError) {
        if (probeError instanceof Error && probeError.message.includes('held by a live process')) throw probeError;
        if (!(typeof probeError === 'object' && probeError !== null && 'code' in probeError && probeError.code === 'ESRCH')) throw new Error('Cannot verify writer lock owner; writes are blocked');
      }
      await rm(lockPath);
    }
  }
  throw new Error('Unable to acquire native job writer lock');
}
function isAlreadyExists(error: unknown): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST'; }

export function bindNativeJobStoreWriterFence(store: NativeJobStore, token: WriterFenceToken): void {
  if (!(store instanceof NativeJobStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, true);
}

export function assertNativeJobStoreWriterFenceBinding(store: NativeJobStore, token: WriterFenceToken): void {
  if (!(store instanceof NativeJobStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, false);
}
