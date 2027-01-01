import {
  NativeProofPageImageSchema,
  type NativeCompositionReport,
  type NativePreflightSummary,
  type NativeProofPageImage,
} from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import {
  hasAuthenticatedPopplerBrand, inspectExportedPdfFile,
} from '../../../packages/native-bridge/src/r05/pdf-inspector.ts';
import type { PdfInspectionRawResult } from '../../../packages/native-bridge/src/r05/contracts.ts';
import {
  inspectProofFonts,
  renderAllProofPagesToPng,
  type RenderedProofPageArtifact,
} from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import {
  evaluatePrintVisualPreflight,
  type PrintVisualPreflightReport,
} from '../../../packages/renderer-contracts/src/offline-proof-bundle.ts';
import { readBounded, sha256Hex } from './delivery-files.ts';
import { summarizeProofText } from './proof-page-coverage.ts';

export type ProofOriginKind =
  | 'approximate-structural-idml'
  | 'structural-preview'
  | 'source-proof-pdf'
  | 'native-produced-unreviewed'
  | 'rendered-png-proof'
  | 'print-preflight';

export type InspectionPageReason =
  | 'opening'
  | 'continuation'
  | 'suspect-overset'
  | 'suspect-low-ppi'
  | 'suspect-single-line-frame'
  | 'suspect-missing-font'
  | 'suspect-folio-mismatch'
  | 'suspect-unexpected-blank'
  | 'changed-signature';

export interface ArticlePageSpan {
  readonly articleId: string;
  readonly startPage: number;
  readonly endPage: number;
}

export interface PageSuspectSignals {
  readonly oversetPages?: readonly number[];
  readonly lowPpiPages?: readonly number[];
  readonly singleLineFramePages?: readonly number[];
  readonly missingFontPages?: readonly number[];
  readonly folioMismatchPages?: readonly number[];
  readonly unexpectedBlankPages?: readonly number[];
  readonly changedSignaturePages?: readonly number[];
}

export interface SelectedVisualProofPage {
  readonly pageNumber: number;
  readonly reasons: readonly InspectionPageReason[];
}

export interface ProofFontCheckSummary {
  readonly ok: boolean;
  readonly fontCount: number;
  readonly unembeddedCount: number;
  readonly missingExpectedFont: boolean;
  readonly method: 'pdffonts' | 'unavailable';
}

export interface VisualProofToolingAdapter {
  readonly inspectPdf?: (pdfPath: string) => Promise<PdfInspectionRawResult>;
  readonly inspectFonts?: (bytes: Buffer, expectedPostScriptName?: string) => Promise<ProofFontCheckSummary>;
  readonly renderPngs?: (
    pdfPath: string,
    options: { readonly scale?: 960 | 1920; readonly dpi?: number; readonly outputDir?: string; readonly pageLabels?: readonly (string | null)[]; readonly maxPages?: number },
  ) => Promise<readonly RenderedProofPageArtifact[]>;
}

export interface RunVisualProofVerificationInput {
  readonly proofOrigin: ProofOriginKind;
  readonly pdfPath: string;
  readonly totalPages: number;
  readonly articleSpans: readonly ArticlePageSpan[];
  readonly suspectSignals?: PageSuspectSignals;
  readonly pageLabels?: readonly (string | null)[];
  readonly expectedPostScriptFont?: string;
  readonly outputDir?: string;
  readonly renderScale?: 960 | 1920;
  readonly preflightSignals?: Parameters<typeof evaluatePrintVisualPreflight>[0];
  readonly preflightMetrics?: {
    readonly oversetStories: number;
    readonly missingFonts: number;
    readonly brokenLinks: number;
    readonly lowResolutionImages: number;
    readonly emptyFrames: number;
  };
  readonly tooling?: VisualProofToolingAdapter;
}

export interface VisualProofVerificationReport {
  readonly proofOrigin: ProofOriginKind;
  readonly proofClassification: NativeCompositionReport['proofClassification'];
  readonly renderedProofVerified: boolean;
  readonly nativeLayoutVerified: boolean;
  readonly printReady: false;
  readonly publicationApproved: false;
  readonly selectedPages: readonly SelectedVisualProofPage[];
  readonly pdfInfo: PdfInspectionRawResult | null;
  readonly fontCheck: ProofFontCheckSummary | null;
  readonly renderedPages: readonly NativeProofPageImage[];
  readonly textCoverage: ReturnType<typeof summarizeProofText>;
  readonly visualApprovalRequired: true;
  readonly preflight: NativePreflightSummary;
  readonly printPreflight: PrintVisualPreflightReport;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
}

function validPage(page: number, totalPages = 2000) {
  return Number.isSafeInteger(page) && page >= 1 && page <= totalPages;
}

function addPageReasons(
  map: Map<number, Set<InspectionPageReason>>,
  pages: readonly number[] | undefined,
  reason: InspectionPageReason,
  totalPages: number,
): void {
  for (const page of pages ?? []) {
    if (!validPage(page, totalPages)) continue;
    const set = map.get(page) ?? new Set<InspectionPageReason>();
    set.add(reason);
    map.set(page, set);
  }
}

export function selectVisualProofInspectionPages(
  totalPages: number,
  articleSpans: readonly ArticlePageSpan[],
  signals: PageSuspectSignals = {},
): SelectedVisualProofPage[] {
  if (!validPage(totalPages)) return [];
  const selected = new Map<number, Set<InspectionPageReason>>();
  addPageReasons(selected, [1], 'opening', totalPages);

  for (const span of articleSpans) {
    if (!validPage(span.startPage, totalPages) || !Number.isSafeInteger(span.endPage)) continue;
    addPageReasons(selected, [span.startPage], 'opening', totalPages);
    for (let page = span.startPage + 1; page <= Math.min(span.endPage, totalPages); page += 1) {
      addPageReasons(selected, [page], 'continuation', totalPages);
    }
  }
  addPageReasons(selected, signals.oversetPages, 'suspect-overset', totalPages);
  addPageReasons(selected, signals.lowPpiPages, 'suspect-low-ppi', totalPages);
  addPageReasons(selected, signals.singleLineFramePages, 'suspect-single-line-frame', totalPages);
  addPageReasons(selected, signals.missingFontPages, 'suspect-missing-font', totalPages);
  addPageReasons(selected, signals.folioMismatchPages, 'suspect-folio-mismatch', totalPages);
  addPageReasons(selected, signals.unexpectedBlankPages, 'suspect-unexpected-blank', totalPages);
  addPageReasons(selected, signals.changedSignaturePages, 'changed-signature', totalPages);

  return [...selected.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pageNumber, reasons]) => ({ pageNumber, reasons: [...reasons] }));
}

// Legacy taxonomy for the requested proof kind only. A request is not a host
// attestation. The report below classifies the actual measurements separately.
export function classifyProofOrigin(
  proofOrigin: ProofOriginKind,
): { proofClassification: VisualProofVerificationReport['proofClassification']; nativeLayoutVerified: boolean } {
  if (proofOrigin === 'approximate-structural-idml' || proofOrigin === 'structural-preview') {
    return { proofClassification: 'approximate-structural-idml', nativeLayoutVerified: false };
  }
  if (proofOrigin === 'source-proof-pdf') {
    return { proofClassification: 'source-proof-pdf', nativeLayoutVerified: false };
  }
  if (proofOrigin === 'native-produced-unreviewed') {
    return { proofClassification: 'native-app-verified', nativeLayoutVerified: false };
  }
  return { proofClassification: 'native-app-verified', nativeLayoutVerified: true };
}

async function runPdfInspection(
  pdfPath: string,
  tooling?: VisualProofToolingAdapter,
): Promise<{ pdfInfo: PdfInspectionRawResult | null; warning?: string }> {
  const inspect = tooling?.inspectPdf ?? ((target) => inspectExportedPdfFile(target));
  try {
    return { pdfInfo: await inspect(pdfPath) };
  } catch {
    return { pdfInfo: null, warning: 'PDF inspection unavailable or failed.' };
  }
}

async function runFontInspection(
  pdfBytes: Buffer,
  expectedFont: string | undefined,
  tooling?: VisualProofToolingAdapter,
): Promise<{ fontCheck: ProofFontCheckSummary | null; warning?: string }> {
  try {
    if (tooling?.inspectFonts) {
      return { fontCheck: await tooling.inspectFonts(pdfBytes, expectedFont) };
    }
    const result = await inspectProofFonts(pdfBytes, expectedFont);
    if (result.state === 'unavailable') {
      return {
        fontCheck: { ok: false, fontCount: 0, unembeddedCount: 0, missingExpectedFont: Boolean(expectedFont), method: 'unavailable' },
      };
    }
    const missingExpected = Boolean(expectedFont && (result.matchingEmbedded ?? 0) === 0);
    const fontCheck: ProofFontCheckSummary = {
      ok: result.notEmbedded === 0 && !missingExpected,
      fontCount: result.total,
      unembeddedCount: result.notEmbedded,
      missingExpectedFont: missingExpected,
      method: 'pdffonts',
    };
    return { fontCheck };
  } catch {
    return { fontCheck: null, warning: 'PDF font inspection unavailable or failed.' };
  }
}

function toNativeProofPageImage(page: RenderedProofPageArtifact, index: number): NativeProofPageImage {
  const image = NativeProofPageImageSchema.parse(page.metadata);
  if (image.pageNumber !== index + 1) throw new Error('PROOF_PAGE_NUMBER_MISMATCH');
  if (!page.bytes.length || image.pngSha256 !== sha256Hex(page.bytes)) {
    throw new Error('PROOF_PAGE_IDENTITY_MISMATCH');
  }
  return image;
}

async function runPngRendering(
  input: RunVisualProofVerificationInput,
): Promise<{ renderedPages: NativeProofPageImage[]; warning?: string }> {
  const render = input.tooling?.renderPngs ?? ((target, opts) => renderAllProofPagesToPng(target, opts));
  try {
    const pages = await render(input.pdfPath, {
      scale: input.renderScale ?? 960,
      ...(input.outputDir ? { outputDir: input.outputDir } : {}),
      ...(input.pageLabels ? { pageLabels: input.pageLabels } : {}),
      maxPages: input.totalPages,
    });
    if (pages.length > input.totalPages) throw new Error('EXCESS_PROOF_PAGES');
    return { renderedPages: pages.map(toNativeProofPageImage) };
  } catch {
    return { renderedPages: [], warning: 'Proof page rendering or page identity verification failed.' };
  }
}

function resolvePreflightMetrics(input: RunVisualProofVerificationInput) {
  return input.preflightMetrics ?? {
    oversetStories: input.suspectSignals?.oversetPages?.length ?? 0,
    missingFonts: input.suspectSignals?.missingFontPages?.length ?? 0,
    brokenLinks: 0,
    lowResolutionImages: input.suspectSignals?.lowPpiPages?.length ?? 0,
    emptyFrames: 0,
  };
}

type Inspection = Pick<VisualProofVerificationReport, 'pdfInfo' | 'fontCheck' | 'renderedPages'>;

function requiresRendering(input: RunVisualProofVerificationInput) {
  return input.proofOrigin === 'rendered-png-proof' || input.proofOrigin === 'print-preflight';
}

function checkFonts(fontCheck: ProofFontCheckSummary | null, warnings: string[], errors: string[]) {
  if (!fontCheck?.ok || fontCheck.method !== 'pdffonts') warnings.push('PDF font embedding needs review.');
  if (fontCheck?.unembeddedCount) errors.push(`Unembedded PDF fonts detected (${fontCheck.unembeddedCount}).`);
  if (fontCheck?.missingExpectedFont) errors.push('Expected PostScript font missing from PDF.');
}

function pageErrors(input: RunVisualProofVerificationInput, inspection: Inspection, unassessed: number) {
  const { pdfInfo, renderedPages } = inspection;
  const errors: string[] = [];
  if (!pdfInfo) errors.push('PDF page count is unassessed.');
  else if (pdfInfo.pageCount !== input.totalPages) {
    errors.push(`PDF page count ${pdfInfo.pageCount} does not match expected ${input.totalPages}.`);
  } else if (unassessed) errors.push('PDF text extraction does not cover all expected pages.');
  if (requiresRendering(input) && renderedPages.length !== input.totalPages) {
    errors.push(`Verified PNG page count ${renderedPages.length} does not match expected ${input.totalPages}.`);
  }
  return errors;
}

function buildPreflightDiagnostics(input: RunVisualProofVerificationInput, inspection: Inspection, warnings: string[]) {
  const textCoverage = summarizeProofText(inspection.pdfInfo, input.totalPages);
  const errors = pageErrors(input, inspection, textCoverage.unassessed);
  const { fontCheck } = inspection;
  checkFonts(fontCheck, warnings, errors);
  if (!input.preflightMetrics) warnings.push('Native preflight metrics were not supplied.');
  if (!requiresRendering(input)) warnings.push('No rendered native page proof was requested.');
  const metrics = resolvePreflightMetrics(input);
  const missingFonts = Math.max(metrics.missingFonts, fontCheck?.unembeddedCount ?? 0);
  const checks = { ...metrics, missingFonts };
  const passed = errors.length === 0 && warnings.length === 0 && Object.values(checks).every(value => value === 0);
  return { preflight: { ...checks, passed, warnings, errors }, textCoverage, errors };
}

async function inspectStablePdf(input: RunVisualProofVerificationInput, warnings: string[]): Promise<Inspection> {
  const readPdf = () => readBounded({ path: input.pdfPath, limit: 256 * 1024 * 1024 }).catch(() => Buffer.alloc(0));
  const pdfBytes = await readPdf();
  const unavailable = { pdfInfo: null, renderedPages: [], fontCheck: null };
  if (!pdfBytes.length) {
    warnings.push('Proof PDF unavailable.');
    return unavailable;
  }
  const pdf = await runPdfInspection(input.pdfPath, input.tooling);
  const fonts = await runFontInspection(pdfBytes, input.expectedPostScriptFont, input.tooling);
  const png = requiresRendering(input) ? await runPngRendering(input) : { renderedPages: [], warning: undefined };
  for (const warning of [pdf.warning, fonts.warning, png.warning]) if (warning) warnings.push(warning);
  if (!pdfBytes.equals(await readPdf())) {
    warnings.push('Proof PDF changed during verification.');
    return unavailable;
  }
  return { pdfInfo: pdf.pdfInfo, renderedPages: png.renderedPages, fontCheck: fonts.fontCheck };
}

function measuredClassification(input: RunVisualProofVerificationInput, inspection: Inspection) {
  const requested = classifyProofOrigin(input.proofOrigin).proofClassification;
  if (requested !== 'native-app-verified') {
    return { proofClassification: requested, renderedProofVerified: false };
  }
  // Poppler can verify a PDF render. Adobe provenance is established separately
  // by the native stage ledger, which this standalone verifier does not receive.
  const { pdfInfo, renderedPages } = inspection;
  const renderedProofVerified = !input.tooling && pdfInfo?.pageCount === input.totalPages &&
    hasAuthenticatedPopplerBrand(pdfInfo) && renderedPages.length === input.totalPages;
  return { proofClassification: renderedProofVerified ? 'rendered-unverified-origin' : 'unverified-origin',
    renderedProofVerified } as const;
}

export async function runVisualProofVerification(
  input: RunVisualProofVerificationInput,
): Promise<VisualProofVerificationReport> {
  if (!validPage(input.totalPages)) throw new Error('INVALID_VISUAL_PROOF_PAGE_COUNT');
  const warnings: string[] = [];
  const selectedPages = selectVisualProofInspectionPages(input.totalPages, input.articleSpans, input.suspectSignals);
  const inspection = await inspectStablePdf(input, warnings);
  const { preflight, textCoverage, errors } = buildPreflightDiagnostics(input, inspection, warnings);
  const printPreflight = evaluatePrintVisualPreflight(
    input.preflightSignals ?? {
      assertedPrintReady: false,
      nativePdfBinaryAvailable: false,
      nativeFontBinariesAvailable: false,
    },
  );

  return {
    proofOrigin: input.proofOrigin,
    ...measuredClassification(input, inspection),
    nativeLayoutVerified: false,
    printReady: false,
    publicationApproved: false,
    selectedPages,
    ...inspection,
    textCoverage,
    visualApprovalRequired: true,
    preflight,
    printPreflight,
    warnings,
    errors,
  };
}
