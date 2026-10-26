import { IdmlImageFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedImageOccupancy, ExtractedImageFrameItem, ExtractedPageGeometry } from './types.ts';

export function extractImageOccupancy(
  imageFrames: IdmlImageFrameRecord[],
  pages: ExtractedPageGeometry[]
): ExtractedImageOccupancy {
  const visibleFrames = imageFrames.filter((f) => f.isVisible && f.bounds);
  const totalPageArea = pages.reduce((sum, p) => sum + p.totalAreaPt2, 0);

  const frames: ExtractedImageFrameItem[] = [];
  let totalImageAreaPt2 = 0;
  let hasHeroImage = false;

  for (const f of visibleFrames) {
    const b = f.bounds!;
    const widthPt = Math.max(0, b.right - b.left);
    const heightPt = Math.max(0, b.bottom - b.top);
    const areaPt2 = widthPt * heightPt;
    totalImageAreaPt2 += areaPt2;

    const aspectRatio = heightPt > 0 ? Number((widthPt / heightPt).toFixed(3)) : 1.0;
    let orientation: 'landscape' | 'portrait' | 'square' = 'square';
    if (aspectRatio > 1.15) {
      orientation = 'landscape';
    } else if (aspectRatio < 0.85) {
      orientation = 'portrait';
    }

    // Hero image threshold: >= 35% of a page area or spans >= 85% of page width
    const pageTarget = pages.find((p) => p.pageName === f.pageName) || pages[0];
    const pageArea = pageTarget ? pageTarget.totalAreaPt2 : totalPageArea;
    const pageWidth = pageTarget ? pageTarget.widthPt : 595.28;

    const isHero =
      (pageArea > 0 && areaPt2 / pageArea >= 0.35) || (pageWidth > 0 && widthPt / pageWidth >= 0.85);

    if (isHero) {
      hasHeroImage = true;
    }

    frames.push({
      frameId: f.frameId,
      bounds: {
        top: Number(b.top.toFixed(2)),
        left: Number(b.left.toFixed(2)),
        bottom: Number(b.bottom.toFixed(2)),
        right: Number(b.right.toFixed(2)),
      },
      widthPt: Number(widthPt.toFixed(2)),
      heightPt: Number(heightPt.toFixed(2)),
      aspectRatio,
      orientation,
      isHero,
    });
  }

  const imageOccupancyRatio =
    totalPageArea > 0
      ? Number(Math.min(1.0, totalImageAreaPt2 / totalPageArea).toFixed(4))
      : 0;

  return {
    imageCount: frames.length,
    totalImageAreaPt2: Number(totalImageAreaPt2.toFixed(2)),
    imageOccupancyRatio,
    hasHeroImage,
    frames,
  };
}
