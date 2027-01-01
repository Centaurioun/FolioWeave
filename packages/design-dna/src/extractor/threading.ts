import {
  IdmlStoryRecord,
  IdmlTextFrameRecord,
  classifyEditorialStyleRole,
} from '../../../contracts/src/index.ts';
import { ExtractedStoryThreading, ExtractedTypographyHierarchy } from './types.ts';
import { usableFrameBounds } from './geometry-evidence.ts';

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
    const bounds = usableFrameBounds(frame);
    if (!bounds) continue;
    const width = bounds.right - bounds.left;
    const height = bounds.bottom - bounds.top;
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      totalAreaPt2 += width * height;
    }
  }
  return totalAreaPt2;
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

function detectStoryConstructFlags(story: IdmlStoryRecord): {
  hasTables: boolean;
  hasFootnotes: boolean;
} {
  const normalizedConstructs = story.unsupportedConstructs.map((c) =>
    c.normalize('NFC').toLocaleLowerCase('tr-TR'),
  );
  const hasTables =
    normalizedConstructs.includes('table') ||
    story.appliedParagraphStyles.some((styleName) => classifyEditorialStyleRole(styleName) === 'table');
  const hasFootnotes =
    normalizedConstructs.includes('footnote') ||
    story.appliedParagraphStyles.some((styleName) => classifyEditorialStyleRole(styleName) === 'footnote');
  return { hasTables, hasFootnotes };
}

export function estimateFrameCapacity(
  frames: readonly IdmlTextFrameRecord[],
  typography?: ThreadingTypographyHint | null,
): { wordCapacity: number | null; characterCapacity: number | null } {
  const measuredAreaPt2 = computeStoryAreaPt2(frames);
  if (measuredAreaPt2 <= 0) {
    return {
      wordCapacity: null,
      characterCapacity: null,
    };
  }

  const wordsPerPt2 = computeWordsPerPt2(typography);
  const wordCapacity = Math.round(measuredAreaPt2 * wordsPerPt2);
  if (wordCapacity <= 0) {
    return {
      wordCapacity: null,
      characterCapacity: null,
    };
  }

  return {
    wordCapacity,
    characterCapacity: wordCapacity * 6,
  };
}

export function extractStoryThreading(
  stories: IdmlStoryRecord[],
  textFrames: IdmlTextFrameRecord[],
  typography?: ThreadingTypographyHint | null,
): ExtractedStoryThreading[] {
  const frameMap = new Map(textFrames.map((f) => [f.frameId, f]));
  const framesByStoryId = new Map<string, IdmlTextFrameRecord[]>();
  for (const frame of textFrames) {
    if (!frame.parentStoryId) continue;
    const bucket = framesByStoryId.get(frame.parentStoryId) ?? [];
    bucket.push(frame);
    framesByStoryId.set(frame.parentStoryId, bucket);
  }

  const results: ExtractedStoryThreading[] = [];

  for (const story of stories) {
    if (!story.isActive || story.storyContext !== 'document-active') continue;
    const storyFrames = framesByStoryId.get(story.storyId) ?? [];
    if (storyFrames.length === 0) continue;

    const { orderedFrames, hasCycle, isReciprocal } = traverseStoryThread(storyFrames, frameMap);
    const { continuationType, pageSpanCount } = resolveContinuationType(orderedFrames);
    const {
      wordCapacity: estimatedWordCapacity,
      characterCapacity: estimatedCharacterCapacity,
    } = estimateFrameCapacity(orderedFrames, typography);
    const { hasTables, hasFootnotes } = detectStoryConstructFlags(story);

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
      hasTables,
      hasFootnotes,
    });
  }

  return results;
}
