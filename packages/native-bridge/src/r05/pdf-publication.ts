import { z } from 'zod';
import { separateContentsRows } from './pdf-contents.ts';
import { verifyAndHashRegularFile } from '../appleevent-runner.ts';
import {
  PDF_EXTRACTION_NORMALIZATION_CONTRACT,
  PdfProofExportError,
  type NativePdfProofReceipt,
  type NativePdfProofRequest,
  type PdfExtractorTrust,
  type PdfInspectionRawResult,
  type PdfInspectionSummary,
  type PdfTextCoverageResult,
  type PdfTextStatus,
} from './contracts.ts';
import { hasAuthenticatedPopplerBrand, inspectExportedPdfFile } from './pdf-inspector.ts';
import { buildNativePdfProofReceipt, extractAndGuardPreflightSummary } from './pdf-provenance.ts';
import { normalizeRenderedFootnoteLabels, verifyOrderedPdfTextCoverage } from './pdf-text-coverage.ts';

interface EvaluatedPdfInspection {
  readonly pdfInspection: PdfInspectionSummary;
  readonly extractorTrust: PdfExtractorTrust;
  readonly pdfTextStatus: PdfTextStatus;
  readonly inspectedPageCount: number;
}

function assertCustomInspectorPolicy(request: NativePdfProofRequest): void {
  if (request.prohibitCustomInspector === true) {
    if (request.pdfInspector !== undefined || request.popplerSearchDirs !== undefined) {
      throw new PdfProofExportError(
        'PDF_INSPECTOR_INJECTION_FORBIDDEN',
        'Custom PDF inspector or custom Poppler search directory injection is forbidden in live qualification mode.',
      );
    }
    if (request.allowDiagnosticFallback === true) {
      throw new PdfProofExportError(
        'PDF_FALLBACK_DISALLOWED_FOR_QUALIFICATION',
        'Diagnostic pure-Node PDF fallback is forbidden when prohibitCustomInspector is true.',
      );
    }
  }
}

async function inspectAndEvaluateExportedPdf(
  request: NativePdfProofRequest,
  canonicalPdfPath: string,
  nativeReportedPageCount: number | undefined,
): Promise<EvaluatedPdfInspection> {
  const allowDiagnosticFallback = request.allowDiagnosticFallback ?? false;
  const requireFullCapabilityExtractor =
    request.requireFullCapabilityExtractor ??
    (request.minPageCount !== undefined ||
      request.expectedTextParagraphs !== undefined ||
      request.prohibitCustomInspector === true);

  let inspected: PdfInspectionRawResult;
  try {
    inspected = request.pdfInspector
      ? await request.pdfInspector(canonicalPdfPath)
      : await inspectExportedPdfFile(canonicalPdfPath, {
          allowDiagnosticFallback,
          ...(request.popplerSearchDirs !== undefined ? { searchDirs: request.popplerSearchDirs } : {}),
        });
  } catch (error) {
    if (error instanceof PdfProofExportError) {
      throw error;
    }
    throw new PdfProofExportError(
      'PDF_INSPECTION_FAILED',
      `PDF inspection failed for "${canonicalPdfPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (
    inspected.extractionMethod === 'node-pdf-structural-fallback' &&
    requireFullCapabilityExtractor &&
    !allowDiagnosticFallback
  ) {
    throw new PdfProofExportError(
      'PDF_FALLBACK_DISALLOWED_FOR_QUALIFICATION',
      'Pure-Node structural PDF fallback is disallowed when requireFullCapabilityExtractor is true and allowDiagnosticFallback is false.',
    );
  }

  const isAuthenticatedPoppler =
    request.pdfInspector === undefined &&
    request.popplerSearchDirs === undefined &&
    hasAuthenticatedPopplerBrand(inspected);

  const extractorTrust: PdfExtractorTrust = isAuthenticatedPoppler
    ? 'full-capability-poppler'
    : inspected.extractionMethod === 'node-pdf-structural-fallback'
      ? 'diagnostic-node-fallback'
      : 'custom-pdf-inspector';

  const perPageCharCounts = inspected.pagesText.map((pageText) => pageText.replace(/\s+/g, '').length);
  const nonEmptyPageCount = perPageCharCounts.filter((count) => count > 0).length;

  if (request.minPageCount !== undefined) {
    if (
      (nativeReportedPageCount !== undefined && nativeReportedPageCount < request.minPageCount) ||
      inspected.pageCount < request.minPageCount ||
      nonEmptyPageCount < request.minPageCount
    ) {
      throw new PdfProofExportError(
        'PDF_INSUFFICIENT_PAGES',
        `Exported PDF failed minPageCount=${request.minPageCount} check (nativePageCount=${String(nativeReportedPageCount ?? 'n/a')}, inspectedPageCount=${inspected.pageCount}, nonEmptyPageCount=${nonEmptyPageCount}).`,
      );
    }
  }

  let pdfTextStatus: PdfTextStatus = 'PDF_TEXT_UNVERIFIED';
  let coverageResult: PdfTextCoverageResult | undefined;
  let orderedCoveragePassed = false;
  if (request.expectedTextParagraphs !== undefined) {
    if (request.expectedTextParagraphs.length === 0) {
      throw new PdfProofExportError(
        'PDF_TEXT_COVERAGE_FAILED',
        'Exported PDF ordered text coverage failed: expectedTextParagraphs must be non-empty.',
      );
    }
    const editorialPages = separateContentsRows(inspected.pagesText, request.reopenedContents);
    const supplementalStreams = [...(request.expectedTextBoxParagraphGroups ?? [])];
    if (request.expectedEndnoteParagraphs?.length) supplementalStreams.push(request.expectedEndnoteParagraphs);
    if (request.expectedFootnoteParagraphs?.length) supplementalStreams.push(request.expectedFootnoteParagraphs);
    coverageResult = verifyOrderedPdfTextCoverage({
      pagesText: request.inlineFootnoteAnchors?.length
        ? normalizeRenderedFootnoteLabels(editorialPages, request.inlineFootnoteAnchors)
        : editorialPages,
      expectedTextParagraphs: request.expectedTextParagraphs,
      rejectUnexpectedText: request.rejectUnexpectedText,
    }, supplementalStreams);
    orderedCoveragePassed = true;
    if (extractorTrust === 'full-capability-poppler') {
      pdfTextStatus = 'PDF_TEXT_VERIFIED';
    }
  }

  const textCoverageVerified =
    orderedCoveragePassed &&
    extractorTrust === 'full-capability-poppler' &&
    pdfTextStatus === 'PDF_TEXT_VERIFIED';

  const pdfInspection: PdfInspectionSummary = {
    pageCount: inspected.pageCount,
    nonEmptyPageCount,
    perPageCharCounts,
    extractionMethod: inspected.extractionMethod,
    normalizationContract: PDF_EXTRACTION_NORMALIZATION_CONTRACT,
    extractorTrust,
    pdfTextStatus,
    orderedCoveragePassed,
    textCoverageVerified,
    perBlockPageIndices: coverageResult?.perBlockPageIndices ?? [],
    perPageBlockIndices: coverageResult?.perPageBlockIndices ?? inspected.pagesText.map(() => []),
    missingParagraphIndices: coverageResult?.missingParagraphIndices ?? [],
    reorderedParagraphIndices: coverageResult?.reorderedParagraphIndices ?? [],
    duplicatedParagraphIndices: coverageResult?.duplicatedParagraphIndices ?? [],
    unexpectedTextSegments: coverageResult?.unexpectedTextSegments ?? [],
    ambiguousMatches: coverageResult?.ambiguousMatches ?? [],
  };

  return {
    pdfInspection,
    extractorTrust,
    pdfTextStatus,
    inspectedPageCount: inspected.pageCount,
  };
}

async function verifiedContinuation(request: NativePdfProofRequest, proof: NativePdfProofReceipt, raw: unknown) {
  const { filePath, nativeDocumentId } = request.targetDocument;
  const reply = z.object({
    documentId: z.literal(String(nativeDocumentId)), outputPath: z.literal(request.destinationPdfPath),
    continuation: z.object({
      ok: z.literal(true), operation: z.literal('open-target-document'), saved: z.literal(true), modified: z.literal(false),
      documentId: z.string().regex(/^[1-9][0-9]*$/), filePath: z.literal(filePath), pageCount: z.number().int().positive(),
    }),
  }).safeParse(raw);
  if (!reply.success || reply.data.continuation.pageCount !== proof.pageCount) {
    throw new PdfProofExportError('PDF_EXPORT_FAILED', 'Revision baseline could not be reopened after proof export.');
  }
  const current = await verifyAndHashRegularFile(filePath);
  if (current.canonicalPath !== filePath || current.sha256 !== request.derivativeSha256) {
    throw new PdfProofExportError('PDF_EXPORT_FAILED', 'Revision baseline changed during proof export.');
  }
  return { ...proof, continuationDocumentId: reply.data.continuation.documentId };
}

export async function exportNativePdfProof(
  request: NativePdfProofRequest,
): Promise<NativePdfProofReceipt> {
  assertCustomInspectorPolicy(request);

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
      ...(request.prepareRevision ? { prepareRevision: true } : {}),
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

  // 3. Preflight summary extraction & fail-closed unmeasurable overset guard (R14-04)
  const preflightSummary = extractAndGuardPreflightSummary(exportResult.preflightSummary);

  const nativeReportedPageCount =
    typeof exportResult.pageCount === 'number' && Number.isFinite(exportResult.pageCount)
      ? exportResult.pageCount
      : undefined;

  // 4. Conditional multi-page & ordered text-coverage PDF inspection
  const shouldInspectPdf =
    request.minPageCount !== undefined ||
    request.expectedTextParagraphs !== undefined ||
    request.pdfInspector !== undefined ||
    request.popplerSearchDirs !== undefined;

  let pdfInspection: PdfInspectionSummary | undefined;
  let extractorTrust: PdfExtractorTrust | undefined;
  let pdfTextStatus: PdfTextStatus = 'PDF_TEXT_UNVERIFIED';
  let resolvedPageCount = nativeReportedPageCount;

  if (shouldInspectPdf) {
    const evaluated = await inspectAndEvaluateExportedPdf(
      request,
      pdfStat.canonicalPath,
      nativeReportedPageCount,
    );
    pdfInspection = evaluated.pdfInspection;
    extractorTrust = evaluated.extractorTrust;
    pdfTextStatus = evaluated.pdfTextStatus;
    if (resolvedPageCount === undefined) {
      resolvedPageCount = evaluated.inspectedPageCount;
    }
  }

  // 5. Assemble honest proof receipt & provenance digest
  const proof = buildNativePdfProofReceipt({
    jobId: request.jobId,
    hostVersion: request.hostVersion,
    sourceSha256: request.sourceSha256,
    derivativeSha256: request.derivativeSha256,
    pdfStat,
    preset,
    reportedExportPreset: exportResult.pdfExportPreset,
    pdfTextStatus,
    extractorTrust,
    resolvedPageCount,
    pdfInspection,
    preflightSummary,
    durationMs: exportDispatch.durationMs,
    reportedCapturedAt: exportResult.capturedAt,
  });
  return request.prepareRevision ? verifiedContinuation(request, proof, exportResult) : proof;
}
