import { IdmlTextFrameRecord, IdmlStyleRecord } from '../../../contracts/src/index.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

export function extractGridStructure(textFrames: IdmlTextFrameRecord[], styles: IdmlStyleRecord[], pages: ExtractedPageGeometry[]): ExtractedGridStructure {
  const visibleFrames = textFrames.filter((f) => f.isVisible && usableFrameBounds(f) && resolveFramePage(f,pages));
  const declared = visibleFrames.map((f) => f.columnCount).filter((n): n is number => Number.isInteger(n) && n! > 0);
  const freq = new Map<number, number>();
  for (const count of declared) {
    freq.set(count, (freq.get(count) ?? 0) + 1);
  }
  const columnCount =
    freq.size > 0
      ? [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0]
      : null;
  const widths = visibleFrames
    .filter((f) => Number.isInteger(f.columnCount) && f.columnCount! > 0)
    .map((f) => {
      const b = usableFrameBounds(f)!;
      return (b.right - b.left) / f.columnCount!;
    })
    .filter((n) => Number.isFinite(n) && n > 0);
  const columnWidthPt = widths.length > 0 ? Number((widths.reduce((a, b) => a + b, 0) / widths.length).toFixed(2)) : null;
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
