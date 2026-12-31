export {
  PDF_EXTRACTION_NORMALIZATION_CONTRACT,
  PdfProofExportError,
  type HonestProofClassification,
  type InspectExportedPdfOptions,
  type NativePdfProofReceipt,
  type NativePdfProofRequest,
  type PdfExtractorTrust,
  type PdfFileInspector,
  type PdfInspectionRawResult,
  type PdfInspectionSummary,
  type PdfTextAmbiguousMatch,
  type PdfTextCoverageResult,
  type PdfTextStatus,
  type UnexpectedPdfTextSegment,
  type VerifyOrderedPdfTextCoverageInput,
} from './r05/contracts.ts';

export {
  normalizePdfExtractionText,
  verifyOrderedPdfTextCoverage,
} from './r05/pdf-text-coverage.ts';

export {
  inspectExportedPdfFile,
  inspectProofFonts,
  nativeProofDependencies,
  renderAllProofPagesToPng,
  renderProofPage,
  summarizePdfFonts,
  type RenderedProofPageArtifact,
  type RenderAllProofPagesOptions,
} from './r05/pdf-inspector.ts';

export {
  assertLivePdfQualificationAcceptance,
} from './r05/pdf-provenance.ts';

export {
  exportNativePdfProof,
} from './r05/pdf-publication.ts';
