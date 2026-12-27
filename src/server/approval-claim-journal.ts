import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { types as nodeTypes } from 'node:util';
import { z } from 'zod';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  assertNoDuplicateRawJsonKeys,
  buildAdmissionBindingDigestPayload,
  buildAdmissionRequestDigestPayload,
  buildResolvedTargetProjection,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
  isAllowedApprovalClaimTransition,
  isAllowedNativeJobTransition,
  isValidNativeProducerAuthority,
  NativeJobRecordSchema,
  StrictEditOperationSchema,
  TargetSafetyFactsSchema,
  validateStoryTarget,
  type ApprovalClaimState,
  type EditOperation,
  type IdmlInspectionReport,
  type NativeArtifactMetadata,
  type NativeJobRecord,
  type SemanticDocumentContext,
  type TargetSafetyFacts,
  type UploadedFileRecord,
  type VersionedIssuePlan,
  ApprovalClaimStateSchema,
} from '../../packages/contracts/src/index.ts';
import type { ApprovalScope, LocalApprovalStore } from './approval-store.ts';
import { fencedAppendJournalLine, fencedAtomicReplaceFile } from './fenced-persistence.ts';
import type { LocalPairingIdentity } from './local-pairing.ts';
import { IdempotencyConflictError, type NativeJobStore } from './native-job-store.ts';
import type { UnifiedSqliteLedger } from './sqlite-ledger.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

const ZERO_DIGEST = '0'.repeat(64);
const SHA256_HEX = /^[a-f0-9]{64}$/;

const MUTATING_CAPABILITIES: Partial<Record<EditOperation['operation'], string>> = {
  replace_story_content: 'replace-story-content',
  assign_article_to_layout: 'assign-article-to-layout',
  replace_linked_asset: 'replace-linked-asset',
};

export type AdmissionErrorCode =
  | 'ERR_CONTRACT_IDENTITY_UNSUPPORTED'
  | 'ERR_SCHEMA_FINGERPRINT_MISMATCH'
  | 'ERR_SCHEMA_FIELD_VIOLATION'
  | 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED'
  | 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE'
  | 'ERR_STALE_SOURCE_OR_PLAN_IDENTITY'
  | 'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED'
  | 'ERR_APPROVAL_NOT_ACTIVE'
  | 'ERR_IDEMPOTENCY_CONFLICT'
  | 'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED'
  | 'RESTORE_AUTHORIZATION_RESET_REQUIRED'
  | 'APPROVAL_STORE_UNCERTAIN_STATE'
  | 'JOURNAL_CORRUPT_RECONCILIATION_REQUIRED';

export class ApprovalAdmissionError extends Error {
  constructor(
    readonly code: AdmissionErrorCode,
    readonly httpStatus: number,
    readonly reason: string,
    message?: string,
  ) {
    super(message ?? `${code}: ${reason}`);
    this.name = 'ApprovalAdmissionError';
  }
}

export const ApprovalClaimEventSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().positive(),
  eventId: z.string().min(1).max(128),
  claimId: z.string().min(1).max(128),
  approvalId: z.string().min(1).max(128),
  actorId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(256),
  requestDigest: z.string().regex(SHA256_HEX),
  mode: z.enum(['mutate', 'inspect', 'compose-idml']).optional(),
  nativeAuthorityVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  bindingDigest: z.string().regex(SHA256_HEX),
  operationDigest: z.string().regex(SHA256_HEX),
  resolvedTargetDigest: z.string().regex(SHA256_HEX),
  sourceArtifactId: z.string().min(1).max(128),
  expiresAt: z.string().datetime(),
  state: ApprovalClaimStateSchema,
  occurredAt: z.string().datetime(),
  previousDigest: z.string().regex(SHA256_HEX),
  digest: z.string().regex(SHA256_HEX),
  jobId: z.string().min(1).max(128).optional(),
  reason: z.string().min(1).max(256).optional(),
  approvalStorePath: z.string().min(1).max(4096).optional(),
}).strict();

export type ApprovalClaimEvent = z.infer<typeof ApprovalClaimEventSchema>;

export interface ApprovalClaimRecord {
  claimId: string;
  approvalId: string;
  actorId: string;
  projectId: string;
  idempotencyKey: string;
  requestDigest: string;
  mode?: 'mutate' | 'inspect' | 'compose-idml';
  nativeAuthorityVersion?: 1 | 2;
  bindingDigest: string;
  operationDigest: string;
  resolvedTargetDigest: string;
  sourceArtifactId: string;
  expiresAt: string;
  state: ApprovalClaimState;
  sequence: number;
  lastDigest: string;
  updatedAt: string;
  jobId?: string;
  reason?: string;
  approvalStorePath?: string;
}

export interface ApprovalClaimJournalOptions {
  now?: () => number;
  lockTimeoutMs?: number;
  approvalStorePath?: string;
  fault?: (point: string) => void | Promise<void>;
  ledger?: UnifiedSqliteLedger;
  fenceToken?: WriterFenceToken;
}

export type AdmissionFaultPoint =
  | 'before-claim-intent'
  | 'after-claim-intent-before-consume'
  | 'after-consume-before-claim-consumed'
  | 'after-claim-consumed-before-job-create'
  | 'after-job-create-before-job-admitted'
  | 'after-job-admitted-before-ack';

export interface ResolvedAdmissionContext {
  file: UploadedFileRecord;
  report: IdmlInspectionReport;
  plan: VersionedIssuePlan;
  sourceArtifact: NativeArtifactMetadata;
  semanticContext: SemanticDocumentContext;
}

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
  nativePublishScope?: {
    compositionId: string;
    producer?: 'existing-story-v1' | 'overflow-safe-v1';
    sourceDocxSha256: string;
    composedIdmlSha256: string;
    producerBindingSha256?: string;
    runId: string;
    pdfExportPreset: string;
    nativeAuthorityContract?: { contractId: string; contractVersion: number; schemaFingerprint: string };
  };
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

export function sha256Utf8NfcJson(value: unknown, allowNegativeZero = false): string {
  const canonical = canonicalizeUtf8NfcJson(value, {
    isProxy: nodeTypes.isProxy,
    allowNegativeZero,
  });
  return createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex');
}

export function computeTargetSafetyFacts(
  report: IdmlInspectionReport,
  plan: VersionedIssuePlan,
  operation: EditOperation,
): TargetSafetyFacts {
  const storyId = operation.target.storyId;
  const story = storyId ? report.stories.find((candidate) => candidate.storyId === storyId) : undefined;
  const frameId = operation.target.frameId;
  const textFrame = frameId
    ? report.textFrames.find((candidate) =>
        candidate.frameId === frameId &&
        candidate.spreadType === 'document-spread' &&
        candidate.isVisible)
    : undefined;
  const imageFrame = frameId && !textFrame
    ? report.imageFrames.find((candidate) =>
        candidate.frameId === frameId &&
        candidate.spreadType === 'document-spread' &&
        candidate.isVisible)
    : undefined;
  const article = operation.sourceArticleId
    ? plan.articles.find((candidate) => candidate.articleId === operation.sourceArticleId)
    : undefined;

  return TargetSafetyFactsSchema.parse({
    storyActive: Boolean(story?.isActive),
    storyContext: story?.storyContext ?? 'orphan',
    editSafety: story?.editSafety ?? 'unsupported-read-only',
    frameKnown: Boolean(textFrame || imageFrame),
    frameParentStoryId: textFrame ? textFrame.parentStoryId : null,
    articleBindingStatus: article?.bindingStatus ?? 'unassigned',
  });
}

function idempotencyKey(projectId: string, key: string): string {
  return `${projectId}\u0000${key}`;
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

async function lstatOptional(filePath: string) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function readPrivateFile(filePath: string): Promise<Buffer> {
  const before = await lstat(filePath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
    throw new Error(`Approval claim journal file is not private and regular: ${path.basename(filePath)}`);
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (!after.isFile() || after.nlink !== 1 || (after.mode & 0o077) !== 0 ||
        before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error(`Approval claim journal file changed during read: ${path.basename(filePath)}`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function cloneClaim(record: ApprovalClaimRecord): ApprovalClaimRecord {
  return { ...record };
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
  private readonly ledger?: UnifiedSqliteLedger;
  private fenceToken?: WriterFenceToken;

  [BIND_SERVER_WRITER_FENCE](token: WriterFenceToken, bind = true): void {
    if (this.fenceToken && this.fenceToken !== token) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
    assertWriterFenceToken(token);
    if (bind) this.fenceToken = token;
  }
  private readonly claims = new Map<string, ApprovalClaimRecord>();
  private readonly claimByIdempotency = new Map<string, string>();
  private readonly consumedApprovalToClaim = new Map<string, string>();
  private readonly claimHistories = new Map<string, ApprovalClaimEvent[]>();
  private diagnostics: string[] = [];
  private sequence = 0;
  private lastDigest = ZERO_DIGEST;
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
    this.fault = options.fault;
    this.ledger = options.ledger;
    this.fenceToken = options.fenceToken;
  }

  getRoot(): string {
    return this.root;
  }

  getLedger(): UnifiedSqliteLedger | undefined {
    return this.ledger;
  }

  isPoisoned(): boolean {
    return this.poisoned || Boolean(this.ledger?.isPoisoned());
  }

  getRecoveryDiagnostics(): readonly string[] {
    return Object.freeze([...this.diagnostics]);
  }

  async load(): Promise<void> {
    if (this.isPoisoned()) {
      throw new ApprovalAdmissionError(
        'JOURNAL_CORRUPT_RECONCILIATION_REQUIRED',
        503,
        'CLAIM_JOURNAL_POISONED',
      );
    }
    if (this.loaded) return;
    if (this.ledger) {
      this.loaded = true;
      return;
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(this.root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0) {
      throw new Error('Approval claim journal root must be a private, non-symlink directory');
    }

    const journalPath = path.join(this.root, 'approval-claims.journal');
    let bytes: Buffer;
    try {
      bytes = await readPrivateFile(journalPath);
    } catch (error) {
      if (isMissing(error)) {
        this.loaded = true;
        return;
      }
      throw error;
    }

    const completeLength = bytes.lastIndexOf(0x0a) + 1;
    const completeBytes = bytes.subarray(0, completeLength);
    const tailBytes = bytes.subarray(completeLength);
    if (tailBytes.length > 0) {
      assertWriterFenceToken(this.fenceToken);
      this.diagnostics.push(
        'Final unterminated approval claim journal bytes were quarantined in a private recovery sidecar.',
      );
      await this.preserveTornTail(tailBytes);
      assertWriterFenceToken(this.fenceToken);
      const before = await lstat(journalPath);
      const handle = await open(journalPath, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const after = await handle.stat();
        if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
            after.nlink !== 1 || (after.mode & 0o077) !== 0) {
          throw new Error('Approval claim journal changed before torn-tail recovery');
        }
        await handle.truncate(completeLength);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.syncRootDirectory();
    }

    const lines = completeBytes.toString('utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      this.replayLine(line);
    }
    this.loaded = true;
  }

  async getClaim(claimId: string): Promise<ApprovalClaimRecord | null> {
    this.assertLoaded();
    if (this.ledger) {
      const record = this.ledger.getClaim(claimId);
      return record ? cloneClaim(record) : null;
    }
    const record = this.claims.get(claimId);
    return record ? cloneClaim(record) : null;
  }

  async findByIdempotency(projectId: string, key: string): Promise<ApprovalClaimRecord | null> {
    this.assertLoaded();
    if (this.ledger) {
      const record = this.ledger.findClaimByIdempotency(projectId, key);
      return record ? cloneClaim(record) : null;
    }
    const claimId = this.claimByIdempotency.get(idempotencyKey(projectId, key));
    return claimId ? this.getClaim(claimId) : null;
  }

  async listClaims(): Promise<ApprovalClaimRecord[]> {
    this.assertLoaded();
    if (this.ledger) {
      return this.ledger.listClaims().map(cloneClaim);
    }
    return [...this.claims.values()].map(cloneClaim);
  }

  async getClaimHistory(claimId: string): Promise<ApprovalClaimEvent[]> {
    this.assertLoaded();
    if (this.ledger) {
      return this.ledger.getClaimHistory(claimId).map((event) => ({ ...event }));
    }
    const history = this.claimHistories.get(claimId) ?? [];
    return history.map((event) => ({ ...event }));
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

      if (this.ledger) {
        return this.reconcileApprovalClaimsSqlite(deps);
      }

      return this.withWriterLock(async () => {
        await this.syncFromDiskLocked();
        await deps.approvalStore.reload();
        await deps.jobStore.reload();

        const reconciled: ApprovalClaimRecord[] = [];
        for (const claim of [...this.claims.values()]) {
          // INV-R7: Restore-reset boundary invalidates non-terminal pre-restore claims.
          if (this.approvalStorePath && claim.approvalStorePath && claim.approvalStorePath !== this.approvalStorePath) {
            if (claim.state === 'claim_pending' || claim.state === 'approval_consumed' || claim.state === 'job_admitted') {
              if (claim.state === 'claim_pending') {
                const rejected = await this.appendEventLocked({
                  ...this.eventIdentity(claim),
                  state: 'rejected_before_consume',
                  reason: 'RESTORE_AUTHORIZATION_RESET_REQUIRED',
                });
                reconciled.push(rejected);
              } else {
                const aborted = await this.appendEventLocked({
                  ...this.eventIdentity(claim),
                  state: 'reconciled_aborted',
                  ...(claim.jobId ? { jobId: claim.jobId } : {}),
                  reason: 'RESTORE_AUTHORIZATION_RESET_REQUIRED',
                });
                reconciled.push(aborted);
              }
            }
            continue;
          }

          if (claim.state === 'claim_pending') {
            const approval = await deps.approvalStore.get(claim.approvalId);
            const existingJob = await deps.jobStore.findIdempotent(claim.projectId, claim.idempotencyKey);
            if (approval?.consumedAt) {
              // CW-03: consume succeeded before crash; claim never recorded approval_consumed.
              await this.appendEventLocked({
                ...this.eventIdentity(claim),
                state: 'approval_consumed',
              });
              if (existingJob) {
                if (existingJob.requestDigest !== claim.requestDigest || existingJob.approvalId !== claim.approvalId) {
                  throw this.corrupt('reconciled job identity conflicts with consumed approval claim');
                }
                const admitted = await this.appendEventLocked({
                  ...this.eventIdentity(claim),
                  state: 'job_admitted',
                  jobId: existingJob.jobId,
                });
                if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
                  reconciled.push(await this.appendEventLocked({
                    ...this.eventIdentity(claim),
                    state: 'reconciliation_required',
                    jobId: existingJob.jobId,
                    reason: 'job-requires-reconciliation',
                  }));
                } else {
                  reconciled.push(admitted);
                }
              } else {
                reconciled.push(await this.appendEventLocked({
                  ...this.eventIdentity(claim),
                  state: 'reconciled_aborted',
                  reason: 'crashed-after-consume-before-job-create',
                }));
              }
            } else {
              // CW-02: crashed before approval.consume() persisted.
              reconciled.push(await this.appendEventLocked({
                ...this.eventIdentity(claim),
                state: 'rejected_before_consume',
                reason: 'crash-before-approval-consume',
              }));
            }
          } else if (claim.state === 'approval_consumed') {
            const existingJob = await deps.jobStore.findIdempotent(claim.projectId, claim.idempotencyKey);
            if (existingJob) {
              // CW-05: job created before crash, backfill job_admitted.
              if (existingJob.requestDigest !== claim.requestDigest || existingJob.approvalId !== claim.approvalId) {
                throw this.corrupt('reconciled job identity conflicts with approval_consumed claim');
              }
              const admitted = await this.appendEventLocked({
                ...this.eventIdentity(claim),
                state: 'job_admitted',
                jobId: existingJob.jobId,
              });
              if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
                reconciled.push(await this.appendEventLocked({
                  ...this.eventIdentity(claim),
                  state: 'reconciliation_required',
                  jobId: existingJob.jobId,
                  reason: 'job-requires-reconciliation',
                }));
              } else {
                reconciled.push(admitted);
              }
            } else {
              // CW-04: crashed before NativeJobStore.create(). Never reset approval consumedAt or dispatch blindly.
              reconciled.push(await this.appendEventLocked({
                ...this.eventIdentity(claim),
                state: 'reconciled_aborted',
                reason: 'crashed-before-job-create',
              }));
            }
          } else if (claim.state === 'job_admitted') {
            const job = claim.jobId ? await deps.jobStore.get(claim.jobId) : null;
            if (job && (job.state === 'unknown-outcome' || job.state === 'reconciliation-required')) {
              reconciled.push(await this.appendEventLocked({
                ...this.eventIdentity(claim),
                state: 'reconciliation_required',
                jobId: job.jobId,
                reason: 'job-requires-reconciliation',
              }));
            }
          } else if (claim.state === 'dispatched' || claim.state === 'unknown_outcome') {
            // CW-10b / CW-11 / INV-R1: ambiguous dispatch must enter reconciliation_required and halt blind retries.
            if (claim.jobId) {
              const job = await deps.jobStore.get(claim.jobId);
              if (job) {
                if (job.state === 'running') {
                  await deps.jobStore.transition(job.jobId, 'unknown-outcome');
                  await deps.jobStore.transition(job.jobId, 'reconciliation-required');
                } else if (job.state === 'unknown-outcome') {
                  await deps.jobStore.transition(job.jobId, 'reconciliation-required');
                }
              }
            }
            reconciled.push(await this.appendEventLocked({
              ...this.eventIdentity(claim),
              state: 'reconciliation_required',
              ...(claim.jobId ? { jobId: claim.jobId } : {}),
              reason: 'ambiguous-dispatch-outcome',
            }));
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
      if (this.ledger && jobStore.getLedger() === this.ledger) {
        return this.ledger.transaction(() => {
          const claim = this.ledger!.getClaim(claimId);
          if (!claim || !claim.jobId || claim.state !== 'job_admitted') {
            throw new ApprovalAdmissionError(
              'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
              409,
              'INVALID_CLAIM_DISPATCH_STATE',
            );
          }
          const job = this.ledger!.getJob(claim.jobId);
          if (!job || job.state !== 'queued') {
            throw new ApprovalAdmissionError(
              'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
              409,
              'JOB_NOT_QUEUED_FOR_DISPATCH',
            );
          }
          const nowIso = new Date(this.now()).toISOString();
          const runningJob = NativeJobRecordSchema.parse({
            ...job,
            state: 'running',
            jobVersion: job.jobVersion + 1,
            updatedAt: nowIso,
          });
          this.ledger!.appendJobEventInTx('job-transitioned', runningJob);
          return this.ledger!.appendClaimEventInTx(
            { ...this.eventIdentity(claim), state: 'dispatched', jobId: claim.jobId },
            nowIso,
          );
        });
      }
      return this.withWriterLock(async () => {
        await this.syncFromDiskLocked();
        const claim = this.claims.get(claimId);
        if (!claim || !claim.jobId || claim.state !== 'job_admitted') {
          throw new ApprovalAdmissionError(
            'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
            409,
            'INVALID_CLAIM_DISPATCH_STATE',
          );
        }
        await jobStore.reload();
        const job = await jobStore.get(claim.jobId);
        if (!job || job.state !== 'queued') {
          throw new ApprovalAdmissionError(
            'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
            409,
            'JOB_NOT_QUEUED_FOR_DISPATCH',
          );
        }
        await jobStore.transition(job.jobId, 'running');
        return this.appendEventLocked({
          ...this.eventIdentity(claim),
          state: 'dispatched',
          jobId: claim.jobId,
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
      if (this.ledger && jobStore.getLedger() === this.ledger) {
        return this.ledger.transaction(() => {
          const claim = this.ledger!.getClaim(claimId);
          if (!claim || !claim.jobId || claim.state !== 'dispatched') {
            throw new ApprovalAdmissionError(
              'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
              409,
              'INVALID_CLAIM_UNKNOWN_OUTCOME_STATE',
            );
          }
          const nowIso = new Date(this.now()).toISOString();
          const job = this.ledger!.getJob(claim.jobId);
          if (job && job.state === 'running') {
            const unknownJob = NativeJobRecordSchema.parse({ ...job, state: 'unknown-outcome', jobVersion: job.jobVersion + 1, updatedAt: nowIso });
            this.ledger!.appendJobEventInTx('job-recovered', unknownJob);
            const reconJob = NativeJobRecordSchema.parse({ ...unknownJob, state: 'reconciliation-required', jobVersion: unknownJob.jobVersion + 1, updatedAt: nowIso });
            this.ledger!.appendJobEventInTx('job-recovered', reconJob);
          } else if (job && job.state === 'unknown-outcome') {
            const reconJob = NativeJobRecordSchema.parse({ ...job, state: 'reconciliation-required', jobVersion: job.jobVersion + 1, updatedAt: nowIso });
            this.ledger!.appendJobEventInTx('job-recovered', reconJob);
          }
          this.ledger!.appendClaimEventInTx(
            { ...this.eventIdentity(claim), state: 'unknown_outcome', jobId: claim.jobId, reason },
            nowIso,
          );
          return this.ledger!.appendClaimEventInTx(
            { ...this.eventIdentity(claim), state: 'reconciliation_required', jobId: claim.jobId, reason },
            nowIso,
          );
        });
      }
      return this.withWriterLock(async () => {
        await this.syncFromDiskLocked();
        const claim = this.claims.get(claimId);
        if (!claim || !claim.jobId || claim.state !== 'dispatched') {
          throw new ApprovalAdmissionError(
            'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
            409,
            'INVALID_CLAIM_UNKNOWN_OUTCOME_STATE',
          );
        }
        await jobStore.reload();
        const job = await jobStore.get(claim.jobId);
        if (job && job.state === 'running') {
          await jobStore.transition(job.jobId, 'unknown-outcome');
          await jobStore.transition(job.jobId, 'reconciliation-required');
        } else if (job && job.state === 'unknown-outcome') {
          await jobStore.transition(job.jobId, 'reconciliation-required');
        }
        await this.appendEventLocked({
          ...this.eventIdentity(claim),
          state: 'unknown_outcome',
          jobId: claim.jobId,
          reason,
        });
        return this.appendEventLocked({
          ...this.eventIdentity(claim),
          state: 'reconciliation_required',
          jobId: claim.jobId,
          reason,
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
    resolution:
      | {
          outcome: 'completed';
          hostObservationTrust: 'authenticated-worker-verified' | 'untrusted-host-claim';
          authenticatedWorkerVerified: boolean;
          resultArtifactIds?: string[];
          reason?: string;
        }
      | {
          outcome: 'aborted';
          reason: string;
        },
    jobStore: NativeJobStore,
  ): Promise<ApprovalClaimRecord> {
    return this.serialized(async () => {
      this.assertWritable();
      if (this.ledger && jobStore.getLedger() === this.ledger) {
        return this.ledger.transaction(() => {
          const claim = this.ledger!.getClaim(claimId);
          if (!claim || claim.state !== 'reconciliation_required') {
            throw new ApprovalAdmissionError(
              'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
              409,
              'CLAIM_NOT_IN_RECONCILIATION_REQUIRED',
            );
          }
          const nowIso = new Date(this.now()).toISOString();
          if (resolution.outcome === 'completed') {
            if (resolution.hostObservationTrust !== 'authenticated-worker-verified' ||
                resolution.authenticatedWorkerVerified !== true) {
              throw new ApprovalAdmissionError(
                'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
                409,
                'UNAUTHENTICATED_HOST_CLAIM_REFUSED',
              );
            }
            if (claim.jobId) {
              const job = this.ledger!.getJob(claim.jobId);
              if (job && (job.state === 'reconciliation-required' || job.state === 'unknown-outcome') && isAllowedNativeJobTransition(job.state, 'succeeded')) {
                const updatedJob = NativeJobRecordSchema.parse({
                  ...job,
                  ...(resolution.resultArtifactIds ? { resultArtifactIds: resolution.resultArtifactIds } : {}),
                  state: 'succeeded',
                  jobVersion: job.jobVersion + 1,
                  updatedAt: nowIso,
                });
                this.ledger!.appendJobEventInTx('job-transitioned', updatedJob);
              }
            }
            return this.ledger!.appendClaimEventInTx(
              {
                ...this.eventIdentity(claim),
                state: 'reconciled_completed',
                ...(claim.jobId ? { jobId: claim.jobId } : {}),
                ...(resolution.reason ? { reason: resolution.reason } : {}),
              },
              nowIso,
            );
          }
          if (claim.jobId) {
            const job = this.ledger!.getJob(claim.jobId);
            if (job && (job.state === 'reconciliation-required' || job.state === 'unknown-outcome') && isAllowedNativeJobTransition(job.state, 'failed')) {
              const updatedJob = NativeJobRecordSchema.parse({
                ...job,
                failureCode: resolution.reason,
                state: 'failed',
                jobVersion: job.jobVersion + 1,
                updatedAt: nowIso,
              });
              this.ledger!.appendJobEventInTx('job-transitioned', updatedJob);
            }
          }
          return this.ledger!.appendClaimEventInTx(
            {
              ...this.eventIdentity(claim),
              state: 'reconciled_aborted',
              ...(claim.jobId ? { jobId: claim.jobId } : {}),
              reason: resolution.reason,
            },
            nowIso,
          );
        });
      }
      return this.withWriterLock(async () => {
        await this.syncFromDiskLocked();
        const claim = this.claims.get(claimId);
        if (!claim || claim.state !== 'reconciliation_required') {
          throw new ApprovalAdmissionError(
            'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
            409,
            'CLAIM_NOT_IN_RECONCILIATION_REQUIRED',
          );
        }
        if (resolution.outcome === 'completed') {
          if (resolution.hostObservationTrust !== 'authenticated-worker-verified' ||
              resolution.authenticatedWorkerVerified !== true) {
            throw new ApprovalAdmissionError(
              'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
              409,
              'UNAUTHENTICATED_HOST_CLAIM_REFUSED',
            );
          }
          if (claim.jobId) {
            await jobStore.reload();
            const job = await jobStore.get(claim.jobId);
            if (job && (job.state === 'reconciliation-required' || job.state === 'unknown-outcome')) {
              await jobStore.transition(job.jobId, 'succeeded', {
                ...(resolution.resultArtifactIds ? { resultArtifactIds: resolution.resultArtifactIds } : {}),
              });
            }
          }
          return this.appendEventLocked({
            ...this.eventIdentity(claim),
            state: 'reconciled_completed',
            ...(claim.jobId ? { jobId: claim.jobId } : {}),
            ...(resolution.reason ? { reason: resolution.reason } : {}),
          });
        }
        if (claim.jobId) {
          await jobStore.reload();
          const job = await jobStore.get(claim.jobId);
          if (job && (job.state === 'reconciliation-required' || job.state === 'unknown-outcome')) {
            await jobStore.transition(job.jobId, 'failed', { failureCode: resolution.reason });
          }
        }
        return this.appendEventLocked({
          ...this.eventIdentity(claim),
          state: 'reconciled_aborted',
          ...(claim.jobId ? { jobId: claim.jobId } : {}),
          reason: resolution.reason,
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

      if (this.ledger && params.approvalStore.getLedger() === this.ledger && params.jobStore.getLedger() === this.ledger) {
        return this.executeSqliteAdmission(params);
      }

      return this.withWriterLock(async () => {
        await this.syncFromDiskLocked();
        await params.jobStore.reload();
        const idemKey = idempotencyKey(params.projectId, params.idempotencyKey);

        // 1. Check existing claim commitment for (projectId, idempotencyKey)
        const existingClaimId = this.claimByIdempotency.get(idemKey);
        if (existingClaimId) {
          const existingClaim = this.claims.get(existingClaimId)!;
          if (this.approvalStorePath && existingClaim.approvalStorePath &&
              existingClaim.approvalStorePath !== this.approvalStorePath) {
            throw new ApprovalAdmissionError(
              'RESTORE_AUTHORIZATION_RESET_REQUIRED',
              409,
              'RESTORE_AUTHORIZATION_RESET_REQUIRED',
            );
          }
          if (existingClaim.actorId !== params.actorId) {
            throw new ApprovalAdmissionError(
              'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
              403,
              'APPROVAL_ACTOR_MISMATCH',
            );
          }
          if (existingClaim.requestDigest !== params.requestDigest) {
            throw new IdempotencyConflictError();
          }
          if (params.expectedBindingDigest !== undefined &&
              params.expectedBindingDigest !== existingClaim.bindingDigest) {
            throw new ApprovalAdmissionError(
              'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
              422,
              'BINDING_DIGEST_MISMATCH',
            );
          }
          if (existingClaim.state === 'unknown_outcome' || existingClaim.state === 'reconciliation_required') {
            throw new ApprovalAdmissionError(
              'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
              409,
              'RECONCILIATION_REQUIRED',
            );
          }
          if (existingClaim.state === 'reconciled_aborted') {
            return {
              outcome: 'reconciled-aborted',
              claim: cloneClaim(existingClaim),
              digests: {
                schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
                operationDigest: existingClaim.operationDigest,
                resolvedTargetDigest: existingClaim.resolvedTargetDigest,
                requestDigest: existingClaim.requestDigest,
                bindingDigest: existingClaim.bindingDigest,
              },
            };
          }
          if (existingClaim.state === 'rejected_before_consume') {
            throw new ApprovalAdmissionError(
              'ERR_APPROVAL_NOT_ACTIVE',
              409,
              'CLAIM_REJECTED_BEFORE_CONSUME',
            );
          }
          if (existingClaim.state === 'claim_pending' || existingClaim.state === 'approval_consumed') {
            throw new ApprovalAdmissionError(
              'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
              409,
              'CLAIM_REQUIRES_RECONCILIATION',
            );
          }
          const existingJob = existingClaim.jobId ? await params.jobStore.get(existingClaim.jobId) : null;
          if (!existingJob) {
            throw new ApprovalAdmissionError(
              'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
              409,
              'ADMITTED_JOB_MISSING_RECONCILIATION_REQUIRED',
            );
          }
          if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
            throw new ApprovalAdmissionError(
              'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
              409,
              'RECONCILIATION_REQUIRED',
            );
          }
          return {
            outcome: 'existing-job',
            job: existingJob,
            claim: cloneClaim(existingClaim),
            digests: {
              schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
              operationDigest: existingClaim.operationDigest,
              resolvedTargetDigest: existingClaim.resolvedTargetDigest,
              requestDigest: existingClaim.requestDigest,
              bindingDigest: existingClaim.bindingDigest,
            },
          };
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

        // 3. Reload authoritative approval record and validate before Phase 1
        await params.approvalStore.reload();
        const approvalRecord = await params.approvalStore.get(params.approvalId);
        if (!approvalRecord) {
          throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_NOT_FOUND');
        }
        if (approvalRecord.actorId !== params.actorId) {
          throw new ApprovalAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 403, 'APPROVAL_ACTOR_MISMATCH');
        }
        if (approvalRecord.revokedAt !== null) {
          throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_REVOKED');
        }
        if (approvalRecord.consumedAt !== null || this.consumedApprovalToClaim.has(params.approvalId)) {
          throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_ALREADY_CONSUMED');
        }
        if (Date.parse(approvalRecord.expiresAt) <= this.now()) {
          throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_EXPIRED');
        }

        // Enforce full binding at admission boundary (Requirement 2 & NC06 / NC07)
        if (approvalRecord.scope.projectId !== params.projectId ||
            approvalRecord.scope.documentId !== params.documentId ||
            approvalRecord.scope.sourceSha256 !== params.sourceSha256 ||
            approvalRecord.scope.documentFingerprint !== params.documentFingerprint ||
            approvalRecord.scope.planId !== params.planId ||
            approvalRecord.scope.planVersion !== params.planVersion ||
            approvalRecord.scope.sourceArtifactId !== params.sourceArtifactId) {
          throw new ApprovalAdmissionError(
            'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
            409,
            'APPROVAL_SOURCE_OR_PLAN_SCOPE_MISMATCH',
          );
        }
        if (approvalRecord.scope.operationDigest !== params.operationDigest ||
            approvalRecord.scope.resolvedTargetDigest !== params.resolvedTargetDigest ||
            approvalRecord.scope.capabilities.length !== params.capabilities.length ||
            approvalRecord.scope.capabilities.some((cap, idx) => cap !== params.capabilities[idx])) {
          throw new ApprovalAdmissionError(
            'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
            422,
            'APPROVAL_TARGET_OR_OPERATION_SCOPE_MISMATCH',
          );
        }
        if (params.nativePublish === true && (
          approvalRecord.scope.nativePublish !== true ||
          approvalRecord.scope.nativeCompositionId !== params.nativePublishScope?.compositionId ||
          approvalRecord.scope.nativeSourceDocxSha256 !== params.nativePublishScope?.sourceDocxSha256 ||
          approvalRecord.scope.nativeComposedIdmlSha256 !== params.nativePublishScope?.composedIdmlSha256 ||
          approvalRecord.scope.nativeRunId !== params.nativePublishScope?.runId ||
          approvalRecord.scope.nativePdfExportPreset !== params.nativePublishScope?.pdfExportPreset ||
          (approvalRecord.scope.nativeProducerBindingSha256 ?? null) !== (params.nativePublishScope?.producerBindingSha256 ?? null) ||
          !isValidNativeProducerAuthority({
            contract: params.nativePublishScope?.nativeAuthorityContract,
            producer: params.nativePublishScope?.producer,
            producerBindingSha256: params.nativePublishScope?.producerBindingSha256,
            allowLegacyV1: true,
          }) ||
          (params.nativePublishScope?.producer !== undefined &&
            (params.nativePublishScope.nativeAuthorityContract?.contractId !== NATIVE_AUTHORITY_CONTRACT_ID ||
              params.nativePublishScope.nativeAuthorityContract.contractVersion !== 2 ||
              params.nativePublishScope.nativeAuthorityContract.schemaFingerprint !== NATIVE_AUTHORITY_SCHEMA_FINGERPRINT))
        )) {
          throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, 'NATIVE_PUBLISH_SCOPE_MISMATCH');
        }

        const bindingDigest = sha256Utf8NfcJson(
          buildAdmissionBindingDigestPayload({
            schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
            approvalId: params.approvalId,
            actorId: params.actorId,
            projectId: params.projectId,
            documentId: params.documentId,
            sourceArtifactId: params.sourceArtifactId,
            sourceSha256: params.sourceSha256,
            documentFingerprint: params.documentFingerprint,
            planId: params.planId,
            planVersion: params.planVersion,
            capabilities: params.capabilities,
            operationDigest: params.operationDigest,
            resolvedTargetDigest: params.resolvedTargetDigest,
            idempotencyKey: params.idempotencyKey,
            requestDigest: params.requestDigest,
            expiresAt: approvalRecord.expiresAt,
          }),
        );

        if (params.expectedBindingDigest !== undefined && params.expectedBindingDigest !== bindingDigest) {
          throw new ApprovalAdmissionError(
            'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
            422,
            'BINDING_DIGEST_MISMATCH',
          );
        }

        const expectedScope: ApprovalScope = {
          projectId: params.projectId,
          documentId: params.documentId,
          sourceSha256: params.sourceSha256,
          documentFingerprint: params.documentFingerprint,
          operationDigest: params.operationDigest,
          planId: params.planId,
          planVersion: params.planVersion,
          capabilities: [...params.capabilities],
          sourceArtifactId: params.sourceArtifactId,
          resolvedTargetDigest: params.resolvedTargetDigest,
          ...(params.nativePublish === true && params.nativePublishScope ? {
            nativePublish: true,
            nativeCompositionId: params.nativePublishScope.compositionId,
            nativeSourceDocxSha256: params.nativePublishScope.sourceDocxSha256,
            nativeComposedIdmlSha256: params.nativePublishScope.composedIdmlSha256,
            ...(params.nativePublishScope.producerBindingSha256 ? { nativeProducerBindingSha256: params.nativePublishScope.producerBindingSha256 } : {}),
            nativeRunId: params.nativePublishScope.runId,
            nativePdfExportPreset: params.nativePublishScope.pdfExportPreset,
          } : {}),
        };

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
          expiresAt: approvalRecord.expiresAt,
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

  private async reconcileApprovalClaimsSqlite(deps: {
    approvalStore: LocalApprovalStore;
    jobStore: NativeJobStore;
  }): Promise<ApprovalClaimRecord[]> {
    const ledger = this.ledger!;
    return ledger.transaction(() => {
      const reconciled: ApprovalClaimRecord[] = [];
      for (const claim of ledger.listClaims()) {
        const nowIso = new Date(this.now()).toISOString();
        if (this.approvalStorePath && claim.approvalStorePath && claim.approvalStorePath !== this.approvalStorePath) {
          if (claim.state === 'claim_pending' || claim.state === 'approval_consumed' || claim.state === 'job_admitted') {
            if (claim.state === 'claim_pending') {
              reconciled.push(ledger.appendClaimEventInTx({
                ...this.eventIdentity(claim),
                state: 'rejected_before_consume',
                reason: 'RESTORE_AUTHORIZATION_RESET_REQUIRED',
              }, nowIso));
            } else {
              reconciled.push(ledger.appendClaimEventInTx({
                ...this.eventIdentity(claim),
                state: 'reconciled_aborted',
                ...(claim.jobId ? { jobId: claim.jobId } : {}),
                reason: 'RESTORE_AUTHORIZATION_RESET_REQUIRED',
              }, nowIso));
            }
          }
          continue;
        }

        if (claim.state === 'claim_pending') {
          const approval = ledger.getApproval(claim.approvalId);
          const existingJob = ledger.findJobByIdempotency(claim.projectId, claim.idempotencyKey);
          if (approval?.consumedAt) {
            ledger.appendClaimEventInTx({ ...this.eventIdentity(claim), state: 'approval_consumed' }, nowIso);
            if (existingJob) {
              if (existingJob.requestDigest !== claim.requestDigest || existingJob.approvalId !== claim.approvalId) {
                throw this.corrupt('reconciled job identity conflicts with consumed approval claim');
              }
              const admitted = ledger.appendClaimEventInTx({
                ...this.eventIdentity(claim),
                state: 'job_admitted',
                jobId: existingJob.jobId,
              }, nowIso);
              if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
                reconciled.push(ledger.appendClaimEventInTx({
                  ...this.eventIdentity(claim),
                  state: 'reconciliation_required',
                  jobId: existingJob.jobId,
                  reason: 'job-requires-reconciliation',
                }, nowIso));
              } else {
                reconciled.push(admitted);
              }
            } else {
              reconciled.push(ledger.appendClaimEventInTx({
                ...this.eventIdentity(claim),
                state: 'reconciled_aborted',
                reason: 'crashed-after-consume-before-job-create',
              }, nowIso));
            }
          } else {
            reconciled.push(ledger.appendClaimEventInTx({
              ...this.eventIdentity(claim),
              state: 'rejected_before_consume',
              reason: 'crash-before-approval-consume',
            }, nowIso));
          }
        } else if (claim.state === 'approval_consumed') {
          const existingJob = ledger.findJobByIdempotency(claim.projectId, claim.idempotencyKey);
          if (existingJob) {
            if (existingJob.requestDigest !== claim.requestDigest || existingJob.approvalId !== claim.approvalId) {
              throw this.corrupt('reconciled job identity conflicts with approval_consumed claim');
            }
            const admitted = ledger.appendClaimEventInTx({
              ...this.eventIdentity(claim),
              state: 'job_admitted',
              jobId: existingJob.jobId,
            }, nowIso);
            if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
              reconciled.push(ledger.appendClaimEventInTx({
                ...this.eventIdentity(claim),
                state: 'reconciliation_required',
                jobId: existingJob.jobId,
                reason: 'job-requires-reconciliation',
              }, nowIso));
            } else {
              reconciled.push(admitted);
            }
          } else {
            reconciled.push(ledger.appendClaimEventInTx({
              ...this.eventIdentity(claim),
              state: 'reconciled_aborted',
              reason: 'crashed-before-job-create',
            }, nowIso));
          }
        } else if (claim.state === 'job_admitted') {
          const job = claim.jobId ? ledger.getJob(claim.jobId) : null;
          if (job && (job.state === 'unknown-outcome' || job.state === 'reconciliation-required')) {
            reconciled.push(ledger.appendClaimEventInTx({
              ...this.eventIdentity(claim),
              state: 'reconciliation_required',
              jobId: job.jobId,
              reason: 'job-requires-reconciliation',
            }, nowIso));
          }
        } else if (claim.state === 'dispatched' || claim.state === 'unknown_outcome') {
          if (claim.jobId) {
            const job = ledger.getJob(claim.jobId);
            if (job) {
              if (job.state === 'running') {
                const unknownJob = NativeJobRecordSchema.parse({ ...job, state: 'unknown-outcome', jobVersion: job.jobVersion + 1, updatedAt: nowIso });
                ledger.appendJobEventInTx('job-recovered', unknownJob);
                const reconJob = NativeJobRecordSchema.parse({ ...unknownJob, state: 'reconciliation-required', jobVersion: unknownJob.jobVersion + 1, updatedAt: nowIso });
                ledger.appendJobEventInTx('job-recovered', reconJob);
              } else if (job.state === 'unknown-outcome') {
                const reconJob = NativeJobRecordSchema.parse({ ...job, state: 'reconciliation-required', jobVersion: job.jobVersion + 1, updatedAt: nowIso });
                ledger.appendJobEventInTx('job-recovered', reconJob);
              }
            }
          }
          reconciled.push(ledger.appendClaimEventInTx({
            ...this.eventIdentity(claim),
            state: 'reconciliation_required',
            ...(claim.jobId ? { jobId: claim.jobId } : {}),
            reason: 'ambiguous-dispatch-outcome',
          }, nowIso));
        }
      }
      return reconciled;
    });
  }

  private async executeSqliteAdmission(params: {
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
    const ledger = this.ledger!;

    const validateAndCheckExisting = ():
      | { kind: 'early-return'; result: AdmitApprovedNativeOperationResult }
      | { kind: 'proceed'; bindingDigest: string; expiresAt: string; claimIdentity: Omit<ApprovalClaimEvent, 'schemaVersion' | 'sequence' | 'eventId' | 'occurredAt' | 'previousDigest' | 'digest' | 'state'>; expectedScope: ApprovalScope } => {
      const existingClaim = ledger.findClaimByIdempotency(params.projectId, params.idempotencyKey);
      if (existingClaim) {
        if (this.approvalStorePath && existingClaim.approvalStorePath &&
            existingClaim.approvalStorePath !== this.approvalStorePath) {
          throw new ApprovalAdmissionError('RESTORE_AUTHORIZATION_RESET_REQUIRED', 409, 'RESTORE_AUTHORIZATION_RESET_REQUIRED');
        }
        if (existingClaim.actorId !== params.actorId) {
          throw new ApprovalAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 403, 'APPROVAL_ACTOR_MISMATCH');
        }
        if (existingClaim.requestDigest !== params.requestDigest) {
          throw new IdempotencyConflictError();
        }
        if (params.expectedBindingDigest !== undefined && params.expectedBindingDigest !== existingClaim.bindingDigest) {
          throw new ApprovalAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 422, 'BINDING_DIGEST_MISMATCH');
        }
        if (existingClaim.state === 'unknown_outcome' || existingClaim.state === 'reconciliation_required') {
          throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'RECONCILIATION_REQUIRED');
        }
        if (existingClaim.state === 'reconciled_aborted') {
          return {
            kind: 'early-return',
            result: {
              outcome: 'reconciled-aborted',
              claim: cloneClaim(existingClaim),
              digests: {
                schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
                operationDigest: existingClaim.operationDigest,
                resolvedTargetDigest: existingClaim.resolvedTargetDigest,
                requestDigest: existingClaim.requestDigest,
                bindingDigest: existingClaim.bindingDigest,
              },
            },
          };
        }
        if (existingClaim.state === 'rejected_before_consume') {
          throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 409, 'CLAIM_REJECTED_BEFORE_CONSUME');
        }
        if (existingClaim.state === 'claim_pending' || existingClaim.state === 'approval_consumed') {
          throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'CLAIM_REQUIRES_RECONCILIATION');
        }
        const existingJob = existingClaim.jobId ? ledger.getJob(existingClaim.jobId) : null;
        if (!existingJob) {
          throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'ADMITTED_JOB_MISSING_RECONCILIATION_REQUIRED');
        }
        if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
          throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'RECONCILIATION_REQUIRED');
        }
        return {
          kind: 'early-return',
          result: {
            outcome: 'existing-job',
            job: structuredClone(existingJob),
            claim: cloneClaim(existingClaim),
            digests: {
              schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
              operationDigest: existingClaim.operationDigest,
              resolvedTargetDigest: existingClaim.resolvedTargetDigest,
              requestDigest: existingClaim.requestDigest,
              bindingDigest: existingClaim.bindingDigest,
            },
          },
        };
      }

      const existingJob = ledger.findJobByIdempotency(params.projectId, params.idempotencyKey);
      if (existingJob) {
        if (existingJob.requestDigest !== params.requestDigest) {
          throw new IdempotencyConflictError();
        }
        if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
          throw new ApprovalAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 409, 'RECONCILIATION_REQUIRED');
        }
      }

      const approvalRecord = ledger.getApproval(params.approvalId);
      if (!approvalRecord) {
        throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_NOT_FOUND');
      }
      if (approvalRecord.actorId !== params.actorId) {
        throw new ApprovalAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 403, 'APPROVAL_ACTOR_MISMATCH');
      }
      if (approvalRecord.revokedAt !== null) {
        throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_REVOKED');
      }
      if (approvalRecord.consumedAt !== null || ledger.findConsumedClaimByApproval(params.approvalId)) {
        throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_ALREADY_CONSUMED');
      }
      if (Date.parse(approvalRecord.expiresAt) <= this.now()) {
        throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_EXPIRED');
      }

      if (approvalRecord.scope.projectId !== params.projectId ||
          approvalRecord.scope.documentId !== params.documentId ||
          approvalRecord.scope.sourceSha256 !== params.sourceSha256 ||
          approvalRecord.scope.documentFingerprint !== params.documentFingerprint ||
          approvalRecord.scope.planId !== params.planId ||
          approvalRecord.scope.planVersion !== params.planVersion ||
          approvalRecord.scope.sourceArtifactId !== params.sourceArtifactId) {
        throw new ApprovalAdmissionError('ERR_STALE_SOURCE_OR_PLAN_IDENTITY', 409, 'APPROVAL_SOURCE_OR_PLAN_SCOPE_MISMATCH');
      }
      if (approvalRecord.scope.operationDigest !== params.operationDigest ||
          approvalRecord.scope.resolvedTargetDigest !== params.resolvedTargetDigest ||
          approvalRecord.scope.capabilities.length !== params.capabilities.length ||
          approvalRecord.scope.capabilities.some((cap, idx) => cap !== params.capabilities[idx])) {
        throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, 'APPROVAL_TARGET_OR_OPERATION_SCOPE_MISMATCH');
      }
      if (params.nativePublish === true && (
        approvalRecord.scope.nativePublish !== true ||
        approvalRecord.scope.nativeCompositionId !== params.nativePublishScope?.compositionId ||
        approvalRecord.scope.nativeSourceDocxSha256 !== params.nativePublishScope?.sourceDocxSha256 ||
        approvalRecord.scope.nativeComposedIdmlSha256 !== params.nativePublishScope?.composedIdmlSha256 ||
        approvalRecord.scope.nativeRunId !== params.nativePublishScope?.runId ||
        approvalRecord.scope.nativePdfExportPreset !== params.nativePublishScope?.pdfExportPreset ||
        (approvalRecord.scope.nativeProducerBindingSha256 ?? null) !== (params.nativePublishScope?.producerBindingSha256 ?? null) ||
        !isValidNativeProducerAuthority({
          contract: params.nativePublishScope?.nativeAuthorityContract,
          producer: params.nativePublishScope?.producer,
          producerBindingSha256: params.nativePublishScope?.producerBindingSha256,
          allowLegacyV1: true,
        }) ||
        (params.nativePublishScope?.producer !== undefined &&
          (params.nativePublishScope.nativeAuthorityContract?.contractId !== NATIVE_AUTHORITY_CONTRACT_ID ||
            params.nativePublishScope.nativeAuthorityContract.contractVersion !== 2 ||
            params.nativePublishScope.nativeAuthorityContract.schemaFingerprint !== NATIVE_AUTHORITY_SCHEMA_FINGERPRINT))
      )) {
        throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, 'NATIVE_PUBLISH_SCOPE_MISMATCH');
      }

      const bindingDigest = sha256Utf8NfcJson(
        buildAdmissionBindingDigestPayload({
          schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
          approvalId: params.approvalId,
          actorId: params.actorId,
          projectId: params.projectId,
          documentId: params.documentId,
          sourceArtifactId: params.sourceArtifactId,
          sourceSha256: params.sourceSha256,
          documentFingerprint: params.documentFingerprint,
          planId: params.planId,
          planVersion: params.planVersion,
          capabilities: params.capabilities,
          operationDigest: params.operationDigest,
          resolvedTargetDigest: params.resolvedTargetDigest,
          idempotencyKey: params.idempotencyKey,
          requestDigest: params.requestDigest,
          expiresAt: approvalRecord.expiresAt,
        }),
      );

      if (params.expectedBindingDigest !== undefined && params.expectedBindingDigest !== bindingDigest) {
        throw new ApprovalAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 422, 'BINDING_DIGEST_MISMATCH');
      }

      const expectedScope: ApprovalScope = {
        projectId: params.projectId,
        documentId: params.documentId,
        sourceSha256: params.sourceSha256,
        documentFingerprint: params.documentFingerprint,
        operationDigest: params.operationDigest,
        planId: params.planId,
        planVersion: params.planVersion,
        capabilities: [...params.capabilities],
        sourceArtifactId: params.sourceArtifactId,
        resolvedTargetDigest: params.resolvedTargetDigest,
        ...(params.nativePublish === true && params.nativePublishScope ? {
          nativePublish: true,
          nativeCompositionId: params.nativePublishScope.compositionId,
          nativeSourceDocxSha256: params.nativePublishScope.sourceDocxSha256,
          nativeComposedIdmlSha256: params.nativePublishScope.composedIdmlSha256,
          ...(params.nativePublishScope.producerBindingSha256 ? { nativeProducerBindingSha256: params.nativePublishScope.producerBindingSha256 } : {}),
          nativeRunId: params.nativePublishScope.runId,
          nativePdfExportPreset: params.nativePublishScope.pdfExportPreset,
        } : {}),
      };

      const claimIdentity = {
        claimId: `claim_${randomUUID()}`,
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
        expiresAt: approvalRecord.expiresAt,
        ...(this.approvalStorePath ? { approvalStorePath: this.approvalStorePath } : {}),
      };

      return { kind: 'proceed', bindingDigest, expiresAt: approvalRecord.expiresAt, claimIdentity, expectedScope };
    };

    // Fast atomic single-transaction path when no mid-saga fault injection hook is supplied.
    if (!params.fault) {
      return ledger.transaction(() => {
        const decision = validateAndCheckExisting();
        if (decision.kind === 'early-return') return decision.result;
        const { bindingDigest, claimIdentity } = decision;
        const nowIso = new Date(this.now()).toISOString();

        ledger.appendClaimEventInTx({ ...claimIdentity, state: 'claim_pending' }, nowIso);

        if (!ledger.markApprovalConsumed(params.approvalId, nowIso)) {
          throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_ALREADY_CONSUMED');
        }

        ledger.appendClaimEventInTx({ ...claimIdentity, state: 'approval_consumed' }, nowIso);

        const job = NativeJobRecordSchema.parse({
          schemaVersion: 1,
          jobId: randomUUID(),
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
          state: 'queued',
          jobVersion: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        ledger.appendJobEventInTx('job-created', job);

        const admittedClaim = ledger.appendClaimEventInTx(
          { ...claimIdentity, state: 'job_admitted', jobId: job.jobId },
          nowIso,
        );

        return {
          outcome: 'admitted',
          job: structuredClone(job),
          claim: cloneClaim(admittedClaim),
          digests: {
            schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
            operationDigest: params.operationDigest,
            resolvedTargetDigest: params.resolvedTargetDigest,
            requestDigest: params.requestDigest,
            bindingDigest,
          },
        };
      });
    }

    // Fault-injection path preserving exact CW-01..CW-07 crash-window boundaries over SQLite.
    const decision = ledger.readTransaction(() => validateAndCheckExisting());
    if (decision.kind === 'early-return') return decision.result;
    const { bindingDigest, claimIdentity, expectedScope } = decision;

    await params.fault('before-claim-intent');
    ledger.transaction(() => {
      ledger.appendClaimEventInTx({ ...claimIdentity, state: 'claim_pending' }, new Date(this.now()).toISOString());
    });

    await params.fault('after-claim-intent-before-consume');
    try {
      await params.approvalStore.consume(params.approvalId, expectedScope, params.actorId);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'APPROVAL_CONSUME_FAILED';
      try {
        ledger.transaction(() => {
          ledger.appendClaimEventInTx(
            { ...claimIdentity, state: 'rejected_before_consume', reason: message },
            new Date(this.now()).toISOString(),
          );
        });
      } catch {
        // ignore secondary claim rejection write failure
      }
      if (message.includes('APPROVAL_ACTOR_MISMATCH')) {
        throw new ApprovalAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 403, message);
      }
      if (message.includes('APPROVAL_SCOPE_MISMATCH')) {
        throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, message);
      }
      throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, message);
    }

    await params.fault('after-consume-before-claim-consumed');
    ledger.transaction(() => {
      ledger.appendClaimEventInTx({ ...claimIdentity, state: 'approval_consumed' }, new Date(this.now()).toISOString());
    });

    await params.fault('after-claim-consumed-before-job-create');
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

    await params.fault('after-job-create-before-job-admitted');
    const admittedClaim = ledger.transaction(() =>
      ledger.appendClaimEventInTx(
        { ...claimIdentity, state: 'job_admitted', jobId: job.jobId },
        new Date(this.now()).toISOString(),
      ),
    );

    await params.fault('after-job-admitted-before-ack');
    return {
      outcome: 'admitted',
      job,
      claim: cloneClaim(admittedClaim),
      digests: {
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        operationDigest: params.operationDigest,
        resolvedTargetDigest: params.resolvedTargetDigest,
        requestDigest: params.requestDigest,
        bindingDigest,
      },
    };
  }

  private eventIdentity(claim: ApprovalClaimRecord) {
    return {
      claimId: claim.claimId,
      approvalId: claim.approvalId,
      actorId: claim.actorId,
      projectId: claim.projectId,
      idempotencyKey: claim.idempotencyKey,
      requestDigest: claim.requestDigest,
      ...(claim.mode !== undefined ? { mode: claim.mode } : {}),
      ...(claim.nativeAuthorityVersion !== undefined ? { nativeAuthorityVersion: claim.nativeAuthorityVersion } : {}),
      bindingDigest: claim.bindingDigest,
      operationDigest: claim.operationDigest,
      resolvedTargetDigest: claim.resolvedTargetDigest,
      sourceArtifactId: claim.sourceArtifactId,
      expiresAt: claim.expiresAt,
      ...(claim.approvalStorePath ? { approvalStorePath: claim.approvalStorePath } : {}),
    };
  }

  private async appendEventLocked(
    input: Omit<ApprovalClaimEvent, 'schemaVersion' | 'sequence' | 'eventId' | 'occurredAt' | 'previousDigest' | 'digest'>,
  ): Promise<ApprovalClaimRecord> {
    const sequence = this.sequence + 1;
    const base = {
      schemaVersion: 1 as const,
      sequence,
      eventId: randomUUID(),
      claimId: input.claimId,
      approvalId: input.approvalId,
      actorId: input.actorId,
      projectId: input.projectId,
      idempotencyKey: input.idempotencyKey,
      requestDigest: input.requestDigest,
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.nativeAuthorityVersion !== undefined ? { nativeAuthorityVersion: input.nativeAuthorityVersion } : {}),
      bindingDigest: input.bindingDigest,
      operationDigest: input.operationDigest,
      resolvedTargetDigest: input.resolvedTargetDigest,
      sourceArtifactId: input.sourceArtifactId,
      expiresAt: input.expiresAt,
      state: input.state,
      occurredAt: new Date(this.now()).toISOString(),
      previousDigest: this.lastDigest,
      ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.approvalStorePath !== undefined ? { approvalStorePath: input.approvalStorePath } : {}),
    };
    const digest = sha256Utf8NfcJson(base);
    const event = ApprovalClaimEventSchema.parse({ ...base, digest });
    const line = `${JSON.stringify(event)}\n`;

    const journalPath = path.join(this.root, 'approval-claims.journal');
    await fencedAppendJournalLine({
      journalPath,
      line,
      fenceToken: this.fenceToken,
      invalidFileMessage: 'Approval claim journal must be a private regular file',
      changedDuringOpenMessage: 'Approval claim journal changed during open',
      onBeforeWrite: () => this.fault?.('claim-journal-before-write'),
      onAfterWrite: () => this.fault?.('claim-journal-write'),
      onAfterSync: () => this.fault?.('claim-journal-sync'),
      onWriteOrSyncError: () => {
        this.poisoned = true;
      },
    });
    this.applyEvent(event);
    return cloneClaim(this.claims.get(event.claimId)!);
  }

  private replayLine(line: string): void {
    let parsedRaw: unknown;
    try {
      assertNoDuplicateRawJsonKeys(line);
      parsedRaw = JSON.parse(line);
    } catch {
      throw this.corrupt('complete claim journal record has invalid JSON or duplicate keys');
    }
    let event: ApprovalClaimEvent;
    try {
      event = ApprovalClaimEventSchema.parse(parsedRaw);
    } catch {
      throw this.corrupt('complete claim journal record violates schema');
    }
    if (event.sequence !== this.sequence + 1) {
      throw this.corrupt('claim journal sequence gap');
    }
    if (event.previousDigest !== this.lastDigest) {
      throw this.corrupt('claim journal hash-chain predecessor mismatch');
    }
    const { digest, ...body } = event;
    if (sha256Utf8NfcJson(body) !== digest) {
      throw this.corrupt('claim journal digest mismatch');
    }
    this.applyEvent(event);
  }

  private applyEvent(event: ApprovalClaimEvent): void {
    const prior = this.claims.get(event.claimId);
    const idem = idempotencyKey(event.projectId, event.idempotencyKey);
    if (!prior) {
      if (event.state !== 'claim_pending') {
        throw this.corrupt('new claim must start in claim_pending');
      }
      if (this.claimByIdempotency.has(idem)) {
        throw this.corrupt('duplicate idempotency key in claim journal');
      }
    } else {
      if (!isAllowedApprovalClaimTransition(prior.state, event.state)) {
        throw this.corrupt(`illegal claim transition: ${prior.state} -> ${event.state}`);
      }
      if (prior.approvalId !== event.approvalId ||
          prior.actorId !== event.actorId ||
          prior.projectId !== event.projectId ||
          prior.idempotencyKey !== event.idempotencyKey ||
          prior.requestDigest !== event.requestDigest ||
          prior.mode !== event.mode ||
          prior.nativeAuthorityVersion !== event.nativeAuthorityVersion ||
          prior.bindingDigest !== event.bindingDigest ||
          prior.operationDigest !== event.operationDigest ||
          prior.resolvedTargetDigest !== event.resolvedTargetDigest ||
          prior.sourceArtifactId !== event.sourceArtifactId ||
          prior.expiresAt !== event.expiresAt ||
          (prior.jobId !== undefined && event.jobId !== undefined && prior.jobId !== event.jobId)) {
        throw this.corrupt('immutable claim identity or bindingDigest changed across transition');
      }
    }

    if (event.state === 'approval_consumed' || event.state === 'job_admitted') {
      const existingOwner = this.consumedApprovalToClaim.get(event.approvalId);
      if (existingOwner && existingOwner !== event.claimId) {
        throw this.corrupt('approvalId consumed by multiple claims');
      }
      this.consumedApprovalToClaim.set(event.approvalId, event.claimId);
    }

    const updated: ApprovalClaimRecord = {
      claimId: event.claimId,
      approvalId: event.approvalId,
      actorId: event.actorId,
      projectId: event.projectId,
      idempotencyKey: event.idempotencyKey,
      requestDigest: event.requestDigest,
      ...(event.mode !== undefined ? { mode: event.mode } : {}),
      ...(event.nativeAuthorityVersion !== undefined ? { nativeAuthorityVersion: event.nativeAuthorityVersion } : {}),
      bindingDigest: event.bindingDigest,
      operationDigest: event.operationDigest,
      resolvedTargetDigest: event.resolvedTargetDigest,
      sourceArtifactId: event.sourceArtifactId,
      expiresAt: event.expiresAt,
      state: event.state,
      sequence: event.sequence,
      lastDigest: event.digest,
      updatedAt: event.occurredAt,
      ...(event.jobId !== undefined ? { jobId: event.jobId } : prior?.jobId !== undefined ? { jobId: prior.jobId } : {}),
      ...(event.reason !== undefined ? { reason: event.reason } : prior?.reason !== undefined ? { reason: prior.reason } : {}),
      ...(event.approvalStorePath !== undefined
        ? { approvalStorePath: event.approvalStorePath }
        : prior?.approvalStorePath !== undefined
          ? { approvalStorePath: prior.approvalStorePath }
          : {}),
    };
    this.claims.set(event.claimId, updated);
    this.claimByIdempotency.set(idem, event.claimId);
    const history = this.claimHistories.get(event.claimId) ?? [];
    history.push(event);
    this.claimHistories.set(event.claimId, history);
    this.sequence = event.sequence;
    this.lastDigest = event.digest;
  }

  private async syncFromDiskLocked(): Promise<void> {
    const journalPath = path.join(this.root, 'approval-claims.journal');
    let bytes: Buffer;
    try {
      bytes = await readPrivateFile(journalPath);
    } catch (error) {
      if (isMissing(error) && this.sequence === 0) return;
      this.poisoned = true;
      throw this.corrupt('approval claim journal disappeared or became unreadable');
    }
    if (bytes.length === 0) {
      if (this.sequence === 0) return;
      this.poisoned = true;
      throw this.corrupt('approval claim journal lost its committed history');
    }
    if (bytes.at(-1) !== 0x0a) {
      this.poisoned = true;
      throw this.corrupt('approval claim journal has an uncommitted tail during live write');
    }
    const lines = bytes.toString('utf8').split('\n').filter(Boolean);
    if (lines.length < this.sequence) {
      this.poisoned = true;
      throw this.corrupt('approval claim journal shrank behind in-memory sequence');
    }
    // Verify committed prefix at our known sequence still matches before replaying newer events.
    if (this.sequence > 0) {
      const boundaryLine = lines[this.sequence - 1];
      let boundaryEvent: ApprovalClaimEvent;
      try {
        boundaryEvent = ApprovalClaimEventSchema.parse(JSON.parse(boundaryLine!));
      } catch {
        this.poisoned = true;
        throw this.corrupt('approval claim journal boundary event is corrupt');
      }
      if (boundaryEvent.sequence !== this.sequence || boundaryEvent.digest !== this.lastDigest) {
        this.poisoned = true;
        throw this.corrupt('approval claim journal history diverged from loaded projection');
      }
    }
    for (let i = this.sequence; i < lines.length; i += 1) {
      this.replayLine(lines[i]!);
    }
  }

  private async withWriterLock<T>(action: () => Promise<T>): Promise<T> {
    assertWriterFenceToken(this.fenceToken);
    const lockPath = path.join(this.root, 'claims.writer-lock');
    const lockHandle = await this.acquireWriterLock(lockPath);
    try {
      return await action();
    } finally {
      await lockHandle.close().catch(() => undefined);
      await rm(lockPath, { force: true }).catch(() => undefined);
    }
  }

  private async acquireWriterLock(lockPath: string) {
    const deadline = Date.now() + this.lockTimeoutMs;
    while (true) {
      try {
        const handle = await open(
          lockPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
          0o600,
        );
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
          await handle.close().catch(() => undefined);
          throw new Error('CLAIM_WRITER_LOCK_UNSAFE');
        }
        await handle.writeFile(`${process.pid}\n`);
        await handle.sync();
        return handle;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          if (error instanceof Error && error.message.startsWith('CLAIM_WRITER_LOCK_')) throw error;
          throw new Error('CLAIM_WRITER_LOCK_UNAVAILABLE');
        }
        const lockInfo = await lstat(lockPath).catch(() => null);
        if (!lockInfo) continue;
        if (!lockInfo.isFile() || lockInfo.isSymbolicLink() || lockInfo.nlink !== 1 || (lockInfo.mode & 0o077) !== 0) {
          throw new Error('CLAIM_WRITER_LOCK_UNSAFE');
        }
        const rawPid = await readFile(lockPath, 'utf8').catch(() => '');
        const ownerPid = Number(rawPid.trim());
        if (rawPid.trim().length > 0 && (!Number.isSafeInteger(ownerPid) || ownerPid <= 0)) {
          throw new Error('CLAIM_WRITER_LOCK_INVALID');
        }
        if (ownerPid > 0 && ownerPid !== process.pid) {
          let alive = true;
          try {
            process.kill(ownerPid, 0);
          } catch (probeError) {
            if ((probeError as NodeJS.ErrnoException).code === 'ESRCH') {
              alive = false;
            } else {
              throw new Error('CLAIM_WRITER_LOCK_UNVERIFIABLE');
            }
          }
          if (!alive) {
            await rm(lockPath, { force: true }).catch(() => undefined);
            continue;
          }
        }
        if (Date.now() >= deadline) {
          throw new Error('CLAIM_WRITER_LOCK_HELD');
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
  }

  private async preserveTornTail(tail: Buffer): Promise<void> {
    const recoveryPath = path.join(this.root, `claims.recovery-tail.${randomUUID()}`);
    const tempPath = `${recoveryPath}.tmp`;
    await fencedAtomicReplaceFile({
      targetPath: recoveryPath,
      tempPath,
      content: tail,
      directoryPath: this.root,
      fenceToken: this.fenceToken,
      ignoreUnsupportedDirSync: true,
      onAfterWrite: () => this.fault?.('recovery-tail-write'),
      onAfterSync: () => this.fault?.('recovery-tail-sync'),
    });
  }

  private async syncRootDirectory(): Promise<void> {
    const dir = await open(this.root, constants.O_RDONLY);
    try {
      try {
        await dir.sync();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS'].includes(String(code))) throw error;
      }
    } finally {
      await dir.close();
    }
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
    if (this.isPoisoned()) {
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

function requireNonEmptyField(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      400,
      `MISSING_OR_INVALID_${field.toUpperCase()}`,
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
  const now = input.now ?? Date.now;

  // NC05: Server-owned LocalPairing session authority; caller-supplied actorId is forbidden.
  if (input.callerSuppliedActorId !== undefined) {
    throw new ApprovalAdmissionError(
      'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
      403,
      'CALLER_ACTOR_OVERRIDE_FORBIDDEN',
    );
  }
  if (!input.sessionIdentity || typeof input.sessionIdentity.actorId !== 'string' ||
      !input.sessionIdentity.actorId.trim() || Date.parse(input.sessionIdentity.expiresAt) <= now()) {
    throw new ApprovalAdmissionError(
      'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
      401,
      'LOCAL_PAIRING_REQUIRED',
    );
  }

  // NC01: Contract identity & version verification.
  if (input.contractId !== APPROVAL_CONSUMPTION_CONTRACT_ID ||
      input.contractVersion !== APPROVAL_CONSUMPTION_CONTRACT_VERSION) {
    throw new ApprovalAdmissionError(
      'ERR_CONTRACT_IDENTITY_UNSUPPORTED',
      422,
      'CONTRACT_IDENTITY_UNSUPPORTED',
    );
  }

  // NC02: Schema fingerprint parity check (recomputed from descriptor).
  const expectedSchemaFingerprint = sha256Utf8NfcJson(APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR);
  if (input.schemaFingerprint !== expectedSchemaFingerprint ||
      expectedSchemaFingerprint !== APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FINGERPRINT_MISMATCH',
      422,
      'SCHEMA_FINGERPRINT_MISMATCH',
    );
  }

  // NC10: Never accept synthetic or unauthenticated host claims at admission.
  if (input.hostObservation !== undefined || input.allowSyntheticHostClaimPromotion === true) {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'SYNTHETIC_HOST_CLAIM_FORBIDDEN',
    );
  }

  // NC03: Required scalar fields.
  requireNonEmptyField(input.projectId, 'projectId');
  requireNonEmptyField(input.fileId, 'fileId');
  requireNonEmptyField(input.planId, 'planId');
  requireNonEmptyField(input.approvalId, 'approvalId');
  requireNonEmptyField(input.idempotencyKey, 'idempotencyKey');
  if (input.idempotencyKey.length > 256) {
    throw new ApprovalAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', 400, 'IDEMPOTENCY_KEY_TOO_LONG');
  }
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new ApprovalAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', 400, 'ISSUE_PLAN_VERSION_REQUIRED');
  }
  const mode = input.mode ?? 'mutate';
  if (mode !== 'mutate' && mode !== 'inspect' && mode !== 'compose-idml') {
    throw new ApprovalAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', 400, 'INVALID_JOB_MODE');
  }

  // NC04 / AC-NATIVE-01: Raw duplicate-key scan & strict UTF-8 NFC canonicalization BEFORE Zod strips fields.
  try {
    if (input.rawBodyJson !== undefined) {
      assertNoDuplicateRawJsonKeys(input.rawBodyJson);
    }
    canonicalizeUtf8NfcJson(input.operation, { isProxy: nodeTypes.isProxy });
    canonicalizeUtf8NfcJson(
      {
        projectId: input.projectId,
        fileId: input.fileId,
        planId: input.planId,
        approvalId: input.approvalId,
        idempotencyKey: input.idempotencyKey,
      },
      { isProxy: nodeTypes.isProxy },
    );
  } catch (error) {
    if (error instanceof CanonicalizationError) {
      throw new ApprovalAdmissionError(
        'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
        422,
        error.code,
        error.message,
      );
    }
    throw error;
  }

  // NC03: Closed-schema validation for EditOperation.
  const opParsed = StrictEditOperationSchema.safeParse(input.operation);
  if (!opParsed.success) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      422,
      'EDIT_OPERATION_SCHEMA_VIOLATION',
      opParsed.error.message,
    );
  }
  const effectiveOperation: EditOperation = { ...opParsed.data, requiresApproval: true };
  if (effectiveOperation.operation === 'inspect_story_frames') {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      400,
      'READ_ONLY_OPERATION_DOES_NOT_NEED_APPROVAL',
    );
  }
  const capability = MUTATING_CAPABILITIES[effectiveOperation.operation];
  if (!capability) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      422,
      'OPERATION_CAPABILITY_UNSUPPORTED',
    );
  }

  // NC04: Verify operationDigest if caller supplied one.
  const operationDigest = sha256Utf8NfcJson(effectiveOperation);
  if (input.expectedOperationDigest !== undefined && input.expectedOperationDigest !== operationDigest) {
    throw new ApprovalAdmissionError(
      'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
      422,
      'OPERATION_DIGEST_MISMATCH',
    );
  }

  // NC06 / NC07: Fresh current-state resolution (never trusts stale cached approval snapshots alone).
  const current = await input.resolveCurrentState();
  if (current.file.projectId !== input.projectId ||
      current.file.fileId !== input.fileId ||
      current.file.kind !== 'idml' ||
      current.file.sha256 !== current.report.sha256 ||
      current.sourceArtifact.kind !== 'source' ||
      current.sourceArtifact.projectId !== input.projectId ||
      current.sourceArtifact.sha256 !== current.file.sha256 ||
      current.plan.projectId !== input.projectId ||
      current.plan.planId !== input.planId) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'SOURCE_OR_PLAN_IDENTITY_MISMATCH',
    );
  }
  if (current.plan.version !== input.expectedVersion) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'STALE_ISSUE_PLAN_VERSION',
    );
  }
  if ((input.expectedSourceSha256 !== undefined && input.expectedSourceSha256 !== current.file.sha256) ||
      (input.expectedSourceArtifactId !== undefined && input.expectedSourceArtifactId !== current.sourceArtifact.artifactId) ||
      (input.expectedDocumentFingerprint !== undefined && input.expectedDocumentFingerprint !== current.report.documentFingerprint)) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'STALE_SOURCE_OR_FINGERPRINT_IDENTITY',
    );
  }

  // NC07: Confirmed article-to-story binding & live validateStoryTarget check.
  if (effectiveOperation.operation === 'replace_story_content' ||
      effectiveOperation.operation === 'assign_article_to_layout') {
    const article = current.plan.articles.find((candidate) => candidate.articleId === effectiveOperation.sourceArticleId);
    if (!article || article.bindingStatus !== 'confirmed') {
      throw new ApprovalAdmissionError(
        'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
        422,
        'ISSUE_PLAN_BINDING_UNCONFIRMED',
      );
    }
    if (article.targetIssueFileId !== input.fileId || article.targetStoryId !== effectiveOperation.target.storyId) {
      throw new ApprovalAdmissionError(
        'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
        422,
        'ISSUE_PLAN_BINDING_MISMATCH',
      );
    }
  }

  try {
    validateStoryTarget({ ...effectiveOperation, requiresApproval: false }, current.semanticContext);
  } catch (error) {
    throw new ApprovalAdmissionError(
      'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
      422,
      'TARGET_VALIDATION_FAILED',
      error instanceof Error ? error.message : 'TARGET_VALIDATION_FAILED',
    );
  }

  // AC-NATIVE-04: Fresh admission-time resolvedTargetDigest.
  const targetSafetyFacts = computeTargetSafetyFacts(current.report, current.plan, effectiveOperation);
  const resolvedTargetDigest = sha256Utf8NfcJson(
    buildResolvedTargetProjection({
      projectId: current.file.projectId,
      documentId: current.file.fileId,
      documentFingerprint: current.report.documentFingerprint,
      sourceArtifactId: current.sourceArtifact.artifactId,
      sourceSha256: current.file.sha256,
      planId: current.plan.planId,
      planVersion: current.plan.version,
      operationDigest,
      operation: effectiveOperation.operation,
      target: effectiveOperation.target,
      ...(effectiveOperation.sourceArticleId !== undefined
        ? { sourceArticleId: effectiveOperation.sourceArticleId }
        : {}),
      ...(effectiveOperation.bindingState !== undefined
        ? { bindingState: effectiveOperation.bindingState }
        : {}),
      targetSafetyFacts,
    }),
  );

  if (input.expectedResolvedTargetDigest !== undefined &&
      input.expectedResolvedTargetDigest !== resolvedTargetDigest) {
    throw new ApprovalAdmissionError(
      'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
      422,
      'RESOLVED_TARGET_DIGEST_MISMATCH',
    );
  }

  const admissionRequestPayload = buildAdmissionRequestDigestPayload({
      projectId: current.file.projectId,
      mode,
      documentId: current.file.fileId,
      sourceArtifactId: current.sourceArtifact.artifactId,
      sourceSha256: current.file.sha256,
      issuePlanId: current.plan.planId,
      issuePlanVersion: current.plan.version,
      operationDigest,
      resolvedTargetDigest,
      approvalId: input.approvalId,
    });
  const requestDigest = sha256Utf8NfcJson(input.nativePublishScope
    ? { admission: admissionRequestPayload, nativePublishScope: input.nativePublishScope }
    : admissionRequestPayload);

  return input.claimJournal.executeFencedAdmission({
    approvalStore: input.approvalStore,
    jobStore: input.jobStore,
    projectId: current.file.projectId,
    idempotencyKey: input.idempotencyKey,
    approvalId: input.approvalId,
    actorId: input.sessionIdentity.actorId,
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
