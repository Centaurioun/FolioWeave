import { performance } from 'node:perf_hooks';
import type { SemanticDocumentContext } from '../../../contracts/src/r14/edit-operations.ts';
import type {
  AppleEventScriptRunner,
  FileDigestAndStat,
} from '../appleevent-runner.ts';
import { produceEditableInddDerivative } from '../indd-derivative-service.ts';
import type { NativePublishingRequest } from '../native-publishing-admission.ts';
import { exportNativePdfProof } from '../pdf-proof-service.ts';
import {
  buildDirectDocxPlacementRequest,
  type ExhaustivePlacementGuardFields,
} from '../placement-guard-builder.ts';
import { placeDocxIntoNativeStory } from '../story-placement-service.ts';
import type {
  AcquiredDurableHostLock,
  HostPreflightSummary,
  PublishingStageMutableState,
} from './stage-types.ts';

export async function runDocxPlacementPublishingStage(params: {
  readonly request: NativePublishingRequest;
  readonly lock: AcquiredDurableHostLock;
  readonly runner: AppleEventScriptRunner;
  readonly derivativeRunner: AppleEventScriptRunner;
  readonly runDir: string;
  readonly docxBuffer: Buffer;
  readonly docxStat: FileDigestAndStat;
  readonly nativeDocId: number;
  readonly workingInddPath: string;
  readonly effectiveStoryId: string;
  readonly effectiveContext: SemanticDocumentContext;
  readonly placementGuards: ExhaustivePlacementGuardFields;
  readonly hostInfo: HostPreflightSummary;
  readonly approvedPdfExportPreset: string;
  readonly verifyReopen: boolean;
  readonly plannedDerivativeInddPath: string;
  readonly plannedProofPdfPath: string;
  readonly state: PublishingStageMutableState;
}): Promise<void> {
  const {
    request,
    lock,
    runner,
    derivativeRunner,
    runDir,
    docxBuffer,
    docxStat,
    nativeDocId,
    workingInddPath,
    effectiveStoryId,
    effectiveContext,
    placementGuards,
    hostInfo,
    approvedPdfExportPreset,
    verifyReopen,
    plannedDerivativeInddPath,
    plannedProofPdfPath,
    state,
  } = params;

  // Step C: Roadmap Task #06 — Native DOCX placement into authorized Story
  const startPlacement = performance.now();
  state.placementReceipt = await placeDocxIntoNativeStory(
    buildDirectDocxPlacementRequest(
      {
        runDir,
        docxBuffer,
        docxSha256: docxStat.sha256,
        targetDocument: {
          nativeDocumentId: nativeDocId,
          filePath: workingInddPath,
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
  state.placementMs = Math.round((performance.now() - startPlacement) * 100) / 100;

  await lock.heartbeat({ step: 'saving-derivative-indd' });

  // Step D: Roadmap Task #07 — Editable INDD derivative production
  const startDerivative = performance.now();
  state.derivativeReceipt = await produceEditableInddDerivative({
    runDir,
    targetDocument: {
      nativeDocumentId: nativeDocId,
      filePath: workingInddPath,
    },
    destinationInddPath: plannedDerivativeInddPath,
    allowedFolder: runDir,
    sourceFilesToProtect: request.templateInddPath
      ? [docxStat.canonicalPath, request.templateInddPath]
      : [docxStat.canonicalPath],
    runner: derivativeRunner,
    timeoutMs: request.options?.timeoutMs,
    verifyReopen,
  });
  state.derivativeSaveMs = Math.round((performance.now() - startDerivative) * 100) / 100;

  await lock.heartbeat({ step: 'exporting-pdf-proof' });

  // Step E: Roadmap Task #08 — Native PDF proof export
  const startPdf = performance.now();
  const activeDocHandle = {
    nativeDocumentId: state.derivativeReceipt.reopenedNativeDocumentId ?? nativeDocId,
    filePath: state.derivativeReceipt.derivativeInddPath,
  };
  state.pdfReceipt = await exportNativePdfProof({
    runDir,
    targetDocument: activeDocHandle,
    destinationPdfPath: plannedProofPdfPath,
    allowedFolder: runDir,
    pdfExportPreset: approvedPdfExportPreset,
    jobId: request.jobId,
    sourceSha256: docxStat.sha256,
    derivativeSha256: state.derivativeReceipt.derivativeSha256,
    hostVersion: `${hostInfo.name} ${hostInfo.version}`,
    runner,
    timeoutMs: request.options?.timeoutMs,
  });
  state.pdfExportMs = Math.round((performance.now() - startPdf) * 100) / 100;
}
