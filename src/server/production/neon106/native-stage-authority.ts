import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  canonicalizeUtf8NfcJson,
} from '../../../../packages/contracts/src/index.ts';
import {
  createOsascriptAppleEventRunner,
  type AppleEventScriptRunner,
} from '../../../../packages/native-bridge/src/appleevent-runner.ts';
import {
  COORDINATED_HOST_LOCK_PATH,
  HostLockConflictError,
  withDurableHostLock,
  type DurableHostLockHandle,
} from '../../../../packages/native-bridge/src/durable-host-lock.ts';
import { NativeHostLock } from '../../../../packages/native-bridge/src/host-lock.ts';
import { evaluateLiveNativeBridgeStatus } from '../../../../packages/native-bridge/src/live-bridge-status.ts';
import type {
  AdmissionClaimBinding,
  AdmissionClaimVerificationContext,
} from '../../../../packages/native-bridge/src/native-publishing-engine.ts';
import { ApprovalClaimJournal } from '../../approval-claim-journal.ts';
import { LocalApprovalStore } from '../../approval-store.ts';
import { LocalArtifactStore } from '../../artifact-store.ts';
import { openExecutionAuthority } from '../../execution-authority-store.ts';
import {
  ExecutionCoordinator,
  type ExecutionAuthorityPort,
  type ExecutionOutcome,
  type TrustedExecutionInput,
} from '../../execution-coordinator.ts';
import { materializeExecutionInput } from '../../execution-input-materializer.ts';
import { isExplicitAutoLocalMode } from '../../mcp/standalone-auto-writer.ts';
import {
  createDurableAdmissionClaimVerifier,
  createDurableJobLifecycleHooks,
} from '../../native-admission-verifier.ts';
import { loadNativeApprovalKey } from '../../native-approval-key.ts';
import { NativeJobStore } from '../../native-job-store.ts';
import type { ProjectRepository } from '../../repository.ts';
import { IssueError } from '../issue.ts';
import type { NativeStageLedger, NativeStageRecord } from './native-run-stages.ts';
import type { NativeRunStep, RunSelectionData } from './run-storage.ts';

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type CompositionRecord = {
  readonly compositionId: string;
  readonly derivativeSha256: string;
  readonly derivativeArtifactId?: string;
  readonly idmlSourceFileId: string;
};
type ExecutionAuthorityHandle = ReturnType<typeof openExecutionAuthority>;

const AUTHORITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,199}$/;
const HEX_SHA256_PATTERN = /^[a-f0-9]{64}$/;

export interface NativeStageAuthorityScope {
  readonly kind: 'native-stage-v1';
  readonly productionRunId: string;
  readonly projectId: string;
  readonly runRef: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly compositionId: string;
  readonly derivativeSha256: string;
  readonly stage: NativeRunStep;
  readonly claimId: string;
  readonly nativeJobId: string;
  readonly approvalId: string;
}

export interface NativeStageAuthorityGrantInput {
  readonly executionRunId?: string;
  readonly admissionId?: string;
  readonly actorId?: string;
  readonly claimId?: string;
  readonly approvalSignature?: string;
}

export interface NativeStageRunnerResolutionOptions {
  readonly allowLaunch?: boolean;
  readonly runner?: AppleEventScriptRunner;
  readonly syntheticHostLockPath?: string;
  readonly continuing?: boolean;
  readonly expectedHostIdentity?: string;
  readonly env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface CoordinatedStageDispatchResult {
  readonly ledger: NativeStageLedger;
  readonly record: NativeStageRecord;
  readonly executionRunId: string;
  readonly jobId: string;
  readonly hostIdentity: string;
}

interface VerifiedAuthorityIdentifiers {
  readonly executionRunId: string;
  readonly admissionId: string;
  readonly actorId: string;
  readonly claimId?: string;
  readonly approvalSignature?: string;
}

interface ExpectedStageScopeBinding {
  readonly projectId: string;
  readonly runRef: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly compositionId: string;
  readonly derivativeSha256: string;
  readonly stage: NativeRunStep;
  readonly claimId?: string;
}

interface DurableStageStores {
  readonly claimJournal: ApprovalClaimJournal;
  readonly approvalStore: LocalApprovalStore;
  readonly jobStore: NativeJobStore;
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function isValidAuthorityId(value: unknown): value is string {
  return typeof value === 'string' && AUTHORITY_ID_PATTERN.test(value);
}

export function computeNativeStageAuthorityScopeDigest(scope: NativeStageAuthorityScope): string {
  return sha256Hex(canonicalizeUtf8NfcJson(scope));
}

export function computeNativeStageOperationDigest(params: {
  readonly projectId: string;
  readonly runRef: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly compositionId: string;
  readonly derivativeSha256: string;
  readonly stage: NativeRunStep;
}): string {
  return sha256Hex(
    canonicalizeUtf8NfcJson({
      kind: 'native-stage-operation-v1',
      projectId: params.projectId,
      runRef: params.runRef,
      planId: params.planId,
      planVersion: params.planVersion,
      compositionId: params.compositionId,
      derivativeSha256: params.derivativeSha256,
      stage: params.stage,
    }),
  );
}

export function signNativeStageApprovalHmac(
  payload: {
    readonly executionRunId: string;
    readonly admissionId: string;
    readonly actorId: string;
    readonly scopeDigest: string;
    readonly claimId: string;
    readonly nativeJobId: string;
    readonly approvalId: string;
  },
  hmacKey: string,
): string {
  const canonical = canonicalizeUtf8NfcJson({
    kind: 'native-stage-approval-hmac-v1',
    ...payload,
  });
  return createHmac('sha256', hmacKey).update(canonical, 'utf8').digest('hex');
}

export function verifyNativeStageApprovalHmac(
  payload: Parameters<typeof signNativeStageApprovalHmac>[0],
  signature: string,
  hmacKey: string,
): boolean {
  if (!HEX_SHA256_PATTERN.test(signature)) return false;
  const expected = signNativeStageApprovalHmac(payload, hmacKey);
  const actualBuf = Buffer.from(signature, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function requireAuthorityIdentifiers(
  grant: NativeStageAuthorityGrantInput,
): VerifiedAuthorityIdentifiers {
  if (!isValidAuthorityId(grant.executionRunId)) {
    throw new IssueError('NATIVE_EXECUTION_AUTHORITY_REQUIRED');
  }
  if (!isValidAuthorityId(grant.admissionId)) {
    throw new IssueError('NATIVE_EXECUTION_AUTHORITY_REQUIRED');
  }
  if (!isValidAuthorityId(grant.actorId)) {
    throw new IssueError('NATIVE_EXECUTION_AUTHORITY_REQUIRED');
  }
  if (grant.claimId !== undefined && !isValidAuthorityId(grant.claimId)) {
    throw new IssueError('NATIVE_EXECUTION_AUTHORITY_REQUIRED');
  }
  return {
    executionRunId: grant.executionRunId,
    admissionId: grant.admissionId,
    actorId: grant.actorId,
    claimId: grant.claimId,
    approvalSignature: grant.approvalSignature,
  };
}

function isScopeIdentityMatching(
  scope: Partial<NativeStageAuthorityScope>,
  expected: ExpectedStageScopeBinding,
): boolean {
  if (scope.kind !== 'native-stage-v1') return false;
  if (scope.projectId !== expected.projectId) return false;
  if (scope.runRef !== expected.runRef) return false;
  if (scope.planId !== expected.planId) return false;
  if (scope.planVersion !== expected.planVersion) return false;
  if (scope.compositionId !== expected.compositionId) return false;
  if (scope.derivativeSha256 !== expected.derivativeSha256) return false;
  return scope.stage === expected.stage;
}

function assertStageScopeMatches(
  rawScope: unknown,
  scopeDigest: string,
  expected: ExpectedStageScopeBinding,
): NativeStageAuthorityScope {
  if (!rawScope || typeof rawScope !== 'object') {
    throw new IssueError('NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH');
  }
  const scope = rawScope as Partial<NativeStageAuthorityScope>;
  if (!isScopeIdentityMatching(scope, expected)) {
    throw new IssueError('NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH');
  }
  if (!isValidAuthorityId(scope.productionRunId) || !isValidAuthorityId(scope.claimId)) {
    throw new IssueError('NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH');
  }
  if (!isValidAuthorityId(scope.nativeJobId) || !isValidAuthorityId(scope.approvalId)) {
    throw new IssueError('NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH');
  }
  if (expected.claimId && scope.claimId !== expected.claimId) {
    throw new IssueError('NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH');
  }
  const typed = scope as NativeStageAuthorityScope;
  if (computeNativeStageAuthorityScopeDigest(typed) !== scopeDigest) {
    throw new IssueError('NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH');
  }
  return typed;
}

async function openDurableStageStores(canonicalRoot: string): Promise<DurableStageStores> {
  const approvalStorePath = path.join(canonicalRoot, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath);
  const jobStore = new NativeJobStore(path.join(canonicalRoot, 'native-jobs-v1'));
  const claimJournal = new ApprovalClaimJournal(path.join(canonicalRoot, 'approval-claims-v1'), {
    approvalStorePath,
  });
  await approvalStore.load();
  await jobStore.load();
  await claimJournal.load();
  return { claimJournal, approvalStore, jobStore };
}

async function verifyDurableStageClaim(params: {
  readonly canonicalRoot: string;
  readonly stores: DurableStageStores;
  readonly scope: NativeStageAuthorityScope;
  readonly actorId: string;
  readonly runDir: string;
}): Promise<void> {
  const { canonicalRoot, stores, scope, actorId, runDir } = params;
  const claim = await stores.claimJournal.getClaim(scope.claimId);
  if (!claim) {
    throw new IssueError('NATIVE_ADMISSION_CLAIM_NOT_FOUND');
  }
  const expectedOperationDigest = computeNativeStageOperationDigest(scope);
  if (claim.operationDigest !== expectedOperationDigest) {
    throw new IssueError('NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH');
  }
  const approval = await stores.approvalStore.get(scope.approvalId);
  if (!approval) {
    throw new IssueError('NATIVE_APPROVAL_RECORD_NOT_FOUND');
  }
  const binding: AdmissionClaimBinding = {
    claimId: scope.claimId,
    jobId: scope.nativeJobId,
    approvalId: scope.approvalId,
    actorId,
    operationId: `stage:${scope.stage}:${scope.runRef.slice(0, 12)}`,
    requestDigest: claim.requestDigest,
    bindingDigest: claim.bindingDigest,
    operationDigest: expectedOperationDigest,
    resolvedTargetDigest: claim.resolvedTargetDigest,
    sourceArtifactId: claim.sourceArtifactId,
    sourceSha256: approval.scope.sourceSha256,
    documentFingerprint: approval.scope.documentFingerprint,
    targetStoryId: 'stage-scope',
    expectedVersion: scope.planVersion,
    planVersion: scope.planVersion,
    outputScope: runDir,
    state: 'job_admitted',
  };
  const context: AdmissionClaimVerificationContext = {
    jobId: scope.nativeJobId,
    actorId,
    operationId: binding.operationId,
    sourceDocxSha256: approval.scope.sourceSha256,
    templateInddSha256: null,
    documentFingerprint: approval.scope.documentFingerprint,
    targetStoryId: binding.targetStoryId,
    expectedVersion: scope.planVersion,
    planVersion: scope.planVersion,
    outputScope: runDir,
  };
  const verifyClaim = createDurableAdmissionClaimVerifier({
    claimJournal: stores.claimJournal,
    approvalStore: stores.approvalStore,
    jobStore: stores.jobStore,
    authorizedOutputRoot: path.join(canonicalRoot, '.local', 'artifacts', 'publishing'),
  });
  await verifyClaim(binding, context);
}

function verifyStageHmac(params: {
  readonly executionRunId: string;
  readonly admissionId: string;
  readonly actorId: string;
  readonly scopeDigest: string;
  readonly scope: NativeStageAuthorityScope;
  readonly approvalHmacKey: string;
  readonly callerSignature?: string;
}): void {
  const payload = {
    executionRunId: params.executionRunId,
    admissionId: params.admissionId,
    actorId: params.actorId,
    scopeDigest: params.scopeDigest,
    claimId: params.scope.claimId,
    nativeJobId: params.scope.nativeJobId,
    approvalId: params.scope.approvalId,
  };
  if (params.callerSignature !== undefined) {
    const valid = verifyNativeStageApprovalHmac(payload, params.callerSignature, params.approvalHmacKey);
    if (!valid) throw new IssueError('NATIVE_APPROVAL_SIGNATURE_INVALID');
    return;
  }
  const serverSignature = signNativeStageApprovalHmac(payload, params.approvalHmacKey);
  const verified = verifyNativeStageApprovalHmac(payload, serverSignature, params.approvalHmacKey);
  if (!verified) throw new IssueError('NATIVE_APPROVAL_SIGNATURE_INVALID');
}

async function resolveVerifiedStageRunner(
  options: NativeStageRunnerResolutionOptions,
): Promise<{ runner: AppleEventScriptRunner; hostIdentity: string }> {
  if (options.runner) {
    const hostIdentity = 'synthetic-runner';
    if (options.continuing && options.expectedHostIdentity && options.expectedHostIdentity !== hostIdentity) {
      throw new IssueError('NATIVE_HOST_IDENTITY_CHANGED');
    }
    return { runner: options.runner, hostIdentity };
  }
  const env = options.env ?? process.env;
  const automaticLocal = isExplicitAutoLocalMode(env);
  if (!automaticLocal) {
    throw new IssueError('NATIVE_HOST_UNAVAILABLE');
  }
  const status = await evaluateLiveNativeBridgeStatus(
    options,
    {
      automaticLocal,
      localPairingEnabled: true,
      sessionAuthenticated: true,
      executionAuthorityProvisioned: true,
      approvalKeyConfigured: true,
    },
    { probe: true, allowLaunch: Boolean(options.allowLaunch) },
  );
  if (!status.nativeMutationEnabled || !status.probe.selectedAppName) {
    throw new IssueError('NATIVE_HOST_UNAVAILABLE');
  }
  if (status.probe.busy && (!options.continuing || status.probe.openDocumentCount !== 1)) {
    throw new IssueError('NATIVE_HOST_BUSY');
  }
  const hostIdentity = status.probe.selectedAppName;
  if (options.continuing && options.expectedHostIdentity && options.expectedHostIdentity !== hostIdentity) {
    throw new IssueError('NATIVE_HOST_IDENTITY_CHANGED');
  }
  return { runner: createOsascriptAppleEventRunner({ appName: hostIdentity }), hostIdentity };
}

type StageRunOutcome =
  | { readonly ledger: NativeStageLedger; readonly record: NativeStageRecord }
  | { readonly refusal: unknown };

async function dispatchStageUnderHostLock(params: {
  readonly lock: DurableHostLockHandle;
  readonly execution: TrustedExecutionInput<NativeStageAuthorityScope>;
  readonly authorityJobId: string;
  readonly nativeJobId: string;
  readonly hostIdentity: string;
  readonly runDir: string;
  readonly nextStage: NativeRunStep;
  readonly runner: AppleEventScriptRunner;
  readonly jobLifecycleHooks: ReturnType<typeof createDurableJobLifecycleHooks>;
  readonly runStage: (args: {
    readonly runner: AppleEventScriptRunner;
    readonly executionRunId: string;
    readonly jobId: string;
    readonly hostIdentity: string;
    readonly lock: DurableHostLockHandle;
  }) => Promise<StageRunOutcome>;
}): Promise<StageRunOutcome> {
  const { lock, execution, authorityJobId, nativeJobId, hostIdentity, runDir, nextStage, runner, jobLifecycleHooks } = params;
  await jobLifecycleHooks.onBeforeDispatch({
    jobId: nativeJobId,
    hostLockId: lock.payload.lockId,
    runDir,
  });
  execution.commitDispatchIntent({
    jobId: authorityJobId,
    hostLockId: lock.payload.lockId,
    runDir,
  });
  try {
    const outcome = await params.runStage({
      runner,
      executionRunId: execution.runId,
      jobId: nativeJobId,
      hostIdentity,
      lock,
    });
    if ('refusal' in outcome) {
      await jobLifecycleHooks.onUnknownOutcome({
        jobId: nativeJobId,
        stage: nextStage,
        error: outcome.refusal instanceof Error ? outcome.refusal.message : String(outcome.refusal),
      });
      return outcome;
    }
    await jobLifecycleHooks.onSucceeded({
      jobId: nativeJobId,
      hostLockId: lock.payload.lockId,
      runDir,
    });
    return outcome;
  } catch (error) {
    await jobLifecycleHooks.onUnknownOutcome({
      jobId: nativeJobId,
      stage: nextStage,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

function createAuthorityPort(
  authority: ExecutionAuthorityHandle,
): ExecutionAuthorityPort<NativeStageAuthorityScope> {
  return {
    getRun: (runId, actorId) => {
      const run = authority.getRun(runId, actorId);
      return { ...run, scope: run.scope as NativeStageAuthorityScope };
    },
    reserve: (input) => authority.reserve(input),
    prepareHostLock: (input) => authority.prepareHostLock(input),
    beginDispatch: (input) => authority.beginDispatch(input),
    finish: (input) => authority.finish(input),
  };
}

export async function executeCoordinatedNativeStage(params: {
  readonly root: string;
  readonly selection: RunSelectionData;
  readonly plan: IssuePlan;
  readonly composition: CompositionRecord;
  readonly nextStage: NativeRunStep;
  readonly runDir: string;
  readonly grant: NativeStageAuthorityGrantInput;
  readonly runnerOptions: NativeStageRunnerResolutionOptions;
  readonly runStage: (args: {
    readonly runner: AppleEventScriptRunner;
    readonly executionRunId: string;
    readonly jobId: string;
    readonly hostIdentity: string;
    readonly lock: DurableHostLockHandle;
  }) => Promise<StageRunOutcome>;
}): Promise<CoordinatedStageDispatchResult> {
  const identifiers = requireAuthorityIdentifiers(params.grant);
  const canonicalRoot = await realpath(params.root);
  const approvalHmacKey = await loadNativeApprovalKey({ dataRoot: canonicalRoot });
  if (!approvalHmacKey) {
    throw new IssueError('EXECUTION_AUTHORITY_NATIVE_KEY_UNAVAILABLE');
  }
  const authority = openExecutionAuthority({
    dataRoot: path.join(canonicalRoot, 'execution-authority-v1'),
    initialize: false,
  });
  try {
    const stores = await openDurableStageStores(canonicalRoot);
    const jobLifecycleHooks = createDurableJobLifecycleHooks(stores.jobStore);
    const expectedBinding: ExpectedStageScopeBinding = {
      projectId: params.selection.projectId,
      runRef: params.selection.runRef,
      planId: params.plan.planId,
      planVersion: params.plan.version,
      compositionId: params.composition.compositionId,
      derivativeSha256: params.composition.derivativeSha256,
      stage: params.nextStage,
      claimId: identifiers.claimId,
    };

    // Read-only preflight before reserving host_slot so invalid grants or
    // unavailable local InDesign hosts fail closed without wedging recovery.
    const preflightRun = authority.getRun(identifiers.executionRunId, identifiers.actorId);
    const preflightScope = assertStageScopeMatches(
      preflightRun.scope,
      preflightRun.scopeDigest,
      expectedBinding,
    );
    await verifyDurableStageClaim({
      canonicalRoot,
      stores,
      scope: preflightScope,
      actorId: identifiers.actorId,
      runDir: params.runDir,
    });
    verifyStageHmac({
      executionRunId: identifiers.executionRunId,
      admissionId: identifiers.admissionId,
      actorId: identifiers.actorId,
      scopeDigest: preflightRun.scopeDigest,
      scope: preflightScope,
      approvalHmacKey,
      callerSignature: identifiers.approvalSignature,
    });
    const { runner, hostIdentity } = await resolveVerifiedStageRunner(params.runnerOptions);
    const lockFilePath = params.runnerOptions.syntheticHostLockPath ?? COORDINATED_HOST_LOCK_PATH;
    const preflightLock = await new NativeHostLock({
      workspaceRoot: canonicalRoot,
      lockFilePath,
      hostIdentity,
      heartbeatIntervalMs: 0,
    }).inspect();
    if (
      preflightLock.locked &&
      preflightLock.payload &&
      (!preflightLock.isStale || preflightLock.barrierActive)
    ) {
      throw new HostLockConflictError(
        `NATIVE_HOST_BUSY: Native host lock is held by job ${preflightLock.payload.jobId}`,
        preflightLock.payload,
        preflightLock.barrierActive ? 'dispatched-recovery-barrier' : 'active-owner',
      );
    }

    let stageLedger: NativeStageLedger | undefined;
    let stageRecord: NativeStageRecord | undefined;
    let resolvedJobId = '';
    let refusalError: unknown = null;

    const worker = async (
      execution: TrustedExecutionInput<NativeStageAuthorityScope>,
    ): Promise<ExecutionOutcome> => {
      const scope = assertStageScopeMatches(
        execution.scope,
        execution.scopeDigest,
        expectedBinding,
      );
      const authorityAdmission = authority.getAdmission(
        execution.runId,
        execution.actorId,
        execution.admissionId,
      );
      if (authorityAdmission.state !== 'reserved') {
        throw new IssueError('EXECUTION_AUTHORITY_INVALID_STATE');
      }
      await verifyDurableStageClaim({
        canonicalRoot,
        stores,
        scope,
        actorId: execution.actorId,
        runDir: params.runDir,
      });
      verifyStageHmac({
        executionRunId: execution.runId,
        admissionId: execution.admissionId,
        actorId: execution.actorId,
        scopeDigest: execution.scopeDigest,
        scope,
        approvalHmacKey,
        callerSignature: identifiers.approvalSignature,
      });
      const reservedLockId = randomUUID();
      execution.prepareHostLock({
        jobId: authorityAdmission.jobId,
        hostLockId: reservedLockId,
        runDir: params.runDir,
      });
      let outcome: StageRunOutcome;
      try {
        outcome = await withDurableHostLock(
          authorityAdmission.jobId,
          (lock) =>
            dispatchStageUnderHostLock({
              lock,
              execution,
              authorityJobId: authorityAdmission.jobId,
              nativeJobId: scope.nativeJobId,
              hostIdentity,
              runDir: params.runDir,
              nextStage: params.nextStage,
              runner,
              jobLifecycleHooks,
              runStage: params.runStage,
            }),
          {
            workspaceRoot: canonicalRoot,
            lockFilePath: params.runnerOptions.syntheticHostLockPath ?? COORDINATED_HOST_LOCK_PATH,
            hostIdentity,
            heartbeatIntervalMs: 0,
          },
          reservedLockId,
        );
      } catch (error) {
        if (error instanceof HostLockConflictError) {
          throw new HostLockConflictError(
            `NATIVE_HOST_BUSY: ${error.message}`,
            error.existingLock,
            error.reason,
          );
        }
        throw error;
      }
      if ('refusal' in outcome) {
        refusalError = outcome.refusal;
        return 'failed';
      }
      stageLedger = outcome.ledger;
      stageRecord = outcome.record;
      resolvedJobId = scope.nativeJobId;
      return stageRecord.status === 'failed' ? 'failed' : 'succeeded';
    };

    const coordinator = new ExecutionCoordinator(createAuthorityPort(authority), worker);
    await coordinator.execute({
      runId: identifiers.executionRunId,
      actorId: identifiers.actorId,
      admissionId: identifiers.admissionId,
    });
    if (refusalError !== null) {
      throw refusalError;
    }
    if (!stageRecord || !stageLedger) {
      throw new IssueError('NATIVE_STAGE_EXECUTION_FAILED');
    }
    return {
      ledger: stageLedger,
      record: stageRecord,
      executionRunId: identifiers.executionRunId,
      jobId: resolvedJobId,
      hostIdentity,
    };
  } finally {
    authority.close();
  }
}

async function addCanonicalProtectedPath(
  protectedPaths: Set<string>,
  candidatePath: string | null | undefined,
  excludedDest: string,
): Promise<void> {
  if (!candidatePath) return;
  const canonical = await realpath(candidatePath).catch(() => null);
  if (!canonical || canonical === excludedDest) return;
  protectedPaths.add(canonical);
}

async function materializeComposedIdmlForProtection(
  canonicalRoot: string,
  composition: CompositionRecord,
): Promise<string | null> {
  if (!composition.derivativeArtifactId) return null;
  const reader = await LocalArtifactStore.openProductionReader(
    path.join(canonicalRoot, 'artifacts-v1'),
  );
  const bytes = await reader.read(composition.derivativeArtifactId);
  if (sha256Hex(bytes) !== composition.derivativeSha256) {
    throw new IssueError('COMPOSITION_DERIVATIVE_CORRUPT');
  }
  return materializeExecutionInput(canonicalRoot, bytes, composition.derivativeSha256, 'idml');
}

async function materializeArticleDocxPathsForProtection(
  canonicalRoot: string,
  repo: ProjectRepository,
  plan: IssuePlan,
): Promise<string[]> {
  const paths: string[] = [];
  for (const item of plan.articles) {
    const article = repo.getArticle(item.articleId);
    const file = article ? repo.getFile(article.sourceFileId) : undefined;
    const bytes = file ? repo.getFileBuffer(file.fileId) : undefined;
    if (!file || !bytes) continue;
    const materialized = await materializeExecutionInput(canonicalRoot, bytes, file.sha256, 'docx');
    paths.push(materialized);
  }
  return paths;
}

export async function collectProtectedSourceFiles(params: {
  readonly root: string;
  readonly repo: ProjectRepository;
  readonly plan: IssuePlan;
  readonly composition: CompositionRecord;
  readonly ledger: NativeStageLedger;
  readonly targetDocumentPath: string | null;
  readonly destinationInddPath: string;
}): Promise<string[]> {
  const canonicalRoot = await realpath(params.root);
  const excludedDest = path.resolve(params.destinationInddPath);
  const protectedPaths = new Set<string>();

  const composedPath = await materializeComposedIdmlForProtection(canonicalRoot, params.composition);
  await addCanonicalProtectedPath(protectedPaths, composedPath, excludedDest);

  const docxPaths = await materializeArticleDocxPathsForProtection(
    canonicalRoot,
    params.repo,
    params.plan,
  );
  for (const docxPath of docxPaths) {
    await addCanonicalProtectedPath(protectedPaths, docxPath, excludedDest);
  }

  await addCanonicalProtectedPath(
    protectedPaths,
    params.ledger.stages.native_compose?.workingDocumentPath,
    excludedDest,
  );
  await addCanonicalProtectedPath(
    protectedPaths,
    params.ledger.stages.native_proof_render?.derivativeInddPath,
    excludedDest,
  );
  await addCanonicalProtectedPath(protectedPaths, params.targetDocumentPath, excludedDest);

  const result = [...protectedPaths];
  if (result.length === 0) {
    throw new IssueError('NATIVE_PROTECTED_SOURCES_REQUIRED');
  }
  return result;
}
