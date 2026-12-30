import { performance } from 'node:perf_hooks';
import type { AppleEventScriptRunner } from '../appleevent-runner.ts';
import {
  assertValidDispatchTransitionReceipt,
  type NativeJobDispatchTransitionReceipt,
  type NativeJobLifecycleHooks,
  type NativePublishingRequest,
  type PostDispatchBarrierRecorder,
} from '../native-publishing-admission.ts';
import { assertHostIdleAndClean } from '../preflight.ts';
import type { DurableRecoveryStore } from '../recovery-engine.ts';
import type {
  AcquiredDurableHostLock,
  CommitNativeDispatchIntent,
  HostPreflightAndDispatchResult,
  HostPreflightSummary,
} from './stage-types.ts';

async function releasePreDispatchLockSafely(lock: AcquiredDurableHostLock): Promise<void> {
  if (lock.state === 'response-received' || lock.state === 'reserved') {
    try {
      await lock.release('pre-dispatch-refused');
    } catch {
      // Preserve primary pre-dispatch refusal error; fail closed if lock release fails.
    }
  }
}

function createTrackedHostObserver(params: {
  readonly lock: AcquiredDurableHostLock;
  readonly runner: AppleEventScriptRunner;
  readonly runDir: string;
}) {
  const { lock, runner, runDir } = params;
  // A read-only host event can still outlive its caller. Keep the
  // machine-wide lease if its outcome is unknown, just as for a mutation.
  return async (stepName: 'preflight-idle-check' | 'preflight-dispatch-check') => {
    const trackedRunner: AppleEventScriptRunner = async (input) => {
      await lock.transitionState('dispatched', { step: stepName, operation: 'preflight-host' });
      const response = await runner(input);
      await lock.transitionState('response-received', { step: stepName });
      return response;
    };
    return await assertHostIdleAndClean(trackedRunner, { runDir, timeoutMs: 10_000, stepName });
  };
}

async function recordPreflightObservationFailure(params: {
  readonly jobId: string;
  readonly lock: AcquiredDurableHostLock;
  readonly recoveryStore: DurableRecoveryStore;
  readonly jobLifecycleHooks: NativeJobLifecycleHooks;
  readonly recordPostDispatchBarrier: PostDispatchBarrierRecorder;
  readonly error: unknown;
  readonly stage: string;
}): Promise<void> {
  const { jobId, lock, recoveryStore, jobLifecycleHooks, recordPostDispatchBarrier, error, stage } = params;
  if (lock.state === 'dispatched') {
    await recordPostDispatchBarrier({
      primaryError: error,
      reason: String(error),
      stage,
      recordMetadata: {
        details: {
          dispatchEvidence: 'host-preflight-outcome-unknown',
          hostIdentity: lock.payload.hostIdentity,
          step: stage,
          error: String(error),
        },
      },
    });
  } else {
    await recoveryStore.recordTransition(jobId, 'FAILED', {
      details: { dispatchEvidence: 'no-native-document-command-dispatched', step: stage, error: String(error) },
    });
    await jobLifecycleHooks.onFailed({ jobId, error: String(error), stage });
    await releasePreDispatchLockSafely(lock);
  }
}

export async function runHostPreflightAndCommitDispatch(params: {
  readonly request: NativePublishingRequest;
  readonly lock: AcquiredDurableHostLock;
  readonly runner: AppleEventScriptRunner;
  readonly recoveryStore: DurableRecoveryStore;
  readonly jobLifecycleHooks: NativeJobLifecycleHooks;
  readonly recordPostDispatchBarrier: PostDispatchBarrierRecorder;
  readonly commitDispatchIntent?: CommitNativeDispatchIntent;
  readonly runId: string;
  readonly runDir: string;
  readonly composedIdmlMode: boolean;
  readonly plannedWorkingInddPath: string;
  readonly plannedWorkingIdmlPath: string;
  readonly plannedDerivativeInddPath: string;
  readonly plannedProofPdfPath: string;
}): Promise<HostPreflightAndDispatchResult> {
  const {
    request,
    lock,
    runner,
    recoveryStore,
    jobLifecycleHooks,
    recordPostDispatchBarrier,
    commitDispatchIntent,
    runId,
    runDir,
    composedIdmlMode,
    plannedWorkingInddPath,
    plannedWorkingIdmlPath,
    plannedDerivativeInddPath,
    plannedProofPdfPath,
  } = params;

  await recoveryStore.recordTransition(request.jobId, 'ACQUIRED', {
    runId,
    hostLockId: lock.payload.lockId,
  });

  const observeHost = createTrackedHostObserver({ lock, runner, runDir });

  // The coordinator commits its durable intent synchronously while the
  // canonical machine-wide lock is held, before even a read-only host event.
  let coordinatedReceipt: NativeJobDispatchTransitionReceipt | undefined;
  if (commitDispatchIntent) {
    try {
      coordinatedReceipt = assertValidDispatchTransitionReceipt(
        commitDispatchIntent({ jobId: request.jobId, hostLockId: lock.payload.lockId, runDir }),
        request.jobId,
        lock.payload.lockId,
      );
    } catch (error) {
      await recoveryStore.recordTransition(request.jobId, 'FAILED', {
        details: { dispatchEvidence: 'no-native-command-dispatched', step: 'commit-dispatch-intent', error: String(error) },
      });
      throw error;
    }
  }

  // Step A: Host Preflight (verify idle, responsive, modalState === false, documentCount === 0)
  const startPreflight = performance.now();
  let hostCheck: Awaited<ReturnType<typeof assertHostIdleAndClean>>;
  try {
    hostCheck = await observeHost('preflight-idle-check');
  } catch (error) {
    await recordPreflightObservationFailure({
      jobId: request.jobId,
      lock,
      recoveryStore,
      jobLifecycleHooks,
      recordPostDispatchBarrier,
      error,
      stage: 'host-preflight',
    });
    throw error;
  }
  const preflightMs = Math.round((performance.now() - startPreflight) * 100) / 100;
  const hostInfo: HostPreflightSummary = {
    name: hostCheck.hostName,
    version: hostCheck.hostVersion,
    modalState: hostCheck.modalState,
    documentCount: hostCheck.openDocCount,
  };

  // R07: Transition durable job state (queued -> running) inside the host lock BEFORE first dispatch
  // and strictly validate the returned durable transition receipt.
  let jobDispatchReceipt: NativeJobDispatchTransitionReceipt;
  try {
    const rawDispatchReceipt = coordinatedReceipt ?? await jobLifecycleHooks.onBeforeDispatch({
      jobId: request.jobId,
      hostLockId: lock.payload.lockId,
      runDir,
    });
    jobDispatchReceipt = assertValidDispatchTransitionReceipt(
      rawDispatchReceipt,
      request.jobId,
      lock.payload.lockId,
    );
  } catch (error) {
    await recoveryStore.recordTransition(request.jobId, 'FAILED', {
      details: { dispatchEvidence: 'no-native-command-dispatched', step: 'before-dispatch-hook', error: String(error) },
    });
    await releasePreDispatchLockSafely(lock);
    throw error;
  }

  // Hooks may take time. Re-observe under the held host lock immediately
  // before dispatch, and preserve a pre-dispatch failure as such.
  try {
    const fresh = await observeHost('preflight-dispatch-check');
    if (fresh.hostName !== hostCheck.hostName || fresh.hostVersion !== hostCheck.hostVersion) {
      throw new Error('HOST_IDENTITY_CHANGED: host changed before dispatch');
    }
  } catch (error) {
    await recordPreflightObservationFailure({
      jobId: request.jobId,
      lock,
      recoveryStore,
      jobLifecycleHooks,
      recordPostDispatchBarrier,
      error,
      stage: 'dispatch-preflight',
    });
    throw error;
  }

  // Transition lock state to dispatched and record EXECUTING state
  const initialStepLabel = composedIdmlMode ? 'opening-composed-idml' : 'creating-fixture';
  await lock.transitionState('dispatched', { runId, step: initialStepLabel });
  await recoveryStore.recordTransition(request.jobId, 'EXECUTING', {
    runId,
    workingInddPath: composedIdmlMode ? plannedWorkingIdmlPath : plannedWorkingInddPath,
    destinationInddPath: plannedDerivativeInddPath,
    destinationPdfPath: plannedProofPdfPath,
    details: { step: initialStepLabel, host: hostInfo },
  });

  return { hostInfo, jobDispatchReceipt, preflightMs };
}
