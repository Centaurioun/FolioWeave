import { createHash } from 'node:crypto';
import type { FileDigestAndStat } from '../appleevent-runner.ts';
import {
  PdfProofExportError,
  type HonestProofClassification,
  type NativePdfProofReceipt,
  type PdfExtractorTrust,
  type PdfInspectionSummary,
  type PdfTextStatus,
} from './contracts.ts';

export type PreflightSummary = NativePdfProofReceipt['preflightSummary'];

export function extractAndGuardPreflightSummary(rawPreflightInput: unknown): PreflightSummary {
  const rawPreflight = (rawPreflightInput ?? {}) as Record<string, any>;
  const oversetStoryIds = Array.isArray(rawPreflight.oversetStoryIds) ? rawPreflight.oversetStoryIds.map(String) : [];
  const oversetFrameIds = Array.isArray(rawPreflight.oversetFrameIds) ? rawPreflight.oversetFrameIds.map(String) : [];
  const unmeasurableOversetStoryIds = Array.isArray(rawPreflight.unmeasurableOversetStoryIds)
    ? rawPreflight.unmeasurableOversetStoryIds.map(String)
    : [];
  const unmeasurableOversetFrameIds = Array.isArray(rawPreflight.unmeasurableOversetFrameIds)
    ? rawPreflight.unmeasurableOversetFrameIds.map(String)
    : [];
  const preflightSummary: PreflightSummary = {
    hasOverset: Boolean(rawPreflight.hasOverset),
    oversetStoryIds,
    oversetFrameIds,
    unmeasurableOversetStoryIds,
    unmeasurableOversetFrameIds,
    hasMissingFonts: Boolean(rawPreflight.hasMissingFonts),
    missingFonts: Array.isArray(rawPreflight.missingFonts) ? rawPreflight.missingFonts.map(String) : [],
  };

  if (unmeasurableOversetStoryIds.length > 0 || unmeasurableOversetFrameIds.length > 0) {
    throw new PdfProofExportError(
      'PDF_OVERSET_UNMEASURABLE',
      `Native PDF preflight reported unmeasurable overset state (stories=[${unmeasurableOversetStoryIds.join(', ')}], frames=[${unmeasurableOversetFrameIds.join(', ')}]).`,
    );
  }

  return preflightSummary;
}

export interface BuildNativePdfProofReceiptInput {
  readonly jobId: string;
  readonly hostVersion: string | undefined;
  readonly sourceSha256: string;
  readonly derivativeSha256: string;
  readonly pdfStat: FileDigestAndStat;
  readonly preset: string;
  readonly reportedExportPreset: unknown;
  readonly pdfTextStatus: PdfTextStatus;
  readonly extractorTrust: PdfExtractorTrust | undefined;
  readonly resolvedPageCount: number | undefined;
  readonly pdfInspection: PdfInspectionSummary | undefined;
  readonly preflightSummary: PreflightSummary;
  readonly durationMs: number;
  readonly reportedCapturedAt: unknown;
}

export function buildNativePdfProofReceipt(
  input: BuildNativePdfProofReceiptInput,
): NativePdfProofReceipt {
  // Honest proof classification: strictly "native-produced-unreviewed"
  const proofClassification: HonestProofClassification = 'native-produced-unreviewed';
  const now = new Date().toISOString();
  const hostVersion = input.hostVersion ?? 'Adobe InDesign (Native Host)';

  // Build provenance receipt digest (preserve exact JSON key order)
  const receiptPayload = {
    jobId: input.jobId,
    hostVersion,
    sourceSha256: input.sourceSha256,
    derivativeSha256: input.derivativeSha256,
    pdfSha256: input.pdfStat.sha256,
    exportPreset: input.preset,
    proofClassification,
    pdfTextStatus: input.pdfTextStatus,
    ...(input.extractorTrust !== undefined ? { extractorTrust: input.extractorTrust } : {}),
    preflightSummary: input.preflightSummary,
    ...(input.resolvedPageCount !== undefined ? { pageCount: input.resolvedPageCount } : {}),
    ...(input.pdfInspection !== undefined ? { pdfInspection: input.pdfInspection } : {}),
    timestamp: now,
  };
  const receiptDigest = createHash('sha256').update(JSON.stringify(receiptPayload), 'utf8').digest('hex');

  return {
    ok: true,
    pdfPath: input.pdfStat.canonicalPath,
    pdfSha256: input.pdfStat.sha256,
    pdfSizeBytes: input.pdfStat.sizeBytes,
    pdfInode: input.pdfStat.inode,
    pdfDevice: input.pdfStat.device,
    ...(input.resolvedPageCount !== undefined ? { pageCount: input.resolvedPageCount } : {}),
    pdfTextStatus: input.pdfTextStatus,
    ...(input.extractorTrust !== undefined ? { extractorTrust: input.extractorTrust } : {}),
    ...(input.pdfInspection !== undefined ? { pdfInspection: input.pdfInspection } : {}),
    proofClassification,
    pdfExportPreset: String(input.reportedExportPreset ?? input.preset),
    preflightSummary: input.preflightSummary,
    provenance: {
      jobId: input.jobId,
      hostVersion,
      sourceSha256: input.sourceSha256,
      derivativeSha256: input.derivativeSha256,
      pdfSha256: input.pdfStat.sha256,
      exportPreset: input.preset,
      proofClassification,
      timestamp: now,
      receiptDigest,
    },
    durationMs: input.durationMs,
    capturedAt: String(input.reportedCapturedAt ?? now),
  };
}

function assertQualificationReceiptAndTrust(receipt: NativePdfProofReceipt): PdfInspectionSummary {
  if (!receipt || receipt.ok !== true || receipt.proofClassification !== 'native-produced-unreviewed') {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      'Live PDF qualification requires a valid receipt with proofClassification === "native-produced-unreviewed".',
    );
  }

  const inspection = receipt.pdfInspection;
  if (!inspection) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      'Live PDF qualification requires a populated pdfInspection summary.',
    );
  }

  if (
    receipt.extractorTrust !== 'full-capability-poppler' ||
    inspection.extractorTrust !== 'full-capability-poppler'
  ) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      `Live PDF qualification requires extractorTrust === "full-capability-poppler" (got receipt=${String(receipt.extractorTrust)}, inspection=${String(inspection.extractorTrust)}).`,
    );
  }

  if (
    receipt.pdfTextStatus !== 'PDF_TEXT_VERIFIED' ||
    inspection.pdfTextStatus !== 'PDF_TEXT_VERIFIED'
  ) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      `Live PDF qualification requires pdfTextStatus === "PDF_TEXT_VERIFIED" (got receipt=${String(receipt.pdfTextStatus)}, inspection=${String(inspection.pdfTextStatus)}).`,
    );
  }

  if (inspection.textCoverageVerified !== true || inspection.orderedCoveragePassed !== true) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      `Live PDF qualification requires textCoverageVerified === true and orderedCoveragePassed === true (got textCoverageVerified=${String(inspection.textCoverageVerified)}, orderedCoveragePassed=${String(inspection.orderedCoveragePassed)}).`,
    );
  }

  return inspection;
}

function assertQualificationBlockPageMappings(
  inspection: PdfInspectionSummary,
  expectedTextParagraphs: readonly string[],
): void {
  if (
    expectedTextParagraphs.length === 0 ||
    inspection.perBlockPageIndices.length !== expectedTextParagraphs.length
  ) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      `Live PDF qualification requires non-empty expectedTextParagraphs matching perBlockPageIndices length (expected=${expectedTextParagraphs.length}, actual=${inspection.perBlockPageIndices.length}).`,
    );
  }

  for (let i = 0; i < inspection.perBlockPageIndices.length; i += 1) {
    const blockPages = inspection.perBlockPageIndices[i];
    if (!Array.isArray(blockPages) || blockPages.length === 0) {
      throw new PdfProofExportError(
        'PDF_QUALIFICATION_UNVERIFIED',
        `Block ${i} is not mapped to any PDF page in perBlockPageIndices.`,
      );
    }
    for (let k = 0; k < blockPages.length; k += 1) {
      const pageIdx = blockPages[k]!;
      if (!Number.isSafeInteger(pageIdx) || pageIdx < 0 || pageIdx >= inspection.pageCount) {
        throw new PdfProofExportError(
          'PDF_QUALIFICATION_UNVERIFIED',
          `Block ${i} contains out-of-range page index ${String(pageIdx)} (pageCount=${inspection.pageCount}).`,
        );
      }
      if (k > 0 && pageIdx < blockPages[k - 1]!) {
        throw new PdfProofExportError(
          'PDF_QUALIFICATION_UNVERIFIED',
          `Block ${i} has non-monotonic page span [${blockPages.join(', ')}].`,
        );
      }
    }
    if (i > 0) {
      const prevPages = inspection.perBlockPageIndices[i - 1]!;
      const prevLastPage = prevPages[prevPages.length - 1]!;
      if (blockPages[0]! < prevLastPage) {
        throw new PdfProofExportError(
          'PDF_QUALIFICATION_UNVERIFIED',
          `Block ${i} starts on page ${blockPages[0]!} before previous block ${i - 1} ended on page ${prevLastPage}.`,
        );
      }
    }
  }
}

function assertQualificationZeroViolationsAndPreflight(
  inspection: PdfInspectionSummary,
  preflight: PreflightSummary,
): void {
  if (
    inspection.missingParagraphIndices.length !== 0 ||
    inspection.reorderedParagraphIndices.length !== 0 ||
    inspection.duplicatedParagraphIndices.length !== 0 ||
    inspection.unexpectedTextSegments.length !== 0 ||
    inspection.ambiguousMatches.length !== 0
  ) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      'Live PDF qualification requires zero missing, reordered, duplicated, unexpected, or ambiguous text coverage findings.',
    );
  }

  if (
    preflight.hasOverset !== false ||
    preflight.oversetStoryIds.length !== 0 ||
    preflight.oversetFrameIds.length !== 0 ||
    preflight.hasMissingFonts !== false ||
    preflight.missingFonts.length !== 0 ||
    preflight.unmeasurableOversetStoryIds.length !== 0 ||
    preflight.unmeasurableOversetFrameIds.length !== 0
  ) {
    throw new PdfProofExportError(
      'PDF_QUALIFICATION_UNVERIFIED',
      'Live PDF qualification requires zero overset, zero missing fonts, and zero unmeasurable overset stories/frames.',
    );
  }
}

export function assertLivePdfQualificationAcceptance(
  receipt: NativePdfProofReceipt,
  expectedTextParagraphs: readonly string[],
): void {
  const inspection = assertQualificationReceiptAndTrust(receipt);
  assertQualificationBlockPageMappings(inspection, expectedTextParagraphs);
  assertQualificationZeroViolationsAndPreflight(inspection, receipt.preflightSummary);
}
