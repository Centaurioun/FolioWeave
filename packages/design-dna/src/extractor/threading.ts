import {
  IdmlStoryRecord,
  IdmlTextFrameRecord,
  classifyEditorialStyleRole,
} from '../../../contracts/src/index.ts';
import { ExtractedStoryThreading, ExtractedTypographyHierarchy } from './types.ts';
import { usableFrameBounds } from './geometry-evidence.ts';

const BASELINE_WORDS_PER_PT2 = 0.0042; // 10pt body on 14pt leading

function computeWordDensity(
  typography?: Pick<ExtractedTypographyHierarchy, 'primaryBodyPointSizePt' | 'primaryBodyLeadingPt'>
): number {
  const size = typography?.primaryBodyPointSizePt;
  const leading = typography?.primaryBodyLeadingPt;
  if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
    if (typeof leading === 'number' && Number.isFinite(leading) && leading > 0) {
      return BASELINE_WORDS_PER_PT2 * (10 / size) * (14 / leading);
    }
    return BASELINE_WORDS_PER_PT2 * (10 / size) * (10 / size);
  }
  return BASELINE_WORDS_PER_PT2;
}

export function extractStoryThreading(
  stories: IdmlStoryRecord[],
  textFrames: IdmlTextFrameRecord[],
  typography?: Pick<ExtractedTypographyHierarchy, 'primaryBodyPointSizePt' | 'primaryBodyLeadingPt'>
): ExtractedStoryThreading[] {
  const frameMap = new Map<string, IdmlTextFrameRecord>();
  for (const f of textFrames) {
    frameMap.set(f.frameId, f);
  }

  // Filter for active document stories strictly
  const activeStories = stories.filter(
    (s) => s.isActive && s.storyContext === 'document-active'
  );

  const wordDensity = computeWordDensity(typography);
  const results: ExtractedStoryThreading[] = [];

  for (const story of activeStories) {
    // Collect all text frames belonging to this story
    const storyFrames = textFrames.filter((f) => f.parentStoryId === story.storyId);
    if (storyFrames.length === 0) continue;

    // Find head frame (frame with no previousFrameId, or previousFrameId not in storyFrames)
    const storyFrameIds = new Set(storyFrames.map((f) => f.frameId));
    let head = storyFrames.find(
      (f) => !f.previousFrameId || !storyFrameIds.has(f.previousFrameId)
    );
    if (!head) head = storyFrames[0];

    // Traverse thread
    const orderedFrames: IdmlTextFrameRecord[] = [];
    const visited = new Set<string>();
    let curr: IdmlTextFrameRecord | undefined = head;
    let hasCycle = false;
    let isReciprocal = true;

    while (curr) {
      if (visited.has(curr.frameId)) {
        hasCycle = true;
        break;
      }
      visited.add(curr.frameId);
      orderedFrames.push(curr);

      if (curr.nextFrameId) {
        const next = frameMap.get(curr.nextFrameId);
        if (next) {
          if (next.previousFrameId && next.previousFrameId !== curr.frameId) {
            isReciprocal = false;
          }
          curr = next;
        } else {
          break;
        }
      } else {
        break;
      }
    }

    // Add any unvisited frames in this story (e.g. disconnected)
    for (const f of storyFrames) {
      if (!visited.has(f.frameId)) {
        orderedFrames.push(f);
      }
    }

    const frameIdsOrdered = orderedFrames.map((f) => f.frameId);
    const pagesTouched = new Set(
      orderedFrames
        .map((f) => f.pageId || f.pageName)
        .filter((p): p is string => Boolean(p))
    );
    const spreadsTouched = new Set(orderedFrames.map((f) => f.spreadId));

    let continuationType: 'single-page' | 'intra-spread' | 'cross-spread' = 'single-page';
    if (spreadsTouched.size > 1) {
      continuationType = 'cross-spread';
    } else if (pagesTouched.size > 1) {
      continuationType = 'intra-spread';
    }

    // Compute estimated word and character capacity strictly from usable frame bounds
    let totalAreaPt2 = 0;
    for (const f of orderedFrames) {
      const b = usableFrameBounds(f);
      if (b) {
        const w = Math.max(0, b.right - b.left);
        const h = Math.max(0, b.bottom - b.top);
        totalAreaPt2 += w * h;
      }
    }

    const estimatedWordCapacity = totalAreaPt2 > 0 ? Math.round(totalAreaPt2 * wordDensity) : 0;
    const estimatedCharacterCapacity = estimatedWordCapacity * 6;

    const hasTables =
      story.unsupportedConstructs.some((c) => c.normalize('NFC').toLocaleLowerCase('tr-TR') === 'table') ||
      story.appliedParagraphStyles.some((styleName) => classifyEditorialStyleRole(styleName) === 'table');
    const hasFootnotes =
      story.unsupportedConstructs.some((c) => c.normalize('NFC').toLocaleLowerCase('tr-TR') === 'footnote') ||
      story.appliedParagraphStyles.some((styleName) => classifyEditorialStyleRole(styleName) === 'footnote');

    results.push({
      storyId: story.storyId,
      isActive: story.isActive,
      storyContext: story.storyContext,
      frameCount: orderedFrames.length,
      frameIdsOrdered,
      pageSpanCount: Math.max(1, pagesTouched.size),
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
