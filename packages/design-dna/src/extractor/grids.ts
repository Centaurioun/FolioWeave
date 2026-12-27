import { IdmlTextFrameRecord, IdmlStyleRecord } from '../../../contracts/src/index.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

export function extractGridStructure(textFrames: IdmlTextFrameRecord[], styles: IdmlStyleRecord[], pages: ExtractedPageGeometry[]): ExtractedGridStructure {
  const resolvedFrames = textFrames
    .filter((f) => f.isVisible && resolveFramePage(f, pages))
    .map((frame) => {
      const bounds = usableFrameBounds(frame);
      if (!bounds) return null;
      const width = bounds.right - bounds.left;
      const height = bounds.bottom - bounds.top;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
      return {
        frame,
        width,
        area: width * height,
      };
    })
    .filter((entry): entry is { frame: IdmlTextFrameRecord; width: number; area: number } => entry !== null);

  const areaByColumns = new Map<number, { totalArea: number; count: number }>();
  for (const entry of resolvedFrames) {
    const cols = entry.frame.columnCount;
    if (typeof cols !== 'number' || !Number.isInteger(cols) || cols <= 0) continue;
    const prev = areaByColumns.get(cols) ?? { totalArea: 0, count: 0 };
    areaByColumns.set(cols, { totalArea: prev.totalArea + entry.area, count: prev.count + 1 });
  }

  let columnCount: number | null = null;
  if (areaByColumns.size > 0) {
    const ranked = [...areaByColumns.entries()].sort(
      ([colsA, statA], [colsB, statB]) =>
        statB.totalArea - statA.totalArea || statB.count - statA.count || colsA - colsB
    );
    columnCount = ranked[0][0];
  }

  const perColumnWidths =
    columnCount !== null
      ? resolvedFrames
          .filter((entry) => entry.frame.columnCount === columnCount)
          .map((entry) => entry.width / columnCount)
          .filter((n) => Number.isFinite(n) && n > 0)
      : [];

  const columnWidthPt =
    perColumnWidths.length > 0
      ? Number((perColumnWidths.reduce((a, b) => a + b, 0) / perColumnWidths.length).toFixed(2))
      : null;
  void styles;
  const baselineGridPt = null;
  return {
    columnCount,
    columnWidthPt,
    gutterWidthPt: null,
    baselineGridPt,
    baselineGridConformance: null,
    isAsymmetric: null,
  };
}
