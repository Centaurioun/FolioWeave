import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  buildAdmissionRequestDigestPayload,
  canonicalizeUtf8NfcJson,
} from '../../../../packages/contracts/src/index.ts';
import {
  COORDINATED_HOST_LOCK_PATH,
  HostLockConflictError,
  withDurableHostLock,
  type DurableHostLockHandle,
} from '../../../../packages/native-bridge/src/durable-host-lock.ts';
import { NativeHostLock } from '../../../../packages/native-bridge/src/host-lock.ts';
import type {
  AdmissionClaimBinding,
  AdmissionClaimVerificationContext,
} from '../../../../packages/native-bridge/src/native-publishing-engine.ts';
import { ApprovalClaimJournal } from '../../approval-claim-journal.ts';
import { LocalApprovalStore, type ApprovalScope } from '../../approval-store.ts';
import {
  executionAdmissionRequestDigest,
  openExecutionAuthority,
} from '../../execution-authority-store.ts';
import {
  ExecutionCoordinator,
  type ExecutionAuthorityPort,
  type ExecutionOutcome,
  type TrustedExecutionInput,
  type TrustedExecutionWorker,
} from '../../execution-coordinator.ts';
import { createExecutionDispatchFence } from '../../execution-dispatch-fence.ts';
import {
  createDurableAdmissionClaimVerifier,
  createDurableJobLifecycleHooks,
} from '../../native-admission-verifier.ts';
import { NativeJobStore } from '../../native-job-store.ts';
import type { ProjectRepository } from '../../repository.ts';
import {
  getLeaseWriterFenceToken,
  tryAcquireProjectWriterLease,
} from '../../writer-authority.ts';
import { IssueError } from '../issue.ts';
import type { NativeStageLedger, NativeStageRecord } from './native-run-stages.ts';
import type { NativeRunStep, RunSelectionData } from './run-storage.ts';

export interface NativeStageWorkerScope {
  readonly productionRunId: string;
  readonly projectId: string;
  readonly runRef: string;
  readonly stage: NativeRunStep;
  readonly expectedDigest: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly compositionId: string;
  readonly derivativeSha256: string;
  readonly jobId: string;
}

export type NativeStageWorkerExecutionResult =
  | { readonly record: NativeStageRecord }
  | { readonly refusal: unknown };

export interface ResolvedCoordinatedNativeStageRequest {
  readonly runDir: string;
  readonly stage: NativeRunStep;
  readonly hostIdentity: string;
  readonly admissionBinding: AdmissionClaimBinding;
  readonly admissionContext: AdmissionClaimVerificationContext;
  readonly assertFresh: () => void;
  readonly executeStage: (ids: {
    executionRunId: string;
    jobId: string;
    hostIdentity: string;
    lock: DurableHostLockHandle;
  }) => Promise<NativeStageWorkerExecutionResult>;
  readonly binding: {
    readonly runId: string;
    readonly actorId: string;
    readonly admissionId: string;
    readonly reservationId: string;
    readonly scopeDigest: string;
    readonly authorityJobId: string;
    readonly jobId: string;
  };
}

export interface CoordinatedNativeStageWorkerOptions {
  readonly trustedDataRoot: string;
  readonly verifyAdmissionClaim: ReturnType<typeof createDurableAdmissionClaimVerifier>;
  readonly jobLifecycleHooks: ReturnType<typeof createDurableJobLifecycleHooks>;
  readonly resolveRequest: (
    input: TrustedExecutionInput<NativeStageWorkerScope>,
  ) => Promise<ResolvedCoordinatedNativeStageRequest>;
  readonly hostLockPath?: string;
  readonly onStageCompleted?: (record: NativeStageRecord) => void;
  readonly onStageRefused?: (error: unknown) => void;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isStageFailureStatus(status: NativeStageRecord['status']): boolean {
  return status === 'failed' || status === 'rolled-back';
}

function assertCoordinatedStageBindingMatches(
  resolved: ResolvedCoordinatedNativeStageRequest,
  input: TrustedExecutionInput<NativeStageWorkerScope>,
): void {
  const { binding, admissionBinding, admissionContext } = resolved;
  const pairs: ReadonlyArray<readonly [string, string]> = [
    [binding.runId, input.runId],
    [binding.actorId, input.actorId],
    [binding.admissionId, input.admissionId],
    [binding.reservationId, input.reservationId],
    [binding.scopeDigest, input.scopeDigest],
    [binding.jobId, admissionBinding.jobId],
    [binding.jobId, admissionContext.jobId],
  ];
  for (const [actual, expected] of pairs) {
    if (actual !== expected) {
      throw new Error('COORDINATED_NATIVE_STAGE_BINDING_MISMATCH');
    }
  }
}

async function reportStageJobOutcome(
  jobLifecycleHooks: ReturnType<typeof createDurableJobLifecycleHooks>,
  jobId: string,
  hostLockId: string,
  runDir: string,
  stageRecord: NativeStageRecord,
): Promise<void> {
  if (isStageFailureStatus(stageRecord.status)) {
    await jobLifecycleHooks.onFailed({
      jobId,
      stage: 'dispatch-preflight',
      error: stageRecord.reason ?? stageRecord.errorCode ?? 'NATIVE_STAGE_FAILED',
    });
    return;
  }
  await jobLifecycleHooks.onSucceeded({ jobId, hostLockId, runDir });
}

async function runStageInsideDurableHostLock(params: {
  readonly input: TrustedExecutionInput<NativeStageWorkerScope>;
  readonly resolved: ResolvedCoordinatedNativeStageRequest;
  readonly jobLifecycleHooks: ReturnType<typeof createDurableJobLifecycleHooks>;
  readonly canonicalWorkspaceRoot: string;
  readonly hostLockPath: string;
  readonly reservedLockId: string;
}): Promise<{ record: NativeStageRecord } | { refusal: unknown }> {
  const { input, resolved, jobLifecycleHooks, canonicalWorkspaceRoot, hostLockPath, reservedLockId } = params;
  const { binding, runDir, stage, hostIdentity, assertFresh, executeStage } = resolved;
  let stageRecord: NativeStageRecord | undefined;
  let refusalError: { error: unknown } | undefined;

  await withDurableHostLock(
    binding.authorityJobId,
    async (lock) => {
      const hostLockId = lock.payload.lockId;
      assertFresh();
      await jobLifecycleHooks.onBeforeDispatch({ jobId: binding.jobId, hostLockId, runDir });
      input.commitDispatchIntent({ jobId: binding.authorityJobId, hostLockId, runDir });
      try {
        const outcome = await executeStage({
          executionRunId: input.runId,
          jobId: binding.jobId,
          hostIdentity,
          lock,
        });
        if ('refusal' in outcome) {
          refusalError = { error: outcome.refusal };
          const message = outcome.refusal instanceof Error ? outcome.refusal.message : String(outcome.refusal);
          await jobLifecycleHooks.onFailed({
            jobId: binding.jobId,
            stage: 'dispatch-preflight',
            error: message,
          });
          return;
        }
        stageRecord = outcome.record;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await jobLifecycleHooks.onUnknownOutcome({ jobId: binding.jobId, stage, error: message });
        throw error;
      }
      await reportStageJobOutcome(jobLifecycleHooks, binding.jobId, hostLockId, runDir, stageRecord);
    },
    { workspaceRoot: canonicalWorkspaceRoot, lockFilePath: hostLockPath, hostIdentity, heartbeatIntervalMs: 0 },
    reservedLockId,
  );

  if (refusalError) {
    return { refusal: refusalError.error };
  }
  if (!stageRecord) {
    throw new Error('COORDINATED_NATIVE_STAGE_DISPATCH_INCOMPLETE');
  }
  return { record: stageRecord };
}

/**
 * Mirrors `createCoordinatedNativeWorker` for native workflow stages.
 * Enforces durable admission claim verification, host lock pre-binding,
 * machine-wide `withDurableHostLock` on `COORDINATED_HOST_LOCK_PATH`,
 * `NativeJobStore` lifecycle transitions, and synchronous `commitDispatchIntent`
 * before any AppleEvent stage handler runs.
 */
export function createCoordinatedNativeStageWorker(
  options: CoordinatedNativeStageWorkerOptions,
): TrustedExecutionWorker<NativeStageWorkerScope> {
  const hostLockPath = options.hostLockPath ?? COORDINATED_HOST_LOCK_PATH;

  return async (input): Promise<ExecutionOutcome> => {
    const resolved = await options.resolveRequest(input);
    assertCoordinatedStageBindingMatches(resolved, input);
    await options.verifyAdmissionClaim(resolved.admissionBinding, resolved.admissionContext);

    const reservedLockId = randomUUID();
    input.prepareHostLock({
      jobId: resolved.binding.authorityJobId,
      hostLockId: reservedLockId,
      runDir: resolved.runDir,
    });

    const canonicalWorkspaceRoot = await realpath(options.trustedDataRoot);
    const stageOutcome = await runStageInsideDurableHostLock({
      input,
      resolved,
      jobLifecycleHooks: options.jobLifecycleHooks,
      canonicalWorkspaceRoot,
      hostLockPath,
      reservedLockId,
    });
    if ('refusal' in stageOutcome) {
      options.onStageRefused?.(stageOutcome.refusal);
      return 'failed';
    }

    options.onStageCompleted?.(stageOutcome.record);
    return isStageFailureStatus(stageOutcome.record.status) ? 'failed' : 'succeeded';
  };
}

export interface CoordinatedNativeStageRunInput {
  readonly root: string;
  readonly repo: ProjectRepository;
  readonly selection: RunSelectionData;
  readonly actorId?: string;
  readonly stage: NativeRunStep;
  readonly expectedDigest: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly compositionId: string;
  readonly derivativeSha256: string;
  readonly idmlSourceFileId: string;
  readonly idmlSourceSha256: string;
  readonly derivativeArtifactId?: string;
  readonly runDir: string;
  readonly hostIdentity: string;
  readonly hostLockPath?: string;
  readonly fenceToken?: ReturnType<typeof getLeaseWriterFenceToken>;
  readonly executeStage: (ids: {
    executionRunId: string;
    jobId: string;
    hostIdentity: string;
    lock: DurableHostLockHandle;
  }) => Promise<NativeStageWorkerExecutionResult>;
  readonly writeTerminalLedger: (record: NativeStageRecord) => Promise<NativeStageLedger>;
}

interface NativeStageStores {
  readonly approvalStore: LocalApprovalStore;
  readonly claimJournal: ApprovalClaimJournal;
  readonly jobStore: NativeJobStore;
}

async function openNativeStageStores(
  canonicalRoot: string,
  fenceToken: ReturnType<typeof getLeaseWriterFenceToken>,
): Promise<NativeStageStores> {
  const approvalStore = new LocalApprovalStore(path.join(canonicalRoot, 'approvals-v1'), { fenceToken });
  const claimJournal = new ApprovalClaimJournal(path.join(canonicalRoot, 'approval-claims-v1'), { fenceToken });
  const jobStore = new NativeJobStore(path.join(canonicalRoot, 'native-jobs-v1'), { fenceToken });
  await Promise.all([approvalStore.load(), claimJournal.load(), jobStore.load()]);
  return { approvalStore, claimJournal, jobStore };
}

function buildStageAdmissionDigests(params: CoordinatedNativeStageRunInput) {
  const report = params.repo.getIdmlReport(params.idmlSourceFileId);
  const documentFingerprint = report?.documentFingerprint ?? params.idmlSourceSha256;
  const sourceArtifactId = params.derivativeArtifactId ?? params.idmlSourceFileId;
  const operationId = `native-stage-${params.stage}-${params.expectedDigest.slice(0, 16)}`;
  const operationDigest = sha256Hex(
    canonicalizeUtf8NfcJson({
      kind: 'advance_native_stage',
      projectId: params.selection.projectId,
      runRef: params.selection.runRef,
      stage: params.stage,
      expectedDigest: params.expectedDigest,
      compositionId: params.compositionId,
      derivativeSha256: params.derivativeSha256,
    }),
  );
  const resolvedTargetDigest = sha256Hex(
    canonicalizeUtf8NfcJson({
      planId: params.planId,
      planVersion: params.planVersion,
      idmlSourceFileId: params.idmlSourceFileId,
      idmlSourceSha256: params.idmlSourceSha256,
      stage: params.stage,
    }),
  );
  return { documentFingerprint, sourceArtifactId, operationId, operationDigest, resolvedTargetDigest };
}

function buildStageAdmissionRequestDigest(
  params: CoordinatedNativeStageRunInput,
  digests: ReturnType<typeof buildStageAdmissionDigests>,
  approvalId: string,
): string {
  return sha256Hex(
    canonicalizeUtf8NfcJson(
      buildAdmissionRequestDigestPayload({
        projectId: params.selection.projectId,
        mode: 'mutate',
        documentId: params.idmlSourceFileId,
        sourceArtifactId: digests.sourceArtifactId,
        sourceSha256: params.idmlSourceSha256,
        issuePlanId: params.planId,
        issuePlanVersion: params.planVersion,
        operationDigest: digests.operationDigest,
        resolvedTargetDigest: digests.resolvedTargetDigest,
        approvalId,
      }),
    ),
  );
}

async function admitNativeStageJob(
  params: CoordinatedNativeStageRunInput,
  stores: NativeStageStores,
  actorId: string,
  idempotencyKey: string,
  expiresAtMs: number,
) {
  const digests = buildStageAdmissionDigests(params);
  const approvalScope: ApprovalScope = {
    projectId: params.selection.projectId,
    documentId: params.idmlSourceFileId,
    sourceSha256: params.idmlSourceSha256,
    documentFingerprint: digests.documentFingerprint,
    operationDigest: digests.operationDigest,
    planId: params.planId,
    planVersion: params.planVersion,
    capabilities: ['replace_story_content'],
    sourceArtifactId: digests.sourceArtifactId,
    resolvedTargetDigest: digests.resolvedTargetDigest,
  };
  const approvalRecord = await stores.approvalStore.create(
    approvalScope,
    actorId,
    new Date(expiresAtMs).toISOString(),
  );
  const requestDigest = buildStageAdmissionRequestDigest(params, digests, approvalRecord.approvalId);
  const admitted = await stores.claimJournal.executeFencedAdmission({
    approvalStore: stores.approvalStore,
    jobStore: stores.jobStore,
    projectId: params.selection.projectId,
    idempotencyKey,
    approvalId: approvalRecord.approvalId,
    actorId,
    mode: 'mutate',
    documentId: params.idmlSourceFileId,
    sourceArtifactId: digests.sourceArtifactId,
    sourceSha256: params.idmlSourceSha256,
    documentFingerprint: digests.documentFingerprint,
    planId: params.planId,
    planVersion: params.planVersion,
    capabilities: ['replace_story_content'],
    operationDigest: digests.operationDigest,
    resolvedTargetDigest: digests.resolvedTargetDigest,
    requestDigest,
  });
  if (!admitted.job || admitted.claim.state !== 'job_admitted') {
    throw new IssueError('NATIVE_JOB_ADMISSION_FAILED');
  }
  return { jobId: admitted.job.jobId, approvalId: approvalRecord.approvalId, claim: admitted.claim, digests };
}

function createStageAuthorityAdmission(
  authority: ReturnType<typeof openExecutionAuthority>,
  params: CoordinatedNativeStageRunInput,
  actorId: string,
  jobId: string,
  idempotencyKey: string,
  expiresAtMs: number,
) {
  const workerScope: NativeStageWorkerScope = {
    productionRunId: `native-stage-${params.selection.runRef.slice(0, 16)}-${params.stage}-${randomUUID()}`,
    projectId: params.selection.projectId,
    runRef: params.selection.runRef,
    stage: params.stage,
    expectedDigest: params.expectedDigest,
    planId: params.planId,
    planVersion: params.planVersion,
    compositionId: params.compositionId,
    derivativeSha256: params.derivativeSha256,
    jobId,
  };
  const createdRun = authority.createRun({ actorId, scope: workerScope });
  const issuedApproval = authority.issueApproval({
    runId: createdRun.runId,
    actorId,
    expiresAt: expiresAtMs,
  });
  const requestDigest = executionAdmissionRequestDigest(
    createdRun.runId,
    createdRun.scopeDigest,
    issuedApproval.approvalId,
    idempotencyKey,
  );
  const authorityAdmission = authority.admit({
    runId: createdRun.runId,
    actorId,
    approvalId: issuedApproval.approvalId,
    idempotencyKey,
    requestDigest,
  });
  return { createdRun, authorityAdmission };
}

function buildStageAdmissionVerification(input: {
  readonly params: CoordinatedNativeStageRunInput;
  readonly admitted: Awaited<ReturnType<typeof admitNativeStageJob>>;
  readonly actorId: string;
  readonly canonicalRunDir: string;
}): {
  readonly admissionBinding: AdmissionClaimBinding;
  readonly admissionContext: AdmissionClaimVerificationContext;
} {
  const { params, admitted, actorId, canonicalRunDir } = input;
  const { claim, digests, jobId, approvalId } = admitted;
  const admissionBinding: AdmissionClaimBinding = {
    claimId: claim.claimId,
    jobId,
    approvalId,
    actorId,
    state: 'job_admitted',
    requestDigest: claim.requestDigest,
    bindingDigest: claim.bindingDigest,
    operationDigest: claim.operationDigest,
    resolvedTargetDigest: claim.resolvedTargetDigest,
    sourceArtifactId: claim.sourceArtifactId,
    sourceSha256: params.idmlSourceSha256,
    operationId: digests.operationId,
    documentFingerprint: digests.documentFingerprint,
    targetStoryId: params.stage,
    expectedVersion: params.planVersion,
    planVersion: params.planVersion,
    outputScope: canonicalRunDir,
  };
  const admissionContext: AdmissionClaimVerificationContext = {
    jobId,
    actorId,
    operationId: digests.operationId,
    sourceDocxSha256: params.derivativeSha256,
    templateInddSha256: params.idmlSourceSha256,
    documentFingerprint: digests.documentFingerprint,
    targetStoryId: params.stage,
    expectedVersion: params.planVersion,
    planVersion: params.planVersion,
    outputScope: canonicalRunDir,
  };
  return { admissionBinding, admissionContext };
}

function createStageAuthorityPort(
  authority: ReturnType<typeof openExecutionAuthority>,
): ExecutionAuthorityPort<NativeStageWorkerScope> {
  return {
    getRun: (runId, runActorId) => {
      const run = authority.getRun(runId, runActorId);
      return { ...run, scope: run.scope as NativeStageWorkerScope };
    },
    reserve: (input) => authority.reserve(input),
    prepareHostLock: (input) => authority.prepareHostLock(input),
    beginDispatch: (input) => authority.beginDispatch(input),
    finish: (input) => authority.finish(input),
  };
}

function createStageRunWorker(input: {
  readonly params: CoordinatedNativeStageRunInput;
  readonly stores: NativeStageStores;
  readonly canonicalRoot: string;
  readonly canonicalRunDir: string;
  readonly authorityJobId: string;
  readonly jobId: string;
  readonly admissionBinding: AdmissionClaimBinding;
  readonly admissionContext: AdmissionClaimVerificationContext;
  readonly onStageCompleted: (record: NativeStageRecord) => void;
  readonly onStageRefused: (error: unknown) => void;
}): TrustedExecutionWorker<NativeStageWorkerScope> {
  const { params, stores, canonicalRoot, canonicalRunDir, authorityJobId, jobId } = input;
  const assertFresh = createExecutionDispatchFence(() => ({
    planVersion: params.repo.getIssuePlan(params.planId)?.version ?? null,
    compositionId: params.compositionId,
    derivativeSha256: params.derivativeSha256,
    stage: params.stage,
  }));

  return createCoordinatedNativeStageWorker({
    trustedDataRoot: canonicalRoot,
    verifyAdmissionClaim: createDurableAdmissionClaimVerifier({
      claimJournal: stores.claimJournal,
      approvalStore: stores.approvalStore,
      jobStore: stores.jobStore,
      authorizedOutputRoot: path.join(canonicalRoot, '.local', 'artifacts', 'publishing'),
    }),
    jobLifecycleHooks: createDurableJobLifecycleHooks(stores.jobStore),
    hostLockPath: params.hostLockPath,
    onStageCompleted: input.onStageCompleted,
    onStageRefused: input.onStageRefused,
    resolveRequest: async (execution) => {
      assertFresh();
      return {
        runDir: canonicalRunDir,
        stage: params.stage,
        hostIdentity: params.hostIdentity,
        admissionBinding: input.admissionBinding,
        admissionContext: input.admissionContext,
        assertFresh,
        executeStage: params.executeStage,
        binding: {
          runId: execution.runId,
          actorId: execution.actorId,
          admissionId: execution.admissionId,
          reservationId: execution.reservationId,
          scopeDigest: execution.scopeDigest,
          authorityJobId,
          jobId,
        },
      };
    },
  });
}

async function executeCoordinatedStageRun(
  params: CoordinatedNativeStageRunInput,
  authority: ReturnType<typeof openExecutionAuthority>,
  stores: NativeStageStores,
  canonicalRoot: string,
  actorId: string,
) {
  const idempotencyKey = `native-stage-${params.selection.runRef.slice(0, 16)}-${params.stage}-${randomUUID()}`;
  const expiresAtMs = Date.now() + 15 * 60 * 1000;
  const admitted = await admitNativeStageJob(params, stores, actorId, idempotencyKey, expiresAtMs);
  const { createdRun, authorityAdmission } = createStageAuthorityAdmission(
    authority,
    params,
    actorId,
    admitted.jobId,
    idempotencyKey,
    expiresAtMs,
  );
  const canonicalRunDir = await realpath(params.runDir);
  const { admissionBinding, admissionContext } = buildStageAdmissionVerification({
    params,
    admitted,
    actorId,
    canonicalRunDir,
  });

  let completedRecord: NativeStageRecord | undefined;
  let refusedError: { error: unknown } | undefined;
  const worker = createStageRunWorker({
    params,
    stores,
    canonicalRoot,
    canonicalRunDir,
    authorityJobId: authorityAdmission.jobId,
    jobId: admitted.jobId,
    admissionBinding,
    admissionContext,
    onStageCompleted: (rec) => {
      completedRecord = rec;
    },
    onStageRefused: (error) => {
      refusedError = { error };
    },
  });

  const hostLockPath = params.hostLockPath ?? COORDINATED_HOST_LOCK_PATH;
  const existingLock = await new NativeHostLock({ lockFilePath: hostLockPath, heartbeatIntervalMs: 0 }).inspect();
  if (existingLock.locked && existingLock.payload) {
    throw new HostLockConflictError(
      `Host lock is already held by job ${existingLock.payload.jobId}`,
      existingLock.payload,
    );
  }

  await new ExecutionCoordinator(createStageAuthorityPort(authority), worker).execute({
    runId: createdRun.runId,
    actorId,
    admissionId: authorityAdmission.admissionId,
  });

  if (refusedError) {
    throw refusedError.error;
  }
  if (!completedRecord) {
    throw new IssueError('NATIVE_STAGE_EXECUTION_FAILED');
  }
  const recordWithIds: NativeStageRecord = {
    ...completedRecord,
    executionRunId: createdRun.runId,
    jobId: admitted.jobId,
    hostIdentity: params.hostIdentity,
  };
  const savedLedger = await params.writeTerminalLedger(recordWithIds);
  return {
    ledger: savedLedger,
    record: recordWithIds,
    executionRunId: createdRun.runId,
    jobId: admitted.jobId,
  };
}

/**
 * Daemon-only orchestration entry point that creates durable authority,
 * approval, claim, and job records, verifies admission via
 * `createDurableAdmissionClaimVerifier`, and runs the stage strictly inside
 * `ExecutionCoordinator` + `withDurableHostLock`.
 */
export async function runNativeStageInDaemonCoordinator(
  params: CoordinatedNativeStageRunInput,
): Promise<{
  readonly ledger: NativeStageLedger;
  readonly record: NativeStageRecord;
  readonly executionRunId: string;
  readonly jobId: string;
}> {
  const leaseAttempt = params.fenceToken
    ? null
    : await tryAcquireProjectWriterLease(params.root, { createRoot: false });
  if (leaseAttempt && !leaseAttempt.acquired) throw new IssueError('WORKSPACE_WRITER_BUSY');

  try {
    const canonicalRoot = await realpath(params.root);
    const fenceToken = params.fenceToken ?? getLeaseWriterFenceToken(leaseAttempt!.lease);
    const actorId = params.actorId ?? 'local-operator';
    const authority = openExecutionAuthority({
      dataRoot: path.join(canonicalRoot, 'execution-authority-v1'),
      initialize: true,
      fenceToken,
    });
    try {
      const stores = await openNativeStageStores(canonicalRoot, fenceToken);
      return await executeCoordinatedStageRun(params, authority, stores, canonicalRoot, actorId);
    } finally {
      authority.close();
    }
  } finally {
    if (leaseAttempt?.acquired) {
      await leaseAttempt.lease.release();
    }
  }
}
