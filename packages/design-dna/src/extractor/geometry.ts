import { IdmlSpreadRecord, IdmlTextFrameRecord, IdmlImageFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedPageGeometry } from './types.ts';

const PT_TO_MM = 25.4 / 72;

export function extractPageGeometries(
  spread: IdmlSpreadRecord,
  textFrames: IdmlTextFrameRecord[],
  imageFrames: IdmlImageFrameRecord[]
): ExtractedPageGeometry[] {
  const isSinglePage = spread.pages.length === 1;

  return spread.pages.map((page, pageIdx) => {
    const rawBounds = page.geometricBounds ?? { top: 0, left: 0, bottom: 841.89, right: 595.28 }; // Default A4
    const widthPt = Math.max(1, rawBounds.right - rawBounds.left);
    const heightPt = Math.max(1, rawBounds.bottom - rawBounds.top);
    const widthMm = Number((widthPt * PT_TO_MM).toFixed(2));
    const heightMm = Number((heightPt * PT_TO_MM).toFixed(2));
    const aspectRatio = Number((widthPt / heightPt).toFixed(4));

    // Determine parity
    let parity: 'verso' | 'recto' | 'single' = 'single';
    if (!isSinglePage) {
      if (pageIdx === 0) {
        parity = 'verso';
      } else {
        parity = 'recto';
      }
    } else {
      const pageNum = parseInt(page.name, 10);
      if (!isNaN(pageNum)) {
        parity = pageNum % 2 === 0 ? 'verso' : 'recto';
      }
    }

    // Frames assigned to this page
    const pageTextFrames = textFrames.filter(
      (f) => (f.pageId === page.pageId || f.pageName === page.name) && f.bounds && f.isVisible
    );
    const pageImageFrames = imageFrames.filter(
      (f) => (f.pageName === page.name || spread.pages.length === 1) && f.bounds && f.isVisible
    );

    const allContentBounds = [
      ...pageTextFrames.map((f) => f.bounds!),
      ...pageImageFrames.map((f) => f.bounds!),
    ];

    let liveTop = rawBounds.top;
    let liveBottom = rawBounds.bottom;
    let liveLeft = rawBounds.left;
    let liveRight = rawBounds.right;
    let topMarginPt = 0;
    let bottomMarginPt = 0;
    let leftMarginPt = 0;
    let rightMarginPt = 0;

    if (allContentBounds.length > 0) {
      liveTop = Math.max(rawBounds.top, Math.min(...allContentBounds.map((b) => b.top)));
      liveBottom = Math.min(rawBounds.bottom, Math.max(...allContentBounds.map((b) => b.bottom)));
      liveLeft = Math.max(rawBounds.left, Math.min(...allContentBounds.map((b) => b.left)));
      liveRight = Math.min(rawBounds.right, Math.max(...allContentBounds.map((b) => b.right)));

      topMarginPt = Math.max(0, liveTop - rawBounds.top);
      bottomMarginPt = Math.max(0, rawBounds.bottom - liveBottom);
      leftMarginPt = Math.max(0, liveLeft - rawBounds.left);
      rightMarginPt = Math.max(0, rawBounds.right - liveRight);
    }

    // Inside / Outside margin resolution
    let insideMarginPt: number;
    let outsideMarginPt: number;

    if (parity === 'verso') {
      insideMarginPt = rightMarginPt;
      outsideMarginPt = leftMarginPt;
    } else if (parity === 'recto') {
      insideMarginPt = leftMarginPt;
      outsideMarginPt = rightMarginPt;
    } else {
      insideMarginPt = Math.min(leftMarginPt, rightMarginPt);
      outsideMarginPt = Math.max(leftMarginPt, rightMarginPt);
    }

    const liveWidth = Math.max(0, liveRight - liveLeft);
    const liveHeight = Math.max(0, liveBottom - liveTop);
    const liveAreaPt2 = Number((liveWidth * liveHeight).toFixed(2));
    const totalAreaPt2 = Number((widthPt * heightPt).toFixed(2));

    return {
      pageId: page.pageId,
      pageName: page.name,
      pageIndex: pageIdx,
      widthPt: Number(widthPt.toFixed(2)),
      heightPt: Number(heightPt.toFixed(2)),
      widthMm,
      heightMm,
      aspectRatio,
      parity,
      marginsPt: {
        top: Number(topMarginPt.toFixed(2)),
        bottom: Number(bottomMarginPt.toFixed(2)),
        inside: Number(insideMarginPt.toFixed(2)),
        outside: Number(outsideMarginPt.toFixed(2)),
      },
      marginsMm: {
        top: Number((topMarginPt * PT_TO_MM).toFixed(2)),
        bottom: Number((bottomMarginPt * PT_TO_MM).toFixed(2)),
        inside: Number((insideMarginPt * PT_TO_MM).toFixed(2)),
        outside: Number((outsideMarginPt * PT_TO_MM).toFixed(2)),
      },
      liveAreaBounds: {
        top: Number(liveTop.toFixed(2)),
        left: Number(liveLeft.toFixed(2)),
        bottom: Number(liveBottom.toFixed(2)),
        right: Number(liveRight.toFixed(2)),
      },
      liveAreaPt2,
      totalAreaPt2,
    };
  });
}
