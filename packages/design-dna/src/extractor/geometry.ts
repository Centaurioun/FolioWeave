import { type IdmlSpreadRecord, type IdmlTextFrameRecord, type IdmlImageFrameRecord } from '../../../contracts/src/index.ts';
import { type ExtractedPageGeometry } from './types.ts';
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
      // Page bounds alone do not describe the publication's margin guides or live area.
      marginsPt: null,
      marginsMm: null,
      liveAreaBounds: null,
      liveAreaPt2: null,
      totalAreaPt2: widthPt === null || heightPt === null ? null : Number((widthPt * heightPt).toFixed(2)),
    };
  });
}
