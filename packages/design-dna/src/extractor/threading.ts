import { IdmlStoryRecord, IdmlTextFrameRecord } from '../../../contracts/src/index.ts';
import { ExtractedStoryThreading, ExtractedTypographyHierarchy } from './types.ts';
import { usableFrameBounds } from './geometry-evidence.ts';

const BASELINE_WORDS_PER_PT2 = 0.0042; // 10pt text on 14pt leading
const BASELINE_TYPO_AREA_PT2 = 10 * 14;

export function extractStoryThreading(
  stories: IdmlStoryRecord[],
  textFrames: IdmlTextFrameRecord[],
  typography?: Pick<
    ExtractedTypographyHierarchy,
    'primaryBodyPointSizePt' | 'primaryBodyLeadingPt'
  > | null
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

    // Adjust baseline density (10pt / 14pt leading) using extracted body typography when available
    let wordsPerPt2 = BASELINE_WORDS_PER_PT2;
    const bodySize = typography?.primaryBodyPointSizePt ?? null;
    if (bodySize !== null && Number.isFinite(bodySize) && bodySize > 0) {
      const rawLeading = typography?.primaryBodyLeadingPt ?? null;
      const bodyLeading =
        rawLeading !== null && Number.isFinite(rawLeading) && rawLeading > 0
          ? rawLeading
          : bodySize * 1.4;
      const densityScale = Math.max(
        0.25,
        Math.min(4.0, BASELINE_TYPO_AREA_PT2 / (bodySize * bodyLeading))
      );
      wordsPerPt2 = BASELINE_WORDS_PER_PT2 * densityScale;
    }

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
