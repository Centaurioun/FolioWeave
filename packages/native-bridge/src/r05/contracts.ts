import type { AppleEventScriptRunner } from '../appleevent-runner.ts';

export type HonestProofClassification = 'native-produced-unreviewed';
export type PdfTextStatus = 'PDF_TEXT_VERIFIED' | 'PDF_TEXT_UNVERIFIED';
export type PdfExtractorTrust =
  | 'full-capability-poppler'
  | 'custom-pdf-inspector'
  | 'diagnostic-node-fallback';

/**
 * Explicit PDF text normalization contract: whitespace and line-wrap
 * normalization ONLY. PDF text extraction is non-Unicode-exact (line wraps,
 * kerning spaces, and collapsed whitespace); exact UTF-16 codepoint fidelity
 * is verified inside InDesign DOM via `verifyNativeStoryTextFidelity`.
 */
export const PDF_EXTRACTION_NORMALIZATION_CONTRACT =
  'whitespace-and-linewrap-normalized-non-unicode-exact' as const;

export interface PdfInspectionRawResult {
  readonly pageCount: number;
  readonly pagesText: readonly string[];
  readonly extractionMethod: string;
}

export type PdfFileInspector = (pdfPath: string) => Promise<PdfInspectionRawResult>;

export interface UnexpectedPdfTextSegment {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly charLength: number;
  readonly preview: string;
}

export interface PdfTextAmbiguousMatch {
  readonly paragraphIndex: number;
  readonly reason: string;
}

export interface VerifyOrderedPdfTextCoverageInput {
  readonly pagesText: readonly string[];
  readonly expectedTextParagraphs: readonly string[];
  readonly rejectUnexpectedText?: boolean;
}

export interface PdfTextCoverageResult {
  readonly normalizationContract: typeof PDF_EXTRACTION_NORMALIZATION_CONTRACT;
  readonly matchedParagraphCount: number;
  readonly perBlockPageIndices: readonly (readonly number[])[];
  readonly perPageBlockIndices: readonly (readonly number[])[];
  readonly missingParagraphIndices: readonly number[];
  readonly reorderedParagraphIndices: readonly number[];
  readonly duplicatedParagraphIndices: readonly number[];
  readonly unexpectedTextSegments: readonly UnexpectedPdfTextSegment[];
  readonly ambiguousMatches: readonly PdfTextAmbiguousMatch[];
}

export interface PdfInspectionSummary {
  readonly pageCount: number;
  readonly nonEmptyPageCount: number;
  readonly perPageCharCounts: readonly number[];
  readonly extractionMethod: string;
  readonly normalizationContract: typeof PDF_EXTRACTION_NORMALIZATION_CONTRACT;
  readonly extractorTrust: PdfExtractorTrust;
  readonly pdfTextStatus: PdfTextStatus;
  readonly orderedCoveragePassed: boolean;
  readonly textCoverageVerified: boolean;
  readonly perBlockPageIndices: readonly (readonly number[])[];
  readonly perPageBlockIndices: readonly (readonly number[])[];
  readonly missingParagraphIndices: readonly number[];
  readonly reorderedParagraphIndices: readonly number[];
  readonly duplicatedParagraphIndices: readonly number[];
  readonly unexpectedTextSegments: readonly UnexpectedPdfTextSegment[];
  readonly ambiguousMatches: readonly PdfTextAmbiguousMatch[];
}

export interface NativePdfProofRequest {
  readonly runDir: string;
  readonly targetDocument: {
    readonly nativeDocumentId: number;
    readonly filePath: string;
  };
  readonly destinationPdfPath: string;
  readonly allowedFolder: string;
  readonly pdfExportPreset?: string;
  readonly prepareRevision?: boolean;
  readonly jobId: string;
  readonly sourceSha256: string;
  readonly derivativeSha256: string;
  readonly hostVersion?: string;
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
  readonly minPageCount?: number;
  readonly expectedTextParagraphs?: readonly string[];
  readonly expectedEndnoteParagraphs?: readonly string[];
  readonly expectedFootnoteParagraphs?: readonly string[];
  readonly reopenedContents?: import('./pdf-contents.ts').ReopenedContents;
  readonly expectedTextBoxParagraphGroups?: readonly (readonly string[])[];
  readonly inlineFootnoteAnchors?: readonly {
    readonly text: string;
    readonly anchorsUtf16: readonly number[];
  }[];
  readonly pdfInspector?: PdfFileInspector;
  readonly popplerSearchDirs?: readonly string[];
  readonly prohibitCustomInspector?: boolean;
  readonly allowDiagnosticFallback?: boolean;
  readonly requireFullCapabilityExtractor?: boolean;
  readonly rejectUnexpectedText?: boolean;
}

export interface NativePdfProofReceipt {
  readonly continuationDocumentId?: string;
  readonly ok: true;
  readonly pdfPath: string;
  readonly pdfSha256: string;
  readonly pdfSizeBytes: number;
  readonly pdfInode: number;
  readonly pdfDevice: number;
  readonly pageCount?: number;
  readonly pdfTextStatus: PdfTextStatus;
  readonly extractorTrust?: PdfExtractorTrust;
  readonly pdfInspection?: PdfInspectionSummary;
  readonly proofClassification: HonestProofClassification;
  readonly pdfExportPreset: string;
  readonly preflightSummary: {
    readonly hasOverset: boolean;
    readonly oversetStoryIds: readonly string[];
    readonly oversetFrameIds: readonly string[];
    readonly unmeasurableOversetStoryIds: readonly string[];
    readonly unmeasurableOversetFrameIds: readonly string[];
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

export interface InspectExportedPdfOptions {
  readonly searchDirs?: readonly string[];
  readonly allowDiagnosticFallback?: boolean;
  readonly maxPageCount?: number;
  readonly totalTimeoutMs?: number;
  readonly pageConcurrency?: number;
}

export class PdfProofExportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'PdfProofExportError';
    this.code = code;
  }
}
