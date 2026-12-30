import type { IdmlInspectionReport } from '../../packages/contracts/src/index.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/graph.ts';
import { eligibleStories } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';

type Bounds = NonNullable<IdmlInspectionReport['textFrames'][number]['worldBounds']>;
function box(page: Bounds, frame: Bounds) {
  const width = page.right - page.left, height = page.bottom - page.top;
  if (!(width > 0 && height > 0 && frame.right > frame.left && frame.bottom > frame.top)) return null;
  const edges = [(frame.left - page.left) / width, (frame.top - page.top) / height,
    (frame.right - page.left) / width, (frame.bottom - page.top) / height];
  if (edges.some(n => !Number.isFinite(n) || n < -0.15 || n > 1.15)) return null;
  return edges.map(n => Math.round(n * 100));
}

export function recurringOpenings(reports: IdmlInspectionReport[]) {
  return openingEvidence(reports).filter(row => row.sources.length > reports.length / 2)
    .map(({ pageSizePt, ...row }) => ({ ...row, examples: row.sources.map(i => {
      const { pageId, frameId, ...example } = row.examples.find(e => e.referenceIndex === i)!;
      return example;
    }) }));
}

export function openingEvidence(reports: IdmlInspectionReport[]) {
  type Example = { pageId: string; frameId: string; referenceIndex: number; storyRef: string; frameCount: number; characters: number };
  const groups = new Map<string, { pageSizePt: number[]; openingPercent: number[]; columns: number | null; imageBoxesPercent: number[][];
    sources: Set<number>; examples: Example[] }>();
  reports.forEach((report, index) => {
    const frames = new Map(report.textFrames.map(frame => [frame.frameId, frame]));
    const pages = new Map(report.spreads.filter(s => s.spreadType === 'document-spread')
      .flatMap(s => s.pages.map(p => [JSON.stringify([s.spreadId, p.pageId]), p.worldBounds] as const)));
    const flows = new Map(analyzeStoryFlows(report).map(flow => [flow.storyId, flow]));
    const images = new Map<string, number[][]>();
    for (const image of report.imageFrames) {
      if (!image.isVisible || !image.worldBounds || image.resolutionConfidence !== 'exact' ||
          image.spreadType !== 'document-spread') continue;
      const id = JSON.stringify([image.spreadId, image.pageId]);
      const page = pages.get(id);
      const b = page && box(page, image.worldBounds);
      if (!b) continue;
      const list = images.get(id) ?? [];
      list.push(b);
      images.set(id, list);
    }
    for (const [storyRef, { story }] of eligibleStories(report)) {
      const flow = flows.get(story.storyId);
      if (!flow || flow.status !== 'verified-structural-chain' || !flow.orderedFrameIds.length) continue;
      const first = frames.get(flow.orderedFrameIds[0]);
      if (!first?.worldBounds || !first.isVisible || first.resolutionConfidence !== 'exact' ||
          first.parentStoryId !== story.storyId || !first.parentStoryResolved || !first.pageId) continue;
      const id = JSON.stringify([first.spreadId, first.pageId]);
      const page = pages.get(id);
      if (!page) continue;
      const openingPercent = box(page, first.worldBounds);
      if (!openingPercent) continue;
      const imageBoxesPercent = images.get(id) ?? [];
      if (imageBoxesPercent.length > 12) continue;
      imageBoxesPercent.sort((a, b) => a[1] - b[1] || a[0] - b[0] || a[2] - b[2] || a[3] - b[3]);
      const columns = first.columnCount ?? null;
      const key = fingerprint([Math.round(page.right - page.left), Math.round(page.bottom - page.top),
        openingPercent, columns, imageBoxesPercent]);
      const group = groups.get(key) ?? { pageSizePt: [page.right - page.left, page.bottom - page.top], openingPercent, columns, imageBoxesPercent, sources: new Set<number>(), examples: [] as Example[] };
      group.sources.add(index + 1);
      group.examples.push({ pageId: first.pageId, frameId: first.frameId, referenceIndex: index + 1, storyRef, frameCount: flow.orderedFrameIds.length,
        characters: story.characterCount });
      groups.set(key, group);
    }
  });
  return [...groups].map(([reference, group]) => {
    const sizes = group.examples.map(e => e.characters).sort((a, b) => a - b);
    const sources = [...group.sources];
    return { reference, sources, openingPercent: group.openingPercent, columns: group.columns,
      imageBoxesPercent: group.imageBoxesPercent, occurrences: sizes.length,
      medianExampleCharacters: sizes[Math.floor(sizes.length / 2)],
      pageSizePt: group.pageSizePt, examples: group.examples };
  }).sort((a, b) => b.sources.length - a.sources.length || b.occurrences - a.occurrences ||
    a.reference.localeCompare(b.reference));
}
