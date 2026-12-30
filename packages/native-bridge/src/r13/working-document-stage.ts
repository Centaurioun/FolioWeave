import { copyFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import {
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
  type FileDigestAndStat,
} from '../appleevent-runner.ts';
import type {
  NativePublishingRequest,
  PostDispatchBarrierRecorder,
} from '../native-publishing-admission.ts';
import type { DurableRecoveryStore } from '../recovery-engine.ts';
import type { WorkingDocumentStageResult } from './stage-types.ts';

interface WorkingDocumentOpenOutcome {
  readonly nativeDocId: number;
  readonly workingInddPath: string | null;
  readonly workingIdmlCopyStat: FileDigestAndStat | null;
  readonly effectiveStoryId: string;
}

async function openComposedIdmlWorkingCopy(params: {
  readonly composedIdmlStatBefore: FileDigestAndStat;
  readonly plannedWorkingIdmlPath: string;
  readonly runDir: string;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs: number;
  readonly targetStoryId: string;
}): Promise<WorkingDocumentOpenOutcome> {
  const { composedIdmlStatBefore, plannedWorkingIdmlPath, runDir, runner, timeoutMs, targetStoryId } = params;
  await copyFile(composedIdmlStatBefore.canonicalPath, plannedWorkingIdmlPath);
  const workingIdmlCopyStat = await verifyAndHashRegularFile(plannedWorkingIdmlPath);
  if (workingIdmlCopyStat.sha256 !== composedIdmlStatBefore.sha256) {
    throw new Error(
      `COMPOSED_IDML_COPY_MISMATCH: working copy SHA-256 (${workingIdmlCopyStat.sha256}) does not match source (${composedIdmlStatBefore.sha256}).`,
    );
  }
  const openDispatch = await runner({
    runDir,
    stepName: '02-open-composed-idml',
    params: {
      operation: 'open-target-document',
      filePath: workingIdmlCopyStat.canonicalPath,
      allowedFolder: runDir,
      allowUnsaved: true,
    },
    timeoutMs,
  });
  if (!openDispatch.parsedResult || !openDispatch.parsedResult.ok) {
    throw new Error(`Composed IDML opening failed: ${String(openDispatch.parsedResult?.error ?? 'unknown')}`);
  }
  const nativeDocId = Number(openDispatch.parsedResult.documentId);
  if (!Number.isFinite(nativeDocId)) {
    throw new Error('Composed IDML opening failed: host did not return a valid numeric documentId.');
  }
  return {
    nativeDocId,
    workingInddPath: null,
    workingIdmlCopyStat,
    effectiveStoryId: targetStoryId,
  };
}

async function openTemplateWorkingCopy(params: {
  readonly templateStatBefore: FileDigestAndStat;
  readonly plannedWorkingInddPath: string;
  readonly runDir: string;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs: number;
  readonly targetStoryId: string;
}): Promise<WorkingDocumentOpenOutcome> {
  const { templateStatBefore, plannedWorkingInddPath, runDir, runner, timeoutMs, targetStoryId } = params;
  // Source Immutability: template was hashed before approval verification; copy to runDir so source template is never opened for write
  const templateWorkingCopy = plannedWorkingInddPath;
  await copyFile(templateStatBefore.canonicalPath, templateWorkingCopy);

  // Open isolated working copy
  const openDispatch = await runner({
    runDir,
    stepName: '02-open-template-copy',
    params: {
      operation: 'open-target-document',
      filePath: templateWorkingCopy,
      allowedFolder: runDir,
    },
    timeoutMs,
  });
  if (!openDispatch.parsedResult || !openDispatch.parsedResult.ok) {
    throw new Error(`Template opening failed: ${String(openDispatch.parsedResult?.error ?? 'unknown')}`);
  }
  return {
    nativeDocId: Number(openDispatch.parsedResult.documentId),
    workingInddPath: String(openDispatch.parsedResult.filePath),
    workingIdmlCopyStat: null,
    effectiveStoryId: targetStoryId,
  };
}

async function createSyntheticFixtureWorkingCopy(params: {
  readonly plannedWorkingInddPath: string;
  readonly runDir: string;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs: number;
  readonly targetStoryId: string;
}): Promise<WorkingDocumentOpenOutcome> {
  const { plannedWorkingInddPath, runDir, runner, timeoutMs, targetStoryId } = params;
  // Create disposable synthetic fixture
  const createDispatch = await runner({
    runDir,
    stepName: '02-create-fixture',
    params: {
      operation: 'create-synthetic-fixture',
      expectedOutputDir: runDir,
      expectedOutputPath: plannedWorkingInddPath,
    },
    timeoutMs,
  });
  if (!createDispatch.parsedResult.ok) {
    throw new Error(`Synthetic fixture creation failed: ${String(createDispatch.parsedResult.error ?? 'unknown')}`);
  }
  const createReceipt = createDispatch.parsedResult.receipt as { documentId?: string; fullName?: string; storyId?: string } | undefined;
  const effectiveStoryId =
    createReceipt?.storyId && targetStoryId === 'auto' ? createReceipt.storyId : targetStoryId;

  return {
    nativeDocId: Number(createReceipt?.documentId ?? createDispatch.parsedResult.documentId),
    workingInddPath: String(createReceipt?.fullName ?? createDispatch.parsedResult.savedPath),
    workingIdmlCopyStat: null,
    effectiveStoryId,
  };
}

export async function prepareWorkingDocumentStage(params: {
  readonly request: NativePublishingRequest;
  readonly runner: AppleEventScriptRunner;
  readonly recoveryStore: DurableRecoveryStore;
  readonly recordPostDispatchBarrier: PostDispatchBarrierRecorder;
  readonly runDir: string;
  readonly composedIdmlStatBefore: FileDigestAndStat | null;
  readonly templateStatBefore: FileDigestAndStat | null;
  readonly plannedWorkingInddPath: string;
  readonly plannedWorkingIdmlPath: string;
  readonly plannedDerivativeInddPath: string;
  readonly plannedProofPdfPath: string;
}): Promise<WorkingDocumentStageResult> {
  const {
    request,
    runner,
    recoveryStore,
    recordPostDispatchBarrier,
    runDir,
    composedIdmlStatBefore,
    templateStatBefore,
    plannedWorkingInddPath,
    plannedWorkingIdmlPath,
    plannedDerivativeInddPath,
    plannedProofPdfPath,
  } = params;

  // Step B: Create isolated working fixture in runDir (or copy template / composed IDML and open copy)
  const startFixture = performance.now();
  const timeoutMs = request.options?.timeoutMs ?? 15_000;
  let outcome: WorkingDocumentOpenOutcome;

  try {
    if (composedIdmlStatBefore) {
      outcome = await openComposedIdmlWorkingCopy({
        composedIdmlStatBefore,
        plannedWorkingIdmlPath,
        runDir,
        runner,
        timeoutMs,
        targetStoryId: request.targetStoryId,
      });
    } else if (request.templateInddPath && templateStatBefore) {
      outcome = await openTemplateWorkingCopy({
        templateStatBefore,
        plannedWorkingInddPath,
        runDir,
        runner,
        timeoutMs,
        targetStoryId: request.targetStoryId,
      });
    } else {
      outcome = await createSyntheticFixtureWorkingCopy({
        plannedWorkingInddPath,
        runDir,
        runner,
        timeoutMs,
        targetStoryId: request.targetStoryId,
      });
    }
  } catch (fixtureError) {
    // Dispatch may have created/opened a document before returning an
    // error or losing its response. Persist the barrier before unwinding.
    await recordPostDispatchBarrier({
      primaryError: fixtureError,
      reason: String(fixtureError),
      stage: 'fixture-dispatch-outcome-ambiguous',
      recordMetadata: {
        workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
        destinationInddPath: plannedDerivativeInddPath,
        destinationPdfPath: plannedProofPdfPath,
        details: { error: String(fixtureError), step: 'fixture-dispatch-outcome-ambiguous' },
      },
    });
    throw fixtureError;
  }
  const fixtureMs = Math.round((performance.now() - startFixture) * 100) / 100;

  await recoveryStore.recordTransition(request.jobId, 'EXECUTING', {
    nativeDocId: outcome.nativeDocId,
    workingInddPath: outcome.workingInddPath ?? plannedWorkingIdmlPath,
    details: { step: composedIdmlStatBefore ? 'composed-idml-ready' : 'fixture-ready' },
  });

  return {
    nativeDocId: outcome.nativeDocId,
    workingInddPath: outcome.workingInddPath,
    workingIdmlCopyStat: outcome.workingIdmlCopyStat,
    effectiveStoryId: outcome.effectiveStoryId,
    fixtureMs,
  };
}
