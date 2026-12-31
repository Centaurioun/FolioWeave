import { IdmlStyleRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';

interface MeasuredColumnFrame {
  columnCount: number;
  areaPt2: number;
  perColumnWidthPt: number;
}

function computeAveragePageGutter(pages: readonly ExtractedPageGeometry[]): number | null {
  const pageGutters = pages
    .map((p) => p.columnGutterPt)
    .filter((g): g is number => typeof g === 'number' && Number.isFinite(g) && g >= 0);
  if (pageGutters.length === 0) return null;
  const total = pageGutters.reduce((sum, g) => sum + g, 0);
  return Number((total / pageGutters.length).toFixed(2));
}

function computePerColumnWidthPt(
  frameWidth: number,
  columnCount: number,
  gutter: number,
): number | null {
  const totalGutter = columnCount > 1 ? gutter * (columnCount - 1) : 0;
  const perCol =
    frameWidth > totalGutter ? (frameWidth - totalGutter) / columnCount : frameWidth / columnCount;
  return Number.isFinite(perCol) && perCol > 0 ? perCol : null;
}

function collectMeasuredColumnFrames(
  textFrames: readonly IdmlTextFrameRecord[],
  pages: readonly ExtractedPageGeometry[],
  fallbackGutter: number | null,
): MeasuredColumnFrame[] {
  const measured: MeasuredColumnFrame[] = [];
  for (const frame of textFrames) {
    if (!frame.isVisible) continue;
    const page = resolveFramePage(frame, pages as ExtractedPageGeometry[]);
    const bounds = usableFrameBounds(frame);
    if (!page || !bounds) continue;
    const columnCount = frame.columnCount;
    if (!Number.isInteger(columnCount) || columnCount === undefined || columnCount <= 0) continue;
    const widthPt = bounds.right - bounds.left;
    const heightPt = bounds.bottom - bounds.top;
    if (!Number.isFinite(widthPt) || !Number.isFinite(heightPt) || widthPt <= 0 || heightPt <= 0) continue;
    const gutter = page.columnGutterPt ?? fallbackGutter ?? 0;
    const perColumnWidthPt = computePerColumnWidthPt(widthPt, columnCount, gutter);
    if (perColumnWidthPt === null) continue;
    measured.push({ columnCount, areaPt2: widthPt * heightPt, perColumnWidthPt });
  }
  return measured;
}

function selectDominantColumnCount(frames: readonly MeasuredColumnFrame[]): number | null {
  if (frames.length === 0) return null;
  const areaByColumnCount = new Map<number, number>();
  for (const frame of frames) {
    areaByColumnCount.set(
      frame.columnCount,
      (areaByColumnCount.get(frame.columnCount) ?? 0) + frame.areaPt2,
    );
  }
  let bestCount: number | null = null;
  let bestArea = -1;
  for (const [count, totalArea] of areaByColumnCount.entries()) {
    if (totalArea > bestArea || (totalArea === bestArea && bestCount !== null && count < bestCount)) {
      bestArea = totalArea;
      bestCount = count;
    }
  }
  return bestCount;
}

function computeAreaWeightedColumnWidth(
  frames: readonly MeasuredColumnFrame[],
  dominantCount: number,
): { columnWidthPt: number | null; widthVariancePt: number } {
  const matching = frames.filter((f) => f.columnCount === dominantCount);
  if (matching.length === 0) return { columnWidthPt: null, widthVariancePt: 0 };
  let weightedSum = 0;
  let totalArea = 0;
  let minWidth = Infinity;
  let maxWidth = -Infinity;
  for (const frame of matching) {
    weightedSum += frame.perColumnWidthPt * frame.areaPt2;
    totalArea += frame.areaPt2;
    if (frame.perColumnWidthPt < minWidth) minWidth = frame.perColumnWidthPt;
    if (frame.perColumnWidthPt > maxWidth) maxWidth = frame.perColumnWidthPt;
  }
  const columnWidthPt = totalArea > 0 ? Number((weightedSum / totalArea).toFixed(2)) : null;
  const widthVariancePt = Number.isFinite(minWidth) && Number.isFinite(maxWidth) ? maxWidth - minWidth : 0;
  return { columnWidthPt, widthVariancePt };
}

export function extractGridStructure(
  textFrames: IdmlTextFrameRecord[],
  styles: IdmlStyleRecord[],
  pages: ExtractedPageGeometry[],
): ExtractedGridStructure {
  void styles;
  const gutterWidthPt = computeAveragePageGutter(pages);
  const measured = collectMeasuredColumnFrames(textFrames, pages, gutterWidthPt);
  const columnCount = selectDominantColumnCount(measured);
  if (columnCount === null) {
    return {
      columnCount: null,
      columnWidthPt: null,
      gutterWidthPt,
      baselineGridPt: null,
      baselineGridConformance: null,
      isAsymmetric: null,
    };
  }
  const distinctCounts = new Set(measured.map((f) => f.columnCount));
  const { columnWidthPt, widthVariancePt } = computeAreaWeightedColumnWidth(measured, columnCount);
  const isAsymmetric = distinctCounts.size > 1 || widthVariancePt > 2.0;

  return {
    columnCount,
    columnWidthPt,
    gutterWidthPt,
    baselineGridPt: null,
    baselineGridConformance: null,
    isAsymmetric,
  };
}
