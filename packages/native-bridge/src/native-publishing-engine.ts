import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import type { SemanticDocumentContext } from '../../contracts/src/index.ts';
import {
  createOsascriptAppleEventRunner,
  DEFAULT_HOST_RUNTIME_JSX_PATH,
  DEFAULT_WORKSPACE_ROOT,
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
} from './appleevent-runner.ts';
import {
  acquireDurableHostLock,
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
  readonly options?: NativePublishingEngineOptions;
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
  const startTotalMs = performance.now();
  const workspaceRoot = await realpath(path.resolve(request.options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT));
  const runId = request.options?.runId ?? `pub-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const runDir = await ensureSafePublishingDirectory(workspaceRoot, request.options?.outputDir, runId);

  const hostRuntimeJsxPath = path.resolve(request.options?.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH);
  const runner = request.options?.runner ?? createOsascriptAppleEventRunner({ hostRuntimeJsxPath });

  // 1. Verify and hash source DOCX file
  const docxStat = await verifyAndHashRegularFile(request.docxPath);
  const docxBuffer = await readFile(docxStat.canonicalPath);

  // 2. Wrap execution inside durable cross-process host lock
  return await withDurableHostLock(
    request.jobId,
    async (lock) => {
      // Step A: Host Preflight (modalState === false, documentCount === 0)
      const startPreflight = performance.now();
      const preflightDispatch = await runner({
        runDir,
        stepName: '01-preflight',
        params: { operation: 'preflight-host' },
        timeoutMs: 10_000,
      });
      const preflightResult = preflightDispatch.parsedResult;
      if (!preflightResult || !preflightResult.ok) {
        throw new Error(`Host preflight failed: ${String(preflightResult?.error ?? 'unknown')}`);
      }
      const hostInfo = preflightResult.host as {
        name: string;
        version: string;
        modalState: boolean;
        documentCount: number;
      };
      if (hostInfo.modalState) {
        throw new Error('Refusing publish: Adobe InDesign host is currently in a modal state.');
      }
      if (hostInfo.documentCount !== 0) {
        throw new Error(
          `Refusing publish: Adobe InDesign host has ${hostInfo.documentCount} open document(s); zero open documents required to protect user work.`,
        );
      }
      const preflightMs = Math.round((performance.now() - startPreflight) * 100) / 100;

      // Transition lock state to dispatched
      await lock.transitionState('dispatched', { runId, step: 'creating-fixture' });

      // Step B: Create isolated working fixture in runDir (or open template copy)
      const startFixture = performance.now();
      let nativeDocId: number;
      let workingInddPath: string;
      let effectiveStoryId = request.targetStoryId;

      if (request.templateInddPath) {
        // Open designated template copy
        const openDispatch = await runner({
          runDir,
          stepName: '02-open-template',
          params: {
            operation: 'open-target-document',
            filePath: request.templateInddPath,
            allowedFolder: path.dirname(request.templateInddPath),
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
        const fixturePath = path.join(runDir, `fixture-${runId}.indd`);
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
      const fixtureMs = Math.round((performance.now() - startFixture) * 100) / 100;

      const effectiveContext: SemanticDocumentContext = request.targetStoryId === 'auto'
        ? {
            ...request.semanticContext,
            activeStoryIds: new Set([...request.semanticContext.activeStoryIds, effectiveStoryId]),
          }
        : request.semanticContext;

      await lock.heartbeat({ step: 'placing-docx' });

      let placementReceipt: NativeDocxPlacementReceipt | null = null;
      let derivativeReceipt: InddDerivativeReceipt | null = null;
      let pdfReceipt: NativePdfProofReceipt | null = null;
      let placementMs = 0;
      let derivativeSaveMs = 0;
      let pdfExportMs = 0;
      let postCloseCount = 0;
      let closeMs = 0;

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
          runner,
          timeoutMs: request.options?.timeoutMs,
        });
        placementMs = Math.round((performance.now() - startPlacement) * 100) / 100;

        await lock.heartbeat({ step: 'saving-derivative-indd' });

        // Step D: Roadmap Task #07 — Editable INDD derivative production
        const startDerivative = performance.now();
        const destinationInddPath = path.join(runDir, `derivative-${runId}.indd`);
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
        const destinationPdfPath = path.join(runDir, `proof-${runId}.pdf`);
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
      } finally {
        await lock.heartbeat({ step: 'closing-host-document' });
        // Step F: Clean host teardown
        const startClose = performance.now();
        try {
          const closeDispatch = await runner({
            runDir,
            stepName: '05-close-document',
            params: {
              operation: 'close-target-document',
              expectedNativeDocumentId: nativeDocId,
            },
            timeoutMs: 10_000,
          });
          postCloseCount = Number(closeDispatch.parsedResult.remainingDocumentCount ?? 0);
        } catch (_closeErr) {
          // ignore close error if prior step threw
        }
        closeMs = Math.round((performance.now() - startClose) * 100) / 100;
      }

      if (postCloseCount !== 0) {
        throw new Error(`Host cleanup failed: ${postCloseCount} document(s) remained open after close.`);
      }
      if (!placementReceipt || !derivativeReceipt || !pdfReceipt) {
        throw new Error('Publishing pipeline did not complete all stages.');
      }

      // Transition lock state to response-received
      await lock.transitionState('response-received', { runId, status: 'complete' });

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

      return receipt;
    },
    {
      workspaceRoot,
      ...request.options?.durableLockOptions,
    },
  );
}
