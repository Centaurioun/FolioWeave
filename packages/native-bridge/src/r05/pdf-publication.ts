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

function verifySupplementalPdfText(pagesText: readonly string[], request: NativePdfProofRequest) {
  const streams = [...(request.expectedTextBoxParagraphGroups ?? [])];
  if (request.expectedFootnoteParagraphs?.length) streams.push(request.expectedFootnoteParagraphs);
  for (const expectedTextParagraphs of streams) {
    verifyOrderedPdfTextCoverage({ pagesText, expectedTextParagraphs, rejectUnexpectedText: false });
  }
}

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
    coverageResult = verifyOrderedPdfTextCoverage({
      pagesText: request.inlineFootnoteAnchors?.length
        ? normalizeRenderedFootnoteLabels(inspected.pagesText, request.inlineFootnoteAnchors)
        : inspected.pagesText,
      expectedTextParagraphs: request.expectedTextParagraphs,
      rejectUnexpectedText: request.rejectUnexpectedText,
    });
    verifySupplementalPdfText(inspected.pagesText, request);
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
  return buildNativePdfProofReceipt({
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
}
