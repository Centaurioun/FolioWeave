import type { IdmlInspectionReport, IdmlStoryRecord } from '../../packages/contracts/src/index.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/graph.ts';

type TextFrame = IdmlInspectionReport['textFrames'][number];

export function articlePlaceholder(story: IdmlStoryRecord) {
  if (!story.sampleExcerpt.includes('[[FOLIOWEAVE_ARTICLE_')) return null;
  // Malformed, truncated or mixed markers must not become normal text candidates.
  if (story.paragraphCount !== 1 || story.characterCount !== story.sampleExcerpt.length) return 0;
  const marker = /^\[\[FOLIOWEAVE_ARTICLE_([1-9][0-9]{0,2})\]\]$/.exec(story.sampleExcerpt);
  return marker ? Number(marker[1]) : 0;
}

export function verifiedStoryFrames(report: IdmlInspectionReport) {
  const frames = new Map(report.textFrames.map(frame => [frame.frameId, frame]));
  const verified = new Map<string, TextFrame[]>();
  for (const flow of analyzeStoryFlows(report)) {
    if (flow.status !== 'verified-structural-chain' || flow.geometryEvidenceStatus !== 'available') continue;
    const chain = flow.orderedFrameIds.map(id => frames.get(id)!);
    if (chain.every(frame => frame.pageId && frame.parentStoryResolved && frame.resolutionConfidence === 'exact' &&
      frame.worldBounds && frame.worldBounds.right > frame.worldBounds.left && frame.worldBounds.bottom > frame.worldBounds.top)) {
      verified.set(flow.storyId, chain);
    }
  }
  return verified;
}
