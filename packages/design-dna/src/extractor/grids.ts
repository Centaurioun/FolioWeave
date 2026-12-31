import {
  IdmlStoryRecord,
  IdmlStyleRecord,
  IdmlTextFrameRecord,
  classifyEditorialStyleRole,
} from '../../../contracts/src/index.ts';
import { resolveFramePage, usableFrameBounds } from './geometry-evidence.ts';
import { ExtractedGridStructure, ExtractedPageGeometry } from './types.ts';

interface MeasuredFrame {
  frame: IdmlTextFrameRecord;
  widthPt: number;
  areaPt2: number;
  columnCount: number | null;
  isBodyCandidate: boolean;
}

function indexParagraphStyles(styles: IdmlStyleRecord[]): Map<string, IdmlStyleRecord> {
  const styleByKey = new Map<string, IdmlStyleRecord>();
  for (const style of styles) {
    if (style.kind !== 'paragraph') continue;
    styleByKey.set(style.styleId, style);
    styleByKey.set(style.name, style);
  }
  return styleByKey;
}

function indexActiveStories(stories?: IdmlStoryRecord[]): Map<string, IdmlStoryRecord> {
  const storyById = new Map<string, IdmlStoryRecord>();
  if (!stories) return storyById;
  for (const story of stories) {
    if (story.isActive && story.storyContext === 'document-active') {
      storyById.set(story.storyId, story);
    }
  }
  return storyById;
}

function isBodyCandidateFrame(
  frame: IdmlTextFrameRecord,
  storyById: ReadonlyMap<string, IdmlStoryRecord>,
  styleByKey: ReadonlyMap<string, IdmlStyleRecord>,
): boolean {
  const story = frame.parentStoryId ? storyById.get(frame.parentStoryId) : undefined;
  if (story && story.appliedParagraphStyles.length > 0) {
    return story.appliedParagraphStyles.some((styleRef) => {
      const style = styleByKey.get(styleRef);
      return classifyEditorialStyleRole(style?.name ?? styleRef, { pointSize: style?.pointSize }) === 'body';
    });
  }
  if (frame.objectStyle) {
    return classifyEditorialStyleRole(frame.objectStyle) === 'body';
  }
  return true;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function resolveDeclaredColumnCount(columnCount: unknown): number | null {
  return typeof columnCount === 'number' && Number.isInteger(columnCount) && columnCount > 0
    ? columnCount
    : null;
}

function measureVisibleFrame(
  frame: IdmlTextFrameRecord,
  pages: ExtractedPageGeometry[],
  storyById: ReadonlyMap<string, IdmlStoryRecord>,
  styleByKey: ReadonlyMap<string, IdmlStyleRecord>,
): MeasuredFrame | null {
  if (!frame.isVisible) return null;
  const bounds = usableFrameBounds(frame);
  if (!bounds || !resolveFramePage(frame, pages)) return null;

  const widthPt = bounds.right - bounds.left;
  const heightPt = bounds.bottom - bounds.top;
  if (!isPositiveFinite(widthPt) || !isPositiveFinite(heightPt)) {
    return null;
  }

  return {
    frame,
    widthPt,
    areaPt2: widthPt * heightPt,
    columnCount: resolveDeclaredColumnCount(frame.columnCount),
    isBodyCandidate: isBodyCandidateFrame(frame, storyById, styleByKey),
  };
}

function selectDominantColumnCount(pool: readonly MeasuredFrame[]): number | null {
  if (pool.length === 0) return null;
  const statsByCols = new Map<number, { area: number; count: number }>();
  for (const item of pool) {
    const cols = item.columnCount!;
    const prev = statsByCols.get(cols) ?? { area: 0, count: 0 };
    prev.area += item.areaPt2;
    prev.count += 1;
    statsByCols.set(cols, prev);
  }
  return [...statsByCols.entries()].sort(
    (a, b) => (b[1].area - a[1].area) || (b[1].count - a[1].count) || (a[0] - b[0]),
  )[0][0];
}

function computeAreaWeightedColumnWidth(
  pool: readonly MeasuredFrame[],
  dominantCount: number,
): { columnWidthPt: number | null; widthVariancePt: number } {
  const matching = pool.filter((item) => item.columnCount === dominantCount);
  if (matching.length === 0) return { columnWidthPt: null, widthVariancePt: 0 };

  let weightedSum = 0;
  let totalArea = 0;
  let minWidth = Infinity;
  let maxWidth = -Infinity;
  for (const item of matching) {
    const perColumnWidthPt = item.widthPt / dominantCount;
    if (!isPositiveFinite(perColumnWidthPt)) continue;
    weightedSum += perColumnWidthPt * item.areaPt2;
    totalArea += item.areaPt2;
    if (perColumnWidthPt < minWidth) minWidth = perColumnWidthPt;
    if (perColumnWidthPt > maxWidth) maxWidth = perColumnWidthPt;
  }
  const columnWidthPt = totalArea > 0 ? Number((weightedSum / totalArea).toFixed(2)) : null;
  const widthVariancePt = Number.isFinite(minWidth) && Number.isFinite(maxWidth) ? maxWidth - minWidth : 0;
  return { columnWidthPt, widthVariancePt };
}

export function extractGridStructure(
  textFrames: IdmlTextFrameRecord[],
  styles: IdmlStyleRecord[],
  pages: ExtractedPageGeometry[],
  stories?: IdmlStoryRecord[],
): ExtractedGridStructure {
  const styleByKey = indexParagraphStyles(styles);
  const storyById = indexActiveStories(stories);

  const measuredFrames = textFrames
    .map((frame) => measureVisibleFrame(frame, pages, storyById, styleByKey))
    .filter((item): item is MeasuredFrame => item !== null);

  const framesWithColumns = measuredFrames.filter((item) => item.columnCount !== null);
  const bodyFramesWithColumns = framesWithColumns.filter((item) => item.isBodyCandidate);
  const pool = bodyFramesWithColumns.length > 0 ? bodyFramesWithColumns : framesWithColumns;

  const columnCount = selectDominantColumnCount(pool);
  if (columnCount === null) {
    return {
      columnCount: null,
      columnWidthPt: null,
      gutterWidthPt: null,
      baselineGridPt: null,
      baselineGridConformance: null,
      isAsymmetric: null,
    };
  }

  const distinctCounts = new Set(framesWithColumns.map((item) => item.columnCount!));
  const { columnWidthPt, widthVariancePt } = computeAreaWeightedColumnWidth(pool, columnCount);
  const isAsymmetric = distinctCounts.size > 1 || widthVariancePt > 2.0;

  return {
    columnCount,
    columnWidthPt,
    gutterWidthPt: null,
    baselineGridPt: null,
    baselineGridConformance: null,
    isAsymmetric,
  };
}
