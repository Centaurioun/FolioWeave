import { IdmlStoryRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedStoryThreading, ExtractedTypographyHierarchy } from './types.ts';

const BASE_WORDS_PER_PT2 = 0.0042;
const BASE_CELL_AREA_PT2 = 10 * 14;
const MIN_WORDS_PER_PT2 = 0.001;
const MAX_WORDS_PER_PT2 = 0.02;

export type ThreadingTypographyHint = Pick<
  ExtractedTypographyHierarchy,
  'primaryBodyPointSizePt' | 'primaryBodyLeadingPt'
>;

export function computeWordsPerPt2(typography?: ThreadingTypographyHint | null): number {
  const rawSize = typography?.primaryBodyPointSizePt;
  const pointSize =
    typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 10;
  const rawLeading = typography?.primaryBodyLeadingPt;
  const leading =
    typeof rawLeading === 'number' && Number.isFinite(rawLeading) && rawLeading > 0
      ? rawLeading
      : pointSize * 1.4;
  const scaled = BASE_WORDS_PER_PT2 * (BASE_CELL_AREA_PT2 / (pointSize * leading));
  return Math.min(MAX_WORDS_PER_PT2, Math.max(MIN_WORDS_PER_PT2, scaled));
}

function findThreadHead(storyFrames: readonly IdmlTextFrameRecord[]): IdmlTextFrameRecord {
  const storyFrameIds = new Set(storyFrames.map((f) => f.frameId));
  return (
    storyFrames.find((f) => !f.previousFrameId || !storyFrameIds.has(f.previousFrameId)) ??
    storyFrames[0]!
  );
}

function traverseStoryThread(
  storyFrames: readonly IdmlTextFrameRecord[],
  frameMap: ReadonlyMap<string, IdmlTextFrameRecord>,
): {
  orderedFrames: IdmlTextFrameRecord[];
  hasCycle: boolean;
  isReciprocal: boolean;
} {
  const orderedFrames: IdmlTextFrameRecord[] = [];
  const visited = new Set<string>();
  let curr: IdmlTextFrameRecord | undefined = findThreadHead(storyFrames);
  let hasCycle = false;
  let isReciprocal = true;

  while (curr) {
    if (visited.has(curr.frameId)) {
      hasCycle = true;
      break;
    }
    visited.add(curr.frameId);
    orderedFrames.push(curr);
    const next: IdmlTextFrameRecord | undefined = curr.nextFrameId
      ? frameMap.get(curr.nextFrameId)
      : undefined;
    if (!next) break;
    if (next.previousFrameId && next.previousFrameId !== curr.frameId) {
      isReciprocal = false;
    }
    curr = next;
  }

  for (const frame of storyFrames) {
    if (!visited.has(frame.frameId)) {
      orderedFrames.push(frame);
    }
  }

  return { orderedFrames, hasCycle, isReciprocal };
}

function computeStoryAreaPt2(orderedFrames: readonly IdmlTextFrameRecord[]): number {
  let totalAreaPt2 = 0;
  for (const frame of orderedFrames) {
    const bounds = frame.worldBounds ?? frame.bounds;
    if (!bounds) continue;
    const width = Math.max(0, bounds.right - bounds.left);
    const height = Math.max(0, bounds.bottom - bounds.top);
    const area = width * height;
    if (Number.isFinite(area) && area > 0) {
      totalAreaPt2 += area;
    }
  }
  return totalAreaPt2;
}

function groupFramesByStoryId(
  frames: readonly IdmlTextFrameRecord[],
): Map<string, IdmlTextFrameRecord[]> {
  const framesByStoryId = new Map<string, IdmlTextFrameRecord[]>();
  for (const frame of frames) {
    if (!frame.parentStoryId) continue;
    const bucket = framesByStoryId.get(frame.parentStoryId) ?? [];
    bucket.push(frame);
    framesByStoryId.set(frame.parentStoryId, bucket);
  }
  return framesByStoryId;
}

function resolveContinuationType(
  orderedFrames: readonly IdmlTextFrameRecord[],
): { continuationType: ExtractedStoryThreading['continuationType']; pageSpanCount: number } {
  const pagesTouched = new Set(
    orderedFrames.map((f) => f.pageId || f.pageName).filter((p): p is string => Boolean(p)),
  );
  const spreadsTouched = new Set(orderedFrames.map((f) => f.spreadId));
  let continuationType: ExtractedStoryThreading['continuationType'] = 'single-page';
  if (spreadsTouched.size > 1) {
    continuationType = 'cross-spread';
  } else if (pagesTouched.size > 1) {
    continuationType = 'intra-spread';
  }
  return { continuationType, pageSpanCount: Math.max(1, pagesTouched.size) };
}

export function extractStoryThreading(
  stories: IdmlStoryRecord[],
  textFrames: IdmlTextFrameRecord[],
  typographyOrAllTextFrames?: ThreadingTypographyHint | IdmlTextFrameRecord[] | null,
  allTextFrames?: IdmlTextFrameRecord[],
): ExtractedStoryThreading[] {
  const typography = Array.isArray(typographyOrAllTextFrames) ? null : typographyOrAllTextFrames;
  const resolvedAllTextFrames = Array.isArray(typographyOrAllTextFrames)
    ? typographyOrAllTextFrames
    : (allTextFrames ?? textFrames);

  const frameMap = new Map(resolvedAllTextFrames.map((f) => [f.frameId, f]));
  const spreadFramesByStoryId = groupFramesByStoryId(textFrames);
  const allFramesByStoryId =
    resolvedAllTextFrames === textFrames
      ? spreadFramesByStoryId
      : groupFramesByStoryId(resolvedAllTextFrames);

  const wordsPerPt2 = computeWordsPerPt2(typography);
  const results: ExtractedStoryThreading[] = [];

  for (const story of stories) {
    if (!story.isActive || story.storyContext !== 'document-active') continue;
    const spreadStoryFrames = spreadFramesByStoryId.get(story.storyId) ?? [];
    if (spreadStoryFrames.length === 0) continue;

    const allStoryFrames = allFramesByStoryId.get(story.storyId);
    const storyFrames =
      allStoryFrames && allStoryFrames.length > 0 ? allStoryFrames : spreadStoryFrames;

    const { orderedFrames, hasCycle, isReciprocal } = traverseStoryThread(storyFrames, frameMap);
    const { continuationType, pageSpanCount } = resolveContinuationType(orderedFrames);
    const totalAreaPt2 = computeStoryAreaPt2(orderedFrames);
    const estimatedWordCapacity =
      totalAreaPt2 > 0 ? Math.round(totalAreaPt2 * wordsPerPt2) : null;
    const estimatedCharacterCapacity =
      estimatedWordCapacity !== null ? estimatedWordCapacity * 6 : null;

    results.push({
      storyId: story.storyId,
      isActive: story.isActive,
      storyContext: story.storyContext,
      frameCount: orderedFrames.length,
      frameIdsOrdered: orderedFrames.map((f) => f.frameId),
      pageSpanCount,
      continuationType,
      hasCycle,
      isReciprocal,
      estimatedWordCapacity,
      estimatedCharacterCapacity,
    });
  }

  return results;
}
