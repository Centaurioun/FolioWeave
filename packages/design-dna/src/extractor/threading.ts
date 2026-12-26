import { IdmlStoryRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedStoryThreading } from './types.ts';
import { usableFrameBounds } from './geometry-evidence.ts';

export interface ThreadingCapacityOptions {
  bodyPointSizePt?: number | null;
  bodyLeadingPt?: number | null;
}

export function extractStoryThreading(
  stories: IdmlStoryRecord[],
  textFrames: IdmlTextFrameRecord[],
  options?: ThreadingCapacityOptions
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

    // Compute estimated word and character capacity from usable frame geometry
    let totalAreaPt2 = 0;
    for (const f of orderedFrames) {
      const bounds = usableFrameBounds(f);
      if (bounds) {
        const w = Math.max(0, bounds.right - bounds.left);
        const h = Math.max(0, bounds.bottom - bounds.top);
        totalAreaPt2 += w * h;
      }
    }

    // Calibrated heuristic capacity: ~0.0042 words per pt^2 at 10pt text on 14pt leading,
    // scaled inversely with (bodyPointSizePt * bodyLeadingPt). No artificial floor on zero/null bounds.
    const sizePt =
      options?.bodyPointSizePt && Number.isFinite(options.bodyPointSizePt) && options.bodyPointSizePt > 0
        ? options.bodyPointSizePt
        : 10;
    const leadingPt =
      options?.bodyLeadingPt && Number.isFinite(options.bodyLeadingPt) && options.bodyLeadingPt > 0
        ? options.bodyLeadingPt
        : sizePt * 1.4;
    const wordsPerPt2 = 0.0042 * ((10 * 14) / (sizePt * leadingPt));
    const estimatedWordCapacity = totalAreaPt2 > 0 ? Math.round(totalAreaPt2 * wordsPerPt2) : 0;
    const estimatedCharacterCapacity = estimatedWordCapacity * 6;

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
