import { IdmlTextFrameRecord, IdmlStyleRecord } from '../../../contracts/src/index.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

export function extractGridStructure(
  textFrames: IdmlTextFrameRecord[],
  styles: IdmlStyleRecord[],
  pages: ExtractedPageGeometry[]
): ExtractedGridStructure {
  const visibleFrames = textFrames
    .filter((f) => f.isVisible && f.spreadType === 'document-spread')
    .map((frame) => {
      const bounds = usableFrameBounds(frame);
      const page = resolveFramePage(frame, pages);
      if (!bounds || !page) return null;
      const width = bounds.right - bounds.left;
      const height = bounds.bottom - bounds.top;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
      return { frame, width, area: width * height };
    })
    .filter((item): item is { frame: IdmlTextFrameRecord; width: number; area: number } => item !== null);

  // Determine dominant body-frame columnCount by total frame area (tie-break by count, then columnCount)
  const areaByColCount = new Map<number, { totalArea: number; count: number }>();
  for (const item of visibleFrames) {
    const col = item.frame.columnCount;
    if (Number.isInteger(col) && col! > 0) {
      const prev = areaByColCount.get(col!) ?? { totalArea: 0, count: 0 };
      areaByColCount.set(col!, { totalArea: prev.totalArea + item.area, count: prev.count + 1 });
    }
  }

  let columnCount: number | null = null;
  if (areaByColCount.size > 0) {
    columnCount = [...areaByColCount.entries()].sort(
      (a, b) => b[1].totalArea - a[1].totalArea || b[1].count - a[1].count || b[0] - a[0]
    )[0]![0];
  }

  const isMeasuredGutter = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;

  // Prefer gutter measured on frames matching the dominant columnCount; fallback to any measured frame
  const dominantFrames =
    columnCount !== null ? visibleFrames.filter((item) => item.frame.columnCount === columnCount) : [];
  const dominantMeasuredGutters = dominantFrames
    .map((item) => item.frame.columnGutterPt)
    .filter(isMeasuredGutter);
  const allMeasuredGutters = visibleFrames
    .map((item) => item.frame.columnGutterPt)
    .filter(isMeasuredGutter);
  const guttersToAverage =
    dominantMeasuredGutters.length > 0 ? dominantMeasuredGutters : allMeasuredGutters;

  const gutterWidthPt =
    guttersToAverage.length > 0
      ? Number(
          (guttersToAverage.reduce((sum, g) => sum + g, 0) / guttersToAverage.length).toFixed(2)
        )
      : null;

  // Compute exact per-column width: (frameWidth - (columnCount - 1) * gutterWidthPt) / columnCount
  let columnWidthPt: number | null = null;
  if (columnCount !== null && dominantFrames.length > 0) {
    const perColumnWidths: number[] = [];
    for (const item of dominantFrames) {
      if (columnCount === 1) {
        perColumnWidths.push(item.width);
      } else {
        const frameGutter = isMeasuredGutter(item.frame.columnGutterPt)
          ? item.frame.columnGutterPt
          : gutterWidthPt;
        if (frameGutter !== null) {
          const perCol = (item.width - (columnCount - 1) * frameGutter) / columnCount;
          if (Number.isFinite(perCol) && perCol > 0) {
            perColumnWidths.push(perCol);
          }
        }
      }
    }
    if (perColumnWidths.length > 0) {
      columnWidthPt = Number(
        (perColumnWidths.reduce((sum, w) => sum + w, 0) / perColumnWidths.length).toFixed(2)
      );
    }
  }

  void styles;
  const baselineGridPt = null;
  return {
    columnCount,
    columnWidthPt,
    gutterWidthPt,
    baselineGridPt,
    baselineGridConformance: null,
    isAsymmetric: null,
  };
}
