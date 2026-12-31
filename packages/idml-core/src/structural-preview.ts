import type { IdmlInspectionReport } from '../../contracts/src/index.ts';

export interface IdmlStructuralPreviewPage {
  pageId: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface IdmlStructuralPreviewItem {
  id: string;
  kind: 'text' | 'image';
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  confidence: 'exact' | 'nested-group-approximate' | 'ambiguous';
  storyId?: string;
  storyActive?: boolean;
  pageName?: string;
  geometryResolution?: 'resolved' | 'ambiguous' | 'unsupported';
  coordinateFrame?: 'raw-object' | 'spread-world';
}

export interface IdmlStructuralSpreadPreview {
  spreadId: string;
  spreadType: 'document-spread' | 'master-spread';
  proofLabel: 'approximate-structural-idml';
  aspectRatio: number;
  pages: IdmlStructuralPreviewPage[];
  items: IdmlStructuralPreviewItem[];
}

export type IdmlSpreadPreviewInput = Pick<
  IdmlInspectionReport,
  'spreads' | 'textFrames' | 'imageFrames'
> & {
  stories?: IdmlInspectionReport['stories'];
};

export interface IdmlSpreadPreviewOptions {
  /**
   * When true, returns a preview containing normalized pages even if no frames
   * have placeable geometry (for example when frames are hidden by layer toggles
   * or lack resolved spread-world bounds). Defaults to false.
   */
  allowPagesWithoutFrames?: boolean;
  /**
   * When true, frames without geometry evidence metadata are excluded from spatial
   * placement instead of falling back to raw `bounds`. Defaults to false.
   */
  requireSpreadWorldFrames?: boolean;
  /** Include resolved spread-world frames (default: true). */
  includeResolved?: boolean;
  /** Include ambiguous frames that still carry spread-world bounds (default: true). */
  includeAmbiguousSpreadWorld?: boolean;
}

type BoundsLike = { top: number; left: number; bottom: number; right: number };

function finiteBounds(bounds: BoundsLike | null | undefined): BoundsLike | null {
  if (!bounds || ![bounds.top, bounds.left, bounds.bottom, bounds.right].every(Number.isFinite)) {
    return null;
  }
  const top = Math.min(bounds.top, bounds.bottom);
  const bottom = Math.max(bounds.top, bounds.bottom);
  const left = Math.min(bounds.left, bounds.right);
  const right = Math.max(bounds.left, bounds.right);
  if (bottom <= top || right <= left) return null;
  return { top, left, bottom, right };
}

interface ResolvedSpreadPreviewOptions {
  allowPagesWithoutFrames: boolean;
  requireSpreadWorldFrames: boolean;
  includeResolved: boolean;
  includeAmbiguousSpreadWorld: boolean;
}

interface FrameGeometrySummary {
  coordinateFrame: 'raw-object' | 'spread-world';
  geometryResolution: 'resolved' | 'ambiguous' | 'unsupported';
}

interface FrameBoundsCandidate {
  bounds: BoundsLike | null;
  worldBounds?: BoundsLike | null;
  geometry?: FrameGeometrySummary;
}

interface PlaceableFrameSource {
  id: string;
  kind: 'text' | 'image';
  bounds: BoundsLike;
  visible: boolean;
  confidence: 'exact' | 'nested-group-approximate' | 'ambiguous';
  storyId?: string;
  pageName?: string;
  geometryResolution?: 'resolved' | 'ambiguous' | 'unsupported';
  coordinateFrame?: 'raw-object' | 'spread-world';
}

interface PlaceablePageSource {
  pageId: string;
  name: string;
  bounds: BoundsLike;
}

interface SpreadEnvelope {
  top: number;
  left: number;
  width: number;
  height: number;
}

function resolvePreviewOptions(options: IdmlSpreadPreviewOptions): ResolvedSpreadPreviewOptions {
  return {
    allowPagesWithoutFrames: options.allowPagesWithoutFrames ?? false,
    requireSpreadWorldFrames: options.requireSpreadWorldFrames ?? false,
    includeResolved: options.includeResolved ?? true,
    includeAmbiguousSpreadWorld: options.includeAmbiguousSpreadWorld ?? true,
  };
}

function resolveFrameBoundsWithoutGeometry(
  frame: Pick<FrameBoundsCandidate, 'bounds' | 'worldBounds'>,
  requireSpreadWorldFrames: boolean
): BoundsLike | null {
  if (requireSpreadWorldFrames) {
    return null;
  }
  return finiteBounds(frame.worldBounds) ?? finiteBounds(frame.bounds);
}

function isPlaceableSpreadWorldFrame(
  geometry: FrameGeometrySummary,
  options: Pick<ResolvedSpreadPreviewOptions, 'includeResolved' | 'includeAmbiguousSpreadWorld'>
): boolean {
  if (geometry.geometryResolution === 'resolved') {
    return options.includeResolved;
  }
  if (geometry.geometryResolution === 'ambiguous') {
    return geometry.coordinateFrame === 'spread-world' && options.includeAmbiguousSpreadWorld;
  }
  return false;
}

function resolveFramePreviewBounds(
  frame: FrameBoundsCandidate,
  options: ResolvedSpreadPreviewOptions
): BoundsLike | null {
  if (!frame.geometry) {
    return resolveFrameBoundsWithoutGeometry(frame, options.requireSpreadWorldFrames);
  }
  if (!isPlaceableSpreadWorldFrame(frame.geometry, options)) {
    return null;
  }
  return finiteBounds(frame.worldBounds);
}

function toPlaceableFrame(
  frame: FrameBoundsCandidate & {
    frameId: string;
    spreadId: string;
    isVisible: boolean;
    resolutionConfidence: 'exact' | 'nested-group-approximate' | 'ambiguous';
    pageName?: string;
    parentStoryId?: string | null;
  },
  kind: 'text' | 'image',
  spreadId: string,
  options: ResolvedSpreadPreviewOptions
): PlaceableFrameSource | null {
  if (frame.spreadId !== spreadId) return null;
  const bounds = resolveFramePreviewBounds(frame, options);
  if (!bounds) return null;
  const geometry = frame.geometry;
  return {
    id: frame.frameId,
    kind,
    bounds,
    visible: frame.isVisible,
    confidence: frame.resolutionConfidence,
    storyId: kind === 'text' ? (frame.parentStoryId ?? undefined) : undefined,
    pageName: frame.pageName,
    geometryResolution: geometry ? geometry.geometryResolution : undefined,
    coordinateFrame: geometry ? geometry.coordinateFrame : undefined,
  };
}

function collectPlaceableFrames(
  report: IdmlSpreadPreviewInput,
  spreadId: string,
  options: ResolvedSpreadPreviewOptions
): PlaceableFrameSource[] {
  const mapped = [
    ...report.textFrames.map((frame) => toPlaceableFrame(frame, 'text', spreadId, options)),
    ...report.imageFrames.map((frame) => toPlaceableFrame(frame, 'image', spreadId, options)),
  ];
  return mapped.filter((item): item is PlaceableFrameSource => item !== null);
}

function collectPlaceablePages(
  spread: IdmlSpreadPreviewInput['spreads'][number]
): PlaceablePageSource[] {
  const results: PlaceablePageSource[] = [];
  for (const page of spread.pages) {
    const bounds = finiteBounds(page.worldBounds) ?? finiteBounds(page.geometricBounds);
    if (!bounds) continue;
    results.push({
      pageId: page.pageId,
      name: page.name,
      bounds,
    });
  }
  return results;
}

function computeSpreadEnvelope(allBounds: BoundsLike[]): SpreadEnvelope | null {
  if (allBounds.length === 0) return null;
  const top = Math.min(...allBounds.map((bounds) => bounds.top));
  const left = Math.min(...allBounds.map((bounds) => bounds.left));
  const bottom = Math.max(...allBounds.map((bounds) => bounds.bottom));
  const right = Math.max(...allBounds.map((bounds) => bounds.right));
  const height = bottom - top;
  const width = right - left;
  if (!(height > 0 && width > 0)) return null;
  if (!Number.isFinite(height) || !Number.isFinite(width)) return null;
  return { top, left, width, height };
}

function projectBoundsToPercent(bounds: BoundsLike, envelope: SpreadEnvelope) {
  return {
    x: ((bounds.left - envelope.left) / envelope.width) * 100,
    y: ((bounds.top - envelope.top) / envelope.height) * 100,
    width: ((bounds.right - bounds.left) / envelope.width) * 100,
    height: ((bounds.bottom - bounds.top) / envelope.height) * 100,
  };
}

function projectFrameItems(
  placeableFrames: PlaceableFrameSource[],
  stories: NonNullable<IdmlSpreadPreviewInput['stories']>,
  envelope: SpreadEnvelope
): IdmlStructuralPreviewItem[] {
  const activeByStoryId = new Map(stories.map((story) => [story.storyId, story.isActive]));
  return placeableFrames.map((source) => ({
    id: source.id,
    kind: source.kind,
    ...projectBoundsToPercent(source.bounds, envelope),
    visible: source.visible,
    confidence: source.confidence,
    storyId: source.storyId,
    storyActive: source.storyId ? activeByStoryId.get(source.storyId) : undefined,
    pageName: source.pageName,
    geometryResolution: source.geometryResolution,
    coordinateFrame: source.coordinateFrame,
  }));
}

function hasRenderableContent(
  frameCount: number,
  pageCount: number,
  allowPagesWithoutFrames: boolean
): boolean {
  if (frameCount > 0) return true;
  return allowPagesWithoutFrames && pageCount > 0;
}

/**
 * Builds a normalized layout sketch from the bounds already present in an IDML report.
 * Prefers resolved/spread-world `worldBounds` so facing-page verso coordinates and
 * non-A4 trims normalize cleanly into `0..100%` without clipping.
 * The result is only an approximate structural preview: it does not resolve all
 * InDesign transforms, clipping, typography, or rendering behavior.
 */
export function buildIdmlSpreadPreview(
  report: IdmlSpreadPreviewInput,
  spreadId: string,
  options: IdmlSpreadPreviewOptions = {}
): IdmlStructuralSpreadPreview | null {
  const spread = report.spreads.find((item) => item.spreadId === spreadId);
  if (!spread) return null;

  const resolvedOptions = resolvePreviewOptions(options);
  const placeableFrames = collectPlaceableFrames(report, spreadId, resolvedOptions);
  const pageSources = collectPlaceablePages(spread);
  if (!hasRenderableContent(placeableFrames.length, pageSources.length, resolvedOptions.allowPagesWithoutFrames)) {
    return null;
  }

  const envelope = computeSpreadEnvelope([
    ...pageSources.map((page) => page.bounds),
    ...placeableFrames.map((frame) => frame.bounds),
  ]);
  if (!envelope) return null;

  const pages: IdmlStructuralPreviewPage[] = pageSources.map((page) => ({
    pageId: page.pageId,
    name: page.name,
    ...projectBoundsToPercent(page.bounds, envelope),
  }));
  const items = projectFrameItems(placeableFrames, report.stories ?? [], envelope);

  return {
    spreadId,
    spreadType: spread.spreadType ?? 'document-spread',
    proofLabel: 'approximate-structural-idml',
    aspectRatio: envelope.width / envelope.height,
    pages,
    items,
  };
}

