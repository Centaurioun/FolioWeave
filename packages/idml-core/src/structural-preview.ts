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

function resolveFramePreviewBounds(
  frame: {
    bounds: BoundsLike | null;
    worldBounds?: BoundsLike | null;
    geometry?: {
      coordinateFrame: 'raw-object' | 'spread-world';
      geometryResolution: 'resolved' | 'ambiguous' | 'unsupported';
    };
  },
  options: {
    requireSpreadWorldFrames: boolean;
    includeResolved: boolean;
    includeAmbiguousSpreadWorld: boolean;
  }
): BoundsLike | null {
  if (frame.geometry) {
    const { coordinateFrame, geometryResolution } = frame.geometry;
    if (geometryResolution === 'unsupported') {
      return null;
    }
    if (geometryResolution === 'resolved') {
      return options.includeResolved ? finiteBounds(frame.worldBounds) : null;
    }
    if (geometryResolution === 'ambiguous') {
      if (coordinateFrame !== 'spread-world') return null;
      return options.includeAmbiguousSpreadWorld ? finiteBounds(frame.worldBounds) : null;
    }
    return null;
  }
  if (options.requireSpreadWorldFrames) {
    return null;
  }
  return finiteBounds(frame.worldBounds) ?? finiteBounds(frame.bounds);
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

  const resolvedOptions = {
    allowPagesWithoutFrames: options.allowPagesWithoutFrames ?? false,
    requireSpreadWorldFrames: options.requireSpreadWorldFrames ?? false,
    includeResolved: options.includeResolved ?? true,
    includeAmbiguousSpreadWorld: options.includeAmbiguousSpreadWorld ?? true,
  };

  const frameSources = [
    ...report.textFrames
      .filter((frame) => frame.spreadId === spreadId)
      .map((frame) => ({
        id: frame.frameId,
        kind: 'text' as const,
        bounds: resolveFramePreviewBounds(frame, resolvedOptions),
        visible: frame.isVisible,
        confidence: frame.resolutionConfidence,
        storyId: frame.parentStoryId ?? undefined,
        pageName: frame.pageName,
        geometryResolution: frame.geometry?.geometryResolution,
        coordinateFrame: frame.geometry?.coordinateFrame,
      })),
    ...report.imageFrames
      .filter((frame) => frame.spreadId === spreadId)
      .map((frame) => ({
        id: frame.frameId,
        kind: 'image' as const,
        bounds: resolveFramePreviewBounds(frame, resolvedOptions),
        visible: frame.isVisible,
        confidence: frame.resolutionConfidence,
        storyId: undefined,
        pageName: frame.pageName,
        geometryResolution: frame.geometry?.geometryResolution,
        coordinateFrame: frame.geometry?.coordinateFrame,
      })),
  ];

  const placeableFrames = frameSources.filter(
    (frame): frame is typeof frame & { bounds: BoundsLike } => frame.bounds !== null
  );
  const pageSources = spread.pages
    .map((page) => ({
      pageId: page.pageId,
      name: page.name,
      bounds: finiteBounds(page.worldBounds) ?? finiteBounds(page.geometricBounds),
    }))
    .filter((page): page is typeof page & { bounds: BoundsLike } => page.bounds !== null);

  if (placeableFrames.length === 0 && (!resolvedOptions.allowPagesWithoutFrames || pageSources.length === 0)) {
    return null;
  }

  const allBounds = [
    ...pageSources.map((page) => page.bounds),
    ...placeableFrames.map((frame) => frame.bounds),
  ];
  if (allBounds.length === 0) return null;

  const top = Math.min(...allBounds.map((bounds) => bounds.top));
  const left = Math.min(...allBounds.map((bounds) => bounds.left));
  const bottom = Math.max(...allBounds.map((bounds) => bounds.bottom));
  const right = Math.max(...allBounds.map((bounds) => bounds.right));
  const height = bottom - top;
  const width = right - left;
  if (!(height > 0 && width > 0 && Number.isFinite(height) && Number.isFinite(width))) {
    return null;
  }

  const pages: IdmlStructuralPreviewPage[] = pageSources.map((page) => ({
    pageId: page.pageId,
    name: page.name,
    x: ((page.bounds.left - left) / width) * 100,
    y: ((page.bounds.top - top) / height) * 100,
    width: ((page.bounds.right - page.bounds.left) / width) * 100,
    height: ((page.bounds.bottom - page.bounds.top) / height) * 100,
  }));

  const stories = report.stories ?? [];
  const items: IdmlStructuralPreviewItem[] = placeableFrames.map((source) => {
    const story = source.storyId
      ? stories.find((item) => item.storyId === source.storyId)
      : undefined;
    return {
      id: source.id,
      kind: source.kind,
      x: ((source.bounds.left - left) / width) * 100,
      y: ((source.bounds.top - top) / height) * 100,
      width: ((source.bounds.right - source.bounds.left) / width) * 100,
      height: ((source.bounds.bottom - source.bounds.top) / height) * 100,
      visible: source.visible,
      confidence: source.confidence,
      storyId: source.storyId,
      storyActive: story?.isActive,
      pageName: source.pageName,
      geometryResolution: source.geometryResolution,
      coordinateFrame: source.coordinateFrame,
    };
  });

  if (items.length === 0 && (!resolvedOptions.allowPagesWithoutFrames || pages.length === 0)) {
    return null;
  }

  return {
    spreadId,
    spreadType: spread.spreadType ?? 'document-spread',
    proofLabel: 'approximate-structural-idml',
    aspectRatio: width / height,
    pages,
    items,
  };
}

