import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  buildAdmissionRequestDigestPayload,
  canonicalizeUtf8NfcJson,
} from '../../../../packages/contracts/src/index.ts';
import {
  COORDINATED_HOST_LOCK_PATH,
  withDurableHostLock,
} from '../../../../packages/native-bridge/src/durable-host-lock.ts';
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

export interface ResolvedCoordinatedNativeStageRequest {
  readonly runDir: string;
  readonly stage: NativeRunStep;
  readonly admissionBinding: AdmissionClaimBinding;
  readonly admissionContext: AdmissionClaimVerificationContext;
  readonly assertFresh: () => void;
  readonly executeStage: (ids: { executionRunId: string; jobId: string }) => Promise<NativeStageRecord>;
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
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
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
  const {
    trustedDataRoot,
    verifyAdmissionClaim,
    jobLifecycleHooks,
    resolveRequest,
    hostLockPath = COORDINATED_HOST_LOCK_PATH,
    onStageCompleted,
  } = options;

  return async (input): Promise<ExecutionOutcome> => {
    const resolved = await resolveRequest(input);
    const { binding, admissionBinding, admissionContext, runDir, stage, assertFresh, executeStage } = resolved;

    if (
      binding.runId !== input.runId ||
      binding.actorId !== input.actorId ||
      binding.admissionId !== input.admissionId ||
      binding.reservationId !== input.reservationId ||
      binding.scopeDigest !== input.scopeDigest ||
      binding.jobId !== admissionBinding.jobId ||
      binding.jobId !== admissionContext.jobId
    ) {
      throw new Error('COORDINATED_NATIVE_STAGE_BINDING_MISMATCH');
    }

    await verifyAdmissionClaim(admissionBinding, admissionContext);

    const reservedLockId = randomUUID();
    input.prepareHostLock({ jobId: binding.authorityJobId, hostLockId: reservedLockId, runDir });

    const canonicalWorkspaceRoot = await realpath(trustedDataRoot);
    let dispatched = false;
    let stageRecord: NativeStageRecord | undefined;

    await withDurableHostLock(
      binding.authorityJobId,
      async (lock) => {
        const hostLockId = lock.payload.lockId;
        assertFresh();
        await jobLifecycleHooks.onBeforeDispatch({
          jobId: binding.jobId,
          hostLockId,
          runDir,
        });
        input.commitDispatchIntent({
          jobId: binding.authorityJobId,
          hostLockId,
          runDir,
        });
        dispatched = true;
        await lock.transitionState('dispatched', { stage, executionRunId: input.runId });
        try {
          stageRecord = await executeStage({
            executionRunId: input.runId,
            jobId: binding.jobId,
          });
          await lock.transitionState('response-received', {
            stage,
            status: stageRecord.status,
            executionRunId: input.runId,
          });
        } catch (error) {
          await jobLifecycleHooks.onUnknownOutcome({
            jobId: binding.jobId,
            stage,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        if (stageRecord.status === 'failed' || stageRecord.status === 'rolled-back') {
          await jobLifecycleHooks.onFailed({
            jobId: binding.jobId,
            stage: 'dispatch-preflight',
            error: stageRecord.reason ?? stageRecord.errorCode ?? 'NATIVE_STAGE_FAILED',
          });
        } else {
          await jobLifecycleHooks.onSucceeded({
            jobId: binding.jobId,
            hostLockId,
            runDir,
          });
        }
      },
      {
        workspaceRoot: canonicalWorkspaceRoot,
        lockFilePath: hostLockPath,
      },
      reservedLockId,
    );

    if (!dispatched || !stageRecord) {
      throw new Error('COORDINATED_NATIVE_STAGE_DISPATCH_INCOMPLETE');
    }
    onStageCompleted?.(stageRecord);
    return stageRecord.status === 'failed' || stageRecord.status === 'rolled-back'
      ? 'failed'
      : 'succeeded';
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
  readonly hostLockPath?: string;
  readonly executeStage: (ids: { executionRunId: string; jobId: string }) => Promise<NativeStageRecord>;
  readonly writeTerminalLedger: (record: NativeStageRecord) => Promise<NativeStageLedger>;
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
  const leaseAttempt = await tryAcquireProjectWriterLease(params.root, { createRoot: false });
  if (!leaseAttempt.acquired) throw new IssueError('WORKSPACE_WRITER_BUSY');

  try {
    const canonicalRoot = await realpath(params.root);
    const fenceToken = getLeaseWriterFenceToken(leaseAttempt.lease);
    const actorId = params.actorId ?? 'local-operator';

    const authorityRoot = path.join(canonicalRoot, 'execution-authority-v1');
    const authority = openExecutionAuthority({
      dataRoot: authorityRoot,
      initialize: true,
      fenceToken,
    });

    try {
      const approvalStore = new LocalApprovalStore(path.join(canonicalRoot, 'approvals-v1'), { fenceToken });
      const claimJournal = new ApprovalClaimJournal(path.join(canonicalRoot, 'approval-claims-v1'), { fenceToken });
      const jobStore = new NativeJobStore(path.join(canonicalRoot, 'native-jobs-v1'), { fenceToken });
      await Promise.all([approvalStore.load(), claimJournal.load(), jobStore.load()]);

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
      const idempotencyKey = `native-stage-${params.selection.runRef.slice(0, 16)}-${params.stage}-${randomUUID()}`;
      const expiresAtMs = Date.now() + 15 * 60 * 1000;
      const approvalScope: ApprovalScope = {
        projectId: params.selection.projectId,
        documentId: params.idmlSourceFileId,
        sourceSha256: params.idmlSourceSha256,
        documentFingerprint,
        operationDigest,
        planId: params.planId,
        planVersion: params.planVersion,
        capabilities: ['replace_story_content'],
        sourceArtifactId,
        resolvedTargetDigest,
      };
      const approvalRecord = await approvalStore.create(
        approvalScope,
        actorId,
        new Date(expiresAtMs).toISOString(),
      );
      const admissionRequestDigest = sha256Hex(
        canonicalizeUtf8NfcJson(
          buildAdmissionRequestDigestPayload({
            projectId: params.selection.projectId,
            mode: 'mutate',
            documentId: params.idmlSourceFileId,
            sourceArtifactId,
            sourceSha256: params.idmlSourceSha256,
            issuePlanId: params.planId,
            issuePlanVersion: params.planVersion,
            operationDigest,
            resolvedTargetDigest,
            approvalId: approvalRecord.approvalId,
          }),
        ),
      );
      const admitted = await claimJournal.executeFencedAdmission({
        approvalStore,
        jobStore,
        projectId: params.selection.projectId,
        idempotencyKey,
        approvalId: approvalRecord.approvalId,
        actorId,
        mode: 'mutate',
        documentId: params.idmlSourceFileId,
        sourceArtifactId,
        sourceSha256: params.idmlSourceSha256,
        documentFingerprint,
        planId: params.planId,
        planVersion: params.planVersion,
        capabilities: ['replace_story_content'],
        operationDigest,
        resolvedTargetDigest,
        requestDigest: admissionRequestDigest,
      });

      if (!admitted.job) {
        throw new IssueError('NATIVE_JOB_ADMISSION_FAILED');
      }
      const jobId = admitted.job.jobId;
      const productionRunId = `native-stage-${params.selection.runRef.slice(0, 16)}-${params.stage}-${randomUUID()}`;
      const workerScope: NativeStageWorkerScope = {
        productionRunId,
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
      const authorityRequestDigest = executionAdmissionRequestDigest(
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
        requestDigest: authorityRequestDigest,
      });

      const authorizedOutputRoot = path.join(canonicalRoot, '.local', 'artifacts', 'publishing');
      const verifyAdmissionClaim = createDurableAdmissionClaimVerifier({
        claimJournal,
        approvalStore,
        jobStore,
        authorizedOutputRoot,
      });
      const jobLifecycleHooks = createDurableJobLifecycleHooks(jobStore);
      const canonicalRunDir = await realpath(params.runDir);

      if (admitted.claim.state !== 'job_admitted') {
        throw new IssueError('NATIVE_JOB_ADMISSION_FAILED');
      }

      const admissionBinding: AdmissionClaimBinding = {
        claimId: admitted.claim.claimId,
        jobId,
        approvalId: approvalRecord.approvalId,
        actorId,
        state: admitted.claim.state,
        requestDigest: admitted.claim.requestDigest,
        bindingDigest: admitted.claim.bindingDigest,
        operationDigest: admitted.claim.operationDigest,
        resolvedTargetDigest: admitted.claim.resolvedTargetDigest,
        sourceArtifactId: admitted.claim.sourceArtifactId,
        sourceSha256: params.idmlSourceSha256,
        operationId,
        documentFingerprint,
        targetStoryId: params.stage,
        expectedVersion: params.planVersion,
        planVersion: params.planVersion,
        outputScope: canonicalRunDir,
      };
      const admissionContext: AdmissionClaimVerificationContext = {
        jobId,
        actorId,
        operationId,
        sourceDocxSha256: params.derivativeSha256,
        templateInddSha256: params.idmlSourceSha256,
        documentFingerprint,
        targetStoryId: params.stage,
        expectedVersion: params.planVersion,
        planVersion: params.planVersion,
        outputScope: canonicalRunDir,
      };

      let completedRecord: NativeStageRecord | undefined;
      const assertFresh = createExecutionDispatchFence(() => ({
        planVersion: params.repo.getIssuePlan(params.planId)?.version ?? null,
        compositionId: params.compositionId,
        derivativeSha256: params.derivativeSha256,
        stage: params.stage,
      }));

      const worker = createCoordinatedNativeStageWorker({
        trustedDataRoot: canonicalRoot,
        verifyAdmissionClaim,
        jobLifecycleHooks,
        hostLockPath: params.hostLockPath,
        onStageCompleted: (rec) => {
          completedRecord = rec;
        },
        resolveRequest: async (execution) => {
          assertFresh();
          return {
            runDir: canonicalRunDir,
            stage: params.stage,
            admissionBinding,
            admissionContext,
            assertFresh,
            executeStage: params.executeStage,
            binding: {
              runId: execution.runId,
              actorId: execution.actorId,
              admissionId: execution.admissionId,
              reservationId: execution.reservationId,
              scopeDigest: execution.scopeDigest,
              authorityJobId: authorityAdmission.jobId,
              jobId,
            },
          };
        },
      });

      const authorityPort: ExecutionAuthorityPort<NativeStageWorkerScope> = {
        getRun: (runId, runActorId) => {
          const run = authority.getRun(runId, runActorId);
          return { ...run, scope: run.scope as NativeStageWorkerScope };
        },
        reserve: (input) => authority.reserve(input),
        prepareHostLock: (input) => authority.prepareHostLock(input),
        beginDispatch: (input) => authority.beginDispatch(input),
        finish: (input) => authority.finish(input),
      };

      await new ExecutionCoordinator(authorityPort, worker).execute({
        runId: createdRun.runId,
        actorId,
        admissionId: authorityAdmission.admissionId,
      });

      if (!completedRecord) {
        throw new IssueError('NATIVE_STAGE_EXECUTION_FAILED');
      }
      const recordWithIds: NativeStageRecord = {
        ...completedRecord,
        executionRunId: createdRun.runId,
        jobId,
      };
      const savedLedger = await params.writeTerminalLedger(recordWithIds);
      return {
        ledger: savedLedger,
        record: recordWithIds,
        executionRunId: createdRun.runId,
        jobId,
      };
    } finally {
      authority.close();
    }
  } finally {
    await leaseAttempt.lease.release();
  }
}
