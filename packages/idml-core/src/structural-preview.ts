import type { IdmlInspectionReport } from '../../contracts/src/index.ts';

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
}

export interface IdmlStructuralSpreadPreview {
  spreadId: string;
  spreadType: 'document-spread' | 'master-spread';
  proofLabel: 'approximate-structural-idml';
  aspectRatio: number;
  items: IdmlStructuralPreviewItem[];
}

export interface IdmlCoordinateBounds {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface SpreadCoordinateEnvelopeInput {
  pages: ReadonlyArray<{
    worldBounds?: IdmlCoordinateBounds | null;
    geometricBounds?: IdmlCoordinateBounds | null;
    coordinateFrame?: 'raw-object' | 'spread-world';
  }>;
  frames?: ReadonlyArray<{
    worldBounds?: IdmlCoordinateBounds | null;
    isVisible?: boolean;
    geometry?: {
      coordinateFrame?: string;
      geometryResolution?: string;
    } | null;
  }>;
  paddingRatio?: number;
  minPadding?: number;
}

export interface IdmlSpreadCoordinateEnvelope {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
  paddingX: number;
  paddingY: number;
  viewBox: string;
  usedFallback: boolean;
}

const DEFAULT_PAGE_WIDTH_PT = 595.28;
const DEFAULT_PAGE_HEIGHT_PT = 841.89;
const DEFAULT_PADDING_RATIO = 0.025;
const DEFAULT_MIN_PADDING_PT = 12;

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

export function normalizeFiniteBounds(bounds: IdmlCoordinateBounds | null | undefined): IdmlCoordinateBounds | null {
  if (!bounds || ![bounds.top, bounds.left, bounds.bottom, bounds.right].every(Number.isFinite)) return null;
  const top = Math.min(bounds.top, bounds.bottom);
  const bottom = Math.max(bounds.top, bounds.bottom);
  const left = Math.min(bounds.left, bounds.right);
  const right = Math.max(bounds.left, bounds.right);
  if (bottom <= top || right <= left) return null;
  return { top, left, bottom, right };
}

type PreviewFrame = NonNullable<SpreadCoordinateEnvelopeInput['frames']>[number];

export function visibleSpreadFrameBounds(frame: PreviewFrame): IdmlCoordinateBounds | null {
  if (frame.isVisible === false) return null;
  if (frame.geometry) {
    const { coordinateFrame, geometryResolution } = frame.geometry;
    if (coordinateFrame !== 'spread-world') return null;
    if (geometryResolution !== 'resolved' && geometryResolution !== 'ambiguous') return null;
  }
  return normalizeFiniteBounds(frame.worldBounds);
}

function pageEnvelopeBounds(page: SpreadCoordinateEnvelopeInput['pages'][number]): IdmlCoordinateBounds | null {
  // A failed transform leaves only raw page-local coordinates in geometricBounds.
  const fallback = page.coordinateFrame === 'raw-object' ? null : page.geometricBounds;
  return normalizeFiniteBounds(page.worldBounds ?? fallback);
}

/**
 * Computes a padded SVG viewBox from spread coordinates. Unlabelled geometricBounds
 * remain supported for callers supplying page bounds already in the spread plane.
 * The fallback sizes an empty viewport only, never a synthetic page.
 */
export function computeSpreadCoordinateEnvelope(
  input: SpreadCoordinateEnvelopeInput
): IdmlSpreadCoordinateEnvelope {
  const paddingRatio =
    typeof input.paddingRatio === 'number' && Number.isFinite(input.paddingRatio) && input.paddingRatio >= 0
      ? input.paddingRatio
      : DEFAULT_PADDING_RATIO;
  const minPadding =
    typeof input.minPadding === 'number' && Number.isFinite(input.minPadding) && input.minPadding > 0
      ? input.minPadding
      : DEFAULT_MIN_PADDING_PT;

  const allBounds = [
    ...input.pages.map(pageEnvelopeBounds),
    ...(input.frames ?? []).map(visibleSpreadFrameBounds),
  ].filter((bounds): bounds is IdmlCoordinateBounds => bounds !== null);

  let minX: number;
  let minY: number;
  let maxX: number;
  let maxY: number;
  let usedFallback = false;

  if (allBounds.length > 0) {
    minX = Math.min(...allBounds.map((bounds) => bounds.left));
    minY = Math.min(...allBounds.map((bounds) => bounds.top));
    maxX = Math.max(...allBounds.map((bounds) => bounds.right));
    maxY = Math.max(...allBounds.map((bounds) => bounds.bottom));
  } else {
    usedFallback = true;
    const fallbackPageCount = Math.max(2, input.pages.length);
    minX = 0;
    minY = 0;
    maxX = roundCoord(fallbackPageCount * DEFAULT_PAGE_WIDTH_PT);
    maxY = DEFAULT_PAGE_HEIGHT_PT;
  }

  const width = maxX - minX;
  const height = maxY - minY;
  const maxSpan = Math.max(width, height);
  const pad = Math.max(minPadding, maxSpan * paddingRatio);
  const paddingX = roundCoord(pad);
  const paddingY = roundCoord(pad);
  const vbX = roundCoord(minX - paddingX);
  const vbY = roundCoord(minY - paddingY);
  const vbWidth = roundCoord(width + paddingX * 2);
  const vbHeight = roundCoord(height + paddingY * 2);

  return {
    minX: roundCoord(minX),
    minY: roundCoord(minY),
    maxX: roundCoord(maxX),
    maxY: roundCoord(maxY),
    width: roundCoord(width),
    height: roundCoord(height),
    paddingX,
    paddingY,
    viewBox: `${vbX} ${vbY} ${vbWidth} ${vbHeight}`,
    usedFallback,
  };
}

/**
 * Builds a normalized layout sketch from the bounds already present in an IDML report.
 * The result is only an approximate structural preview: it does not resolve all
 * InDesign transforms, clipping, typography, or rendering behavior.
 */
export function buildIdmlSpreadPreview(
  report: IdmlInspectionReport,
  spreadId: string
): IdmlStructuralSpreadPreview | null {
  const spread = report.spreads.find((item) => item.spreadId === spreadId);
  if (!spread) return null;

  const frameSources = [
    ...report.textFrames.filter((frame) => frame.spreadId === spreadId).map((frame) => ({
      id: frame.frameId,
      kind: 'text' as const,
      bounds: frame.bounds,
      visible: frame.isVisible,
      confidence: frame.resolutionConfidence,
      storyId: frame.parentStoryId ?? undefined,
      pageName: frame.pageName,
    })),
    ...report.imageFrames.filter((frame) => frame.spreadId === spreadId).map((frame) => ({
      id: frame.frameId,
      kind: 'image' as const,
      bounds: frame.bounds,
      visible: frame.isVisible,
      confidence: frame.resolutionConfidence,
      storyId: undefined,
      pageName: frame.pageName,
    })),
  ];

  const frameBounds = frameSources
    .map((frame) => normalizeFiniteBounds(frame.bounds))
    .filter((bounds): bounds is IdmlCoordinateBounds => bounds !== null);
  if (frameBounds.length === 0) return null;

  const pageBounds = spread.pages
    .map((page) => normalizeFiniteBounds(page.geometricBounds))
    .filter((bounds): bounds is IdmlCoordinateBounds => bounds !== null);
  const allBounds = pageBounds.length > 0 ? [...pageBounds, ...frameBounds] : frameBounds;
  const top = Math.min(...allBounds.map((bounds) => bounds.top));
  const left = Math.min(...allBounds.map((bounds) => bounds.left));
  const bottom = Math.max(...allBounds.map((bounds) => bounds.bottom));
  const right = Math.max(...allBounds.map((bounds) => bounds.right));
  const height = bottom - top;
  const width = right - left;
  if (!(height > 0 && width > 0 && Number.isFinite(height) && Number.isFinite(width))) return null;

  const items: IdmlStructuralPreviewItem[] = [];
  for (const source of frameSources) {
    const bounds = normalizeFiniteBounds(source.bounds);
    if (!bounds) continue;
    const story = source.storyId ? report.stories.find((item) => item.storyId === source.storyId) : undefined;
    items.push({
      id: source.id,
      kind: source.kind,
      x: ((bounds.left - left) / width) * 100,
      y: ((bounds.top - top) / height) * 100,
      width: ((bounds.right - bounds.left) / width) * 100,
      height: ((bounds.bottom - bounds.top) / height) * 100,
      visible: source.visible,
      confidence: source.confidence,
      storyId: source.storyId,
      storyActive: story?.isActive,
      pageName: source.pageName,
    });
  }

  return items.length ? { spreadId, spreadType: spread.spreadType, proofLabel: 'approximate-structural-idml', aspectRatio: width / height, items } : null;
}

