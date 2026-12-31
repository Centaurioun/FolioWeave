import type { IdmlStyleRecord, IdmlTextFrameRecord } from '../../../contracts/src/r14/idml-inspection.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';
import type { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';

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
    if (!Number.isInteger(columnCount) || columnCount === undefined || columnCount <= 0) continue;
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
  const { columnWidthPt, widthVariancePt } = computeAreaWeightedColumnWidth(measured, columnCount);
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
