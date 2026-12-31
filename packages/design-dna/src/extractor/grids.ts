import { IdmlStyleRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';

interface MeasuredColumnFrame {
  columnCount: number;
  widthPt: number;
  areaPt2: number;
  columnGutterPt: number | null | undefined;
}

const isMeasuredGutter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function collectMeasuredColumnFrames(
  textFrames: IdmlTextFrameRecord[],
  pages: ExtractedPageGeometry[],
): MeasuredColumnFrame[] {
  const measured: MeasuredColumnFrame[] = [];
  for (const frame of textFrames) {
    if (!frame.isVisible || frame.spreadType !== 'document-spread' || !resolveFramePage(frame, pages)) {
      continue;
    }
    const bounds = usableFrameBounds(frame);
    if (!bounds) continue;
    const columnCount = frame.columnCount;
    if (!Number.isInteger(columnCount) || columnCount === undefined || columnCount <= 0) continue;
    const widthPt = bounds.right - bounds.left;
    const heightPt = bounds.bottom - bounds.top;
    if (!Number.isFinite(widthPt) || !Number.isFinite(heightPt) || widthPt <= 0 || heightPt <= 0) continue;
    measured.push({
      columnCount,
      widthPt,
      areaPt2: widthPt * heightPt,
      columnGutterPt: frame.columnGutterPt,
    });
  }
  return measured;
}

function selectDominantColumnCount(frames: readonly MeasuredColumnFrame[]): number | null {
  if (frames.length === 0) return null;
  const statsByColumnCount = new Map<number, { totalArea: number; count: number }>();
  for (const frame of frames) {
    const prev = statsByColumnCount.get(frame.columnCount) ?? { totalArea: 0, count: 0 };
    statsByColumnCount.set(frame.columnCount, {
      totalArea: prev.totalArea + frame.areaPt2,
      count: prev.count + 1,
    });
  }
  return [...statsByColumnCount.entries()].sort(
    (a, b) => b[1].totalArea - a[1].totalArea || b[1].count - a[1].count || b[0] - a[0],
  )[0]![0];
}

function resolveGutterWidthPt(
  frames: readonly MeasuredColumnFrame[],
  dominantCount: number,
): number | null {
  const dominantGutters = frames
    .filter((f) => f.columnCount === dominantCount)
    .map((f) => f.columnGutterPt)
    .filter(isMeasuredGutter);
  const allGutters = frames.map((f) => f.columnGutterPt).filter(isMeasuredGutter);
  const guttersToAverage = dominantGutters.length > 0 ? dominantGutters : allGutters;
  if (guttersToAverage.length === 0) return null;
  return Number(
    (guttersToAverage.reduce((sum, g) => sum + g, 0) / guttersToAverage.length).toFixed(2),
  );
}

function computeAreaWeightedColumnWidth(
  frames: readonly MeasuredColumnFrame[],
  dominantCount: number,
  gutterWidthPt: number | null,
): { columnWidthPt: number | null; widthVariancePt: number } {
  const matching = frames.filter((f) => f.columnCount === dominantCount);
  if (matching.length === 0) return { columnWidthPt: null, widthVariancePt: 0 };
  let weightedSum = 0;
  let totalArea = 0;
  let minWidth = Infinity;
  let maxWidth = -Infinity;
  for (const frame of matching) {
    let perColumnWidthPt: number | null = null;
    if (dominantCount === 1) {
      perColumnWidthPt = frame.widthPt;
    } else if (isMeasuredGutter(frame.columnGutterPt)) {
      perColumnWidthPt = (frame.widthPt - (dominantCount - 1) * frame.columnGutterPt) / dominantCount;
    } else if (gutterWidthPt !== null) {
      perColumnWidthPt = (frame.widthPt - (dominantCount - 1) * gutterWidthPt) / dominantCount;
    } else if (frame.columnGutterPt === undefined) {
      // Legacy frames without columnGutterPt field fall back to gross width / columnCount
      perColumnWidthPt = frame.widthPt / dominantCount;
    }
    if (perColumnWidthPt === null || !Number.isFinite(perColumnWidthPt) || perColumnWidthPt <= 0) {
      continue;
    }
    weightedSum += perColumnWidthPt * frame.areaPt2;
    totalArea += frame.areaPt2;
    if (perColumnWidthPt < minWidth) minWidth = perColumnWidthPt;
    if (perColumnWidthPt > maxWidth) maxWidth = perColumnWidthPt;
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
  const measured = collectMeasuredColumnFrames(textFrames, pages);
  const columnCount = selectDominantColumnCount(measured);
  if (columnCount === null) {
    return {
      columnCount: null,
      columnWidthPt: null,
      gutterWidthPt: null,
      baselineGridPt: null,
      baselineGridConformance: null,
      isAsymmetric: null,
    };
  }
  const gutterWidthPt = resolveGutterWidthPt(measured, columnCount);
  const distinctCounts = new Set(measured.map((f) => f.columnCount));
  const { columnWidthPt, widthVariancePt } = computeAreaWeightedColumnWidth(
    measured,
    columnCount,
    gutterWidthPt,
  );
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
