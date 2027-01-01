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
import { inspectAuthorityStorage } from '../../execution-authority-files.ts';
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

type StageRunOutcome =
  | { readonly ledger: NativeStageLedger; readonly record: NativeStageRecord }
  | { readonly refusal: unknown };

type StageRunCallback = (args: {
  readonly runner: AppleEventScriptRunner;
  readonly executionRunId: string;
  readonly jobId: string;
  readonly hostIdentity: string;
  readonly lock: DurableHostLockHandle;
}) => Promise<StageRunOutcome>;

interface CoordinatedWorkerResultBox {
  ledger?: NativeStageLedger;
  record?: NativeStageRecord;
  resolvedJobId: string;
  refusalError: unknown;
}

interface CoordinatedWorkerContext {
  readonly authority: ExecutionAuthorityHandle;
  readonly canonicalRoot: string;
  readonly stores: DurableStageStores;
  readonly jobLifecycleHooks: ReturnType<typeof createDurableJobLifecycleHooks>;
  readonly expectedBinding: ExpectedStageScopeBinding;
  readonly approvalHmacKey: string;
  readonly callerSignature?: string;
  readonly runDir: string;
  readonly nextStage: NativeRunStep;
  readonly lockFilePath: string;
  readonly runner: AppleEventScriptRunner;
  readonly hostIdentity: string;
  readonly runStage: StageRunCallback;
  readonly resultBox: CoordinatedWorkerResultBox;
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function isValidAuthorityId(value: unknown): value is string {
  return typeof value === 'string' && AUTHORITY_ID_PATTERN.test(value);
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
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

function requireValidAuthorityId(value: unknown): string {
  if (!isValidAuthorityId(value)) {
    throw new IssueError('NATIVE_EXECUTION_AUTHORITY_REQUIRED');
  }
  return value;
}

function validateOptionalAuthorityId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return requireValidAuthorityId(value);
}

function requireAuthorityIdentifiers(
  grant: NativeStageAuthorityGrantInput,
): VerifiedAuthorityIdentifiers {
  return {
    executionRunId: requireValidAuthorityId(grant.executionRunId),
    admissionId: requireValidAuthorityId(grant.admissionId),
    actorId: requireValidAuthorityId(grant.actorId),
    claimId: validateOptionalAuthorityId(grant.claimId),
    approvalSignature: grant.approvalSignature,
  };
}

function scopeIdentityPairs(
  scope: Partial<NativeStageAuthorityScope>,
  expected: ExpectedStageScopeBinding,
): ReadonlyArray<readonly [unknown, unknown]> {
  return [
    [scope.kind, 'native-stage-v1'],
    [scope.projectId, expected.projectId],
    [scope.runRef, expected.runRef],
    [scope.planId, expected.planId],
    [scope.planVersion, expected.planVersion],
    [scope.compositionId, expected.compositionId],
    [scope.derivativeSha256, expected.derivativeSha256],
    [scope.stage, expected.stage],
  ];
}

function isScopeIdentityMatching(
  scope: Partial<NativeStageAuthorityScope>,
  expected: ExpectedStageScopeBinding,
): boolean {
  return scopeIdentityPairs(scope, expected).every(([actual, want]) => actual === want);
}

function hasRequiredScopeIds(scope: Partial<NativeStageAuthorityScope>): boolean {
  return [scope.productionRunId, scope.claimId, scope.nativeJobId, scope.approvalId].every(
    isValidAuthorityId,
  );
}

function assertExpectedClaimMatches(scopeClaimId: string, expectedClaimId?: string): void {
  if (!expectedClaimId) return;
  if (scopeClaimId !== expectedClaimId) {
    throw new IssueError('NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH');
  }
}

function assertStageScopeMatches(
  rawScope: unknown,
  scopeDigest: string,
  expected: ExpectedStageScopeBinding,
): NativeStageAuthorityScope {
  if (!isRecordObject(rawScope)) {
    throw new IssueError('NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH');
  }
  const scope = rawScope as Partial<NativeStageAuthorityScope>;
  if (!isScopeIdentityMatching(scope, expected) || !hasRequiredScopeIds(scope)) {
    throw new IssueError('NATIVE_STAGE_AUTHORITY_SCOPE_MISMATCH');
  }
  const typed = scope as NativeStageAuthorityScope;
  assertExpectedClaimMatches(typed.claimId, expected.claimId);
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

function buildAdmissionClaimPayload(params: {
  readonly scope: NativeStageAuthorityScope;
  readonly actorId: string;
  readonly runDir: string;
  readonly expectedOperationDigest: string;
  readonly claim: {
    readonly requestDigest: string;
    readonly bindingDigest: string;
    readonly resolvedTargetDigest: string;
    readonly sourceArtifactId: string;
  };
  readonly approvalScope: {
    readonly sourceSha256: string;
    readonly documentFingerprint: string;
  };
}): { binding: AdmissionClaimBinding; context: AdmissionClaimVerificationContext } {
  const { scope, actorId, runDir, expectedOperationDigest, claim, approvalScope } = params;
  const operationId = `stage:${scope.stage}:${scope.runRef.slice(0, 12)}`;
  const binding: AdmissionClaimBinding = {
    claimId: scope.claimId,
    jobId: scope.nativeJobId,
    approvalId: scope.approvalId,
    actorId,
    operationId,
    requestDigest: claim.requestDigest,
    bindingDigest: claim.bindingDigest,
    operationDigest: expectedOperationDigest,
    resolvedTargetDigest: claim.resolvedTargetDigest,
    sourceArtifactId: claim.sourceArtifactId,
    sourceSha256: approvalScope.sourceSha256,
    documentFingerprint: approvalScope.documentFingerprint,
    targetStoryId: 'stage-scope',
    expectedVersion: scope.planVersion,
    planVersion: scope.planVersion,
    outputScope: runDir,
    state: 'job_admitted',
  };
  const context: AdmissionClaimVerificationContext = {
    jobId: scope.nativeJobId,
    actorId,
    operationId,
    sourceDocxSha256: approvalScope.sourceSha256,
    templateInddSha256: null,
    documentFingerprint: approvalScope.documentFingerprint,
    targetStoryId: binding.targetStoryId,
    expectedVersion: scope.planVersion,
    planVersion: scope.planVersion,
    outputScope: runDir,
  };
  return { binding, context };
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
  const { binding, context } = buildAdmissionClaimPayload({
    scope,
    actorId,
    runDir,
    expectedOperationDigest,
    claim,
    approvalScope: approval.scope,
  });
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
  const signatureToVerify =
    params.callerSignature !== undefined
      ? params.callerSignature
      : signNativeStageApprovalHmac(payload, params.approvalHmacKey);
  const valid = verifyNativeStageApprovalHmac(payload, signatureToVerify, params.approvalHmacKey);
  if (!valid) {
    throw new IssueError('NATIVE_APPROVAL_SIGNATURE_INVALID');
  }
}

function assertHostIdentityUnchanged(
  options: NativeStageRunnerResolutionOptions,
  hostIdentity: string,
): void {
  if (!options.continuing) return;
  if (!options.expectedHostIdentity) return;
  if (options.expectedHostIdentity !== hostIdentity) {
    throw new IssueError('NATIVE_HOST_IDENTITY_CHANGED');
  }
}

function isLiveHostBusy(
  probe: { readonly busy: boolean; readonly openDocumentCount: number | null },
  continuing?: boolean,
): boolean {
  if (!probe.busy) return false;
  if (!continuing) return true;
  return probe.openDocumentCount !== 1;
}

async function probeAutoLocalBridge(
  options: NativeStageRunnerResolutionOptions,
) {
  const env = options.env ?? process.env;
  const automaticLocal = isExplicitAutoLocalMode(env);
  if (!automaticLocal) {
    throw new IssueError('NATIVE_HOST_UNAVAILABLE');
  }
  return evaluateLiveNativeBridgeStatus(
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
}

async function resolveLiveAutoLocalRunner(
  options: NativeStageRunnerResolutionOptions,
): Promise<{ runner: AppleEventScriptRunner; hostIdentity: string }> {
  const status = await probeAutoLocalBridge(options);
  if (!status.nativeMutationEnabled || !status.probe.selectedAppName) {
    throw new IssueError('NATIVE_HOST_UNAVAILABLE');
  }
  if (isLiveHostBusy(status.probe, options.continuing)) {
    throw new IssueError('NATIVE_HOST_BUSY');
  }
  const hostIdentity = status.probe.selectedAppName;
  assertHostIdentityUnchanged(options, hostIdentity);
  return { runner: createOsascriptAppleEventRunner({ appName: hostIdentity }), hostIdentity };
}

async function resolveVerifiedStageRunner(
  options: NativeStageRunnerResolutionOptions,
): Promise<{ runner: AppleEventScriptRunner; hostIdentity: string }> {
  if (options.runner) {
    const hostIdentity = 'synthetic-runner';
    assertHostIdentityUnchanged(options, hostIdentity);
    return { runner: options.runner, hostIdentity };
  }
  return resolveLiveAutoLocalRunner(options);
}

export async function resolveStageRunner(ctx: {
  readonly continuing?: boolean;
  readonly root: string;
  readonly options: Pick<NativeStageRunnerResolutionOptions, 'allowLaunch' | 'runner' | 'env'>;
}): Promise<{ runner: AppleEventScriptRunner; hostIdentity: string }> {
  if (ctx.options.runner) {
    return { runner: ctx.options.runner, hostIdentity: 'synthetic-runner' };
  }
  const authorityPresent = inspectAuthorityStorage(path.join(ctx.root, 'execution-authority-v1')) === 'present';
  const approvalKey = await loadNativeApprovalKey({ dataRoot: ctx.root });
  if (!authorityPresent || !approvalKey) {
    throw new IssueError('NATIVE_HOST_UNAVAILABLE');
  }
  return resolveLiveAutoLocalRunner({
    ...ctx.options,
    continuing: ctx.continuing,
  });
}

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
  readonly runStage: StageRunCallback;
}): Promise<StageRunOutcome> {
  const { lock, execution, authorityJobId, nativeJobId, hostIdentity, runDir, nextStage, runner, jobLifecycleHooks } = params;
  const hostLockId = lock.payload.lockId;
  await jobLifecycleHooks.onBeforeDispatch({ jobId: nativeJobId, hostLockId, runDir });
  execution.commitDispatchIntent({ jobId: authorityJobId, hostLockId, runDir });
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
        error: formatErrorMessage(outcome.refusal),
      });
      return outcome;
    }
    await jobLifecycleHooks.onSucceeded({ jobId: nativeJobId, hostLockId, runDir });
    return outcome;
  } catch (error) {
    await jobLifecycleHooks.onUnknownOutcome({
      jobId: nativeJobId,
      stage: nextStage,
      error: formatErrorMessage(error),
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

function isHostLockBlocking(status: {
  readonly locked: boolean;
  readonly payload?: unknown;
  readonly isStale?: boolean;
  readonly barrierActive?: boolean;
}): boolean {
  if (!status.locked || !status.payload) return false;
  return !status.isStale || Boolean(status.barrierActive);
}

async function assertPreflightHostLockAvailable(
  canonicalRoot: string,
  lockFilePath: string,
  hostIdentity: string,
): Promise<void> {
  const preflightLock = await new NativeHostLock({
    workspaceRoot: canonicalRoot,
    lockFilePath,
    hostIdentity,
    heartbeatIntervalMs: 0,
  }).inspect();
  if (!isHostLockBlocking(preflightLock) || !preflightLock.payload) return;
  throw new HostLockConflictError(
    `NATIVE_HOST_BUSY: Native host lock is held by job ${preflightLock.payload.jobId}`,
    preflightLock.payload,
    preflightLock.barrierActive ? 'dispatched-recovery-barrier' : 'active-owner',
  );
}

async function runCoordinatedPreflight(params: {
  readonly authority: ExecutionAuthorityHandle;
  readonly canonicalRoot: string;
  readonly stores: DurableStageStores;
  readonly identifiers: VerifiedAuthorityIdentifiers;
  readonly expectedBinding: ExpectedStageScopeBinding;
  readonly approvalHmacKey: string;
  readonly runDir: string;
  readonly runnerOptions: NativeStageRunnerResolutionOptions;
}): Promise<{ runner: AppleEventScriptRunner; hostIdentity: string; lockFilePath: string }> {
  const { authority, canonicalRoot, stores, identifiers, expectedBinding, approvalHmacKey, runDir, runnerOptions } = params;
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
    runDir,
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
  const { runner, hostIdentity } = await resolveVerifiedStageRunner(runnerOptions);
  const lockFilePath = runnerOptions.syntheticHostLockPath ?? COORDINATED_HOST_LOCK_PATH;
  await assertPreflightHostLockAvailable(canonicalRoot, lockFilePath, hostIdentity);
  return { runner, hostIdentity, lockFilePath };
}

async function acquireLockAndDispatchStage(params: {
  readonly ctx: CoordinatedWorkerContext;
  readonly execution: TrustedExecutionInput<NativeStageAuthorityScope>;
  readonly authorityJobId: string;
  readonly nativeJobId: string;
  readonly reservedLockId: string;
}): Promise<StageRunOutcome> {
  const { ctx, execution, authorityJobId, nativeJobId, reservedLockId } = params;
  try {
    return await withDurableHostLock(
      authorityJobId,
      (lock) =>
        dispatchStageUnderHostLock({
          lock,
          execution,
          authorityJobId,
          nativeJobId,
          hostIdentity: ctx.hostIdentity,
          runDir: ctx.runDir,
          nextStage: ctx.nextStage,
          runner: ctx.runner,
          jobLifecycleHooks: ctx.jobLifecycleHooks,
          runStage: ctx.runStage,
        }),
      {
        workspaceRoot: ctx.canonicalRoot,
        lockFilePath: ctx.lockFilePath,
        hostIdentity: ctx.hostIdentity,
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
}

async function executeCoordinatedStageWorker(
  ctx: CoordinatedWorkerContext,
  execution: TrustedExecutionInput<NativeStageAuthorityScope>,
): Promise<ExecutionOutcome> {
  const scope = assertStageScopeMatches(
    execution.scope,
    execution.scopeDigest,
    ctx.expectedBinding,
  );
  const authorityAdmission = ctx.authority.getAdmission(
    execution.runId,
    execution.actorId,
    execution.admissionId,
  );
  if (authorityAdmission.state !== 'reserved') {
    throw new IssueError('EXECUTION_AUTHORITY_INVALID_STATE');
  }
  await verifyDurableStageClaim({
    canonicalRoot: ctx.canonicalRoot,
    stores: ctx.stores,
    scope,
    actorId: execution.actorId,
    runDir: ctx.runDir,
  });
  verifyStageHmac({
    executionRunId: execution.runId,
    admissionId: execution.admissionId,
    actorId: execution.actorId,
    scopeDigest: execution.scopeDigest,
    scope,
    approvalHmacKey: ctx.approvalHmacKey,
    callerSignature: ctx.callerSignature,
  });
  const reservedLockId = randomUUID();
  execution.prepareHostLock({
    jobId: authorityAdmission.jobId,
    hostLockId: reservedLockId,
    runDir: ctx.runDir,
  });
  const outcome = await acquireLockAndDispatchStage({
    ctx,
    execution,
    authorityJobId: authorityAdmission.jobId,
    nativeJobId: scope.nativeJobId,
    reservedLockId,
  });
  if ('refusal' in outcome) {
    ctx.resultBox.refusalError = outcome.refusal;
    return 'failed';
  }
  ctx.resultBox.ledger = outcome.ledger;
  ctx.resultBox.record = outcome.record;
  ctx.resultBox.resolvedJobId = scope.nativeJobId;
  return outcome.record.status === 'failed' ? 'failed' : 'succeeded';
}

function unwrapCoordinatedStageResult(
  resultBox: CoordinatedWorkerResultBox,
  executionRunId: string,
  hostIdentity: string,
): CoordinatedStageDispatchResult {
  if (resultBox.refusalError !== null) {
    throw resultBox.refusalError;
  }
  if (!resultBox.record || !resultBox.ledger) {
    throw new IssueError('NATIVE_STAGE_EXECUTION_FAILED');
  }
  return {
    ledger: resultBox.ledger,
    record: resultBox.record,
    executionRunId,
    jobId: resultBox.resolvedJobId,
    hostIdentity,
  };
}

function buildExpectedStageBinding(params: {
  readonly selection: RunSelectionData;
  readonly plan: IssuePlan;
  readonly composition: CompositionRecord;
  readonly nextStage: NativeRunStep;
  readonly claimId?: string;
}): ExpectedStageScopeBinding {
  return {
    projectId: params.selection.projectId,
    runRef: params.selection.runRef,
    planId: params.plan.planId,
    planVersion: params.plan.version,
    compositionId: params.composition.compositionId,
    derivativeSha256: params.composition.derivativeSha256,
    stage: params.nextStage,
    claimId: params.claimId,
  };
}

async function runCoordinatedStageWithAuthority(params: {
  readonly authority: ExecutionAuthorityHandle;
  readonly canonicalRoot: string;
  readonly approvalHmacKey: string;
  readonly identifiers: VerifiedAuthorityIdentifiers;
  readonly expectedBinding: ExpectedStageScopeBinding;
  readonly nextStage: NativeRunStep;
  readonly runDir: string;
  readonly runnerOptions: NativeStageRunnerResolutionOptions;
  readonly runStage: StageRunCallback;
}): Promise<CoordinatedStageDispatchResult> {
  const { authority, canonicalRoot, approvalHmacKey, identifiers, expectedBinding } = params;
  const stores = await openDurableStageStores(canonicalRoot);
  const { runner, hostIdentity, lockFilePath } = await runCoordinatedPreflight({
    authority,
    canonicalRoot,
    stores,
    identifiers,
    expectedBinding,
    approvalHmacKey,
    runDir: params.runDir,
    runnerOptions: params.runnerOptions,
  });
  const resultBox: CoordinatedWorkerResultBox = { resolvedJobId: '', refusalError: null };
  const workerCtx: CoordinatedWorkerContext = {
    authority,
    canonicalRoot,
    stores,
    jobLifecycleHooks: createDurableJobLifecycleHooks(stores.jobStore),
    expectedBinding,
    approvalHmacKey,
    callerSignature: identifiers.approvalSignature,
    runDir: params.runDir,
    nextStage: params.nextStage,
    lockFilePath,
    runner,
    hostIdentity,
    runStage: params.runStage,
    resultBox,
  };
  const coordinator = new ExecutionCoordinator(
    createAuthorityPort(authority),
    (execution) => executeCoordinatedStageWorker(workerCtx, execution),
  );
  await coordinator.execute({
    runId: identifiers.executionRunId,
    actorId: identifiers.actorId,
    admissionId: identifiers.admissionId,
  });
  return unwrapCoordinatedStageResult(resultBox, identifiers.executionRunId, hostIdentity);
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
  readonly runStage: StageRunCallback;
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
    const expectedBinding = buildExpectedStageBinding({
      selection: params.selection,
      plan: params.plan,
      composition: params.composition,
      nextStage: params.nextStage,
      claimId: identifiers.claimId,
    });
    return await runCoordinatedStageWithAuthority({
      authority,
      canonicalRoot,
      approvalHmacKey,
      identifiers,
      expectedBinding,
      nextStage: params.nextStage,
      runDir: params.runDir,
      runnerOptions: params.runnerOptions,
      runStage: params.runStage,
    });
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

  const composeStage = params.ledger.stages.native_compose;
  const proofStage = params.ledger.stages.native_proof_render;
  await addCanonicalProtectedPath(
    protectedPaths,
    composeStage ? composeStage.workingDocumentPath : undefined,
    excludedDest,
  );
  await addCanonicalProtectedPath(
    protectedPaths,
    proofStage ? proofStage.derivativeInddPath : undefined,
    excludedDest,
  );
  await addCanonicalProtectedPath(protectedPaths, params.targetDocumentPath, excludedDest);

  const result = [...protectedPaths];
  if (result.length === 0) {
    throw new IssueError('NATIVE_PROTECTED_SOURCES_REQUIRED');
  }
  return result;
}
