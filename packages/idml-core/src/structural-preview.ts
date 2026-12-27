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

export interface SpreadBoundsBox {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface SvgViewBoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SpreadWorldEnvelope {
  top: number;
  left: number;
  bottom: number;
  right: number;
  width: number;
  height: number;
  padding: number;
  viewBox: SvgViewBoxRect;
  viewBoxString: string;
}

export const SPREAD_CANVAS_MIN_ZOOM = 0.5;
export const SPREAD_CANVAS_MAX_ZOOM = 4;
export const SPREAD_CANVAS_ZOOM_STEP = 0.25;

function normalizeFiniteBounds(bounds: SpreadBoundsBox | null | undefined): SpreadBoundsBox | null {
  if (!bounds || ![bounds.top, bounds.left, bounds.bottom, bounds.right].every(Number.isFinite)) return null;
  const top = Math.min(bounds.top, bounds.bottom);
  const bottom = Math.max(bounds.top, bounds.bottom);
  const left = Math.min(bounds.left, bounds.right);
  const right = Math.max(bounds.left, bounds.right);
  if (bottom <= top || right <= left) return null;
  return { top, left, bottom, right };
}

function roundViewBoxCoord(value: number): number {
  return Number(value.toFixed(2));
}

export function formatSvgViewBox(viewBox: SvgViewBoxRect): string {
  return `${roundViewBoxCoord(viewBox.x)} ${roundViewBoxCoord(viewBox.y)} ${roundViewBoxCoord(viewBox.width)} ${roundViewBoxCoord(viewBox.height)}`;
}

/**
 * Computes the dynamic spread-world envelope and fit-to-spread SVG viewBox across
 * all finite page and frame bounds, supporting negative verso X coordinates and
 * arbitrary non-A4 / gatefold spread geometries.
 */
export function computeSpreadWorldEnvelope(options: {
  pages: ReadonlyArray<{
    worldBounds?: SpreadBoundsBox | null;
    geometricBounds?: SpreadBoundsBox | null;
  }>;
  frameBounds?: ReadonlyArray<SpreadBoundsBox | null | undefined>;
  paddingRatio?: number;
  minPadding?: number;
}): SpreadWorldEnvelope {
  const pageBoxes: SpreadBoundsBox[] = [];
  for (let pIdx = 0; pIdx < options.pages.length; pIdx++) {
    const page = options.pages[pIdx]!;
    const measured = normalizeFiniteBounds(page.worldBounds ?? page.geometricBounds);
    if (measured) {
      pageBoxes.push(measured);
    } else {
      pageBoxes.push({
        top: 0,
        left: pIdx * 595.28,
        bottom: 841.89,
        right: (pIdx + 1) * 595.28,
      });
    }
  }

  const frameBoxes = (options.frameBounds ?? [])
    .map((bounds) => normalizeFiniteBounds(bounds))
    .filter((bounds): bounds is SpreadBoundsBox => bounds !== null);

  const allBounds = [...pageBoxes, ...frameBoxes];
  const effectiveBounds =
    allBounds.length > 0
      ? allBounds
      : [{ top: 0, left: 0, bottom: 841.89, right: 595.28 }];

  const top = Math.min(...effectiveBounds.map((b) => b.top));
  const left = Math.min(...effectiveBounds.map((b) => b.left));
  const bottom = Math.max(...effectiveBounds.map((b) => b.bottom));
  const right = Math.max(...effectiveBounds.map((b) => b.right));
  const width = Math.max(100, right - left);
  const height = Math.max(100, bottom - top);

  const paddingRatio = options.paddingRatio ?? 0.03;
  const minPadding = options.minPadding ?? 24;
  const padding = Math.max(minPadding, Math.round(Math.max(width, height) * paddingRatio));

  const viewBox: SvgViewBoxRect = {
    x: roundViewBoxCoord(left - padding),
    y: roundViewBoxCoord(top - padding),
    width: roundViewBoxCoord(width + padding * 2),
    height: roundViewBoxCoord(height + padding * 2),
  };

  return {
    top,
    left,
    bottom,
    right,
    width,
    height,
    padding,
    viewBox,
    viewBoxString: formatSvgViewBox(viewBox),
  };
}

/**
 * Scales a base fit-to-spread SVG viewBox around its center point by the given zoom factor.
 */
export function computeZoomedViewBox(
  baseViewBox: SvgViewBoxRect,
  zoom: number
): { viewBox: SvgViewBoxRect; viewBoxString: string; clampedZoom: number } {
  const safeZoom = Number.isFinite(zoom)
    ? Math.min(SPREAD_CANVAS_MAX_ZOOM, Math.max(SPREAD_CANVAS_MIN_ZOOM, zoom))
    : 1;
  const cx = baseViewBox.x + baseViewBox.width / 2;
  const cy = baseViewBox.y + baseViewBox.height / 2;
  const width = baseViewBox.width / safeZoom;
  const height = baseViewBox.height / safeZoom;
  const viewBox: SvgViewBoxRect = {
    x: roundViewBoxCoord(cx - width / 2),
    y: roundViewBoxCoord(cy - height / 2),
    width: roundViewBoxCoord(width),
    height: roundViewBoxCoord(height),
  };
  return {
    viewBox,
    viewBoxString: formatSvgViewBox(viewBox),
    clampedZoom: safeZoom,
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

  const frameBounds = frameSources.map((frame) => normalizeFiniteBounds(frame.bounds)).filter((bounds): bounds is NonNullable<typeof bounds> => bounds !== null);
  if (frameBounds.length === 0) return null;

  const pageBounds = spread.pages.map((page) => normalizeFiniteBounds(page.geometricBounds)).filter((bounds): bounds is NonNullable<typeof bounds> => bounds !== null);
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

