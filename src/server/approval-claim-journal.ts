import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  type NativeJobRecord,
} from '../../packages/contracts/src/index.ts';
import type { LocalApprovalStore } from './approval-store.ts';
import type { LocalPairingIdentity } from './local-pairing.ts';
import { IdempotencyConflictError, type NativeJobStore } from './native-job-store.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';
import {
  computeTargetSafetyFacts,
  resolveExistingClaimForAdmission,
  validateAdmissionRequestPreflight,
  validateApprovalAndBuildAdmissionScope,
  verifyResolvedAdmissionStateAndDigests,
  type NativePublishScopeInput,
  type ResolvedAdmissionContext,
} from './r02/claim-admission.ts';
import {
  ApprovalAdmissionError,
  ApprovalClaimEventSchema,
  decodeAndVerifyClaimJournalLine,
  encodeApprovalClaimEvent,
  sha256Utf8NfcJson,
  verifyClaimJournalBoundaryLine,
  type AdmissionErrorCode,
  type ApprovalClaimEvent,
  type ApprovalClaimEventInput,
  type ApprovalClaimRecord,
} from './r02/claim-journal-codec.ts';
import {
  CLAIM_JOURNAL_FILENAME,
  appendClaimJournalLine,
  ensurePrivateJournalRoot,
  isMissingFileError,
  openPrivateClaimJournalReadHandle,
  quarantineAndTruncateTornTail,
  readClaimJournalBoundaryLine,
  readExact,
  readPrivateClaimJournalFile,
  withClaimWriterLock,
} from './r02/claim-journal-io.ts';
import {
  ClaimJournalProjection,
  reconcileSingleClaim,
  resolveClaimReconciliationOutcome,
  transitionClaimToDispatched,
  transitionClaimToUnknownOutcome,
  type ClaimReconciliationResolution,
} from './r02/claim-transitions.ts';

export {
  ApprovalAdmissionError,
  ApprovalClaimEventSchema,
  computeTargetSafetyFacts,
  sha256Utf8NfcJson,
  type AdmissionErrorCode,
  type ApprovalClaimEvent,
  type ApprovalClaimRecord,
  type ResolvedAdmissionContext,
};

export interface ApprovalClaimJournalOptions {
  now?: () => number;
  lockTimeoutMs?: number;
  approvalStorePath?: string;
  maxCachedClaimHistories?: number;
  fault?: (point: string) => void | Promise<void>;
  fenceToken?: WriterFenceToken;
}

export type AdmissionFaultPoint =
  | 'before-claim-intent'
  | 'after-claim-intent-before-consume'
  | 'after-consume-before-claim-consumed'
  | 'after-claim-consumed-before-job-create'
  | 'after-job-create-before-job-admitted'
  | 'after-job-admitted-before-ack';

export interface AdmitApprovedNativeOperationInput {
  claimJournal: ApprovalClaimJournal;
  approvalStore: LocalApprovalStore;
  jobStore: NativeJobStore;
  sessionIdentity: LocalPairingIdentity | null;
  callerSuppliedActorId?: unknown;
  contractId: unknown;
  contractVersion: unknown;
  schemaFingerprint: unknown;
  projectId: string;
  fileId: string;
  planId: string;
  expectedVersion: number;
  approvalId: string;
  idempotencyKey: string;
  mode?: 'mutate' | 'inspect' | 'compose-idml';
  operation: unknown;
  rawBodyJson?: string;
  expectedBindingDigest?: unknown;
  expectedOperationDigest?: unknown;
  expectedResolvedTargetDigest?: unknown;
  expectedSourceSha256?: unknown;
  expectedSourceArtifactId?: unknown;
  expectedDocumentFingerprint?: unknown;
  hostObservation?: unknown;
  allowSyntheticHostClaimPromotion?: unknown;
  nativePublish?: boolean;
  nativePublishScope?: NativePublishScopeInput;
  resolveCurrentState: () => Promise<ResolvedAdmissionContext>;
  fault?: (point: AdmissionFaultPoint) => void | Promise<void>;
  now?: () => number;
}

export interface AdmitApprovedNativeOperationResult {
  outcome: 'admitted' | 'existing-job' | 'reconciled-aborted';
  job?: NativeJobRecord;
  claim: ApprovalClaimRecord;
  digests: {
    schemaFingerprint: string;
    operationDigest: string;
    resolvedTargetDigest: string;
    requestDigest: string;
    bindingDigest: string;
  };
}

/**
 * Option B: Hash-chained Recoverable Claim Journal with inter-process `O_EXCL` lock fencing.
 * Lock acquisition follows strict total order:
 * `claims.writer-lock -> approval.writer-lock -> jobs.writer-lock`.
 */
const BIND_SERVER_WRITER_FENCE = Symbol('bind server writer fence');

export class ApprovalClaimJournal {
  private readonly root: string;
  private readonly now: () => number;
  private readonly lockTimeoutMs: number;
  private readonly approvalStorePath?: string;
  private readonly fault?: (point: string) => void | Promise<void>;
  private fenceToken?: WriterFenceToken;

  [BIND_SERVER_WRITER_FENCE](token: WriterFenceToken, bind = true): void {
    if (this.fenceToken && this.fenceToken !== token) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
    assertWriterFenceToken(token);
    if (bind) this.fenceToken = token;
  }

  private readonly projection: ClaimJournalProjection;
  private diagnostics: string[] = [];
  private journalDev: number | null = null;
  private journalIno: number | null = null;
  private journalByteOffset = 0;
  private lastLineByteLength = 0;
  private loaded = false;
  private poisoned = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(rootDir: string, options: ApprovalClaimJournalOptions = {}) {
    if (!path.isAbsolute(rootDir)) {
      throw new Error('Approval claim journal root must be absolute');
    }
    this.root = path.resolve(rootDir);
    this.now = options.now ?? Date.now;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 3000;
    this.approvalStorePath = options.approvalStorePath ? path.resolve(options.approvalStorePath) : undefined;
    this.projection = new ClaimJournalProjection(options.maxCachedClaimHistories ?? 256);
    this.fault = options.fault;
    this.fenceToken = options.fenceToken;
  }

  getRoot(): string {
    return this.root;
  }

  isPoisoned(): boolean {
    return this.poisoned;
  }

  getRecoveryDiagnostics(): readonly string[] {
    return Object.freeze([...this.diagnostics]);
  }

  async load(): Promise<void> {
    if (this.poisoned) {
      throw new ApprovalAdmissionError(
        'JOURNAL_CORRUPT_RECONCILIATION_REQUIRED',
        503,
        'CLAIM_JOURNAL_POISONED',
      );
    }
    if (this.loaded) return;
    await ensurePrivateJournalRoot(this.root);

    const journalPath = path.join(this.root, CLAIM_JOURNAL_FILENAME);
    let opened: Awaited<ReturnType<typeof openPrivateClaimJournalReadHandle>>;
    try {
      opened = await openPrivateClaimJournalReadHandle(journalPath);
    } catch (error) {
      if (isMissingFileError(error)) {
        this.loaded = true;
        return;
      }
      throw error;
    }

    let bytes: Buffer;
    try {
      bytes = await opened.handle.readFile();
    } finally {
      await opened.handle.close();
    }

    const completeLength = bytes.lastIndexOf(0x0a) + 1;
    const completeBytes = bytes.subarray(0, completeLength);
    const tailBytes = bytes.subarray(completeLength);
    if (tailBytes.length > 0) {
      await quarantineAndTruncateTornTail({
        root: this.root,
        journalPath,
        tailBytes,
        completeLength,
        fenceToken: this.fenceToken,
        fault: this.fault,
        onDiagnostic: (message) => {
          this.diagnostics.push(message);
        },
      });
    }

    this.replayBufferLines(completeBytes, 0);
    this.journalDev = opened.stat.dev;
    this.journalIno = opened.stat.ino;
    this.loaded = true;
  }

  async getClaim(claimId: string): Promise<ApprovalClaimRecord | null> {
    this.assertLoaded();
    return this.projection.getClaim(claimId);
  }

  async findByIdempotency(projectId: string, key: string): Promise<ApprovalClaimRecord | null> {
    this.assertLoaded();
    return this.projection.findByIdempotency(projectId, key);
  }

  async listClaims(): Promise<ApprovalClaimRecord[]> {
    this.assertLoaded();
    return this.projection.listClaims();
  }

  async getClaimHistory(claimId: string): Promise<ApprovalClaimEvent[]> {
    this.assertLoaded();
    if (!this.projection.getRawClaim(claimId)) return [];
    const cached = this.projection.getCachedClaimHistory(claimId);
    if (cached) return cached;

    const journalPath = path.join(this.root, CLAIM_JOURNAL_FILENAME);
    let bytes: Buffer;
    try {
      bytes = await readPrivateClaimJournalFile(journalPath);
    } catch (error) {
      if (isMissingFileError(error)) return [];
      throw error;
    }
    const needle = `"claimId":${JSON.stringify(claimId)}`;
    const matched: ApprovalClaimEvent[] = [];
    for (const line of bytes.toString('utf8').split('\n')) {
      if (!line || !line.includes(needle)) continue;
      try {
        const event = ApprovalClaimEventSchema.parse(JSON.parse(line));
        if (event.claimId === claimId) matched.push(event);
      } catch {
        // Ignore non-matching or partial trailing lines during read-only history lookup.
      }
    }
    if (matched.length > 0) {
      this.projection.setCachedClaimHistory(claimId, matched);
    }
    return matched.map((event) => ({ ...event }));
  }

  /**
   * Deterministic startup reconciliation (`CW-01..CW-12`, `INV-R1..INV-R7`).
   * Must be executed after loading `approvalStore` and `jobStore` and before accepting admissions.
   */
  async reconcileApprovalClaims(deps: {
    approvalStore: LocalApprovalStore;
    jobStore: NativeJobStore;
  }): Promise<ApprovalClaimRecord[]> {
    return this.serialized(async () => {
      this.assertWritable();
      if (deps.approvalStore.isPoisoned()) {
        this.poisoned = true;
        throw new ApprovalAdmissionError(
          'APPROVAL_STORE_UNCERTAIN_STATE',
          503,
          'APPROVAL_STORE_UNCERTAIN_STATE',
        );
      }
      if (deps.jobStore.isPoisoned()) {
        this.poisoned = true;
        throw new ApprovalAdmissionError(
          'JOURNAL_CORRUPT_RECONCILIATION_REQUIRED',
          503,
          'NATIVE_JOB_STORE_POISONED',
        );
      }

      return this.withWriterLock(async () => {
        await this.syncFromDiskLocked();
        await deps.approvalStore.syncIfChanged();
        await deps.jobStore.syncTail();

        const reconciled: ApprovalClaimRecord[] = [];
        for (const claim of this.projection.snapshotClaims()) {
          const result = await reconcileSingleClaim({
            claim,
            approvalStorePath: this.approvalStorePath,
            getApproval: (approvalId) => deps.approvalStore.get(approvalId),
            jobStore: deps.jobStore,
            appendEvent: (input) => this.appendEventLocked(input),
            onCorrupt: (message) => this.corrupt(message),
          });
          if (result) {
            reconciled.push(result);
          }
        }
        return reconciled;
      });
    });
  }

  /** Transitions an admitted claim to `dispatched` alongside `NativeJobStore` (`queued -> running`). */
  async markDispatched(claimId: string, jobStore: NativeJobStore): Promise<ApprovalClaimRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      return this.withWriterLock(async () => {
        await this.syncFromDiskLocked();
        return transitionClaimToDispatched({
          claim: this.projection.getRawClaim(claimId),
          jobStore,
          appendEvent: (input) => this.appendEventLocked(input),
        });
      });
    });
  }

  /** Marks a dispatched claim/job as `unknown_outcome` -> `reconciliation_required` (`CW-11`). */
  async markUnknownOutcome(
    claimId: string,
    jobStore: NativeJobStore,
    reason = 'host-timeout-or-channel-abort',
  ): Promise<ApprovalClaimRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      return this.withWriterLock(async () => {
        await this.syncFromDiskLocked();
        return transitionClaimToUnknownOutcome({
          claim: this.projection.getRawClaim(claimId),
          jobStore,
          reason,
          appendEvent: (input) => this.appendEventLocked(input),
        });
      });
    });
  }

  /**
   * Resolves a `reconciliation_required` claim only with authenticated host verification (`NC10`)
   * or explicit operator-attested abort. Unauthenticated/synthetic host claims fail closed.
   */
  async reconcileClaimOutcome(
    claimId: string,
    resolution: ClaimReconciliationResolution,
    jobStore: NativeJobStore,
  ): Promise<ApprovalClaimRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      return this.withWriterLock(async () => {
        await this.syncFromDiskLocked();
        return resolveClaimReconciliationOutcome({
          claim: this.projection.getRawClaim(claimId),
          resolution,
          jobStore,
          appendEvent: (input) => this.appendEventLocked(input),
        });
      });
    });
  }

  /**
   * Executes fenced two-phase saga inside `claims.writer-lock -> approval.writer-lock -> jobs.writer-lock`.
   */
  async executeFencedAdmission(params: {
    approvalStore: LocalApprovalStore;
    jobStore: NativeJobStore;
    projectId: string;
    idempotencyKey: string;
    approvalId: string;
    actorId: string;
    mode: 'mutate' | 'inspect' | 'compose-idml';
    documentId: string;
    sourceArtifactId: string;
    sourceSha256: string;
    documentFingerprint: string;
    planId: string;
    planVersion: number;
    capabilities: string[];
    operationDigest: string;
    resolvedTargetDigest: string;
    requestDigest: string;
    expectedBindingDigest?: unknown;
    nativePublish?: boolean;
    nativePublishScope?: AdmitApprovedNativeOperationInput['nativePublishScope'];
    fault?: (point: AdmissionFaultPoint) => void | Promise<void>;
  }): Promise<AdmitApprovedNativeOperationResult> {
    return this.serialized(async () => {
      this.assertWritable();
      if (params.approvalStore.isPoisoned()) {
        throw new ApprovalAdmissionError(
          'APPROVAL_STORE_UNCERTAIN_STATE',
          503,
          'APPROVAL_STORE_UNCERTAIN_STATE',
        );
      }
      if (params.jobStore.isPoisoned()) {
        throw new ApprovalAdmissionError(
          'JOURNAL_CORRUPT_RECONCILIATION_REQUIRED',
          503,
          'NATIVE_JOB_STORE_POISONED',
        );
      }

      return this.withWriterLock(async () => {
        await this.syncFromDiskLocked();
        await params.jobStore.syncTail();

        // 1. Check existing claim commitment for (projectId, idempotencyKey)
        const existingClaimId = this.projection.findClaimIdByIdempotency(params.projectId, params.idempotencyKey);
        if (existingClaimId) {
          return resolveExistingClaimForAdmission({
            existingClaim: this.projection.getRawClaim(existingClaimId)!,
            approvalStorePath: this.approvalStorePath,
            actorId: params.actorId,
            requestDigest: params.requestDigest,
            expectedBindingDigest: params.expectedBindingDigest,
            jobStore: params.jobStore,
          });
        }

        // 2. Check existing job in NativeJobStore directly (for cross-store idempotency protection)
        const existingJob = await params.jobStore.findIdempotent(params.projectId, params.idempotencyKey);
        if (existingJob) {
          if (existingJob.requestDigest !== params.requestDigest) {
            throw new IdempotencyConflictError();
          }
          if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
            throw new ApprovalAdmissionError(
              'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
              409,
              'RECONCILIATION_REQUIRED',
            );
          }
        }

        // 3. Sync authoritative approval record if changed and validate before Phase 1
        await params.approvalStore.syncIfChanged();
        const approvalRecord = await params.approvalStore.get(params.approvalId);
        const { bindingDigest, expectedScope, expiresAt } = validateApprovalAndBuildAdmissionScope({
          approvalRecord,
          isAlreadyConsumedInJournal: this.projection.hasConsumedApproval(params.approvalId),
          nowMs: this.now(),
          projectId: params.projectId,
          idempotencyKey: params.idempotencyKey,
          approvalId: params.approvalId,
          actorId: params.actorId,
          documentId: params.documentId,
          sourceArtifactId: params.sourceArtifactId,
          sourceSha256: params.sourceSha256,
          documentFingerprint: params.documentFingerprint,
          planId: params.planId,
          planVersion: params.planVersion,
          capabilities: params.capabilities,
          operationDigest: params.operationDigest,
          resolvedTargetDigest: params.resolvedTargetDigest,
          requestDigest: params.requestDigest,
          expectedBindingDigest: params.expectedBindingDigest,
          nativePublish: params.nativePublish,
          nativePublishScope: params.nativePublishScope,
        });

        await params.fault?.('before-claim-intent');

        const claimId = `claim_${randomUUID()}`;
        const claimIdentity = {
          claimId,
          approvalId: params.approvalId,
          actorId: params.actorId,
          projectId: params.projectId,
          idempotencyKey: params.idempotencyKey,
          requestDigest: params.requestDigest,
          mode: params.mode,
          ...(params.nativePublish === true ? {
            nativeAuthorityVersion: params.nativePublishScope?.nativeAuthorityContract?.contractVersion === 2 ? 2 as const : 1 as const,
          } : {}),
          bindingDigest,
          operationDigest: params.operationDigest,
          resolvedTargetDigest: params.resolvedTargetDigest,
          sourceArtifactId: params.sourceArtifactId,
          expiresAt,
          ...(this.approvalStorePath ? { approvalStorePath: this.approvalStorePath } : {}),
        };

        // Phase 1: Persist claim_pending
        await this.appendEventLocked({
          ...claimIdentity,
          state: 'claim_pending',
        });

        await params.fault?.('after-claim-intent-before-consume');

        // Phase 2: Consume approval under approval.writer-lock
        try {
          await params.approvalStore.consume(params.approvalId, expectedScope, params.actorId);
        } catch (error) {
          const message = error instanceof Error ? error.message : 'APPROVAL_CONSUME_FAILED';
          await this.appendEventLocked({
            ...claimIdentity,
            state: 'rejected_before_consume',
            reason: message,
          }).catch(() => undefined);
          if (message.includes('APPROVAL_ACTOR_MISMATCH')) {
            throw new ApprovalAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 403, message);
          }
          if (message.includes('APPROVAL_SCOPE_MISMATCH')) {
            throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, message);
          }
          throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, message);
        }

        await params.fault?.('after-consume-before-claim-consumed');

        // Phase 2b: Persist approval_consumed
        await this.appendEventLocked({
          ...claimIdentity,
          state: 'approval_consumed',
        });

        await params.fault?.('after-claim-consumed-before-job-create');

        // Phase 3: Create durable job under jobs.writer-lock
        const job = await params.jobStore.create({
          projectId: params.projectId,
          idempotencyKey: params.idempotencyKey,
          requestDigest: params.requestDigest,
          mode: params.mode,
          documentId: params.documentId,
          sourceArtifactId: params.sourceArtifactId,
          sourceSha256: params.sourceSha256,
          issuePlanId: params.planId,
          issuePlanVersion: params.planVersion,
          operationDigest: params.operationDigest,
          approvalId: params.approvalId,
        });

        await params.fault?.('after-job-create-before-job-admitted');

        // Phase 3b: Persist job_admitted
        const admittedClaim = await this.appendEventLocked({
          ...claimIdentity,
          state: 'job_admitted',
          jobId: job.jobId,
        });

        await params.fault?.('after-job-admitted-before-ack');

        return {
          outcome: 'admitted',
          job,
          claim: admittedClaim,
          digests: {
            schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
            operationDigest: params.operationDigest,
            resolvedTargetDigest: params.resolvedTargetDigest,
            requestDigest: params.requestDigest,
            bindingDigest,
          },
        };
      });
    });
  }

  private async appendEventLocked(input: ApprovalClaimEventInput): Promise<ApprovalClaimRecord> {
    const { event, line } = encodeApprovalClaimEvent({
      input,
      sequence: this.projection.getSequence() + 1,
      previousDigest: this.projection.getLastDigest(),
      occurredAtMs: this.now(),
    });
    const lineBuf = Buffer.from(line, 'utf8');

    const journalPath = path.join(this.root, CLAIM_JOURNAL_FILENAME);
    const { dev: openedDev, ino: openedIno } = await appendClaimJournalLine({
      journalPath,
      line: lineBuf,
      expectedSize: this.journalByteOffset,
      fenceToken: this.fenceToken,
      fault: this.fault,
      onWriteOrSyncError: () => {
        this.poisoned = true;
      },
    });
    this.projection.applyEvent(event, (message) => this.corrupt(message));
    this.journalDev = openedDev;
    this.journalIno = openedIno;
    this.journalByteOffset += lineBuf.length;
    this.lastLineByteLength = lineBuf.length;
    return this.projection.getClaim(event.claimId)!;
  }

  private replayBufferLines(buf: Buffer, baseOffset: number): void {
    let offset = 0;
    while (offset < buf.length) {
      const nlIndex = buf.indexOf(0x0a, offset);
      const lineEnd = nlIndex === -1 ? buf.length : nlIndex;
      const lineByteLength = (nlIndex === -1 ? buf.length : nlIndex + 1) - offset;
      if (lineEnd > offset) {
        const line = buf.subarray(offset, lineEnd).toString('utf8');
        this.replayLine(line);
        this.journalByteOffset = baseOffset + offset + lineByteLength;
        this.lastLineByteLength = lineByteLength;
      } else {
        this.journalByteOffset = baseOffset + offset + lineByteLength;
      }
      offset += lineByteLength;
    }
  }

  private replayLine(line: string): void {
    const event = decodeAndVerifyClaimJournalLine(
      line,
      this.projection.getSequence() + 1,
      this.projection.getLastDigest(),
      (message) => this.corrupt(message),
    );
    this.projection.applyEvent(event, (message) => this.corrupt(message));
  }

  private async syncFromDiskLocked(): Promise<void> {
    const currentSequence = this.projection.getSequence();
    const opened = await this.openJournalForSync(currentSequence);
    if (!opened) return;
    try {
      await this.syncOpenedJournalLocked(opened, currentSequence);
    } finally {
      await opened.handle.close();
    }
  }

  private async openJournalForSync(
    currentSequence: number,
  ): Promise<Awaited<ReturnType<typeof openPrivateClaimJournalReadHandle>> | null> {
    const journalPath = path.join(this.root, CLAIM_JOURNAL_FILENAME);
    try {
      return await openPrivateClaimJournalReadHandle(journalPath);
    } catch (error) {
      if (isMissingFileError(error) && currentSequence === 0) return null;
      throw this.corrupt('approval claim journal disappeared or became unreadable');
    }
  }

  private async syncOpenedJournalLocked(
    opened: Awaited<ReturnType<typeof openPrivateClaimJournalReadHandle>>,
    currentSequence: number,
  ): Promise<void> {
    const { handle, stat } = opened;
    if (stat.size === 0 && currentSequence === 0) return;
    if (stat.size === 0) {
      throw this.corrupt('approval claim journal lost its committed history');
    }
    const lastByte = await readExact(handle, stat.size - 1, 1);
    if (lastByte[0] !== 0x0a) {
      throw this.corrupt('approval claim journal has an uncommitted tail during live write');
    }
    if (currentSequence > 0) {
      await this.verifyJournalBoundaryLocked(opened, currentSequence);
    }
    if (stat.size > this.journalByteOffset) {
      const tailBytes = await readExact(handle, this.journalByteOffset, stat.size - this.journalByteOffset);
      this.replayBufferLines(tailBytes, this.journalByteOffset);
      this.journalDev = stat.dev;
      this.journalIno = stat.ino;
    }
  }

  private async verifyJournalBoundaryLocked(
    opened: Awaited<ReturnType<typeof openPrivateClaimJournalReadHandle>>,
    currentSequence: number,
  ): Promise<void> {
    const { handle, stat } = opened;
    if (this.journalIno !== null && (stat.dev !== this.journalDev || stat.ino !== this.journalIno)) {
      throw this.corrupt('approval claim journal history diverged from loaded projection');
    }
    if (stat.size < this.journalByteOffset) {
      throw this.corrupt('approval claim journal shrank behind in-memory sequence');
    }
    const boundaryLine = await readClaimJournalBoundaryLine({
      handle,
      byteOffset: this.journalByteOffset,
      lineByteLength: this.lastLineByteLength,
      onInvalidSpan: () => this.corrupt('approval claim journal boundary event is corrupt'),
      onDiverged: () => this.corrupt('approval claim journal history diverged from loaded projection'),
    });
    verifyClaimJournalBoundaryLine(
      boundaryLine,
      currentSequence,
      this.projection.getLastDigest(),
      (message) => this.corrupt(message),
    );
  }

  private async withWriterLock<T>(action: () => Promise<T>): Promise<T> {
    return withClaimWriterLock(
      {
        root: this.root,
        lockTimeoutMs: this.lockTimeoutMs,
        fenceToken: this.fenceToken,
      },
      action,
    );
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    this.assertLoaded();
    const result = this.queue.then(work);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private assertLoaded(): void {
    if (!this.loaded) {
      throw new Error('Approval claim journal must be loaded before use');
    }
  }

  private assertWritable(): void {
    this.assertLoaded();
    if (this.poisoned) {
      throw new ApprovalAdmissionError(
        'JOURNAL_CORRUPT_RECONCILIATION_REQUIRED',
        503,
        'CLAIM_JOURNAL_POISONED',
      );
    }
  }

  private corrupt(message: string): ApprovalAdmissionError {
    this.poisoned = true;
    this.diagnostics.push(`Claim journal corruption: ${message}`);
    return new ApprovalAdmissionError(
      'JOURNAL_CORRUPT_RECONCILIATION_REQUIRED',
      503,
      'JOURNAL_CORRUPT_RECONCILIATION_REQUIRED',
      `JOURNAL_CORRUPT_RECONCILIATION_REQUIRED: Approval claim journal ${message}; writes are blocked`,
    );
  }
}

/**
 * Runtime enforcement of `FW-1.1.2` (`AC-NATIVE-01..05` / `NC01..NC10`) and
 * `FW-1.3.1` (`C:FW-0.4.2>FW-1.3.1` Option B atomic single-use admission).
 */
export async function admitApprovedNativeOperation(
  input: AdmitApprovedNativeOperationInput,
): Promise<AdmitApprovedNativeOperationResult> {
  const { actorId, mode, effectiveOperation, capability, operationDigest } = validateAdmissionRequestPreflight(input);

  const current = await input.resolveCurrentState();
  const { resolvedTargetDigest, requestDigest } = verifyResolvedAdmissionStateAndDigests({
    current,
    projectId: input.projectId,
    fileId: input.fileId,
    planId: input.planId,
    expectedVersion: input.expectedVersion,
    approvalId: input.approvalId,
    mode,
    effectiveOperation,
    operationDigest,
    expectedSourceSha256: input.expectedSourceSha256,
    expectedSourceArtifactId: input.expectedSourceArtifactId,
    expectedDocumentFingerprint: input.expectedDocumentFingerprint,
    expectedResolvedTargetDigest: input.expectedResolvedTargetDigest,
    nativePublishScope: input.nativePublishScope,
  });

  return input.claimJournal.executeFencedAdmission({
    approvalStore: input.approvalStore,
    jobStore: input.jobStore,
    projectId: current.file.projectId,
    idempotencyKey: input.idempotencyKey,
    approvalId: input.approvalId,
    actorId,
    mode,
    documentId: current.file.fileId,
    sourceArtifactId: current.sourceArtifact.artifactId,
    sourceSha256: current.file.sha256,
    documentFingerprint: current.report.documentFingerprint,
    planId: current.plan.planId,
    planVersion: current.plan.version,
    capabilities: [...(input.nativePublish === true ? [capability, 'native-publish'] : [capability])],
    nativePublish: input.nativePublish,
    nativePublishScope: input.nativePublishScope,
    operationDigest,
    resolvedTargetDigest,
    requestDigest,
    expectedBindingDigest: input.expectedBindingDigest,
    fault: input.fault,
  });
}

export function bindApprovalClaimJournalWriterFence(store: ApprovalClaimJournal, token: WriterFenceToken): void {
  if (!(store instanceof ApprovalClaimJournal)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, true);
}

export function assertApprovalClaimJournalWriterFenceBinding(store: ApprovalClaimJournal, token: WriterFenceToken): void {
  if (!(store instanceof ApprovalClaimJournal)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, false);
}
