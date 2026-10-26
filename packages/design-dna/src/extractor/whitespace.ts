import { IdmlTextFrameRecord, IdmlImageFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedPageGeometry, ExtractedWhitespaceMetrics } from './types.ts';

interface Rect {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

/**
 * Calculates union area of a list of axis-aligned rectangles.
 * Uses 1D sweep-line algorithm for exact 2D rectangle union.
 */
function calculateUnionArea(rects: Rect[]): number {
  if (rects.length === 0) return 0;
  if (rects.length === 1) {
    const r = rects[0];
    return Math.max(0, r.right - r.left) * Math.max(0, r.bottom - r.top);
  }

  // Get all unique x coordinates
  const xEvents: number[] = [];
  for (const r of rects) {
    xEvents.push(r.left, r.right);
  }
  xEvents.sort((a, b) => a - b);
  const uniqueX = Array.from(new Set(xEvents));

  let totalArea = 0;

  for (let i = 0; i < uniqueX.length - 1; i++) {
    const x1 = uniqueX[i];
    const x2 = uniqueX[i + 1];
    const dx = x2 - x1;
    if (dx <= 0.001) continue;

    // Find all rectangles that span [x1, x2]
    const spanningYIntervals: Array<[number, number]> = [];
    for (const r of rects) {
      if (r.left <= x1 && r.right >= x2) {
        spanningYIntervals.push([r.top, r.bottom]);
      }
    }

    if (spanningYIntervals.length === 0) continue;

    // Merge y-intervals
    spanningYIntervals.sort((a, b) => a[0] - b[0]);
    let mergedYLength = 0;
    let [currStart, currEnd] = spanningYIntervals[0];

    for (let j = 1; j < spanningYIntervals.length; j++) {
      const [nextStart, nextEnd] = spanningYIntervals[j];
      if (nextStart <= currEnd) {
        currEnd = Math.max(currEnd, nextEnd);
      } else {
        mergedYLength += Math.max(0, currEnd - currStart);
        currStart = nextStart;
        currEnd = nextEnd;
      }
    }
    mergedYLength += Math.max(0, currEnd - currStart);

    totalArea += dx * mergedYLength;
  }

  return totalArea;
}

export function extractWhitespaceMetrics(
  pages: ExtractedPageGeometry[],
  textFrames: IdmlTextFrameRecord[],
  imageFrames: IdmlImageFrameRecord[]
): ExtractedWhitespaceMetrics {
  const totalPageArea = pages.reduce((sum, p) => sum + p.totalAreaPt2, 0);
  const totalLiveArea = pages.reduce((sum, p) => sum + p.liveAreaPt2, 0);

  if (totalPageArea <= 0) {
    return {
      totalWhitespaceRatio: 1.0,
      internalLiveAreaWhitespaceRatio: 1.0,
      marginWhitespaceRatio: 0.0,
      contentAreaPt2: 0,
    };
  }

  const allFrames = [
    ...textFrames.filter((f) => f.isVisible && f.bounds).map((f) => f.bounds!),
    ...imageFrames.filter((f) => f.isVisible && f.bounds).map((f) => f.bounds!),
  ];

  const contentAreaPt2 = Number(calculateUnionArea(allFrames).toFixed(2));

  const totalWhitespaceRatio = Number(
    Math.max(0, Math.min(1, 1.0 - contentAreaPt2 / totalPageArea)).toFixed(4)
  );

  let internalLiveAreaWhitespaceRatio = 0.0;
  if (totalLiveArea > 0) {
    internalLiveAreaWhitespaceRatio = Number(
      Math.max(0, Math.min(1, 1.0 - contentAreaPt2 / totalLiveArea)).toFixed(4)
    );
  }

  const marginWhitespaceRatio = Number(
    Math.max(0, Math.min(1, (totalPageArea - totalLiveArea) / totalPageArea)).toFixed(4)
  );

  return {
    totalWhitespaceRatio,
    internalLiveAreaWhitespaceRatio,
    marginWhitespaceRatio,
    contentAreaPt2,
  };
}
