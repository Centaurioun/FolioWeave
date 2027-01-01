import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import type { AppleEventScriptRunner } from '../../../../packages/native-bridge/src/appleevent-runner.ts';
import { NativeComposedInspectionReportSchema } from '../../../../packages/native-bridge/src/r12/native-verification-contracts.ts';
import { COORDINATED_HOST_LOCK_PATH } from '../../../../packages/native-bridge/src/durable-host-lock.ts';
import { HostLockConflictError, withDurableHostLock, type DurableHostLockHandle } from '../../../../packages/native-bridge/src/host-lock.ts';
import { IssueError } from '../issue.ts';
import type { NativeStageAuthorityHandle } from './native-stage-authority.ts';
import type { NativeStageContext } from './native-stage-executor.ts';
import { writeNativeStageLedger, type NativeStageLedger, type NativeStageRecord } from './native-run-stages.ts';
import type { NativeRunStep } from './run-steps.ts';

type NativeDispatch = {
  stage: NativeRunStep;
  digest: string;
  hostIdentity: string;
  authority: NativeStageAuthorityHandle;
};
type StageHandler = (ctx: NativeStageContext) => Promise<NativeStageRecord>;

function extractFailureDetails(error: unknown): { errorCode: string; reason: string } {
  const reason = error instanceof Error ? error.message : String(error);
  const explicitCode =
    error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : error instanceof IssueError
        ? error.message
        : 'NATIVE_STAGE_EXECUTION_FAILED';
  return {
    errorCode: explicitCode.slice(0, 128),
    reason: reason.slice(0, 256),
  };
}

function writeStage(root: string, ledger: NativeStageLedger, record: NativeStageRecord) {
  return writeNativeStageLedger(root, {
    ...ledger,
    updatedAt: record.updatedAt,
    stages: { ...ledger.stages, [record.stage]: record },
  });
}

function confirmedRevisionRead(request: Parameters<AppleEventScriptRunner>[0], raw: unknown) {
  if (!/^three-way-pre-inspect(?:-inventory-\d+)?$/.test(request.stepName)) return false;
  if (request.params.operation !== 'inspect-composed-document' || request.params.recomposeBeforeSave) return false;
  const report = NativeComposedInspectionReportSchema.safeParse(raw);
  if (!report.success || report.data.recomposed) return false;
  const { document } = report.data;
  return document.id === String(request.params.expectedNativeDocumentId) && document.filePath === request.params.expectedPath;
}

async function stageIpcName({ runDir, stepName }: Parameters<AppleEventScriptRunner>[0]) {
  // Recovery uses the exact slug as a filename, with a stricter alphabet and
  // length than the runner. Only the initial open has a fixed recovery path.
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(stepName)) throw new IssueError('RUNNER_INVALID_INPUT');
  if (stepName === 'open-composed-idml') return stepName;
  // The runner reserves the result first and keeps it across attempts. Keep
  // the original name on first use, never unlink or overwrite prior evidence.
  if (stepName.length <= 96) {
    try {
      await lstat(path.join(runDir, stepName + '-result.json'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return stepName;
      throw error;
    }
  }
  const suffix = '-' + randomUUID().replaceAll('-', '').slice(0, 20);
  return stepName.slice(0, 96 - suffix.length) + suffix;
}

export function guardStageDispatch(
  ctx: Pick<NativeStageContext, 'runner'>,
  running: Pick<NativeStageRecord, 'stage' | 'digest'>,
  lock: DurableHostLockHandle,
) {
  let onlyRevisionReads = running.stage === 'three_way_revision';
  const runner: AppleEventScriptRunner = async request => {
    const stepName = await stageIpcName(request);
    await lock.transitionState('dispatched', { stage: running.stage, step: stepName, digest: running.digest });
    const result = await ctx.runner({ ...request, stepName });
    onlyRevisionReads &&= confirmedRevisionRead(request, result.parsedResult);
    await lock.transitionState('response-received');
    return result;
  };
  // Domain refusals happen after the complete, paginated inspection passed
  // validation. A timeout, invalid page or any later write retains the barrier.
  const readRefused = (error: unknown) =>
    onlyRevisionReads && lock.state === 'response-received' && error instanceof IssueError;
  return { runner, readRefused };
}

function priorProofTarget(ledger: NativeStageLedger, stage: NativeRunStep) {
  const proof = ledger.stages.native_proof_render;
  // An unembedded font may fail verification after the host has closed
  // the compose document and reopened the new INDD.
  if (stage !== 'native_proof_render' || !proof?.reopenVerified) return {};
  return {
    workingDocumentPath: proof.workingDocumentPath,
    derivativeInddPath: proof.derivativeInddPath,
    derivativeInddSha256: proof.derivativeInddSha256,
    reopenVerified: true,
  };
}

function assertStageDocument(result: NativeStageRecord, ledger: NativeStageLedger) {
  if (['native_compose', 'native_proof_render', 'three_way_revision'].includes(result.stage)) return;
  if (result.documentId !== ledger.stages.native_compose?.documentId) throw new IssueError('NATIVE_TARGET_DOCUMENT_CHANGED');
}

async function markAuthorityOutcome(authority: NativeStageAuthorityHandle, record: NativeStageRecord) {
  if (record.status === 'completed' || record.status === 'skipped') {
    await authority.markSucceeded();
  } else {
    await authority.markFailed(record.errorCode ?? record.status);
  }
}

async function runStageWithRunningAndReconciliationGuards(
  ctx: NativeStageContext,
  { stage: nextStage, digest: currentDigest, authority }: NativeDispatch,
  execute: StageHandler,
  lock: DurableHostLockHandle,
) {
  const { root, ledger } = ctx;
  const attempt = { executionRunId: lock.payload.lockId, jobId: authority.jobId, hostIdentity: lock.payload.hostIdentity };
  const running: NativeStageRecord = {
    ...attempt,
    stage: nextStage,
    status: 'running',
    updatedAt: new Date().toISOString(),
    digest: currentDigest,
    documentId: ledger.stages.native_proof_render?.documentId ?? ledger.stages.native_compose?.documentId,
    ...priorProofTarget(ledger, nextStage),
  };
  await authority.markDispatched();
  const runningLedger = await writeStage(root, ledger, running);
  const { runner, readRefused } = guardStageDispatch(ctx, running, lock);
  try {
    const result = await execute({ ...ctx, ledger: runningLedger, runner });
    assertStageDocument(result, ledger);
    const record = { ...result, ...attempt };
    await markAuthorityOutcome(authority, record);
    return { ledger: await writeStage(root, ledger, record), record };
  } catch (error) {
    const retryable = lock.state === 'reserved' || readRefused(error);
    const details = extractFailureDetails(error);
    const markTerminal = retryable
      ? authority.markFailed(details.errorCode)
      : authority.markUnknownOutcome(details.errorCode);
    await markTerminal.catch(() => {});
    await writeStage(root, runningLedger, {
      ...running,
      status: retryable ? 'failed' : 'reconciliation-required',
      updatedAt: new Date().toISOString(),
      ...details,
    });
    if (retryable) return { refusal: error };
    throw error;
  }
}

export async function runWithNativeHostLock(ctx: NativeStageContext, dispatch: NativeDispatch, execute: StageHandler) {
  const lockFilePath = ctx.options.syntheticHostLockPath ?? COORDINATED_HOST_LOCK_PATH;
  try {
    const outcome = await withDurableHostLock(
      dispatch.authority.jobId,
      lock => runStageWithRunningAndReconciliationGuards(ctx, dispatch, execute, lock),
      { lockFilePath, hostIdentity: dispatch.hostIdentity, heartbeatIntervalMs: 0 },
    );
    // Propagate confirmed refusals only after the lock has released normally.
    if ('refusal' in outcome) throw outcome.refusal;
    return outcome;
  } catch (error) {
    if (error instanceof HostLockConflictError) throw new IssueError('NATIVE_HOST_BUSY');
    throw error;
  }
}
