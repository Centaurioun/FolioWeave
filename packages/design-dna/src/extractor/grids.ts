import { IdmlTextFrameRecord, IdmlStyleRecord } from '../../../contracts/src/index.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

function computeAveragePageGutter(pages: ExtractedPageGeometry[]): number | null {
  const pageGutters = pages
    .map((p) => p.columnGutterPt)
    .filter((g): g is number => typeof g === 'number' && Number.isFinite(g) && g >= 0);
  if (pageGutters.length === 0) return null;
  const total = pageGutters.reduce((sum, g) => sum + g, 0);
  return Number((total / pageGutters.length).toFixed(2));
}

function accumulateAreaByColumnCount(visibleFrames: IdmlTextFrameRecord[]): Map<number, number> {
  const areaByColCount = new Map<number, number>();
  for (const frame of visibleFrames) {
    if (!Number.isInteger(frame.columnCount) || frame.columnCount! <= 0) continue;
    const b = usableFrameBounds(frame)!;
    const area = (b.right - b.left) * (b.bottom - b.top);
    if (!Number.isFinite(area) || area <= 0) continue;
    const count = frame.columnCount!;
    areaByColCount.set(count, (areaByColCount.get(count) ?? 0) + area);
  }
  return areaByColCount;
}

function selectDominantColumnCount(areaByColCount: Map<number, number>): number | null {
  let columnCount: number | null = null;
  let maxArea = -1;
  for (const [count, area] of areaByColCount.entries()) {
    const isLargerArea = area > maxArea;
    const isHigherTie = area === maxArea && (columnCount === null || count > columnCount);
    if (isLargerArea || isHigherTie) {
      maxArea = area;
      columnCount = count;
    }
  }
  return columnCount;
}

function computeFrameColumnWidth(
  frame: IdmlTextFrameRecord,
  columnCount: number,
  pages: ExtractedPageGeometry[],
  fallbackGutter: number | null
): number | null {
  if (frame.columnCount !== columnCount) return null;
  const b = usableFrameBounds(frame)!;
  const frameWidth = b.right - b.left;
  if (!Number.isFinite(frameWidth) || frameWidth <= 0) return null;
  const page = resolveFramePage(frame, pages);
  const gutter = page?.columnGutterPt ?? fallbackGutter ?? 0;
  const totalGutter = columnCount > 1 ? gutter * (columnCount - 1) : 0;
  const perCol = frameWidth > totalGutter ? (frameWidth - totalGutter) / columnCount : frameWidth / columnCount;
  return Number.isFinite(perCol) && perCol > 0 ? perCol : null;
}

function collectDominantColumnWidths(
  visibleFrames: IdmlTextFrameRecord[],
  columnCount: number | null,
  pages: ExtractedPageGeometry[],
  fallbackGutter: number | null
): number[] {
  if (columnCount === null) return [];
  return visibleFrames
    .map((frame) => computeFrameColumnWidth(frame, columnCount, pages, fallbackGutter))
    .filter((width): width is number => width !== null);
}

function computeColumnAsymmetry(colWidths: number[], columnWidthPt: number | null): boolean | null {
  if (colWidths.length === 1) return false;
  if (colWidths.length < 2 || columnWidthPt === null || columnWidthPt <= 0) return null;
  const minW = Math.min(...colWidths);
  const maxW = Math.max(...colWidths);
  return (maxW - minW) / columnWidthPt > 0.15;
}

export function extractGridStructure(textFrames: IdmlTextFrameRecord[], styles: IdmlStyleRecord[], pages: ExtractedPageGeometry[]): ExtractedGridStructure {
  const visibleFrames = textFrames.filter((f) => f.isVisible && usableFrameBounds(f) && resolveFramePage(f, pages));
  const gutterWidthPt = computeAveragePageGutter(pages);
  const columnCount = selectDominantColumnCount(accumulateAreaByColumnCount(visibleFrames));
  const colWidths = collectDominantColumnWidths(visibleFrames, columnCount, pages, gutterWidthPt);
  const columnWidthPt = colWidths.length > 0
    ? Number((colWidths.reduce((sum, w) => sum + w, 0) / colWidths.length).toFixed(2))
    : null;
  const isAsymmetric = computeColumnAsymmetry(colWidths, columnWidthPt);

  void styles;
  return {
    columnCount,
    columnWidthPt,
    gutterWidthPt,
    baselineGridPt: null,
    baselineGridConformance: null,
    isAsymmetric,
  };
}
