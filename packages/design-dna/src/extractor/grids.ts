import { IdmlStyleRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';

interface MeasuredColumnFrame {
  columnCount: number;
  areaPt2: number;
  perColumnWidthPt: number;
}

function collectMeasuredColumnFrames(
  textFrames: IdmlTextFrameRecord[],
  pages: ExtractedPageGeometry[],
): MeasuredColumnFrame[] {
  const measured: MeasuredColumnFrame[] = [];
  for (const frame of textFrames) {
    if (!frame.isVisible || !resolveFramePage(frame, pages)) continue;
    const bounds = usableFrameBounds(frame);
    if (!bounds) continue;
    const columnCount = frame.columnCount;
    if (typeof columnCount !== 'number' || !Number.isInteger(columnCount) || columnCount <= 0) continue;
    const widthPt = bounds.right - bounds.left;
    const heightPt = bounds.bottom - bounds.top;
    if (!Number.isFinite(widthPt) || !Number.isFinite(heightPt) || widthPt <= 0 || heightPt <= 0) continue;
    measured.push({
      columnCount,
      areaPt2: widthPt * heightPt,
      perColumnWidthPt: widthPt / columnCount,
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
  const ranked = [...statsByColumnCount.entries()].sort(
    ([colsA, statA], [colsB, statB]) =>
      statB.totalArea - statA.totalArea || statB.count - statA.count || colsA - colsB,
  );
  return ranked[0]?.[0] ?? null;
}

function computeColumnWidthStats(
  frames: readonly MeasuredColumnFrame[],
  dominantCount: number,
): { columnWidthPt: number | null; widthVariancePt: number } {
  const matching = frames.filter((f) => f.columnCount === dominantCount);
  if (matching.length === 0) return { columnWidthPt: null, widthVariancePt: 0 };
  let widthSum = 0;
  let minWidth = Infinity;
  let maxWidth = -Infinity;
  for (const frame of matching) {
    widthSum += frame.perColumnWidthPt;
    if (frame.perColumnWidthPt < minWidth) minWidth = frame.perColumnWidthPt;
    if (frame.perColumnWidthPt > maxWidth) maxWidth = frame.perColumnWidthPt;
  }
  const columnWidthPt = Number((widthSum / matching.length).toFixed(2));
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
  const distinctCounts = new Set(measured.map((f) => f.columnCount));
  const { columnWidthPt, widthVariancePt } = computeColumnWidthStats(measured, columnCount);
  const isAsymmetric = distinctCounts.size > 1 || widthVariancePt > 2.0;

  return {
    columnCount,
    columnWidthPt,
    gutterWidthPt: null,
    baselineGridPt: null,
    baselineGridConformance: null,
    isAsymmetric,
  };
}
