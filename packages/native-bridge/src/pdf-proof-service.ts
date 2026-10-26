import { createHash } from 'node:crypto';
import {
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
} from './appleevent-runner.ts';

export type HonestProofClassification = 'native-produced-unreviewed';

export interface NativePdfProofRequest {
  readonly runDir: string;
  readonly targetDocument: {
    readonly nativeDocumentId: number;
    readonly filePath: string;
  };
  readonly destinationPdfPath: string;
  readonly allowedFolder: string;
  readonly pdfExportPreset?: string;
  readonly jobId: string;
  readonly sourceSha256: string;
  readonly derivativeSha256: string;
  readonly hostVersion?: string;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
}

export interface NativePdfProofReceipt {
  readonly ok: true;
  readonly pdfPath: string;
  readonly pdfSha256: string;
  readonly pdfSizeBytes: number;
  readonly pdfInode: number;
  readonly pdfDevice: number;
  readonly proofClassification: HonestProofClassification;
  readonly pdfExportPreset: string;
  readonly preflightSummary: {
    readonly hasOverset: boolean;
    readonly oversetStoryIds: readonly string[];
    readonly hasMissingFonts: boolean;
    readonly missingFonts: readonly string[];
  };
  readonly provenance: {
    readonly jobId: string;
    readonly hostVersion: string;
    readonly sourceSha256: string;
    readonly derivativeSha256: string;
    readonly pdfSha256: string;
    readonly exportPreset: string;
    readonly proofClassification: HonestProofClassification;
    readonly timestamp: string;
    readonly receiptDigest: string;
  };
  readonly durationMs: number;
  readonly capturedAt: string;
}

export class PdfProofExportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'PdfProofExportError';
    this.code = code;
  }
}

export async function exportNativePdfProof(
  request: NativePdfProofRequest,
): Promise<NativePdfProofReceipt> {
  const preset = request.pdfExportPreset ?? '[High Quality Print]';

  // 1. Dispatch export-pdf-proof to InDesign host
  const exportDispatch = await request.runner({
    runDir: request.runDir,
    stepName: 'export-pdf-proof',
    params: {
      operation: 'export-pdf-proof',
      expectedNativeDocumentId: request.targetDocument.nativeDocumentId,
      expectedPath: request.targetDocument.filePath,
      destinationPath: request.destinationPdfPath,
      allowedFolder: request.allowedFolder,
      pdfExportPreset: preset,
    },
    timeoutMs: request.timeoutMs ?? 20_000,
  });

  const exportResult = exportDispatch.parsedResult;
  if (!exportResult || !exportResult.ok) {
    throw new PdfProofExportError(
      'PDF_EXPORT_FAILED',
      String(exportResult?.error ?? 'Failed to export native PDF proof from InDesign host'),
    );
  }

  // 2. Independent on-disk verification of the exported PDF file
  const pdfStat = await verifyAndHashRegularFile(request.destinationPdfPath);
  if (pdfStat.sizeBytes === 0) {
    throw new PdfProofExportError('PDF_EMPTY_FILE', `Exported PDF file has 0 bytes at ${request.destinationPdfPath}`);
  }

  // 3. Preflight summary extraction
  const rawPreflight = (exportResult.preflightSummary ?? {}) as Record<string, any>;
  const preflightSummary = {
    hasOverset: Boolean(rawPreflight.hasOverset),
    oversetStoryIds: Array.isArray(rawPreflight.oversetStoryIds) ? rawPreflight.oversetStoryIds.map(String) : [],
    hasMissingFonts: Boolean(rawPreflight.hasMissingFonts),
    missingFonts: Array.isArray(rawPreflight.missingFonts) ? rawPreflight.missingFonts.map(String) : [],
  };

  // 4. Honest proof classification: strictly "native-produced-unreviewed"
  const proofClassification: HonestProofClassification = 'native-produced-unreviewed';
  const now = new Date().toISOString();
  const hostVersion = request.hostVersion ?? 'Adobe InDesign (Native Host)';

  // Build provenance receipt digest
  const receiptPayload = {
    jobId: request.jobId,
    hostVersion,
    sourceSha256: request.sourceSha256,
    derivativeSha256: request.derivativeSha256,
    pdfSha256: pdfStat.sha256,
    exportPreset: preset,
    proofClassification,
    preflightSummary,
    timestamp: now,
  };
  const receiptDigest = createHash('sha256').update(JSON.stringify(receiptPayload), 'utf8').digest('hex');

  return {
    ok: true,
    pdfPath: pdfStat.canonicalPath,
    pdfSha256: pdfStat.sha256,
    pdfSizeBytes: pdfStat.sizeBytes,
    pdfInode: pdfStat.inode,
    pdfDevice: pdfStat.device,
    proofClassification,
    pdfExportPreset: String(exportResult.pdfExportPreset ?? preset),
    preflightSummary,
    provenance: {
      jobId: request.jobId,
      hostVersion,
      sourceSha256: request.sourceSha256,
      derivativeSha256: request.derivativeSha256,
      pdfSha256: pdfStat.sha256,
      exportPreset: preset,
      proofClassification,
      timestamp: now,
      receiptDigest,
    },
    durationMs: exportDispatch.durationMs,
    capturedAt: String(exportResult.capturedAt ?? now),
  };
}
