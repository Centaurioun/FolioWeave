import { IdmlStoryRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedStoryThreading } from './types.ts';

export function estimateFrameCapacity(
  frames: IdmlTextFrameRecord[]
): { wordCapacity: number | null; characterCapacity: number | null } {
  let measuredAreaPt2 = 0;
  for (const f of frames) {
    if (f.bounds) {
      const w = f.bounds.right - f.bounds.left;
      const h = f.bounds.bottom - f.bounds.top;
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        measuredAreaPt2 += w * h;
      }
    }
  }

  if (measuredAreaPt2 <= 0) {
    return {
      wordCapacity: null,
      characterCapacity: null,
    };
  }

  // Heuristic capacity: ~0.0042 words per pt^2 for 10pt text on 14pt leading
  const wordCapacity = Math.round(measuredAreaPt2 * 0.0042);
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
  textFrames: IdmlTextFrameRecord[]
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

    // Compute estimated word and character capacity from frame geometry
    const {
      wordCapacity: estimatedWordCapacity,
      characterCapacity: estimatedCharacterCapacity,
    } = estimateFrameCapacity(orderedFrames);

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
