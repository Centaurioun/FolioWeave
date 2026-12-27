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
import type { UnifiedSqliteLedger } from './sqlite-ledger.ts';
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
  jobs: z.array(NativeJobRecordSchema),
}).strict();
type DiskEvent = ReturnType<typeof DiskEventSchema.parse>;
type Snapshot = ReturnType<typeof SnapshotSchema.parse>;

export interface NativeJobStoreOptions {
  now?: () => number;
  snapshotEvery?: number;
  fault?: (point: string) => void | Promise<void>;
  ledger?: UnifiedSqliteLedger;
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
  private readonly ledger?: UnifiedSqliteLedger;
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
    this.ledger = options.ledger;
    if (!Number.isSafeInteger(this.options.snapshotEvery) || this.options.snapshotEvery < 1) throw new Error('snapshotEvery must be a positive integer');
  }

  getLedger(): UnifiedSqliteLedger | undefined { return this.ledger; }

  async load(): Promise<void> {
    if (this.ledger) {
      if (this.loaded) return;
      if (this.isPoisoned()) throw new Error('Native job store writer is poisoned; reload and reconcile before writing');
      this.loaded = true;
      return;
    }
    const work = async () => {
      if (this.loaded) return;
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
    };
    const result = this.writeQueue.then(work);
    this.writeQueue = result.catch(() => undefined);
    return result;
  }

  private async loadUnlocked(): Promise<void> {
    if (this.loaded) return;
    if (this.ledger) {
      if (this.isPoisoned()) throw new Error('Native job store writer is poisoned; reload and reconcile before writing');
      this.loaded = true;
      return;
    }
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
    let bytes: Buffer;
    let journalIdentity: { dev: number; ino: number } | undefined;
    try {
      const journal = await readPrivateFileWithIdentity(journalPath);
      bytes = journal.bytes;
      journalIdentity = { dev: journal.dev, ino: journal.ino };
    }
    catch (error) {
      if (isMissing(error)) {
        if (checkpoint && checkpoint.sequence > 0) throw new Error('Native job snapshot exists without its journal; writes are blocked');
        this.replayedJournal = null;
        this.loaded = true;
        return;
      }
      throw error;
    }
    const completeLength = bytes.lastIndexOf(0x0a) + 1;
    const completeBytes = bytes.subarray(0, completeLength);
    const tailBytes = bytes.subarray(completeLength);
    if (tailBytes.length > 0) {
      assertWriterFenceToken(this.options.fenceToken);
      this.diagnostics.push('Final unterminated journal bytes were preserved in a private recovery sidecar; only this uncommitted suffix was removed from the active journal.');
      await this.preserveTornTail(tailBytes);
      assertWriterFenceToken(this.options.fenceToken);
      const before = await lstat(journalPath);
      const handle = await open(journalPath, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const after = await handle.stat();
        if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || after.nlink !== 1 || (after.mode & 0o077) !== 0) {
          throw new Error('Native job journal changed before torn-tail recovery');
        }
        await handle.truncate(completeLength);
        await handle.sync();
      } finally { await handle.close(); }
      await this.syncRootDirectory();
    }
    let checkpointMatched = checkpoint?.sequence === 0;
    if (checkpointMatched && checkpoint?.lastDigest !== ZERO_DIGEST) throw this.corrupt('snapshot genesis digest mismatch');
    for (const line of completeBytes.toString('utf8').split('\n').filter(Boolean)) {
      let event: DiskEvent;
      try { event = DiskEventSchema.parse(JSON.parse(line)); }
      catch { throw this.corrupt('complete journal record is invalid'); }
      if (event.sequence !== this.sequence + 1) throw this.corrupt('journal sequence gap');
      if (event.previousDigest !== this.lastDigest) throw this.corrupt('journal hash-chain predecessor mismatch');
      const { digest, ...body } = event;
      if (hash(canonicalJson(body)) !== digest) throw this.corrupt('journal digest mismatch');
      this.applyEvent(event);
      if (checkpoint?.sequence === this.sequence) {
        if (checkpoint.lastDigest !== this.lastDigest || canonicalJobs(checkpoint.jobs) !== canonicalJobs([...this.jobs.values()])) throw this.corrupt('snapshot does not match journal checkpoint');
        checkpointMatched = true;
      }
    }
    if (checkpoint && !checkpointMatched) throw this.corrupt('snapshot checkpoint is beyond valid journal history');
    if (!journalIdentity) throw new Error('Native job journal identity was not captured during replay');
    this.replayedJournal = {
      ...journalIdentity,
      sha256: createHash('sha256').update(completeBytes).digest('hex'),
    };
    this.loaded = true;
  }

  async create(input: Omit<NativeJobRecord, 'schemaVersion' | 'jobId' | 'state' | 'jobVersion' | 'createdAt' | 'updatedAt' | 'idmlInddLineage'>): Promise<NativeJobRecord> {
    if (this.ledger) {
      return this.serialized(async () => {
        this.assertWritable();
        const existing = this.ledger!.findJobByIdempotency(input.projectId, input.idempotencyKey);
        if (existing) {
          if (existing.requestDigest !== input.requestDigest) throw new IdempotencyConflictError();
          return structuredClone(existing);
        }
        const now = new Date(this.options.now()).toISOString();
        const job = NativeJobRecordSchema.parse({ ...input, schemaVersion: 1, jobId: randomUUID(), state: 'queued', jobVersion: 1, createdAt: now, updatedAt: now });
        await this.options.fault?.('job-create-before-append');
        const committed = this.ledger!.transaction(() => {
          const raced = this.ledger!.findJobByIdempotency(input.projectId, input.idempotencyKey);
          if (raced) {
            if (raced.requestDigest !== input.requestDigest) throw new IdempotencyConflictError();
            return raced;
          }
          this.ledger!.appendJobEventInTx('job-created', job);
          return job;
        });
        await this.options.fault?.('job-create-after-append');
        return structuredClone(committed);
      });
    }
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
    if (this.ledger) {
      const job = this.ledger.getJob(jobId);
      return job ? structuredClone(job) : null;
    }
    const job = this.jobs.get(jobId);
    return job ? structuredClone(job) : null;
  }

  async findIdempotent(projectId: string, key: string): Promise<NativeJobRecord | null> {
    this.assertLoaded();
    if (this.ledger) {
      const job = this.ledger.findJobByIdempotency(projectId, key);
      return job ? structuredClone(job) : null;
    }
    const jobId = this.idempotency.get(idempotencyKey(projectId, key));
    return jobId ? this.get(jobId) : null;
  }

  async transition(jobId: string, state: NativeJobState, details: { resultArtifactIds?: string[]; failureCode?: string } = {}): Promise<NativeJobRecord> {
    if (this.ledger) {
      return this.serialized(async () => {
        this.assertWritable();
        const current = this.ledger!.getJob(jobId);
        if (!current) throw new Error(`Unknown native job: ${jobId}`);
        if (!isAllowedNativeJobTransition(current.state, state)) throw new Error(`Illegal native job transition: ${current.state} -> ${state}`);
        const updated = NativeJobRecordSchema.parse({ ...current, ...details, state, jobVersion: current.jobVersion + 1, updatedAt: new Date(this.options.now()).toISOString() });
        await this.options.fault?.(`job-transition-${state}-before-append`);
        this.ledger!.transaction(() => {
          const fresh = this.ledger!.getJob(jobId);
          if (!fresh) throw new Error(`Unknown native job: ${jobId}`);
          if (!isAllowedNativeJobTransition(fresh.state, state)) throw new Error(`Illegal native job transition: ${fresh.state} -> ${state}`);
          const next = fresh.jobVersion === current.jobVersion
            ? updated
            : NativeJobRecordSchema.parse({ ...fresh, ...details, state, jobVersion: fresh.jobVersion + 1, updatedAt: new Date(this.options.now()).toISOString() });
          this.ledger!.appendJobEventInTx(state === 'unknown-outcome' || state === 'reconciliation-required' ? 'job-recovered' : 'job-transitioned', next);
        });
        await this.options.fault?.(`job-transition-${state}-after-append`);
        return structuredClone(this.ledger!.getJob(jobId)!);
      });
    }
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
      const current = this.ledger ? this.ledger.getJob(jobId) : this.jobs.get(jobId);
      if (!current || (current.state !== 'running' && current.state !== 'unknown-outcome' && current.state !== 'reconciliation-required')) throw new Error('Worker lifecycle requires an active native job');
      if (session.hostContacted !== false) throw new Error('Synthetic lifecycle cannot claim native host contact');
      const prior = current.workerSession;
      if (!isValidWorkerSessionUpdate(prior, session)) throw new Error('Worker session identity, evidence or phase transition is invalid');
      const updated = NativeJobRecordSchema.parse({ ...current, workerSession: session, jobVersion: current.jobVersion + 1, updatedAt: session.updatedAt });
      if (this.ledger) {
        this.ledger.transaction(() => { this.ledger!.appendJobEventInTx('worker-lifecycle', updated); });
      } else {
        await this.append('worker-lifecycle', updated);
      }
      return structuredClone(updated);
    });
  }

  async recordHostChannelLifecycle(jobId: string, session: NonNullable<NativeJobRecord['hostChannelSession']>): Promise<NativeJobRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      const current = this.ledger ? this.ledger.getJob(jobId) : this.jobs.get(jobId);
      if (!current || current.state !== 'succeeded') throw new Error('Host channel lifecycle requires a successfully completed readiness job');
      const prior = current.hostChannelSession;
      if (!isValidHostChannelSessionUpdate(prior, session)) throw new Error('Host channel session identity, evidence or phase transition is invalid');
      const updated = NativeJobRecordSchema.parse({ ...current, hostChannelSession: session, jobVersion: current.jobVersion + 1, updatedAt: session.updatedAt });
      if (this.ledger) {
        this.ledger.transaction(() => { this.ledger!.appendJobEventInTx('host-channel-session', updated); });
      } else {
        await this.append('host-channel-session', updated);
      }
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
      const current = this.ledger ? this.ledger.getJob(jobId) : this.jobs.get(jobId);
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
      if (this.ledger) {
        this.ledger.transaction(() => { this.ledger!.appendJobEventInTx('idml-indd-lineage', updated); });
      } else {
        await this.append('idml-indd-lineage', updated);
      }
      return structuredClone(updated);
    });
  }

  async list(): Promise<NativeJobRecord[]> {
    this.assertLoaded();
    if (this.ledger) return this.ledger.listJobs().map((job) => structuredClone(job));
    return [...this.jobs.values()].map((job) => structuredClone(job));
  }

  async recover(): Promise<NativeJobRecord[]> {
    this.assertWritable();
    const allJobs = this.ledger ? this.ledger.listJobs() : [...this.jobs.values()];
    const recovered: NativeJobRecord[] = [];
    for (const job of allJobs) {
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
    const refreshedJobs = this.ledger ? this.ledger.listJobs() : [...this.jobs.values()];
    const active = refreshedJobs.filter((job) => job.state === 'running' || job.state === 'unknown-outcome');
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

  isPoisoned(): boolean { return this.poisoned || Boolean(this.ledger?.isPoisoned()); }

  getRoot(): string { return this.root; }

  private async ensurePrivateRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(this.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0) {
      throw new Error('Native job store root must be a private, non-symlink directory');
    }
  }

  async reload(): Promise<void> {
    if (this.ledger) {
      if (this.isPoisoned()) throw new Error('Native job store writer is poisoned; reload and reconcile before writing');
      this.loaded = true;
      return;
    }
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
      const bytes = await handle.readFile();
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== replayed.sha256) throw new Error('Native job journal content changed after replay');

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
    const line = `${JSON.stringify(event)}\n`;
    assertWriterFenceToken(this.options.fenceToken);
    const lockPath = path.join(this.root, 'jobs.writer-lock');
    const lock = await acquireWriterLock(lockPath);
    try {
      await this.assertJournalHeadMatchesMemory();
      await lock.writeFile(`${process.pid}\n`);
      await lock.sync();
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
    } finally {
      await lock.close();
      await rm(lockPath, { force: true });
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
    const journalPath = path.join(this.root, 'jobs.journal');
    let bytes: Buffer;
    try { bytes = await readPrivateFile(journalPath); }
    catch (error) {
      if (isMissing(error) && this.sequence === 0) return;
      this.poisoned = true;
      throw new Error('Native job journal changed or disappeared since load; stale writer is blocked');
    }
    if (bytes.length === 0) {
      if (this.sequence === 0) return;
      this.poisoned = true;
      throw new Error('Native job journal lost its committed history; stale writer is blocked');
    }
    if (bytes.at(-1) !== 0x0a) {
      this.poisoned = true;
      throw new Error('Native job journal has an uncommitted tail; writes are blocked');
    }
    const lines = bytes.toString('utf8').trimEnd().split('\n');
    try {
      const last = DiskEventSchema.parse(JSON.parse(lines.at(-1)!));
      if (last.sequence !== this.sequence || last.digest !== this.lastDigest) throw new Error('head mismatch');
    } catch {
      this.poisoned = true;
      throw new Error('Native job journal head differs from the loaded projection; stale writer is blocked');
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
  private assertWritable(): void { this.assertLoaded(); if (this.isPoisoned()) throw new Error('Native job store writer is poisoned; reload and reconcile before writing'); }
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
async function readPrivateFile(filePath: string): Promise<Buffer> {
  return (await readPrivateFileWithIdentity(filePath)).bytes;
}
async function readPrivateFileWithIdentity(filePath: string): Promise<{
  bytes: Buffer;
  dev: number;
  ino: number;
}> {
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
    return { bytes: await handle.readFile(), dev: after.dev, ino: after.ino };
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
