import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { SemanticDocumentContext } from '../../contracts/src/index.ts';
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
  resolveMachineWideLockFilePath,
  withDurableHostLock,
  type DurableHostLockOptions,
} from './durable-host-lock.ts';
import {
  produceEditableInddDerivative,
  type InddDerivativeReceipt,
} from './indd-derivative-service.ts';
import {
  exportNativePdfProof,
  type HonestProofClassification,
  type NativePdfProofReceipt,
} from './pdf-proof-service.ts';
import { assertHostIdleAndClean } from './preflight.ts';
import { DurableRecoveryStore } from './recovery-engine.ts';
import {
  placeDocxIntoNativeStory,
  type NativeDocxPlacementReceipt,
} from './story-placement-service.ts';

export interface NativePublishingEngineOptions {
  readonly workspaceRoot?: string;
  readonly outputDir?: string;
  readonly runId?: string;
  readonly hostRuntimeJsxPath?: string;
  readonly runner?: AppleEventScriptRunner;
  readonly pdfExportPreset?: string;
  readonly timeoutMs?: number;
  readonly durableLockOptions?: DurableHostLockOptions;
  readonly recoveryStore?: DurableRecoveryStore;
}

export interface NativePublishingRequest {
  readonly jobId: string;
  readonly docxPath: string;
  readonly targetStoryId: string;
  readonly semanticContext: SemanticDocumentContext;
  readonly expectedVersion: number;
  readonly currentPlanVersion: number;
  readonly expectedDocumentFingerprint?: string;
  readonly templateInddPath?: string;
  readonly approvedOperationId?: string;
  readonly approval?: NativePublishingApproval;
  readonly options?: NativePublishingEngineOptions;
}

export interface NativePublishingApproval {
  readonly operationId: string;
  readonly documentFingerprint: string;
  readonly targetStoryId: string;
  readonly expectedVersion: number;
  readonly planVersion: number;
  readonly approvedAt: string;
  readonly signature: string;
}

function approvalScope(approval: Omit<NativePublishingApproval, 'signature'>): string {
  return JSON.stringify({ operationId: approval.operationId, documentFingerprint: approval.documentFingerprint,
    targetStoryId: approval.targetStoryId, expectedVersion: approval.expectedVersion,
    planVersion: approval.planVersion, approvedAt: approval.approvedAt });
}

function verifyNativePublishingApproval(approval: NativePublishingApproval | undefined, request: NativePublishingRequest): boolean {
  const key = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  if (!key || !approval) return false;
  const fingerprint = request.expectedDocumentFingerprint ?? request.semanticContext.fingerprint;
  if (approval.operationId !== request.approvedOperationId || approval.documentFingerprint !== fingerprint ||
      approval.targetStoryId !== request.targetStoryId || approval.expectedVersion !== request.expectedVersion ||
      approval.planVersion !== request.currentPlanVersion) return false;
  const approvedAt = Date.parse(approval.approvedAt);
  if (!Number.isFinite(approvedAt) || approvedAt > Date.now() || Date.now() - approvedAt > 15 * 60_000) return false;
  const expected = Buffer.from(createHmac('sha256', key).update(approvalScope(approval)).digest('hex'), 'hex');
  const supplied = Buffer.from(approval.signature, 'hex');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export interface NativePublishingEngineReceipt {
  readonly ok: true;
  readonly jobId: string;
  readonly runId: string;
  readonly runDir: string;
  readonly host: {
    readonly name: string;
    readonly version: string;
    readonly preflightDocumentCount: number;
    readonly postCloseDocumentCount: number;
  };
  readonly sourceDocx: {
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
  };
  readonly placement: {
    readonly targetStoryId: string;
    readonly placedBlockCount: number;
    readonly placedCharacterCount: number;
    readonly placedParagraphCount: number;
    readonly textMatchVerified: boolean;
    readonly overflows: boolean;
  };
  readonly derivativeIndd: {
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly saved: boolean;
  };
  readonly pdfProof: {
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly classification: HonestProofClassification;
    readonly exportPreset: string;
    readonly preflightSummary: {
      readonly hasOverset: boolean;
      readonly oversetStoryIds: readonly string[];
      readonly hasMissingFonts: boolean;
      readonly missingFonts: readonly string[];
    };
  };
  readonly provenanceDigest: string;
  readonly timingsMs: {
    readonly preflightMs: number;
    readonly fixtureMs: number;
    readonly placementMs: number;
    readonly derivativeSaveMs: number;
    readonly pdfExportMs: number;
    readonly closeMs: number;
    readonly totalMs: number;
  };
  readonly capturedAt: string;
}

async function claimDurableNativeInvocation(jobId: string, operationId: string, requestDigest: string): Promise<void> {
  const lockDirectoryPath = path.dirname(resolveMachineWideLockFilePath());
  await mkdir(lockDirectoryPath, { recursive: true, mode: 0o700 });
  const claimsDirectoryPath = path.join(lockDirectoryPath, 'native-job-claims');
  await mkdir(claimsDirectoryPath, { recursive: true, mode: 0o700 });
  const claimsDirectory = await lstat(claimsDirectoryPath);
  if (!claimsDirectory.isDirectory() || claimsDirectory.isSymbolicLink() || (claimsDirectory.mode & 0o077) !== 0) {
    throw new Error('NATIVE_JOB_CLAIM_STORE_UNSAFE: claims directory must be private and non-symlink');
  }

  for (const [claimType, claimValue] of [['job', jobId], ['approval', operationId]] as const) {
    const claimPath = path.join(claimsDirectoryPath, `${claimType}-${createHash('sha256').update(claimValue).digest('hex')}.json`);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(claimPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new Error(`NATIVE_JOB_REPLAY_REFUSED: durable ${claimType} claim already exists`);
      }
      throw error;
    }
    try {
      await handle.writeFile(`${JSON.stringify({ claimType, claimValue, requestDigest, claimedAt: new Date().toISOString() })}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    const directory = await open(claimsDirectoryPath, fsConstants.O_RDONLY);
    try { await directory.sync(); } finally { await directory.close(); }
  }
}

export async function ensureSafePublishingDirectory(
  workspaceRoot: string,
  outputDir?: string,
  runId?: string,
): Promise<string> {
  const resolvedRoot = await realpath(path.resolve(workspaceRoot));
  const publishingRoot = path.join(resolvedRoot, '.local', 'artifacts', 'publishing');
  const ancestors = [
    path.join(resolvedRoot, '.local'),
    path.join(resolvedRoot, '.local', 'artifacts'),
    publishingRoot,
  ];
  for (const dir of ancestors) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  const effectiveRunId = runId ?? `publish-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const targetDir = outputDir ? path.resolve(outputDir) : path.join(publishingRoot, effectiveRunId);

  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  return await realpath(targetDir);
}

export async function executeNativePublishingPipeline(
  request: NativePublishingRequest,
): Promise<NativePublishingEngineReceipt> {
  if (!verifyNativePublishingApproval(request.approval, request)) {
    throw new Error('ONAY_GEREKLI: missing, unverifiable, expired, or scope-mismatched native publishing approval');
  }
  const startTotalMs = performance.now();
  const workspaceRoot = await realpath(path.resolve(request.options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT));
  const runId = request.options?.runId ?? `pub-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const runDir = await ensureSafePublishingDirectory(workspaceRoot, request.options?.outputDir, runId);
  const plannedWorkingInddPath = path.join(runDir, request.templateInddPath ? `template-working-${runId}.indd` : `fixture-${runId}.indd`);
  const plannedDerivativeInddPath = path.join(runDir, `derivative-${runId}.indd`);
  const plannedProofPdfPath = path.join(runDir, `proof-${runId}.pdf`);

  const hostRuntimeJsxPath = path.resolve(request.options?.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH);
  const runner = request.options?.runner ?? createOsascriptAppleEventRunner({ hostRuntimeJsxPath });

  // 1. Verify and hash source DOCX file
  const docxStat = await verifyAndHashRegularFile(request.docxPath);
  const docxBuffer = await readFile(docxStat.canonicalPath);

  const recoveryStore = request.options?.recoveryStore ?? new DurableRecoveryStore(workspaceRoot);
  if (await recoveryStore.getJobRecord(request.jobId)) {
    throw new Error('NATIVE_JOB_REPLAY_REFUSED: this job ID already has a durable recovery record');
  }
  const invocationDigest = createHash('sha256').update(JSON.stringify({
    jobId: request.jobId,
    operationId: request.approval!.operationId,
    sourceDocxSha256: docxStat.sha256,
    templateInddPath: request.templateInddPath ?? null,
    targetStoryId: request.targetStoryId,
    expectedVersion: request.expectedVersion,
    planVersion: request.currentPlanVersion,
    documentFingerprint: request.approval!.documentFingerprint,
    approvalSignature: request.approval!.signature,
  }), 'utf8').digest('hex');
  await claimDurableNativeInvocation(request.jobId, request.approval!.operationId, invocationDigest);
  await recoveryStore.recordTransition(request.jobId, 'PENDING', {
    runId,
    runDir,
    workingInddPath: plannedWorkingInddPath,
    destinationInddPath: plannedDerivativeInddPath,
    destinationPdfPath: plannedProofPdfPath,
    targetStoryId: request.targetStoryId,
    docxSha256: docxStat.sha256,
    expectedVersion: request.expectedVersion,
  });

  // 2. Wrap execution inside durable cross-process host lock
  return await withDurableHostLock(
    request.jobId,
    async (lock) => {
      await recoveryStore.recordTransition(request.jobId, 'ACQUIRED', {
        runId,
        hostLockId: lock.payload.lockId,
      });

      // Step A: Host Preflight (verify idle, responsive, modalState === false, documentCount === 0)
      const startPreflight = performance.now();
      let hostCheck: Awaited<ReturnType<typeof assertHostIdleAndClean>>;
      try {
        hostCheck = await assertHostIdleAndClean(runner, { runDir, timeoutMs: 10_000 });
      } catch (error) {
        await recoveryStore.recordTransition(request.jobId, 'FAILED', {
          details: { dispatchEvidence: 'no-native-command-dispatched', step: 'host-preflight', error: String(error) },
        });
        throw error;
      }
      const preflightMs = Math.round((performance.now() - startPreflight) * 100) / 100;
      const hostInfo = {
        name: hostCheck.hostName,
        version: hostCheck.hostVersion,
        modalState: hostCheck.modalState,
        documentCount: hostCheck.openDocCount,
      };

      // Transition lock state to dispatched and record EXECUTING state
      await lock.transitionState('dispatched', { runId, step: 'creating-fixture' });
      await recoveryStore.recordTransition(request.jobId, 'EXECUTING', {
        runId,
        workingInddPath: plannedWorkingInddPath,
        destinationInddPath: plannedDerivativeInddPath,
        destinationPdfPath: plannedProofPdfPath,
        details: { step: 'creating-fixture', host: hostInfo },
      });

      // Step B: Create isolated working fixture in runDir (or copy template and open copy)
      const startFixture = performance.now();
      let nativeDocId: number;
      let workingInddPath: string;
      let effectiveStoryId = request.targetStoryId;
      let templateStatBefore: FileDigestAndStat | null = null;

      try {
      if (request.templateInddPath) {
        // Source Immutability: hash template before and copy to runDir so source template is never opened for write
        templateStatBefore = await verifyAndHashRegularFile(request.templateInddPath);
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
        await recoveryStore.recordTransition(request.jobId, 'UNKNOWN_RECOVERY_BARRIER', {
          workingInddPath: plannedWorkingInddPath,
          destinationInddPath: plannedDerivativeInddPath,
          destinationPdfPath: plannedProofPdfPath,
          details: { error: String(fixtureError), step: 'fixture-dispatch-outcome-ambiguous' },
        });
        throw fixtureError;
      }
      const fixtureMs = Math.round((performance.now() - startFixture) * 100) / 100;

      await recoveryStore.recordTransition(request.jobId, 'EXECUTING', {
        nativeDocId,
        workingInddPath,
        details: { step: 'fixture-ready' },
      });

      const approvedSet = new Set(request.semanticContext.approvedOperationIds);
      // This ID is admitted only after the signed, exact-scope approval passed
      // verification at pipeline entry above.
      approvedSet.add(request.approval!.operationId);
      const activeStories = request.targetStoryId === 'auto'
        ? new Set([...request.semanticContext.activeStoryIds, effectiveStoryId])
        : request.semanticContext.activeStoryIds;

      const effectiveContext: SemanticDocumentContext = {
        ...request.semanticContext,
        activeStoryIds: activeStories,
        approvedOperationIds: approvedSet,
      };

      await lock.heartbeat({ step: 'placing-docx' });

      let placementReceipt: NativeDocxPlacementReceipt | null = null;
      let derivativeReceipt: InddDerivativeReceipt | null = null;
      let pdfReceipt: NativePdfProofReceipt | null = null;
      let placementMs = 0;
      let derivativeSaveMs = 0;
      let pdfExportMs = 0;
      let postCloseCount = 0;
      let closeMs = 0;

      let pipelineThrew = false;
      try {
        // Step C: Roadmap Task #06 — Native DOCX placement into authorized Story
        const startPlacement = performance.now();
        placementReceipt = await placeDocxIntoNativeStory({
          runDir,
          docxBuffer,
          docxSha256: docxStat.sha256,
          targetDocument: {
            nativeDocumentId: nativeDocId,
            filePath: workingInddPath,
          },
          targetStoryId: effectiveStoryId,
          semanticContext: effectiveContext,
          expectedVersion: request.expectedVersion,
          currentPlanVersion: request.currentPlanVersion,
          expectedDocumentFingerprint: request.expectedDocumentFingerprint,
          operationId: request.approvedOperationId,
          runner,
          timeoutMs: request.options?.timeoutMs,
        });
        placementMs = Math.round((performance.now() - startPlacement) * 100) / 100;

        await lock.heartbeat({ step: 'saving-derivative-indd' });

        // Step D: Roadmap Task #07 — Editable INDD derivative production
        const startDerivative = performance.now();
        const destinationInddPath = plannedDerivativeInddPath;
        derivativeReceipt = await produceEditableInddDerivative({
          runDir,
          targetDocument: {
            nativeDocumentId: nativeDocId,
            filePath: workingInddPath,
          },
          destinationInddPath,
          allowedFolder: runDir,
          sourceFilesToProtect: request.templateInddPath
            ? [docxStat.canonicalPath, request.templateInddPath]
            : [docxStat.canonicalPath],
          runner,
          timeoutMs: request.options?.timeoutMs,
          verifyReopen: false,
        });
        derivativeSaveMs = Math.round((performance.now() - startDerivative) * 100) / 100;

        await lock.heartbeat({ step: 'exporting-pdf-proof' });

        // Step E: Roadmap Task #08 — Native PDF proof export
        const startPdf = performance.now();
        const destinationPdfPath = plannedProofPdfPath;
        pdfReceipt = await exportNativePdfProof({
          runDir,
          targetDocument: {
            nativeDocumentId: nativeDocId,
            filePath: derivativeReceipt.derivativeInddPath,
          },
          destinationPdfPath,
          allowedFolder: runDir,
          pdfExportPreset: request.options?.pdfExportPreset ?? '[High Quality Print]',
          jobId: request.jobId,
          sourceSha256: docxStat.sha256,
          derivativeSha256: derivativeReceipt.derivativeSha256,
          hostVersion: `${hostInfo.name} ${hostInfo.version}`,
          runner,
          timeoutMs: request.options?.timeoutMs,
        });
        pdfExportMs = Math.round((performance.now() - startPdf) * 100) / 100;
      } catch (pipelineErr) {
        pipelineThrew = true;
        // Record recovery barrier on pipeline error
        await recoveryStore.recordTransition(request.jobId, 'UNKNOWN_RECOVERY_BARRIER', {
          workingInddPath: plannedWorkingInddPath,
          destinationInddPath: derivativeReceipt?.derivativeInddPath ?? plannedDerivativeInddPath,
          destinationPdfPath: pdfReceipt?.pdfPath ?? plannedProofPdfPath,
          details: { error: String(pipelineErr) },
        });
        throw pipelineErr;
      } finally {
        await lock.heartbeat({ step: 'closing-host-document' });
        // Step F: Safe Target Document Close
        const startClose = performance.now();
        let closeError: unknown = null;
        try {
          const currentDocPath = derivativeReceipt?.derivativeInddPath ?? workingInddPath;
          const closeReceipt = await safeCloseTargetDocument({
            runDir,
            runner,
            expectedNativeDocumentId: nativeDocId,
            expectedPath: currentDocPath,
            timeoutMs: 10_000,
          });
          postCloseCount = closeReceipt.remainingDocumentCount;
        } catch (closeErr) {
          closeError = closeErr;
        }
        closeMs = Math.round((performance.now() - startClose) * 100) / 100;
        if (closeError) {
          await recoveryStore.recordTransition(request.jobId, 'UNKNOWN_RECOVERY_BARRIER', {
            nativeDocId,
            workingInddPath,
            destinationInddPath: derivativeReceipt?.derivativeInddPath,
            destinationPdfPath: pdfReceipt?.pdfPath,
            details: { error: String(closeError), step: 'target-cleanup-outcome-ambiguous' },
          });
        }
        if (closeError && !pipelineThrew) {
          throw closeError;
        }
      }

      // Verify original template bytes if template was provided
      if (templateStatBefore && request.templateInddPath) {
        const templateStatAfter = await verifyAndHashRegularFile(request.templateInddPath);
        if (templateStatAfter.sha256 !== templateStatBefore.sha256) {
          throw new Error(
            `TEMPLATE MUTATION DETECTED: Source template ${request.templateInddPath} was modified!`,
          );
        }
      }

      if (postCloseCount !== 0) {
        await recoveryStore.recordTransition(request.jobId, 'UNKNOWN_RECOVERY_BARRIER', {
          nativeDocId,
          workingInddPath,
          details: { error: `${postCloseCount} document(s) remained open after close.`, step: 'target-cleanup-incomplete' },
        });
        throw new Error(`Host cleanup failed: ${postCloseCount} document(s) remained open after close.`);
      }
      if (!placementReceipt || !derivativeReceipt || !pdfReceipt) {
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
        targetStoryId: effectiveStoryId,
        derivativeSha256: derivativeReceipt.derivativeSha256,
        pdfSha256: pdfReceipt.pdfSha256,
        proofClassification: pdfReceipt.proofClassification,
        timestamp: now,
      };
      const provenanceDigest = createHash('sha256')
        .update(JSON.stringify(provenancePayload), 'utf8')
        .digest('hex');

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
        placement: {
          targetStoryId: placementReceipt.targetStoryId,
          placedBlockCount: placementReceipt.placedBlockCount,
          placedCharacterCount: placementReceipt.placedCharacterCount,
          placedParagraphCount: placementReceipt.placedParagraphCount,
          textMatchVerified: placementReceipt.textMatchVerified,
          overflows: placementReceipt.overflows,
        },
        derivativeIndd: {
          path: derivativeReceipt.derivativeInddPath,
          sha256: derivativeReceipt.derivativeSha256,
          sizeBytes: derivativeReceipt.derivativeSizeBytes,
          saved: derivativeReceipt.savedStateVerified,
        },
        pdfProof: {
          path: pdfReceipt.pdfPath,
          sha256: pdfReceipt.pdfSha256,
          sizeBytes: pdfReceipt.pdfSizeBytes,
          classification: pdfReceipt.proofClassification,
          exportPreset: pdfReceipt.pdfExportPreset,
          preflightSummary: pdfReceipt.preflightSummary,
        },
        provenanceDigest,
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
        workingInddPath,
        destinationInddPath: derivativeReceipt.derivativeInddPath,
        destinationPdfPath: pdfReceipt.pdfPath,
        expectedInddSha256: derivativeReceipt.derivativeSha256,
        expectedPdfSha256: pdfReceipt.pdfSha256,
        details: { status: 'complete', runId },
      });
      await lock.transitionState('response-received', { runId, status: 'complete' });

      return receipt;
    },
    {
      ...request.options?.durableLockOptions,
      workspaceRoot,
      lockFilePath: resolveMachineWideLockFilePath(),
    },
  );
}
