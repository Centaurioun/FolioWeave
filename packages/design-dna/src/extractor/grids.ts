import {
  IdmlStoryRecord,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
  classifyEditorialStyleRole,
} from '../../../contracts/src/index.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';

interface MeasuredFrame {
  frame: IdmlTextFrameRecord;
  widthPt: number;
  areaPt2: number;
  columnCount: number | null;
  isBodyCandidate: boolean;
}

export function extractGridStructure(
  textFrames: IdmlTextFrameRecord[],
  styles: IdmlStyleRecord[],
  pages: ExtractedPageGeometry[],
  stories?: IdmlStoryRecord[]
): ExtractedGridStructure {
  const styleByKey = new Map<string, IdmlStyleRecord>();
  for (const style of styles) {
    if (style.kind !== 'paragraph') continue;
    styleByKey.set(style.styleId, style);
    styleByKey.set(style.name, style);
  }

  const storyById = new Map<string, IdmlStoryRecord>();
  if (stories) {
    for (const story of stories) {
      if (story.isActive && story.storyContext === 'document-active') {
        storyById.set(story.storyId, story);
      }
    }
  }

  const measuredFrames: MeasuredFrame[] = [];
  for (const frame of textFrames) {
    if (!frame.isVisible) continue;
    const bounds = usableFrameBounds(frame);
    if (!bounds || !resolveFramePage(frame, pages)) continue;
    const widthPt = bounds.right - bounds.left;
    const heightPt = bounds.bottom - bounds.top;
    if (!Number.isFinite(widthPt) || !Number.isFinite(heightPt) || widthPt <= 0 || heightPt <= 0) continue;

    const declaredCols =
      typeof frame.columnCount === 'number' && Number.isInteger(frame.columnCount) && frame.columnCount > 0
        ? frame.columnCount
        : null;

    let isBodyCandidate = true;
    const story = frame.parentStoryId ? storyById.get(frame.parentStoryId) : undefined;
    if (story && story.appliedParagraphStyles.length > 0) {
      const roles = story.appliedParagraphStyles.map((styleRef) => {
        const style = styleByKey.get(styleRef);
        return classifyEditorialStyleRole(style?.name ?? styleRef, { pointSize: style?.pointSize });
      });
      isBodyCandidate = roles.includes('body');
    } else if (frame.objectStyle) {
      const objectRole = classifyEditorialStyleRole(frame.objectStyle);
      isBodyCandidate = objectRole === 'body';
    }

    measuredFrames.push({
      frame,
      widthPt,
      areaPt2: widthPt * heightPt,
      columnCount: declaredCols,
      isBodyCandidate,
    });
  }

  const framesWithColumns = measuredFrames.filter((item) => item.columnCount !== null);
  const bodyFramesWithColumns = framesWithColumns.filter((item) => item.isBodyCandidate);
  const pool = bodyFramesWithColumns.length > 0 ? bodyFramesWithColumns : framesWithColumns;

  let columnCount: number | null = null;
  if (pool.length > 0) {
    const statsByCols = new Map<number, { area: number; count: number }>();
    for (const item of pool) {
      const cols = item.columnCount!;
      const prev = statsByCols.get(cols) ?? { area: 0, count: 0 };
      prev.area += item.areaPt2;
      prev.count += 1;
      statsByCols.set(cols, prev);
    }
    columnCount = [...statsByCols.entries()].sort((a, b) => {
      if (b[1].area !== a[1].area) return b[1].area - a[1].area;
      if (b[1].count !== a[1].count) return b[1].count - a[1].count;
      return b[0] - a[0];
    })[0][0];
  }

  let columnWidthPt: number | null = null;
  if (columnCount !== null) {
    const matchingFrames = pool.filter((item) => item.columnCount === columnCount);
    if (matchingFrames.length > 0) {
      const colWidths = matchingFrames
        .map((item) => item.widthPt / columnCount!)
        .filter((w) => Number.isFinite(w) && w > 0);
      if (colWidths.length > 0) {
        columnWidthPt = Number((colWidths.reduce((sum, w) => sum + w, 0) / colWidths.length).toFixed(2));
      }
    }
  }

  return {
    columnCount,
    columnWidthPt,
    gutterWidthPt: null,
    baselineGridPt: null,
    baselineGridConformance: null,
    isAsymmetric: null,
  };
}
