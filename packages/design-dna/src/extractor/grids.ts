import { IdmlTextFrameRecord, IdmlStyleRecord } from '../../../contracts/src/index.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

const ASYMMETRY_SPREAD_THRESHOLD = 0.15;

export function extractGridStructure(
  textFrames: IdmlTextFrameRecord[],
  styles: IdmlStyleRecord[],
  pages: ExtractedPageGeometry[]
): ExtractedGridStructure {
  void styles;
  const visibleFrames = textFrames
    .filter((f) => f.isVisible && resolveFramePage(f, pages))
    .map((frame) => {
      const bounds = usableFrameBounds(frame);
      if (!bounds) return null;
      const width = bounds.right - bounds.left;
      const height = bounds.bottom - bounds.top;
      const area = width * height;
      const declaredCols = frame.columnCount;
      if (
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        !(width > 0) ||
        !(height > 0) ||
        !(area > 0) ||
        !Number.isInteger(declaredCols) ||
        declaredCols! < 1 ||
        declaredCols! > 6
      ) {
        return null;
      }
      return {
        columnCount: declaredCols!,
        width,
        area,
        perColumnWidth: width / declaredCols!,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  if (visibleFrames.length === 0) {
    return {
      columnCount: null,
      columnWidthPt: null,
      gutterWidthPt: null,
      baselineGridPt: null,
      baselineGridConformance: null,
      isAsymmetric: null,
    };
  }

  const areaByColumnCount = new Map<number, number>();
  for (const item of visibleFrames) {
    areaByColumnCount.set(
      item.columnCount,
      (areaByColumnCount.get(item.columnCount) ?? 0) + item.area
    );
  }

  const dominantEntry = [...areaByColumnCount.entries()].sort(
    (a, b) => b[1] - a[1] || a[0] - b[0]
  )[0];
  const columnCount = dominantEntry ? dominantEntry[0] : null;

  const matchingWidths =
    columnCount === null
      ? []
      : visibleFrames
          .filter((item) => item.columnCount === columnCount)
          .map((item) => item.perColumnWidth)
          .filter((w) => Number.isFinite(w) && w > 0);

  const columnWidthPt =
    matchingWidths.length > 0
      ? Number(
          (
            matchingWidths.reduce((sum, w) => sum + w, 0) / matchingWidths.length
          ).toFixed(2)
        )
      : null;

  let isAsymmetric: boolean | null = null;
  if (matchingWidths.length === 1) {
    isAsymmetric = false;
  } else if (matchingWidths.length >= 2) {
    const minW = Math.min(...matchingWidths);
    const maxW = Math.max(...matchingWidths);
    isAsymmetric = maxW > 0 ? (maxW - minW) / maxW > ASYMMETRY_SPREAD_THRESHOLD : false;
  }

  return {
    columnCount,
    columnWidthPt,
    gutterWidthPt: null,
    baselineGridPt: null,
    baselineGridConformance: null,
    isAsymmetric,
  };
}
