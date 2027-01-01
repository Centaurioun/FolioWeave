import type { NativeProofPageImage } from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import { inspectExportedPdfFile, inspectProofFonts, renderProofPage } from '../../../packages/native-bridge/src/r05/pdf-inspector.ts';
import { sha256Hex } from './delivery-files.ts';
import { currentNativeOverset, type NativeStageLedger } from './neon106/native-run-stages.ts';
import { summarizeProofText } from './proof-page-coverage.ts';

type PageSelection = {
  page: NativeProofPageImage;
  pageCount: number;
  pdfPath: string;
  stage: 'three_way_revision' | 'native_proof_render';
};

function pageTextReview(info: Awaited<ReturnType<typeof inspectExportedPdfFile>> | null,
  { page, pageCount }: PageSelection, reasons: string[]) {
  const coverage = summarizeProofText(info, pageCount);
  if (!info) reasons.push('PDF_PAGE_COUNT_UNASSESSED');
  else if (info.pageCount !== pageCount) reasons.push('PDF_PAGE_COUNT_MISMATCH');
  const text = coverage.unassessed ? undefined : info?.pagesText[page.pageNumber - 1];
  if (text === undefined) reasons.push('PAGE_TEXT_UNASSESSED');
  else if (!text.trim()) reasons.push('NO_TEXT_EXTRACTED');
  return {
    measuredPdfPages: info?.pageCount ?? null, textCoverage: coverage,
    pageText: text === undefined ? 'unassessed' : text.trim() ? 'extracted' : 'none-extracted',
  };
}

function imageReview(ledger: NativeStageLedger, revised: boolean, reasons: string[]) {
  const record = revised ? ledger.stages.three_way_revision : ledger.stages.native_image_qc;
  const qc = record?.imageQc;
  if (!qc) {
    reasons.push('IMAGE_QC_UNASSESSED');
    return null;
  }
  const { brokenLinks, outsideRootLinks, belowMinimumPpi, minimumPpi } = qc;
  if (brokenLinks || outsideRootLinks || belowMinimumPpi) reasons.push('CHECK_IMAGE_QC');
  return { brokenLinks, outsideRootLinks, belowMinimumPpi, minimumPpi };
}

function layoutReview(ledger: NativeStageLedger, selected: PageSelection, reasons: string[]) {
  const revised = selected.stage === 'three_way_revision';
  const { stages } = ledger;
  const current = selected.page.pageNumber;
  const toc = (revised ? stages.three_way_revision : stages.native_toc_convergence)?.tocConvergence;
  if (toc?.articleStarts?.some(article => article.pageIndex === current - 1)) reasons.push('ARTICLE_OPENING');
  if (toc?.blankUnexpectedPages.includes(current)) reasons.push('UNEXPECTED_BLANK');
  const previous = revised ? stages.native_proof_render?.proofPages?.[current - 1] : undefined;
  if (previous?.pageNumber === current && previous.pngSha256 !== selected.page.pngSha256) {
    reasons.push('CHANGED_SINCE_ORIGINAL_PROOF');
  }
  const overset = currentNativeOverset(ledger, revised);
  if (overset === 'not-measured') reasons.push('OVERSET_UNASSESSED');
  if (overset === 'overset-remaining') reasons.push('OVERSET');
  return { overset, imageQc: imageReview(ledger, revised, reasons) };
}

// The production stage renders at scale 1920. Use the verified bytes and no
// output files. Renderer upgrades can change PNG bytes, so a difference is a
// reason to inspect the page, not a diagnosis of an editorial change.
async function compareRender(pdf: Buffer, { page, pageCount }: PageSelection, reasons: string[]) {
  const rendered = await renderProofPage(pdf, page.pageNumber, pageCount, 1920).catch(() => null);
  if (!rendered) {
    reasons.push('PAGE_RENDER_UNASSESSED');
    return 'unassessed';
  }
  if (sha256Hex(rendered) === page.pngSha256) return 'matched';
  reasons.push('PAGE_RENDER_DIFFERS');
  return 'different';
}

export async function measureProofPage(selected: PageSelection, pdf: Buffer, ledger: NativeStageLedger) {
  const current = selected.page.pageNumber;
  const reasons: string[] = [];
  const [info, fonts, renderComparison] = await Promise.all([
    inspectExportedPdfFile(selected.pdfPath).catch(() => null),
    inspectProofFonts(pdf),
    compareRender(pdf, selected, reasons),
  ]);
  if (fonts.state !== 'measured') reasons.push('FONT_EMBEDDING_UNASSESSED');
  else if (fonts.notEmbedded) reasons.push('UNEMBEDDED_FONTS');
  return {
    page: current, nextPage: current < selected.pageCount ? current + 1 : null,
    ...pageTextReview(info, selected, reasons), ...layoutReview(ledger, selected, reasons),
    renderComparison, otherPageRendersUnchecked: selected.pageCount - 1, fonts,
    crop: 'unassessed', printPreflight: 'unassessed', visualReview: 'required', reasons,
  };
}
