import { IdmlSpreadRecord, IdmlTextFrameRecord, IdmlImageFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedPageGeometry } from './types.ts';
import { polygonMatchesBounds } from './geometry-evidence.ts';

const PT_TO_MM = 25.4 / 72;

export function extractPageGeometries(
  spread: IdmlSpreadRecord,
  _textFrames: IdmlTextFrameRecord[],
  _imageFrames: IdmlImageFrameRecord[]
): ExtractedPageGeometry[] {
  return spread.pages.map((page, pageIdx) => {
    const bounds = page.worldBounds ?? (page.coordinateFrame === 'raw-object' ? null : page.geometricBounds);
    const valid = bounds &&
      Number.isFinite(bounds.top) && Number.isFinite(bounds.left) &&
      Number.isFinite(bounds.bottom) && Number.isFinite(bounds.right) &&
      bounds.bottom > bounds.top && bounds.right > bounds.left &&
      (page.coordinateFrame !== 'raw-object' || polygonMatchesBounds(page.polygon, bounds));
    const widthPt = valid ? bounds.right - bounds.left : null;
    const heightPt = valid ? bounds.bottom - bounds.top : null;
    const widthMm = widthPt === null ? null : Number((widthPt * PT_TO_MM).toFixed(2));
    const heightMm = heightPt === null ? null : Number((heightPt * PT_TO_MM).toFixed(2));

    const rawMargins = page.marginsPt;
    const hasValidMargins =
      valid &&
      rawMargins != null &&
      Number.isFinite(rawMargins.top) &&
      rawMargins.top >= 0 &&
      Number.isFinite(rawMargins.bottom) &&
      rawMargins.bottom >= 0 &&
      Number.isFinite(rawMargins.inside) &&
      rawMargins.inside >= 0 &&
      Number.isFinite(rawMargins.outside) &&
      rawMargins.outside >= 0;

    const marginsPt = hasValidMargins
      ? {
          top: Number(rawMargins.top.toFixed(2)),
          bottom: Number(rawMargins.bottom.toFixed(2)),
          inside: Number(rawMargins.inside.toFixed(2)),
          outside: Number(rawMargins.outside.toFixed(2)),
        }
      : null;

    const marginsMm =
      hasValidMargins && rawMargins
        ? {
            top: Number((rawMargins.top * PT_TO_MM).toFixed(2)),
            bottom: Number((rawMargins.bottom * PT_TO_MM).toFixed(2)),
            inside: Number((rawMargins.inside * PT_TO_MM).toFixed(2)),
            outside: Number((rawMargins.outside * PT_TO_MM).toFixed(2)),
          }
        : null;

    let liveAreaBounds: ExtractedPageGeometry['liveAreaBounds'] = null;
    let liveAreaPt2: number | null = null;
    if (valid && bounds && hasValidMargins && rawMargins) {
      const isLeftFacing = spread.pages.length === 2 && pageIdx === 0;
      const liveTop = bounds.top + rawMargins.top;
      const liveBottom = bounds.bottom - rawMargins.bottom;
      const liveLeft = bounds.left + (isLeftFacing ? rawMargins.outside : rawMargins.inside);
      const liveRight = bounds.right - (isLeftFacing ? rawMargins.inside : rawMargins.outside);
      if (liveBottom > liveTop && liveRight > liveLeft) {
        liveAreaBounds = {
          top: Number(liveTop.toFixed(2)),
          left: Number(liveLeft.toFixed(2)),
          bottom: Number(liveBottom.toFixed(2)),
          right: Number(liveRight.toFixed(2)),
        };
        liveAreaPt2 = Number(((liveRight - liveLeft) * (liveBottom - liveTop)).toFixed(2));
      }
    }

    return {
      pageId: page.pageId,
      pageName: page.name,
      pageIndex: pageIdx,
      widthPt: widthPt === null ? null : Number(widthPt.toFixed(2)),
      heightPt: heightPt === null ? null : Number(heightPt.toFixed(2)),
      widthMm,
      heightMm,
      aspectRatio: widthPt === null || heightPt === null ? null : Number((widthPt / heightPt).toFixed(4)),
      // Physical page parity needs explicit folio/publication chronology. Array order and names
      // are not evidence for recto/verso assignment.
      parity: spread.pages.length === 1 ? 'single' : 'unknown',
      pageBounds: valid ? { ...bounds } : null,
      marginsPt,
      marginsMm,
      liveAreaBounds,
      liveAreaPt2,
      totalAreaPt2: widthPt === null || heightPt === null ? null : Number((widthPt * heightPt).toFixed(2)),
    };
  });
}
