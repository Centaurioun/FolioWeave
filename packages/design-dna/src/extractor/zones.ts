import { IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedPageGeometry, ExtractedTitlePlacementZones } from './types.ts';

export function extractTitlePlacementZones(
  textFrames: IdmlTextFrameRecord[],
  pages: ExtractedPageGeometry[]
): ExtractedTitlePlacementZones {
  // Find headline or title candidate frame:
  // Usually highest top position with prominent dimensions or style matching headline
  const visibleFrames = textFrames.filter((f) => f.isVisible && f.bounds);
  if (visibleFrames.length === 0 || pages.length === 0) {
    return {
      hasTitle: false,
      titleFrameId: null,
      verticalZone: null,
      horizontalZone: null,
      normalizedCentroid: null,
    };
  }

  // Look for frame with objectStyle matching title or largest height/width near top
  const titleCandidate = visibleFrames.find((f) => /baslik|title|head/i.test(f.objectStyle ?? '')) ||
    [...visibleFrames].sort((a, b) => a.bounds!.top - b.bounds!.top)[0];

  if (!titleCandidate || !titleCandidate.bounds) {
    return {
      hasTitle: false,
      titleFrameId: null,
      verticalZone: null,
      horizontalZone: null,
      normalizedCentroid: null,
    };
  }

  const b = titleCandidate.bounds;
  const spreadTop = Math.min(...pages.map((p) => p.liveAreaBounds.top));
  const spreadBottom = Math.max(...pages.map((p) => p.liveAreaBounds.bottom));
  const spreadLeft = Math.min(...pages.map((p) => p.liveAreaBounds.left));
  const spreadRight = Math.max(...pages.map((p) => p.liveAreaBounds.right));

  const spreadHeight = Math.max(1, spreadBottom - spreadTop);
  const spreadWidth = Math.max(1, spreadRight - spreadLeft);

  const centerY = (b.top + b.bottom) / 2;
  const centerX = (b.left + b.right) / 2;

  const normY = Math.max(0, Math.min(1, (centerY - spreadTop) / spreadHeight));
  const normX = Math.max(0, Math.min(1, (centerX - spreadLeft) / spreadWidth));

  let verticalZone: 'top' | 'middle' | 'bottom' = 'middle';
  if (normY < 0.35) {
    verticalZone = 'top';
  } else if (normY > 0.65) {
    verticalZone = 'bottom';
  }

  let horizontalZone: 'verso-left' | 'centered' | 'recto-right' | 'cross-gutter-span' = 'centered';
  if (pages.length >= 2) {
    const spineX = pages[0].liveAreaBounds.right;
    if (b.left < spineX && b.right > spineX) {
      horizontalZone = 'cross-gutter-span';
    } else if (normX < 0.38) {
      horizontalZone = 'verso-left';
    } else if (normX > 0.62) {
      horizontalZone = 'recto-right';
    }
  } else {
    if (normX < 0.35) {
      horizontalZone = 'verso-left';
    } else if (normX > 0.65) {
      horizontalZone = 'recto-right';
    }
  }

  return {
    hasTitle: true,
    titleFrameId: titleCandidate.frameId,
    verticalZone,
    horizontalZone,
    normalizedCentroid: {
      x: Number(normX.toFixed(3)),
      y: Number(normY.toFixed(3)),
    },
  };
}
