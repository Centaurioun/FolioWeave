import { type IdmlTextFrameRecord, type IdmlStyleRecord } from '../../../contracts/src/index.ts';
import { type ExtractedGridStructure, type ExtractedPageGeometry } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

export function extractGridStructure(textFrames: IdmlTextFrameRecord[], styles: IdmlStyleRecord[], pages: ExtractedPageGeometry[]): ExtractedGridStructure {
  const visibleFrames = textFrames.filter((f) => f.isVisible && usableFrameBounds(f) && resolveFramePage(f,pages));
  const declared = visibleFrames.map((f) => f.columnCount).filter((n): n is number => Number.isInteger(n) && n! > 0);
  const uniqueDeclared = [...new Set(declared)];
  const widths = visibleFrames.filter((f) => f.columnCount === 1).map((f) => { const b=usableFrameBounds(f)!;return b.right-b.left; }).filter((n) => Number.isFinite(n) && n > 0);
  const columnCount = uniqueDeclared.length === 1 ? uniqueDeclared[0] : null;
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
