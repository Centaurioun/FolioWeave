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

    const mp = page.marginPreference;
    const hasValidMargins = Boolean(
      valid &&
      widthPt !== null &&
      heightPt !== null &&
      mp &&
      Number.isFinite(mp.top) && mp.top >= 0 &&
      Number.isFinite(mp.bottom) && mp.bottom >= 0 &&
      Number.isFinite(mp.left) && mp.left >= 0 &&
      Number.isFinite(mp.right) && mp.right >= 0 &&
      widthPt - mp.left - mp.right > 0 &&
      heightPt - mp.top - mp.bottom > 0
    );
    const marginsPt = hasValidMargins && mp
      ? {
          top: Number(mp.top.toFixed(2)),
          bottom: Number(mp.bottom.toFixed(2)),
          inside: Number(mp.left.toFixed(2)),
          outside: Number(mp.right.toFixed(2)),
        }
      : null;
    const marginsMm = hasValidMargins && mp
      ? {
          top: Number((mp.top * PT_TO_MM).toFixed(2)),
          bottom: Number((mp.bottom * PT_TO_MM).toFixed(2)),
          inside: Number((mp.left * PT_TO_MM).toFixed(2)),
          outside: Number((mp.right * PT_TO_MM).toFixed(2)),
        }
      : null;
    const liveAreaBounds = hasValidMargins && mp && bounds
      ? {
          top: Number((bounds.top + mp.top).toFixed(2)),
          left: Number((bounds.left + mp.left).toFixed(2)),
          bottom: Number((bounds.bottom - mp.bottom).toFixed(2)),
          right: Number((bounds.right - mp.right).toFixed(2)),
        }
      : null;
    const liveAreaPt2 = hasValidMargins && mp && widthPt !== null && heightPt !== null
      ? Number(((widthPt - mp.left - mp.right) * (heightPt - mp.top - mp.bottom)).toFixed(2))
      : null;
    const columnGutterPt = mp && typeof mp.columnGutter === 'number' && Number.isFinite(mp.columnGutter) && mp.columnGutter >= 0
      ? Number(mp.columnGutter.toFixed(2))
      : null;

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
      ...(columnGutterPt !== null ? { columnGutterPt } : {}),
    };
  });
}
