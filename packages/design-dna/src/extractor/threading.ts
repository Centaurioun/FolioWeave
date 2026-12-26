import { IdmlStoryRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedStoryThreading } from './types.ts';

export function extractStoryThreading(
  stories: IdmlStoryRecord[],
  textFrames: IdmlTextFrameRecord[],
  allTextFrames: IdmlTextFrameRecord[] = textFrames
): ExtractedStoryThreading[] {
  const frameMap = new Map<string, IdmlTextFrameRecord>();
  for (const f of allTextFrames) {
    frameMap.set(f.frameId, f);
  }

  // Filter for active document stories strictly
  const activeStories = stories.filter(
    (s) => s.isActive && s.storyContext === 'document-active'
  );

  const results: ExtractedStoryThreading[] = [];

  for (const story of activeStories) {
    // Only emit stories that have at least one frame on the current spread
    const spreadStoryFrames = textFrames.filter((f) => f.parentStoryId === story.storyId);
    if (spreadStoryFrames.length === 0) continue;

    // Collect all text frames belonging to this story across the publication
    const allStoryFrames = allTextFrames.filter((f) => f.parentStoryId === story.storyId);
    const storyFrames = allStoryFrames.length > 0 ? allStoryFrames : spreadStoryFrames;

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

    // Compute estimated word and character capacity from frame geometry
    let totalAreaPt2 = 0;
    for (const f of orderedFrames) {
      if (f.bounds) {
        const w = Math.max(0, f.bounds.right - f.bounds.left);
        const h = Math.max(0, f.bounds.bottom - f.bounds.top);
        const area = w * h;
        if (Number.isFinite(area) && area > 0) {
          totalAreaPt2 += area;
        }
      }
    }

    // Heuristic capacity: ~0.0042 words per pt^2 for 10pt text on 14pt leading
    const estimatedWordCapacity =
      totalAreaPt2 > 0 ? Math.round(totalAreaPt2 * 0.0042) : null;
    const estimatedCharacterCapacity =
      estimatedWordCapacity !== null ? estimatedWordCapacity * 6 : null;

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
    });
  }

  return results;
}
