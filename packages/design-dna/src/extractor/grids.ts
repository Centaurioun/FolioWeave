import { IdmlTextFrameRecord, IdmlStyleRecord } from '../../../contracts/src/index.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';

export function extractGridStructure(
  textFrames: IdmlTextFrameRecord[],
  styles: IdmlStyleRecord[],
  pages: ExtractedPageGeometry[]
): ExtractedGridStructure {
  // Filter active visible text frames with bounds
  const visibleFrames = textFrames.filter((f) => f.isVisible && f.bounds);

  // 1. Column detection
  // Check declared column counts from frames
  const declaredColumns = visibleFrames
    .map((f) => f.columnCount)
    .filter((c): c is number => typeof c === 'number' && c > 0);

  let columnCount = declaredColumns.length > 0 ? Math.max(...declaredColumns) : 1;

  // Spatial column interval clustering if multiple frames exist
  let columnWidthPt = 0;
  let gutterWidthPt = 0;

  if (visibleFrames.length > 0) {
    const widths = visibleFrames.map((f) => f.bounds!.right - f.bounds!.left);
    columnWidthPt = Math.round(widths.reduce((a, b) => a + b, 0) / widths.length);

    // If multiple columns detected side-by-side on the same page
    for (const page of pages) {
      const pageFrames = visibleFrames.filter(
        (f) => f.pageId === page.pageId || f.pageName === page.pageName
      );
      if (pageFrames.length >= 2) {
        // Sort by left edge
        const sorted = [...pageFrames].sort((a, b) => a.bounds!.left - b.bounds!.left);
        const gutters: number[] = [];
        for (let i = 0; i < sorted.length - 1; i++) {
          const gap = sorted[i + 1].bounds!.left - sorted[i].bounds!.right;
          if (gap > 2 && gap < 60) {
            gutters.push(gap);
          }
        }
        if (gutters.length > 0) {
          gutterWidthPt = Math.round(gutters.reduce((a, b) => a + b, 0) / gutters.length);
          if (columnCount === 1) {
            columnCount = Math.min(6, sorted.length);
          }
        }
      }
    }
  }

  if (columnWidthPt <= 0 && pages.length > 0) {
    // Default estimated from page width
    const avgPageWidth = pages.reduce((a, p) => a + p.widthPt, 0) / pages.length;
    columnWidthPt = Math.round((avgPageWidth - 80) / columnCount);
    gutterWidthPt = columnCount > 1 ? 12 : 0;
  }

  // 2. Baseline Grid & Vertical Rhythm
  let baselineGridPt: number | null = null;
  const bodyStyles = styles.filter(
    (s) => s.kind === 'paragraph' && /body|metin|paragraf|normal/i.test(s.name) && s.leading
  );
  const anyParaStyleWithLeading = styles.find((s) => s.kind === 'paragraph' && s.leading);

  const leadingSource = bodyStyles[0] || anyParaStyleWithLeading;
  if (leadingSource?.leading) {
    const parsedLeading = parseFloat(leadingSource.leading);
    if (!isNaN(parsedLeading) && parsedLeading > 0) {
      baselineGridPt = Number(parsedLeading.toFixed(2));
    }
  }

  // Baseline conformance index
  let baselineGridConformance = 1.0;
  if (baselineGridPt && visibleFrames.length > 0 && pages.length > 0) {
    let alignedFrames = 0;
    const topPage = pages[0].liveAreaBounds.top;
    for (const frame of visibleFrames) {
      const deltaY = Math.abs((frame.bounds!.top - topPage) % baselineGridPt);
      if (deltaY <= 2.0 || Math.abs(baselineGridPt - deltaY) <= 2.0) {
        alignedFrames++;
      }
    }
    baselineGridConformance = Number((alignedFrames / visibleFrames.length).toFixed(2));
  }

  return {
    columnCount: Math.min(6, Math.max(1, columnCount)),
    columnWidthPt: Math.max(10, columnWidthPt),
    gutterWidthPt: Math.max(0, gutterWidthPt),
    baselineGridPt,
    baselineGridConformance,
    isAsymmetric: columnCount > 1 && visibleFrames.some((f) => Math.abs((f.bounds!.right - f.bounds!.left) - columnWidthPt) > 20),
  };
}
