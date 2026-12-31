import { readFile } from 'node:fs/promises';
import type {
  NativePreflightSummary,
  NativeProofPageImage,
} from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import {
  inspectExportedPdfFile,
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
  readonly proofClassification: 'native-app-verified' | 'approximate-structural-idml' | 'source-proof-pdf';
  readonly nativeLayoutVerified: boolean;
  readonly printReady: false;
  readonly publicationApproved: false;
  readonly selectedPages: readonly SelectedVisualProofPage[];
  readonly pdfInfo: PdfInspectionRawResult | null;
  readonly fontCheck: ProofFontCheckSummary | null;
  readonly renderedPages: readonly NativeProofPageImage[];
  readonly preflight: NativePreflightSummary;
  readonly printPreflight: PrintVisualPreflightReport;
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
}

function addPageReasons(
  map: Map<number, Set<InspectionPageReason>>,
  pages: readonly number[] | undefined,
  reason: InspectionPageReason,
  totalPages: number,
): void {
  for (const page of pages ?? []) {
    if (!Number.isInteger(page) || page < 1 || page > totalPages) continue;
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
  if (totalPages < 1) return [];
  const selected = new Map<number, Set<InspectionPageReason>>();
  addPageReasons(selected, [1], 'opening', totalPages);

  for (const span of articleSpans) {
    addPageReasons(selected, [span.startPage], 'opening', totalPages);
    for (let page = span.startPage + 1; page <= span.endPage; page += 1) {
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
  } catch (error) {
    return { pdfInfo: null, warning: `pdfinfo unavailable or failed: ${(error as Error).message}` };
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
  } catch (error) {
    return { fontCheck: null, warning: `pdffonts unavailable or failed: ${(error as Error).message}` };
  }
}

function toNativeProofPageImage(page: RenderedProofPageArtifact): NativeProofPageImage {
  return page.metadata;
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
    return { renderedPages: pages.map(toNativeProofPageImage) };
  } catch (error) {
    return { renderedPages: [], warning: `pdftoppm unavailable or failed: ${(error as Error).message}` };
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

function collectProofErrors(params: {
  input: RunVisualProofVerificationInput;
  pdfInfo: PdfInspectionRawResult | null;
  fontCheck: ProofFontCheckSummary | null;
  renderedPages: readonly NativeProofPageImage[];
  warnings: string[];
}): string[] {
  const { input, pdfInfo, fontCheck, renderedPages, warnings } = params;
  const errors: string[] = [];
  const isNonNative = input.proofOrigin === 'approximate-structural-idml' ||
    input.proofOrigin === 'structural-preview' ||
    input.proofOrigin === 'source-proof-pdf';
  if (isNonNative) warnings.push(`Proof origin "${input.proofOrigin}" is NOT a native rendered page proof.`);
  if (pdfInfo && pdfInfo.pageCount !== input.totalPages) {
    errors.push(`PDF page count ${pdfInfo.pageCount} does not match expected ${input.totalPages}.`);
  }
  if (fontCheck && fontCheck.unembeddedCount > 0) {
    errors.push(`Unembedded PDF fonts detected (${fontCheck.unembeddedCount}).`);
  }
  if (fontCheck?.missingExpectedFont) {
    errors.push(`Expected PostScript font "${input.expectedPostScriptFont}" missing from PDF.`);
  }
  const requiresPng = input.proofOrigin === 'rendered-png-proof' || input.proofOrigin === 'print-preflight';
  if (requiresPng && renderedPages.length === 0) {
    errors.push('Rendered PNG proof requested, but pdftoppm produced no page images.');
  }
  return errors;
}

function buildPreflightDiagnostics(params: {
  input: RunVisualProofVerificationInput;
  pdfInfo: PdfInspectionRawResult | null;
  fontCheck: ProofFontCheckSummary | null;
  renderedPages: readonly NativeProofPageImage[];
  warnings: string[];
}): { preflight: NativePreflightSummary; errors: string[] } {
  const { input, fontCheck, warnings } = params;
  const metrics = resolvePreflightMetrics(input);
  const errors = collectProofErrors(params);
  const missingFonts = Math.max(metrics.missingFonts, fontCheck?.unembeddedCount ?? 0);
  const noDefects =
    errors.length === 0 &&
    metrics.oversetStories === 0 &&
    missingFonts === 0 &&
    metrics.brokenLinks === 0;

  return {
    preflight: {
      passed: noDefects && metrics.lowResolutionImages === 0 && metrics.emptyFrames === 0,
      oversetStories: metrics.oversetStories,
      missingFonts,
      brokenLinks: metrics.brokenLinks,
      lowResolutionImages: metrics.lowResolutionImages,
      emptyFrames: metrics.emptyFrames,
      warnings,
      errors,
    },
    errors,
  };
}

export async function runVisualProofVerification(
  input: RunVisualProofVerificationInput,
): Promise<VisualProofVerificationReport> {
  const warnings: string[] = [];
  const selectedPages = selectVisualProofInspectionPages(input.totalPages, input.articleSpans, input.suspectSignals);
  const classification = classifyProofOrigin(input.proofOrigin);

  const pdfResult = await runPdfInspection(input.pdfPath, input.tooling);
  if (pdfResult.warning) warnings.push(pdfResult.warning);

  const pdfBytes = await readFile(input.pdfPath).catch(() => Buffer.alloc(0));
  const fontResult = pdfBytes.length > 0
    ? await runFontInspection(pdfBytes, input.expectedPostScriptFont, input.tooling)
    : { fontCheck: null, warning: 'PDF bytes unavailable for font inspection.' };
  if (fontResult.warning) warnings.push(fontResult.warning);

  const requiresPngRender = input.proofOrigin === 'rendered-png-proof' || input.proofOrigin === 'print-preflight';
  const pngResult: { renderedPages: NativeProofPageImage[]; warning?: string } = requiresPngRender
    ? await runPngRendering(input)
    : { renderedPages: [] };
  if (pngResult.warning) warnings.push(pngResult.warning);

  const { preflight, errors } = buildPreflightDiagnostics({
    input,
    pdfInfo: pdfResult.pdfInfo,
    fontCheck: fontResult.fontCheck,
    renderedPages: pngResult.renderedPages,
    warnings,
  });
  const fontOkForPrint = input.proofOrigin !== 'print-preflight' || fontResult.fontCheck?.ok === true;
  const nativeLayoutVerified =
    classification.nativeLayoutVerified &&
    errors.length === 0 &&
    pdfResult.pdfInfo !== null &&
    pngResult.renderedPages.length > 0 &&
    fontOkForPrint;

  const printPreflight = evaluatePrintVisualPreflight(
    input.preflightSignals ?? {
      assertedPrintReady: false,
      nativePdfBinaryAvailable: nativeLayoutVerified,
      nativeFontBinariesAvailable: Boolean(fontResult.fontCheck?.method === 'pdffonts'),
    },
  );

  return {
    proofOrigin: input.proofOrigin,
    proofClassification: classification.proofClassification,
    nativeLayoutVerified,
    printReady: false,
    publicationApproved: false,
    selectedPages,
    pdfInfo: pdfResult.pdfInfo,
    fontCheck: fontResult.fontCheck,
    renderedPages: pngResult.renderedPages,
    preflight,
    printPreflight,
    warnings,
    errors,
  };
}
