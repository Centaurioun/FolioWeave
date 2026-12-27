import { IdmlTextFrameRecord, IdmlStyleRecord } from '../../../contracts/src/index.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

export function extractGridStructure(textFrames: IdmlTextFrameRecord[], styles: IdmlStyleRecord[], pages: ExtractedPageGeometry[]): ExtractedGridStructure {
  const visibleFrames = textFrames.filter((f) => f.isVisible && usableFrameBounds(f) && resolveFramePage(f, pages));
  const pageGutters = pages
    .map((p) => p.columnGutterPt)
    .filter((g): g is number => typeof g === 'number' && Number.isFinite(g) && g >= 0);
  const gutterWidthPt = pageGutters.length > 0
    ? Number((pageGutters.reduce((sum, g) => sum + g, 0) / pageGutters.length).toFixed(2))
    : null;

  const areaByColCount = new Map<number, number>();
  for (const frame of visibleFrames) {
    if (!Number.isInteger(frame.columnCount) || frame.columnCount! <= 0) continue;
    const b = usableFrameBounds(frame)!;
    const area = (b.right - b.left) * (b.bottom - b.top);
    if (!Number.isFinite(area) || area <= 0) continue;
    const count = frame.columnCount!;
    areaByColCount.set(count, (areaByColCount.get(count) ?? 0) + area);
  }

  let columnCount: number | null = null;
  let maxArea = -1;
  for (const [count, area] of areaByColCount.entries()) {
    if (area > maxArea || (area === maxArea && (columnCount === null || count > columnCount))) {
      maxArea = area;
      columnCount = count;
    }
  }

  const colWidths: number[] = [];
  if (columnCount !== null) {
    for (const frame of visibleFrames) {
      if (frame.columnCount !== columnCount) continue;
      const b = usableFrameBounds(frame)!;
      const frameWidth = b.right - b.left;
      if (!Number.isFinite(frameWidth) || frameWidth <= 0) continue;
      const page = resolveFramePage(frame, pages);
      const gutter = page?.columnGutterPt ?? gutterWidthPt ?? 0;
      const totalGutter = columnCount > 1 ? gutter * (columnCount - 1) : 0;
      const perCol = frameWidth > totalGutter ? (frameWidth - totalGutter) / columnCount : frameWidth / columnCount;
      if (Number.isFinite(perCol) && perCol > 0) {
        colWidths.push(perCol);
      }
    }
  }

  const columnWidthPt = colWidths.length > 0
    ? Number((colWidths.reduce((sum, w) => sum + w, 0) / colWidths.length).toFixed(2))
    : null;

  let isAsymmetric: boolean | null = null;
  if (colWidths.length === 1) {
    isAsymmetric = false;
  } else if (colWidths.length >= 2 && columnWidthPt !== null && columnWidthPt > 0) {
    const minW = Math.min(...colWidths);
    const maxW = Math.max(...colWidths);
    isAsymmetric = (maxW - minW) / columnWidthPt > 0.15;
  }

  void styles;
  const baselineGridPt = null;
  return {
    columnCount,
    columnWidthPt,
    gutterWidthPt,
    baselineGridPt,
    baselineGridConformance: null,
    isAsymmetric,
  };
}
