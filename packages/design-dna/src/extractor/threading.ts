import { IdmlStoryRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedStoryThreading, ExtractedTypographyHierarchy } from './types.ts';
import { usableFrameBounds } from './geometry-evidence.ts';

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

    // Compute estimated word and character capacity from usable resolved frame geometry
    let totalAreaPt2 = 0;
    for (const f of orderedFrames) {
      const bounds = usableFrameBounds(f);
      if (bounds) {
        const w = bounds.right - bounds.left;
        const h = bounds.bottom - bounds.top;
        if (w > 0 && h > 0) {
          totalAreaPt2 += w * h;
        }
      }
    }

    // Heuristic capacity: ~0.0042 words per pt^2 for 10pt text on 14pt leading,
    // scaled by extracted body typography when measured. Zero/missing usable area yields 0.
    let estimatedWordCapacity = 0;
    let estimatedCharacterCapacity = 0;
    if (totalAreaPt2 > 0) {
      const bodySize =
        typography?.primaryBodyPointSizePt !== undefined &&
        typography.primaryBodyPointSizePt !== null &&
        Number.isFinite(typography.primaryBodyPointSizePt) &&
        typography.primaryBodyPointSizePt > 0
          ? typography.primaryBodyPointSizePt
          : 10;
      const bodyLeading =
        typography?.primaryBodyLeadingPt !== undefined &&
        typography.primaryBodyLeadingPt !== null &&
        Number.isFinite(typography.primaryBodyLeadingPt) &&
        typography.primaryBodyLeadingPt > 0
          ? typography.primaryBodyLeadingPt
          : bodySize * 1.4;
      const densityScale = (10 * 14) / (bodySize * bodyLeading);
      const wordsPerPt2 = 0.0042 * densityScale;
      estimatedWordCapacity = Math.max(1, Math.round(totalAreaPt2 * wordsPerPt2));
      estimatedCharacterCapacity = estimatedWordCapacity * 6;
    }

    const constructs = story.unsupportedConstructs ?? [];
    const hasTables = constructs.some((c) => /table/i.test(c));
    const hasFootnotes = constructs.some((c) => /footnote|endnote/i.test(c));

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
      ...(hasTables ? { hasTables: true } : {}),
      ...(hasFootnotes ? { hasFootnotes: true } : {}),
    });
  }

  return results;
}
