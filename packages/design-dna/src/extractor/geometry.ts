import { IdmlSpreadRecord, IdmlTextFrameRecord, IdmlImageFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedPageGeometry } from './types.ts';
import { polygonMatchesBounds, resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

const PT_TO_MM = 25.4 / 72;
const INSET_EPSILON_PT = 0.01;

export function extractPageGeometries(
  spread: IdmlSpreadRecord,
  textFrames: IdmlTextFrameRecord[],
  imageFrames: IdmlImageFrameRecord[]
): ExtractedPageGeometry[] {
  const basePages: ExtractedPageGeometry[] = spread.pages.map((page, pageIdx) => {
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
      marginsPt: null,
      marginsMm: null,
      marginsSource: 'unknown',
      liveAreaBounds: null,
      liveAreaPt2: null,
      totalAreaPt2: widthPt === null || heightPt === null ? null : Number((widthPt * heightPt).toFixed(2)),
    };
  });

  const visibleFrames = [...textFrames, ...imageFrames].filter((frame) => frame.isVisible);
  if (visibleFrames.length === 0) {
    return basePages;
  }

  // Group strictly inset visible frames per page, excluding full-bleed frames touching or crossing edges.
  const insetBoundsByPageId = new Map<
    string,
    Array<{ top: number; left: number; bottom: number; right: number }>
  >();

  for (const frame of visibleFrames) {
    const page = resolveFramePage(frame, basePages);
    if (!page?.pageBounds) continue;
    const bounds = usableFrameBounds(frame);
    if (!bounds) continue;
    const pb = page.pageBounds;
    const isStrictlyInset =
      bounds.top > pb.top + INSET_EPSILON_PT &&
      bounds.left > pb.left + INSET_EPSILON_PT &&
      bounds.bottom < pb.bottom - INSET_EPSILON_PT &&
      bounds.right < pb.right - INSET_EPSILON_PT;
    if (!isStrictlyInset) continue;
    const list = insetBoundsByPageId.get(page.pageId) ?? [];
    list.push(bounds);
    insetBoundsByPageId.set(page.pageId, list);
  }

  const twoPageBounds =
    basePages.length === 2 && basePages[0].pageBounds && basePages[1].pageBounds
      ? [basePages[0].pageBounds, basePages[1].pageBounds]
      : null;

  return basePages.map((page, pageIdx) => {
    if (!page.pageBounds) return page;
    const insetFrames = insetBoundsByPageId.get(page.pageId);
    if (!insetFrames || insetFrames.length === 0) {
      return page;
    }

    const envTop = Math.min(...insetFrames.map((b) => b.top));
    const envLeft = Math.min(...insetFrames.map((b) => b.left));
    const envBottom = Math.max(...insetFrames.map((b) => b.bottom));
    const envRight = Math.max(...insetFrames.map((b) => b.right));

    const pb = page.pageBounds;
    const topPt = envTop - pb.top;
    const bottomPt = pb.bottom - envBottom;
    const leftPt = envLeft - pb.left;
    const rightPt = pb.right - envRight;

    // For a 2-page spread, the left page has its spine on the right and the right page has its spine on the left.
    let insidePt = leftPt;
    let outsidePt = rightPt;
    if (twoPageBounds) {
      const otherBounds = twoPageBounds[pageIdx === 0 ? 1 : 0];
      const isLeftPage = pb.left < otherBounds.left;
      insidePt = isLeftPage ? rightPt : leftPt;
      outsidePt = isLeftPage ? leftPt : rightPt;
    }

    const marginsPt = {
      top: Number(topPt.toFixed(2)),
      bottom: Number(bottomPt.toFixed(2)),
      inside: Number(insidePt.toFixed(2)),
      outside: Number(outsidePt.toFixed(2)),
    };
    const marginsMm = {
      top: Number((topPt * PT_TO_MM).toFixed(2)),
      bottom: Number((bottomPt * PT_TO_MM).toFixed(2)),
      inside: Number((insidePt * PT_TO_MM).toFixed(2)),
      outside: Number((outsidePt * PT_TO_MM).toFixed(2)),
    };
    const liveAreaBounds = {
      top: Number(envTop.toFixed(2)),
      left: Number(envLeft.toFixed(2)),
      bottom: Number(envBottom.toFixed(2)),
      right: Number(envRight.toFixed(2)),
    };
    const liveAreaPt2 = Number(((envRight - envLeft) * (envBottom - envTop)).toFixed(2));

    return {
      ...page,
      marginsPt,
      marginsMm,
      marginsSource: 'frame-envelope-inferred',
      liveAreaBounds,
      liveAreaPt2,
    };
  });
}
