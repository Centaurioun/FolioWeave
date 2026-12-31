import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/graph.ts';
import { eligibleStories } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';

type Bounds = NonNullable<IdmlInspectionReport['textFrames'][number]['worldBounds']>;
type TextFrame = IdmlInspectionReport['textFrames'][number];
type ImageFrame = IdmlInspectionReport['imageFrames'][number];
type StoryFlow = ReturnType<typeof analyzeStoryFlows>[number];
type OpeningExample = {
  pageId: string;
  frameId: string;
  referenceIndex: number;
  storyRef: string;
  frameCount: number;
  characters: number;
};
type OpeningGroup = {
  pageSizePt: number[];
  openingPercent: number[];
  columns: number | null;
  imageBoxesPercent: number[][];
  sources: Set<number>;
  examples: OpeningExample[];
};
type ExactOpeningFrame = TextFrame & { worldBounds: Bounds; pageId: string };

function hasPositiveDimensions(bounds: Bounds): boolean {
  return bounds.right > bounds.left && bounds.bottom > bounds.top;
}

function isEdgeWithinTolerance(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  return value >= -0.15 && value <= 1.15;
}

function box(page: Bounds, frame: Bounds): number[] | null {
  if (!hasPositiveDimensions(page) || !hasPositiveDimensions(frame)) return null;
  const width = page.right - page.left;
  const height = page.bottom - page.top;
  const edges = [
    (frame.left - page.left) / width,
    (frame.top - page.top) / height,
    (frame.right - page.left) / width,
    (frame.bottom - page.top) / height,
  ];
  if (!edges.every(isEdgeWithinTolerance)) return null;
  return edges.map((n) => Math.round(n * 100));
}

function indexDocumentPageBounds(report: IdmlInspectionReport): Map<string, Bounds> {
  return new Map(
    report.spreads
      .filter((s) => s.spreadType === 'document-spread')
      .flatMap((s) =>
        s.pages.flatMap((p): readonly (readonly [string, Bounds])[] => {
          const bounds = p.worldBounds;
          return bounds ? [[JSON.stringify([s.spreadId, p.pageId]), bounds]] : [];
        }),
      ),
  );
}

function isExactVisibleDocumentImage(image: ImageFrame): image is ImageFrame & { worldBounds: Bounds } {
  if (!image.isVisible || !image.worldBounds) return false;
  if (image.resolutionConfidence !== 'exact') return false;
  return image.spreadType === 'document-spread';
}

function indexPageImageBoxes(
  report: IdmlInspectionReport,
  pages: ReadonlyMap<string, Bounds>,
): Map<string, number[][]> {
  const images = new Map<string, number[][]>();
  for (const image of report.imageFrames) {
    if (!isExactVisibleDocumentImage(image)) continue;
    const id = JSON.stringify([image.spreadId, image.pageId]);
    const page = pages.get(id);
    const b = page ? box(page, image.worldBounds) : null;
    if (!b) continue;
    const list = images.get(id) ?? [];
    list.push(b);
    images.set(id, list);
  }
  return images;
}

function isVerifiedOpeningFlow(flow: StoryFlow | undefined): flow is StoryFlow {
  if (!flow || flow.status !== 'verified-structural-chain') return false;
  return flow.orderedFrameIds.length > 0;
}

function isExactOpeningFrame(frame: TextFrame | undefined, storyId: string): frame is ExactOpeningFrame {
  if (!frame) return false;
  if (!frame.worldBounds || !frame.pageId) return false;
  if (!frame.isVisible || !frame.parentStoryResolved) return false;
  if (frame.parentStoryId !== storyId) return false;
  return frame.resolutionConfidence === 'exact';
}

function compareImageBoxes(a: number[], b: number[]): number {
  return a[1] - b[1] || a[0] - b[0] || a[2] - b[2] || a[3] - b[3];
}

function upsertOpeningGroup(
  groups: Map<string, OpeningGroup>,
  entry: {
    page: Bounds;
    openingPercent: number[];
    columns: number | null;
    imageBoxesPercent: number[][];
    example: OpeningExample;
  },
): void {
  const width = entry.page.right - entry.page.left;
  const height = entry.page.bottom - entry.page.top;
  const key = fingerprint([
    Math.round(width),
    Math.round(height),
    entry.openingPercent,
    entry.columns,
    entry.imageBoxesPercent,
  ]);
  const group = groups.get(key) ?? {
    pageSizePt: [width, height],
    openingPercent: entry.openingPercent,
    columns: entry.columns,
    imageBoxesPercent: entry.imageBoxesPercent,
    sources: new Set<number>(),
    examples: [] as OpeningExample[],
  };
  group.sources.add(entry.example.referenceIndex);
  group.examples.push(entry.example);
  groups.set(key, group);
}

function resolveOpeningPageBox(
  first: ExactOpeningFrame,
  pages: ReadonlyMap<string, Bounds>,
  images: ReadonlyMap<string, number[][]>,
): { page: Bounds; openingPercent: number[]; imageBoxesPercent: number[][] } | null {
  const id = JSON.stringify([first.spreadId, first.pageId]);
  const page = pages.get(id);
  if (!page) return null;
  const openingPercent = box(page, first.worldBounds);
  if (!openingPercent) return null;
  const imageBoxesPercent = images.get(id) ?? [];
  if (imageBoxesPercent.length > 12) return null;
  imageBoxesPercent.sort(compareImageBoxes);
  return { page, openingPercent, imageBoxesPercent };
}

function recordStoryOpening(
  ctx: {
    index: number;
    storyRef: string;
    story: { storyId: string; characterCount: number };
    flow: StoryFlow | undefined;
    frames: ReadonlyMap<string, TextFrame>;
    pages: ReadonlyMap<string, Bounds>;
    images: ReadonlyMap<string, number[][]>;
    groups: Map<string, OpeningGroup>;
  },
): void {
  if (!isVerifiedOpeningFlow(ctx.flow)) return;
  const first = ctx.frames.get(ctx.flow.orderedFrameIds[0]);
  if (!isExactOpeningFrame(first, ctx.story.storyId)) return;
  const geometry = resolveOpeningPageBox(first, ctx.pages, ctx.images);
  if (!geometry) return;
  upsertOpeningGroup(ctx.groups, {
    ...geometry,
    columns: first.columnCount ?? null,
    example: {
      pageId: first.pageId,
      frameId: first.frameId,
      referenceIndex: ctx.index + 1,
      storyRef: ctx.storyRef,
      frameCount: ctx.flow.orderedFrameIds.length,
      characters: ctx.story.characterCount,
    },
  });
}

export function recurringOpenings(reports: IdmlInspectionReport[]) {
  return openingEvidence(reports)
    .filter((row) => row.sources.length > reports.length / 2)
    .map(({ pageSizePt, ...row }) => ({
      ...row,
      examples: row.sources.map((i) => {
        const { pageId, frameId, ...example } = row.examples.find((e) => e.referenceIndex === i)!;
        return example;
      }),
    }));
}

export function openingEvidence(reports: IdmlInspectionReport[]) {
  const groups = new Map<string, OpeningGroup>();
  reports.forEach((report, index) => {
    const frames = new Map(report.textFrames.map((frame) => [frame.frameId, frame]));
    const pages = indexDocumentPageBounds(report);
    const flows = new Map(analyzeStoryFlows(report).map((flow) => [flow.storyId, flow]));
    const images = indexPageImageBoxes(report, pages);
    for (const [storyRef, { story }] of eligibleStories(report)) {
      recordStoryOpening({
        index,
        storyRef,
        story,
        flow: flows.get(story.storyId),
        frames,
        pages,
        images,
        groups,
      });
    }
  });
  return [...groups]
    .map(([reference, group]) => {
      const sizes = group.examples.map((e) => e.characters).sort((a, b) => a - b);
      const sources = [...group.sources];
      return {
        reference,
        sources,
        openingPercent: group.openingPercent,
        columns: group.columns,
        imageBoxesPercent: group.imageBoxesPercent,
        occurrences: sizes.length,
        medianExampleCharacters: sizes[Math.floor(sizes.length / 2)],
        pageSizePt: group.pageSizePt,
        examples: group.examples,
      };
    })
    .sort(
      (a, b) =>
        b.sources.length - a.sources.length ||
        b.occurrences - a.occurrences ||
        a.reference.localeCompare(b.reference),
    );
}
