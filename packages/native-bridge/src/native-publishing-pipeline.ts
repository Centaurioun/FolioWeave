import { createHash, randomUUID } from 'node:crypto';
import { copyFile, open, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  canonicalizeUtf8NfcJson,
  type SemanticDocumentContext,
} from '../../contracts/src/index.ts';
import {
  createOsascriptAppleEventRunner,
  DEFAULT_HOST_RUNTIME_JSX_PATH,
  DEFAULT_WORKSPACE_ROOT,
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
  type FileDigestAndStat,
} from './appleevent-runner.ts';
import { safeCloseTargetDocument } from './cleanup.ts';
import {
  buildAndVerifyIdmlToNativeIdentityMapping,
  ComposedIdmlVerificationError,
  inspectComposedNativeDocument,
  verifyComposedNativeTypographyAndFonts,
  verifyNativeStoryTextFidelity,
  type ComposedNativeTypographyVerificationResult,
  type IdmlToNativeIdentityMapping,
  type NativeStoryTextFidelityResult,
} from './composed-idml-verification.ts';
import {
  COORDINATED_HOST_LOCK_PATH,
  resolveMachineWideLockFilePath,
  withDurableHostLock,
} from './durable-host-lock.ts';
import {
  produceEditableInddDerivative,
  type InddDerivativeReceipt,
} from './indd-derivative-service.ts';
import {
  assertLivePdfQualificationAcceptance,
  exportNativePdfProof,
  PdfProofExportError,
  type NativePdfProofReceipt,
} from './pdf-proof-service.ts';
import { assertHostIdleAndClean } from './preflight.ts';
import { DurableRecoveryStore } from './recovery-engine.ts';
import { createFirstDocumentSpawnFence } from './native-dispatch-fence.ts';
import {
  buildDirectDocxPlacementRequest,
  buildPlacementGuardFields,
} from './placement-guard-builder.ts';
import {
  placeDocxIntoNativeStory,
  validateDirectDocxOverflowPreDispatch,
  type NativeDocxPlacementReceipt,
} from './story-placement-service.ts';
import {
  assertApprovedPdfExportPreset,
  assertValidDispatchTransitionReceipt,
  assertValidJobLifecycleHooks,
  attachBarrierDiagnostics,
  verifyAdmissionClaimBinding,
  verifyNativePublishingApproval,
  type CommitNativeDispatchIntent,
  type ComposedIdmlQualificationSummary,
  type NativeJobDispatchTransitionReceipt,
  type NativePublishingEngineReceipt,
  type NativePublishingRequest,
  type PostDispatchBarrierDiagnostics,
  type PrepareNativeHostLock,
  type VerifyNativePublishingApproval,
} from './native-publishing-approval.ts';
import {
  claimDurableNativeInvocation,
  ensureSafePublishingDirectory,
  resolveConfinedOutputPath,
} from './native-publishing-paths.ts';
import {
  runComposedIdmlPreDispatchGate,
  type ComposedIdmlPreDispatchResult,
} from './native-publishing-composed-gate.ts';

export async function executeNativePublishingPipelineInternal(
  request: NativePublishingRequest,
  commitDispatchIntent?: CommitNativeDispatchIntent,
  prepareHostLock?: PrepareNativeHostLock,
  assertDispatchFresh?: () => void,
  verifyApproval?: VerifyNativePublishingApproval,
): Promise<NativePublishingEngineReceipt> {
  if (request.composedIdmlPath && request.templateInddPath) {
    throw new Error(
      'ERR_CONFLICTING_DOCUMENT_INPUTS: composedIdmlPath and templateInddPath are mutually exclusive.',
    );
  }
  if (request.composedIdmlPath && request.targetStoryId === 'auto') {
    throw new Error(
      'ERR_EXPLICIT_STORY_REQUIRED: targetStoryId cannot be "auto" when composedIdmlPath is supplied.',
    );
  }
  const composedMode: 'live-qualification' | 'synthetic-harness' =
    request.options?.composedVerificationMode ?? 'live-qualification';
  if (request.composedIdmlPath) {
    if (composedMode !== 'live-qualification' && composedMode !== 'synthetic-harness') {
      throw new Error(
        `ERR_INVALID_COMPOSED_VERIFICATION_MODE: unsupported composedVerificationMode "${String(composedMode)}".`,
      );
    }
    if (composedMode === 'live-qualification') {
      if (request.options?.pdfInspector !== undefined || request.options?.popplerSearchDirs !== undefined) {
        throw new PdfProofExportError(
          'PDF_INSPECTOR_INJECTION_FORBIDDEN',
          'Live composed-IDML qualification prohibits external pdfInspector or custom popplerSearchDirs injection.',
        );
      }
      if (request.options?.allowDiagnosticFallback === true) {
        throw new PdfProofExportError(
          'PDF_FALLBACK_DISALLOWED_FOR_QUALIFICATION',
          'Live composed-IDML qualification prohibits diagnostic PDF fallback.',
        );
      }
    } else if (request.options?.runner === undefined) {
      throw new Error(
        'ERR_SYNTHETIC_HARNESS_REQUIRES_MOCK_RUNNER: composedVerificationMode="synthetic-harness" is prohibited with the live AppleEvent runner.',
      );
    }
  }
  if (!request.approval) {
    throw new Error('ONAY_GEREKLI: missing, unverifiable, expired, or scope-mismatched native publishing approval');
  }
  const approvedPdfExportPreset = assertApprovedPdfExportPreset(request.options?.pdfExportPreset);
  const startTotalMs = performance.now();
  const workspaceRoot = await realpath(path.resolve(request.options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT));
  const runId = request.options?.runId ?? `pub-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const { targetDir: expectedOutputScope } = await resolveConfinedOutputPath(
    workspaceRoot,
    request.options?.outputDir,
    runId,
    request.options?.authorizedOutputRoot,
  );

  // 1. Verify and hash source DOCX (and optional template INDD or composed IDML) BEFORE approval verification
  const docxStat = await verifyAndHashRegularFile(request.docxPath);
  let templateStatBefore: FileDigestAndStat | null = null;
  if (request.templateInddPath) {
    templateStatBefore = await verifyAndHashRegularFile(request.templateInddPath);
  }
  const templateInddSha256 = templateStatBefore ? templateStatBefore.sha256 : null;

  let composedIdmlStatBefore: FileDigestAndStat | null = null;
  if (request.composedIdmlPath) {
    composedIdmlStatBefore = await verifyAndHashRegularFile(request.composedIdmlPath);
  }
  const composedIdmlSha256 = composedIdmlStatBefore ? composedIdmlStatBefore.sha256 : null;

  const effectiveVerifyApproval = verifyApproval ?? verifyNativePublishingApproval;
  if (effectiveVerifyApproval(request.approval, request, docxStat.sha256, templateInddSha256, expectedOutputScope, approvedPdfExportPreset, composedIdmlSha256) !== true) {
    throw new Error('ONAY_GEREKLI: missing, unverifiable, expired, or scope-mismatched native publishing approval');
  }

  const fingerprint = request.expectedDocumentFingerprint ?? request.semanticContext.fingerprint;
  await verifyAdmissionClaimBinding(request.admissionClaim, request.options?.admissionClaimVerifier, {
    jobId: request.jobId,
    actorId: request.approval.actorId,
    operationId: request.approval.operationId,
    sourceDocxSha256: docxStat.sha256,
    templateInddSha256,
    ...(composedIdmlSha256 !== null ? { composedIdmlSha256 } : {}),
    documentFingerprint: fingerprint,
    targetStoryId: request.targetStoryId,
    expectedVersion: request.expectedVersion,
    planVersion: request.currentPlanVersion,
    outputScope: expectedOutputScope,
  }, request.approval);

  // R07: Refuse execution before creating directories, claiming invocation, or dispatching
  // to the host when mandatory durable job lifecycle hooks are absent or incomplete.
  assertValidJobLifecycleHooks(request.options?.jobLifecycleHooks);
  const jobLifecycleHooks = request.options.jobLifecycleHooks;

  const docxBuffer = await readFile(docxStat.canonicalPath);

  const approvedSet = new Set(request.semanticContext.approvedOperationIds);
  // This ID is admitted only after the signed, exact-scope approval passed
  // verification at pipeline entry above.
  approvedSet.add(request.approval.operationId);

  const placementGuards = buildPlacementGuardFields(request);

  let composedPreDispatch: ComposedIdmlPreDispatchResult | null = null;
  if (composedIdmlStatBefore) {
    const composedIdmlBuffer = await readFile(composedIdmlStatBefore.canonicalPath);
    const actualComposedSha = createHash('sha256').update(composedIdmlBuffer).digest('hex');
    if (actualComposedSha !== composedIdmlStatBefore.sha256) {
      throw new Error('COMPOSED_IDML_READ_HASH_MISMATCH: composed IDML changed during read.');
    }
    const preDispatchContext: SemanticDocumentContext = {
      ...request.semanticContext,
      approvedOperationIds: approvedSet,
    };
    composedPreDispatch = await runComposedIdmlPreDispatchGate({
      request,
      guards: placementGuards,
      docxBuffer,
      docxStat,
      composedIdmlBuffer,
      composedIdmlStat: composedIdmlStatBefore,
      fingerprint,
      effectiveContext: preDispatchContext,
    });
  } else if (placementGuards.overflowLayout !== undefined) {
    await validateDirectDocxOverflowPreDispatch({
      docxBuffer,
      docxSha256: docxStat.sha256,
      targetStoryId: request.targetStoryId,
      guards: placementGuards,
    });
  }

  const runDir = await ensureSafePublishingDirectory(
    workspaceRoot,
    request.options?.outputDir,
    runId,
    request.options?.authorizedOutputRoot,
  );
  const plannedWorkingInddPath = path.join(runDir, request.templateInddPath ? `template-working-${runId}.indd` : `fixture-${runId}.indd`);
  const plannedWorkingIdmlPath = path.join(runDir, `composed-working-${runId}.idml`);
  const plannedDerivativeInddPath = path.join(runDir, `derivative-${runId}.indd`);
  const plannedProofPdfPath = path.join(runDir, `proof-${runId}.pdf`);

  const hostRuntimeJsxPath = path.resolve(request.options?.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH);
  const runnerAppName = request.options?.durableLockOptions?.hostIdentity;
  const runner = request.options?.runner ?? createOsascriptAppleEventRunner({
    hostRuntimeJsxPath,
    ...(runnerAppName ? { appName: runnerAppName } : {}),
    ...(assertDispatchFresh ? { beforeSpawn: createFirstDocumentSpawnFence(assertDispatchFresh) } : {}),
  });

  const recoveryStore = request.options?.recoveryStore ?? new DurableRecoveryStore(workspaceRoot);
  if (await recoveryStore.getJobRecord(request.jobId)) {
    throw new Error('NATIVE_JOB_REPLAY_REFUSED: this job ID already has a durable recovery record');
  }
  const invocationDigest = createHash('sha256').update(canonicalizeUtf8NfcJson({
    jobId: request.jobId,
    actorId: request.approval.actorId,
    operationId: request.approval.operationId,
    operation: request.approval.operation,
    sourceDocxSha256: docxStat.sha256,
    templateInddSha256,
    templateInddPath: request.templateInddPath ?? null,
    ...(composedIdmlSha256 !== null ? { composedIdmlSha256 } : {}),
    targetStoryId: request.targetStoryId,
    expectedVersion: request.expectedVersion,
    planVersion: request.currentPlanVersion,
    documentFingerprint: request.approval.documentFingerprint,
    outputScope: expectedOutputScope,
    expiresAt: request.approval.expiresAt,
    approvalSignature: request.approval.signature,
    claimId: request.admissionClaim!.claimId,
  }), 'utf8').digest('hex');
  // Coordinated executions are uniquely claimed by the transactional authority.
  // Legacy filesystem claims would strand an operation if retirement wins before intent.
  if (!commitDispatchIntent) await claimDurableNativeInvocation(request.jobId, request.approval.operationId, invocationDigest);
  await recoveryStore.recordTransition(request.jobId, 'PENDING', {
    runId,
    runDir,
    workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
    destinationInddPath: plannedDerivativeInddPath,
    destinationPdfPath: plannedProofPdfPath,
    targetStoryId: request.targetStoryId,
    docxSha256: docxStat.sha256,
    expectedVersion: request.expectedVersion,
    details: {
      requestDigest: invocationDigest,
      operationId: request.approval.operationId,
      claimId: request.admissionClaim!.claimId,
    },
  });

  // Persist the intended lock identity before creating its file. If acquisition
  // is interrupted, only the explicit stopped-owner recovery path may retire it.
  const reservedLockId = commitDispatchIntent ? randomUUID() : undefined;
  if (commitDispatchIntent) {
    if (!prepareHostLock || !reservedLockId) throw new Error('ERR_NATIVE_HOST_PREBIND_REQUIRED');
    prepareHostLock({ jobId: request.jobId, hostLockId: reservedLockId, runDir });
  }
  // 2. Wrap execution inside durable cross-process host lock
  return await withDurableHostLock(
    request.jobId,
    async (lock) => {
      await recoveryStore.recordTransition(request.jobId, 'ACQUIRED', {
        runId,
        hostLockId: lock.payload.lockId,
      });

      const escalateHostLockBarrier = async (
        reason: string,
        stage: string,
        extraDetails?: Record<string, unknown>,
      ): Promise<{ escalated: boolean; error?: string }> => {
        try {
          const preservePreflightStep =
            lock.payload.details?.operation === 'preflight-host' && typeof lock.payload.details?.step === 'string';
          const transitionDetails: Record<string, unknown> = {
            error: reason,
            barrierStage: stage,
            ...(preservePreflightStep ? {} : { step: stage }),
            ...extraDetails,
          };
          if (lock.state === 'dispatched' || lock.state === 'response-received') {
            await lock.transitionState('unknown-outcome', transitionDetails);
          }
          if (lock.state === 'unknown-outcome') {
            await lock.transitionState('reconciliation-required', transitionDetails);
          }
          return { escalated: lock.state === 'reconciliation-required' };
        } catch (escalationErr) {
          return {
            escalated: false,
            error: escalationErr instanceof Error ? escalationErr.message : String(escalationErr),
          };
        }
      };

      const recordPostDispatchBarrier = async (params: {
        readonly primaryError: unknown;
        readonly reason: string;
        readonly stage: string;
        readonly recordMetadata?: Parameters<DurableRecoveryStore['recordTransition']>[2];
      }): Promise<PostDispatchBarrierDiagnostics> => {
        let recoveryBarrierPersisted = false;
        let recoveryBarrierError: string | undefined;
        try {
          await recoveryStore.recordTransition(request.jobId, 'UNKNOWN_RECOVERY_BARRIER', params.recordMetadata);
          recoveryBarrierPersisted = true;
        } catch (storeErr) {
          recoveryBarrierError = storeErr instanceof Error ? storeErr.message : String(storeErr);
        }

        let unknownOutcomeNotified = false;
        let unknownOutcomeHookError: string | undefined;
        if (jobLifecycleHooks?.onUnknownOutcome) {
          try {
            await jobLifecycleHooks.onUnknownOutcome({
              jobId: request.jobId,
              error: params.reason,
              stage: params.stage,
            });
            unknownOutcomeNotified = true;
          } catch (hookErr) {
            unknownOutcomeHookError = hookErr instanceof Error ? hookErr.message : String(hookErr);
          }
        }

        const escalation = await escalateHostLockBarrier(params.reason, params.stage, {
          recoveryBarrierPersisted,
          ...(recoveryBarrierError ? { recoveryBarrierError } : {}),
          ...(unknownOutcomeHookError ? { unknownOutcomeHookError } : {}),
        });

        const diagnostics: PostDispatchBarrierDiagnostics = {
          stage: params.stage,
          recoveryBarrierPersisted,
          ...(recoveryBarrierError ? { recoveryBarrierError } : {}),
          unknownOutcomeNotified,
          ...(unknownOutcomeHookError ? { unknownOutcomeHookError } : {}),
          hostLockEscalated: escalation.escalated,
          hostLockStateAfter: lock.state,
          ...(escalation.error ? { hostLockEscalationError: escalation.error } : {}),
        };
        attachBarrierDiagnostics(params.primaryError, diagnostics);
        return diagnostics;
      };

      // A read-only host event can still outlive its caller. Keep the
      // machine-wide lease if its outcome is unknown, just as for a mutation.
      const observeHost = async (stepName: 'preflight-idle-check' | 'preflight-dispatch-check') => {
        const trackedRunner: AppleEventScriptRunner = async input => {
          await lock.transitionState('dispatched', { step: stepName, operation: 'preflight-host' });
          const response = await runner(input);
          await lock.transitionState('response-received', { step: stepName });
          return response;
        };
        return await assertHostIdleAndClean(trackedRunner, { runDir, timeoutMs: 10_000, stepName });
      };
      const recordObservationFailure = async (error: unknown, stage: string) => {
        if (lock.state === 'dispatched') {
          await recordPostDispatchBarrier({
            primaryError: error,
            reason: String(error),
            stage,
            recordMetadata: {
              details: { dispatchEvidence: 'host-preflight-outcome-unknown', hostIdentity: lock.payload.hostIdentity, step: stage, error: String(error) },
            },
          });
        } else {
          await recoveryStore.recordTransition(request.jobId, 'FAILED', {
            details: { dispatchEvidence: 'no-native-document-command-dispatched', step: stage, error: String(error) },
          });
          await jobLifecycleHooks.onFailed({ jobId: request.jobId, error: String(error), stage });
          if (lock.state === 'response-received' || lock.state === 'reserved') {
            try {
              await lock.release('pre-dispatch-refused');
            } catch {
              // Preserve primary pre-dispatch refusal error; fail closed if lock release fails.
            }
          }
        }
      };

      // The coordinator commits its durable intent synchronously while the
      // canonical machine-wide lock is held, before even a read-only host event.
      let coordinatedReceipt: NativeJobDispatchTransitionReceipt | undefined;
      if (commitDispatchIntent) {
        try {
          coordinatedReceipt = assertValidDispatchTransitionReceipt(
            commitDispatchIntent({ jobId: request.jobId, hostLockId: lock.payload.lockId, runDir }),
            request.jobId, lock.payload.lockId,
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
        await recordObservationFailure(error, 'host-preflight');
        throw error;
      }
      const preflightMs = Math.round((performance.now() - startPreflight) * 100) / 100;
      const hostInfo = {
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
        if (lock.state === 'response-received' || lock.state === 'reserved') {
          try {
            await lock.release('pre-dispatch-refused');
          } catch {
            // Preserve primary pre-dispatch error; fail closed if lock release fails.
          }
        }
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
        await recordObservationFailure(error, 'dispatch-preflight');
        throw error;
      }

      // Transition lock state to dispatched and record EXECUTING state
      const initialStepLabel = composedIdmlStatBefore ? 'opening-composed-idml' : 'creating-fixture';
      await lock.transitionState('dispatched', { runId, step: initialStepLabel });
      await recoveryStore.recordTransition(request.jobId, 'EXECUTING', {
        runId,
        workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
        destinationInddPath: plannedDerivativeInddPath,
        destinationPdfPath: plannedProofPdfPath,
        details: { step: initialStepLabel, host: hostInfo },
      });

      // Step B: Create isolated working fixture in runDir (or copy template / composed IDML and open copy)
      const startFixture = performance.now();
      let nativeDocId: number;
      let workingInddPath: string | null = null;
      let workingIdmlCopyStat: FileDigestAndStat | null = null;
      let effectiveStoryId = request.targetStoryId;

      try {
        if (composedIdmlStatBefore) {
          await copyFile(composedIdmlStatBefore.canonicalPath, plannedWorkingIdmlPath);
          workingIdmlCopyStat = await verifyAndHashRegularFile(plannedWorkingIdmlPath);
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
            timeoutMs: request.options?.timeoutMs ?? 15_000,
          });
          if (!openDispatch.parsedResult || !openDispatch.parsedResult.ok) {
            throw new Error(`Composed IDML opening failed: ${String(openDispatch.parsedResult?.error ?? 'unknown')}`);
          }
          nativeDocId = Number(openDispatch.parsedResult.documentId);
          if (!Number.isFinite(nativeDocId)) {
            throw new Error('Composed IDML opening failed: host did not return a valid numeric documentId.');
          }
          workingInddPath = null;
        } else if (request.templateInddPath && templateStatBefore) {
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
            timeoutMs: request.options?.timeoutMs ?? 15_000,
          });
          if (!openDispatch.parsedResult || !openDispatch.parsedResult.ok) {
            throw new Error(`Template opening failed: ${String(openDispatch.parsedResult?.error ?? 'unknown')}`);
          }
          nativeDocId = Number(openDispatch.parsedResult.documentId);
          workingInddPath = String(openDispatch.parsedResult.filePath);
        } else {
          // Create disposable synthetic fixture
          const fixturePath = plannedWorkingInddPath;
          const createDispatch = await runner({
            runDir,
            stepName: '02-create-fixture',
            params: {
              operation: 'create-synthetic-fixture',
              expectedOutputDir: runDir,
              expectedOutputPath: fixturePath,
            },
            timeoutMs: request.options?.timeoutMs ?? 15_000,
          });
          if (!createDispatch.parsedResult.ok) {
            throw new Error(`Synthetic fixture creation failed: ${String(createDispatch.parsedResult.error ?? 'unknown')}`);
          }
          const createReceipt = createDispatch.parsedResult.receipt as { documentId?: string; fullName?: string; storyId?: string } | undefined;
          nativeDocId = Number(createReceipt?.documentId ?? createDispatch.parsedResult.documentId);
          workingInddPath = String(createReceipt?.fullName ?? createDispatch.parsedResult.savedPath);

          if (createReceipt?.storyId && request.targetStoryId === 'auto') {
            effectiveStoryId = createReceipt.storyId;
          }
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
        nativeDocId,
        workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
        details: { step: composedIdmlStatBefore ? 'composed-idml-ready' : 'fixture-ready' },
      });

      const activeStories = request.targetStoryId === 'auto'
        ? new Set([...request.semanticContext.activeStoryIds, effectiveStoryId])
        : request.semanticContext.activeStoryIds;

      const effectiveContext: SemanticDocumentContext = {
        ...request.semanticContext,
        activeStoryIds: activeStories,
        approvedOperationIds: approvedSet,
      };

      await lock.heartbeat({ step: composedIdmlStatBefore ? 'inspecting-composed-pre-save' : 'placing-docx' });

      let placementReceipt: NativeDocxPlacementReceipt | null = null;
      let derivativeReceipt: InddDerivativeReceipt | null = null;
      let pdfReceipt: NativePdfProofReceipt | null = null;
      let preSaveMapping: IdmlToNativeIdentityMapping | null = null;
      let postReopenMapping: IdmlToNativeIdentityMapping | null = null;
      let preSaveTextFidelity: NativeStoryTextFidelityResult | null = null;
      let postReopenTextFidelity: NativeStoryTextFidelityResult | null = null;
      let preSaveTypography: ComposedNativeTypographyVerificationResult | null = null;
      let postReopenTypography: ComposedNativeTypographyVerificationResult | null = null;
      const reopenedHandleRef: { current: { nativeDocumentId: number; filePath: string } | null } = { current: null };
      let placementMs = 0;
      let derivativeSaveMs = 0;
      let pdfExportMs = 0;
      let postCloseCount = 0;
      let closeMs = 0;

      const verifyReopen = composedIdmlStatBefore ? true : (request.options?.verifyReopen ?? true);
      const derivativeRunner: AppleEventScriptRunner = async (input) => {
        const result = await runner(input);
        if (input.stepName === 'reopen-indd-derivative' && result.parsedResult?.ok) {
          const docId = Number(result.parsedResult.documentId);
          if (Number.isFinite(docId)) {
            reopenedHandleRef.current = {
              nativeDocumentId: docId,
              filePath: String(result.parsedResult.filePath ?? plannedDerivativeInddPath),
            };
          }
        }
        return result;
      };

      let pipelineThrew = false;
      try {
        if (composedIdmlStatBefore && composedPreDispatch) {
          // Step C (composed-IDML mode): Pre-save inspection & verification (NEVER call placeDocxIntoNativeStory)
          const startPreSaveInspect = performance.now();
          const preSaveReport = await inspectComposedNativeDocument({
            runDir,
            stepName: '03-inspect-composed-pre-save',
            targetDocument: {
              nativeDocumentId: nativeDocId,
              filePath: null,
            },
            allowUnsaved: true,
            includeStoryContents: true,
            runner,
            timeoutMs: request.options?.timeoutMs,
          });
          if (preSaveReport.document.pageCount < 2) {
            throw new ComposedIdmlVerificationError(
              'NATIVE_COMPOSED_INSPECTION_FAILED',
              `Pre-save native document must have >= 2 pages, got ${preSaveReport.document.pageCount}.`,
            );
          }
          preSaveMapping = buildAndVerifyIdmlToNativeIdentityMapping({
            idmlReport: composedPreDispatch.composedReport,
            nativeReport: preSaveReport,
            expectedStoryId: effectiveStoryId,
            expectedOrderedFrameIds: composedPreDispatch.expectedOrderedFrameIds,
            expectedBlocks: composedPreDispatch.expectedBlocks,
            stage: 'pre-save',
          });
          const preSaveNativeStory = preSaveReport.stories.find((s) => s.id === preSaveMapping!.nativeStoryId);
          preSaveTextFidelity = verifyNativeStoryTextFidelity({
            expectedBlocks: composedPreDispatch.expectedBlocks,
            nativeStoryContents: preSaveNativeStory?.contents ?? null,
          });
          preSaveTypography = verifyComposedNativeTypographyAndFonts({
            nativeReport: preSaveReport,
            targetNativeStoryId: preSaveMapping.nativeStoryId,
            mappedNativeFrameIds: preSaveMapping.frameMappings.map((m) => m.nativeFrameId),
            expectedBlocks: composedPreDispatch.expectedBlocks,
            expectedFontFamilies: composedPreDispatch.effectiveExpectedFontFamilies,
            expectedStyleMetrics: composedPreDispatch.effectiveExpectedStyleMetrics,
          });
          placementMs = Math.round((performance.now() - startPreSaveInspect) * 100) / 100;

          await lock.heartbeat({ step: 'saving-derivative-indd' });

          // Step D: Save + close + reopen derivative INDD, then post-reopen inspection & verification
          const startDerivative = performance.now();
          derivativeReceipt = await produceEditableInddDerivative({
            runDir,
            targetDocument: {
              nativeDocumentId: nativeDocId,
              filePath: null,
            },
            allowUnsavedTarget: true,
            destinationInddPath: plannedDerivativeInddPath,
            allowedFolder: runDir,
            sourceFilesToProtect: [docxStat.canonicalPath, composedIdmlStatBefore.canonicalPath],
            runner: derivativeRunner,
            timeoutMs: request.options?.timeoutMs,
            verifyReopen: true,
          });
          const activeDocHandle = {
            nativeDocumentId: derivativeReceipt.reopenedNativeDocumentId ?? nativeDocId,
            filePath: derivativeReceipt.derivativeInddPath,
          };
          reopenedHandleRef.current = activeDocHandle;

          await lock.heartbeat({ step: 'inspecting-composed-post-reopen' });

          const postReopenReport = await inspectComposedNativeDocument({
            runDir,
            stepName: '06-inspect-composed-post-reopen',
            targetDocument: activeDocHandle,
            allowUnsaved: false,
            includeStoryContents: true,
            runner,
            timeoutMs: request.options?.timeoutMs,
          });
          if (postReopenReport.document.pageCount < 2) {
            throw new ComposedIdmlVerificationError(
              'NATIVE_COMPOSED_INSPECTION_FAILED',
              `Post-reopen native document must have >= 2 pages, got ${postReopenReport.document.pageCount}.`,
            );
          }
          postReopenMapping = buildAndVerifyIdmlToNativeIdentityMapping({
            idmlReport: composedPreDispatch.composedReport,
            nativeReport: postReopenReport,
            expectedStoryId: effectiveStoryId,
            expectedOrderedFrameIds: composedPreDispatch.expectedOrderedFrameIds,
            expectedBlocks: composedPreDispatch.expectedBlocks,
            stage: 'post-reopen',
          });
          const postReopenNativeStory = postReopenReport.stories.find((s) => s.id === postReopenMapping!.nativeStoryId);
          postReopenTextFidelity = verifyNativeStoryTextFidelity({
            expectedBlocks: composedPreDispatch.expectedBlocks,
            nativeStoryContents: postReopenNativeStory?.contents ?? null,
          });
          postReopenTypography = verifyComposedNativeTypographyAndFonts({
            nativeReport: postReopenReport,
            targetNativeStoryId: postReopenMapping.nativeStoryId,
            mappedNativeFrameIds: postReopenMapping.frameMappings.map((m) => m.nativeFrameId),
            expectedBlocks: composedPreDispatch.expectedBlocks,
            expectedFontFamilies: composedPreDispatch.effectiveExpectedFontFamilies,
            expectedStyleMetrics: composedPreDispatch.effectiveExpectedStyleMetrics,
          });
          derivativeSaveMs = Math.round((performance.now() - startDerivative) * 100) / 100;

          await lock.heartbeat({ step: 'exporting-pdf-proof' });

          // Step E: Export & inspect multi-page PDF proof
          const startPdf = performance.now();
          const expectedParagraphs = composedPreDispatch.expectedBlocks.map((b) => b.text);
          if (composedMode === 'live-qualification') {
            pdfReceipt = await exportNativePdfProof({
              runDir,
              targetDocument: activeDocHandle,
              destinationPdfPath: plannedProofPdfPath,
              allowedFolder: runDir,
              pdfExportPreset: approvedPdfExportPreset,
              jobId: request.jobId,
              sourceSha256: docxStat.sha256,
              derivativeSha256: derivativeReceipt.derivativeSha256,
              hostVersion: `${hostInfo.name} ${hostInfo.version}`,
              runner,
              timeoutMs: request.options?.timeoutMs,
              minPageCount: 2,
              expectedTextParagraphs: expectedParagraphs,
              prohibitCustomInspector: true,
              allowDiagnosticFallback: false,
              requireFullCapabilityExtractor: true,
              rejectUnexpectedText: true,
            });
            assertLivePdfQualificationAcceptance(pdfReceipt, expectedParagraphs);
          } else {
            pdfReceipt = await exportNativePdfProof({
              runDir,
              targetDocument: activeDocHandle,
              destinationPdfPath: plannedProofPdfPath,
              allowedFolder: runDir,
              pdfExportPreset: approvedPdfExportPreset,
              jobId: request.jobId,
              sourceSha256: docxStat.sha256,
              derivativeSha256: derivativeReceipt.derivativeSha256,
              hostVersion: `${hostInfo.name} ${hostInfo.version}`,
              runner,
              timeoutMs: request.options?.timeoutMs,
              minPageCount: 2,
              expectedTextParagraphs: expectedParagraphs,
              prohibitCustomInspector: false,
              allowDiagnosticFallback: Boolean(request.options?.allowDiagnosticFallback),
              requireFullCapabilityExtractor: false,
              rejectUnexpectedText: true,
              pdfInspector: request.options?.pdfInspector,
              ...(request.options?.popplerSearchDirs !== undefined
                ? { popplerSearchDirs: request.options.popplerSearchDirs }
                : {}),
            });
          }
          pdfExportMs = Math.round((performance.now() - startPdf) * 100) / 100;
        } else {
          // Step C: Roadmap Task #06 — Native DOCX placement into authorized Story
          const startPlacement = performance.now();
          placementReceipt = await placeDocxIntoNativeStory(
            buildDirectDocxPlacementRequest(
              {
                runDir,
                docxBuffer,
                docxSha256: docxStat.sha256,
                targetDocument: {
                  nativeDocumentId: nativeDocId,
                  filePath: workingInddPath!,
                },
                targetStoryId: effectiveStoryId,
                semanticContext: effectiveContext,
                operationId: request.approvedOperationId,
                runner,
                timeoutMs: request.options?.timeoutMs,
              },
              placementGuards,
            ),
          );
          placementMs = Math.round((performance.now() - startPlacement) * 100) / 100;

          await lock.heartbeat({ step: 'saving-derivative-indd' });

          // Step D: Roadmap Task #07 — Editable INDD derivative production
          const startDerivative = performance.now();
          const destinationInddPath = plannedDerivativeInddPath;
          derivativeReceipt = await produceEditableInddDerivative({
            runDir,
            targetDocument: {
              nativeDocumentId: nativeDocId,
              filePath: workingInddPath!,
            },
            destinationInddPath,
            allowedFolder: runDir,
            sourceFilesToProtect: request.templateInddPath
              ? [docxStat.canonicalPath, request.templateInddPath]
              : [docxStat.canonicalPath],
            runner: derivativeRunner,
            timeoutMs: request.options?.timeoutMs,
            verifyReopen,
          });
          derivativeSaveMs = Math.round((performance.now() - startDerivative) * 100) / 100;

          await lock.heartbeat({ step: 'exporting-pdf-proof' });

          // Step E: Roadmap Task #08 — Native PDF proof export
          const startPdf = performance.now();
          const destinationPdfPath = plannedProofPdfPath;
          const activeDocHandle = {
            nativeDocumentId: derivativeReceipt.reopenedNativeDocumentId ?? nativeDocId,
            filePath: derivativeReceipt.derivativeInddPath,
          };
          pdfReceipt = await exportNativePdfProof({
            runDir,
            targetDocument: activeDocHandle,
            destinationPdfPath,
            allowedFolder: runDir,
            pdfExportPreset: approvedPdfExportPreset,
            jobId: request.jobId,
            sourceSha256: docxStat.sha256,
            derivativeSha256: derivativeReceipt.derivativeSha256,
            hostVersion: `${hostInfo.name} ${hostInfo.version}`,
            runner,
            timeoutMs: request.options?.timeoutMs,
          });
          pdfExportMs = Math.round((performance.now() - startPdf) * 100) / 100;
        }
      } catch (pipelineErr) {
        pipelineThrew = true;
        // Record recovery barrier on pipeline error
        await recordPostDispatchBarrier({
          primaryError: pipelineErr,
          reason: String(pipelineErr),
          stage: 'publishing-pipeline',
          recordMetadata: {
            workingInddPath: composedIdmlStatBefore ? plannedWorkingIdmlPath : plannedWorkingInddPath,
            destinationInddPath: derivativeReceipt?.derivativeInddPath ?? plannedDerivativeInddPath,
            destinationPdfPath: pdfReceipt?.pdfPath ?? plannedProofPdfPath,
            details: { error: String(pipelineErr) },
          },
        });
        throw pipelineErr;
      } finally {
        await lock.heartbeat({ step: 'closing-host-document' }).catch(() => undefined);
        // Step F: Safe Target Document Close
        const startClose = performance.now();
        let closeError: unknown = null;
        try {
          const closeTarget = reopenedHandleRef.current
            ? {
                nativeDocumentId: reopenedHandleRef.current.nativeDocumentId,
                expectedPath: reopenedHandleRef.current.filePath,
                allowUnsaved: false,
              }
            : derivativeReceipt
            ? {
                nativeDocumentId: nativeDocId,
                expectedPath: derivativeReceipt.derivativeInddPath,
                allowUnsaved: false,
              }
            : composedIdmlStatBefore
            ? {
                nativeDocumentId: nativeDocId,
                expectedPath: undefined,
                allowUnsaved: true,
              }
            : {
                nativeDocumentId: nativeDocId,
                expectedPath: workingInddPath ?? undefined,
                allowUnsaved: false,
              };
          const closeReceipt = await safeCloseTargetDocument({
            runDir,
            stepName: 'safe-close-target-document',
            runner,
            expectedNativeDocumentId: closeTarget.nativeDocumentId,
            expectedPath: closeTarget.expectedPath,
            allowUnsaved: closeTarget.allowUnsaved,
            timeoutMs: 10_000,
          });
          postCloseCount = closeReceipt.remainingDocumentCount;
        } catch (closeErr) {
          closeError = closeErr;
        }
        closeMs = Math.round((performance.now() - startClose) * 100) / 100;
        if (closeError) {
          await recordPostDispatchBarrier({
            primaryError: closeError,
            reason: String(closeError),
            stage: 'target-cleanup-outcome-ambiguous',
            recordMetadata: {
              nativeDocId,
              workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
              destinationInddPath: derivativeReceipt?.derivativeInddPath,
              destinationPdfPath: pdfReceipt?.pdfPath,
              details: { error: String(closeError), step: 'target-cleanup-outcome-ambiguous' },
            },
          });
        }
        if (closeError && !pipelineThrew) {
          throw closeError;
        }
      }

      // Verify original template / composed IDML / source DOCX bytes after close
      if (templateStatBefore && request.templateInddPath) {
        let templateStatAfter: FileDigestAndStat;
        try {
          templateStatAfter = await verifyAndHashRegularFile(request.templateInddPath);
        } catch (verifyErr) {
          await recordPostDispatchBarrier({
            primaryError: verifyErr,
            reason: `Post-close template integrity check failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: workingInddPath ?? plannedWorkingInddPath,
              destinationInddPath: derivativeReceipt?.derivativeInddPath,
              destinationPdfPath: pdfReceipt?.pdfPath,
              details: {
                error: String(verifyErr),
                step: 'source-immutability-check',
                target: 'template-indd',
                beforeSha256: templateStatBefore.sha256,
              },
            },
          });
          throw verifyErr;
        }
        if (templateStatAfter.sha256 !== templateStatBefore.sha256) {
          const primaryError = new Error(
            `TEMPLATE MUTATION DETECTED: Source template ${request.templateInddPath} was modified!`,
          );
          await recordPostDispatchBarrier({
            primaryError,
            reason: 'Source template mutated during run.',
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: workingInddPath ?? plannedWorkingInddPath,
              destinationInddPath: derivativeReceipt?.derivativeInddPath,
              destinationPdfPath: pdfReceipt?.pdfPath,
              details: {
                error: 'Source template mutated during run.',
                step: 'source-immutability-check',
                beforeSha256: templateStatBefore.sha256,
                afterSha256: templateStatAfter.sha256,
              },
            },
          });
          throw primaryError;
        }
      }

      let docxStatAfter: FileDigestAndStat | null = null;
      let composedStatAfter: FileDigestAndStat | null = null;
      if (composedIdmlStatBefore && request.composedIdmlPath) {
        try {
          docxStatAfter = await verifyAndHashRegularFile(request.docxPath);
        } catch (verifyErr) {
          await recordPostDispatchBarrier({
            primaryError: verifyErr,
            reason: `Post-close source DOCX integrity check failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: plannedWorkingIdmlPath,
              destinationInddPath: derivativeReceipt?.derivativeInddPath,
              destinationPdfPath: pdfReceipt?.pdfPath,
              details: {
                error: String(verifyErr),
                step: 'source-immutability-check',
                target: 'source-docx',
                beforeSha256: docxStat.sha256,
              },
            },
          });
          throw verifyErr;
        }
        if (docxStatAfter.sha256 !== docxStat.sha256) {
          const primaryError = new Error(
            `SOURCE MUTATION DETECTED: Source DOCX ${request.docxPath} was modified! (before=${docxStat.sha256}, after=${docxStatAfter.sha256})`,
          );
          await recordPostDispatchBarrier({
            primaryError,
            reason: 'Source DOCX mutated during composed IDML run.',
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: plannedWorkingIdmlPath,
              details: { error: 'Source DOCX mutated during composed IDML run.', step: 'source-immutability-check' },
            },
          });
          throw primaryError;
        }
        try {
          composedStatAfter = await verifyAndHashRegularFile(request.composedIdmlPath);
        } catch (verifyErr) {
          await recordPostDispatchBarrier({
            primaryError: verifyErr,
            reason: `Post-close composed IDML integrity check failed: ${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)}`,
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: plannedWorkingIdmlPath,
              destinationInddPath: derivativeReceipt?.derivativeInddPath,
              destinationPdfPath: pdfReceipt?.pdfPath,
              details: {
                error: String(verifyErr),
                step: 'source-immutability-check',
                target: 'composed-idml',
                beforeSha256: composedIdmlStatBefore.sha256,
              },
            },
          });
          throw verifyErr;
        }
        if (composedStatAfter.sha256 !== composedIdmlStatBefore.sha256) {
          const primaryError = new Error(
            `SOURCE MUTATION DETECTED: Composed IDML ${request.composedIdmlPath} was modified! (before=${composedIdmlStatBefore.sha256}, after=${composedStatAfter.sha256})`,
          );
          await recordPostDispatchBarrier({
            primaryError,
            reason: 'Composed IDML mutated during run.',
            stage: 'source-immutability-check',
            recordMetadata: {
              nativeDocId,
              workingInddPath: plannedWorkingIdmlPath,
              details: { error: 'Composed IDML mutated during run.', step: 'source-immutability-check' },
            },
          });
          throw primaryError;
        }
      }

      if (postCloseCount !== 0) {
        const primaryError = new Error(`Host cleanup failed: ${postCloseCount} document(s) remained open after close.`);
        await recordPostDispatchBarrier({
          primaryError,
          reason: `${postCloseCount} document(s) remained open after close.`,
          stage: 'target-cleanup-incomplete',
          recordMetadata: {
            nativeDocId,
            workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
            details: { error: `${postCloseCount} document(s) remained open after close.`, step: 'target-cleanup-incomplete' },
          },
        });
        throw primaryError;
      }

      const composedReady =
        composedIdmlStatBefore !== null &&
        composedPreDispatch !== null &&
        workingIdmlCopyStat !== null &&
        preSaveMapping !== null &&
        postReopenMapping !== null &&
        preSaveTextFidelity !== null &&
        postReopenTextFidelity !== null &&
        preSaveTypography !== null &&
        postReopenTypography !== null &&
        docxStatAfter !== null &&
        composedStatAfter !== null;

      if ((!composedIdmlStatBefore && !placementReceipt) || (composedIdmlStatBefore && !composedReady) || !derivativeReceipt || !pdfReceipt) {
        throw new Error('Publishing pipeline did not complete all stages.');
      }

      const totalMs = Math.round((performance.now() - startTotalMs) * 100) / 100;
      const now = new Date().toISOString();

      // Cryptographic provenance digest
      const provenancePayload = {
        jobId: request.jobId,
        runId,
        host: { name: hostInfo.name, version: hostInfo.version },
        sourceDocxSha256: docxStat.sha256,
        ...(composedIdmlStatBefore ? { composedIdmlSha256: composedIdmlStatBefore.sha256 } : {}),
        targetStoryId: effectiveStoryId,
        derivativeSha256: derivativeReceipt.derivativeSha256,
        pdfSha256: pdfReceipt.pdfSha256,
        proofClassification: pdfReceipt.proofClassification,
        timestamp: now,
      };
      const provenanceDigest = createHash('sha256')
        .update(JSON.stringify(provenancePayload), 'utf8')
        .digest('hex');

      const composedIdmlQualification: ComposedIdmlQualificationSummary | undefined = composedReady
        ? {
            qualificationEvidenceMode:
              composedMode === 'live-qualification'
                ? 'live-poppler-verified'
                : 'synthetic-harness-non-qualification',
            liveQualificationAccepted: composedMode === 'live-qualification',
            composedIdmlPath: composedIdmlStatBefore!.canonicalPath,
            composedIdmlSha256Before: composedIdmlStatBefore!.sha256,
            composedIdmlSha256After: composedStatAfter!.sha256,
            sourceDocxSha256Before: docxStat.sha256,
            sourceDocxSha256After: docxStatAfter!.sha256,
            workingCopyPath: workingIdmlCopyStat!.canonicalPath,
            workingCopySha256: workingIdmlCopyStat!.sha256,
            storyOverwriteBypassed: true,
            preSaveMapping: preSaveMapping!,
            postReopenMapping: postReopenMapping!,
            preSaveTextFidelity: preSaveTextFidelity!,
            postReopenTextFidelity: postReopenTextFidelity!,
            preSaveTypography: preSaveTypography!,
            postReopenTypography: postReopenTypography!,
            pdfPageCount: pdfReceipt.pageCount ?? pdfReceipt.pdfInspection?.pageCount ?? 0,
            pdfTextStatus: pdfReceipt.pdfTextStatus,
            ...(pdfReceipt.extractorTrust !== undefined ? { extractorTrust: pdfReceipt.extractorTrust } : {}),
            ...(pdfReceipt.pdfInspection !== undefined ? { pdfInspection: pdfReceipt.pdfInspection } : {}),
          }
        : undefined;

      const receipt: NativePublishingEngineReceipt = {
        ok: true,
        jobId: request.jobId,
        runId,
        runDir,
        host: {
          name: hostInfo.name,
          version: hostInfo.version,
          preflightDocumentCount: hostInfo.documentCount,
          postCloseDocumentCount: postCloseCount,
        },
        sourceDocx: {
          path: docxStat.canonicalPath,
          sha256: docxStat.sha256,
          sizeBytes: docxStat.sizeBytes,
        },
        placement: composedReady
          ? {
              targetStoryId: effectiveStoryId,
              placedBlockCount: composedPreDispatch!.expectedBlocks.length,
              placedCharacterCount: postReopenTextFidelity!.characterCount,
              placedParagraphCount: postReopenTextFidelity!.paragraphCount,
              textMatchVerified: true,
              overflows: false,
            }
          : {
              targetStoryId: placementReceipt!.targetStoryId,
              placedBlockCount: placementReceipt!.placedBlockCount,
              placedCharacterCount: placementReceipt!.placedCharacterCount,
              placedParagraphCount: placementReceipt!.placedParagraphCount,
              textMatchVerified: placementReceipt!.textMatchVerified,
              overflows: placementReceipt!.overflows,
            },
        derivativeIndd: {
          path: derivativeReceipt.derivativeInddPath,
          sha256: derivativeReceipt.derivativeSha256,
          sizeBytes: derivativeReceipt.derivativeSizeBytes,
          saved: derivativeReceipt.savedStateVerified,
          reopenVerified: derivativeReceipt.reopenVerified,
        },
        pdfProof: {
          path: pdfReceipt.pdfPath,
          sha256: pdfReceipt.pdfSha256,
          sizeBytes: pdfReceipt.pdfSizeBytes,
          classification: pdfReceipt.proofClassification,
          exportPreset: pdfReceipt.pdfExportPreset,
          ...(pdfReceipt.pageCount !== undefined ? { pageCount: pdfReceipt.pageCount } : {}),
          ...(composedReady ? { pdfTextStatus: pdfReceipt.pdfTextStatus } : {}),
          ...(composedReady && pdfReceipt.extractorTrust !== undefined ? { extractorTrust: pdfReceipt.extractorTrust } : {}),
          ...(pdfReceipt.pdfInspection !== undefined ? { pdfInspection: pdfReceipt.pdfInspection } : {}),
          preflightSummary: pdfReceipt.preflightSummary,
        },
        ...(composedIdmlQualification ? { composedIdmlQualification } : {}),
        provenanceDigest,
        jobDispatchReceipt,
        timingsMs: {
          preflightMs,
          fixtureMs,
          placementMs,
          derivativeSaveMs,
          pdfExportMs,
          closeMs,
          totalMs,
        },
        capturedAt: now,
      };

      const manifestPath = path.join(runDir, 'manifest.json');
      await writeFile(
        manifestPath,
        JSON.stringify({ status: 'native-publishing-complete', receipt }, null, 2),
        'utf8',
      );

      // Persist terminal evidence only after the completion manifest exists.
      // A crash before this transition leaves EXECUTING + the dispatched lock,
      // which recovery treats as uncertain until the manifest or operator proof is checked.
      await recoveryStore.recordTransition(request.jobId, 'COMPLETED', {
        workingInddPath: workingInddPath ?? plannedWorkingIdmlPath,
        destinationInddPath: derivativeReceipt.derivativeInddPath,
        destinationPdfPath: pdfReceipt.pdfPath,
        expectedInddSha256: derivativeReceipt.derivativeSha256,
        expectedPdfSha256: pdfReceipt.pdfSha256,
        details: { status: 'complete', runId },
      });
      await lock.transitionState('response-received', { runId, status: 'complete' });
      await jobLifecycleHooks?.onSucceeded?.({
        jobId: request.jobId,
        hostLockId: lock.payload.lockId,
        runDir,
      });

      return receipt;
    },
    {
      ...request.options?.durableLockOptions,
      workspaceRoot,
      lockFilePath: commitDispatchIntent ? COORDINATED_HOST_LOCK_PATH : resolveMachineWideLockFilePath(),
    },
    reservedLockId,
  );
}
