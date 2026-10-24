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

  const finiteBounds = (bounds: { top: number; left: number; bottom: number; right: number } | null) => {
    if (!bounds || ![bounds.top, bounds.left, bounds.bottom, bounds.right].every(Number.isFinite)) return null;
    const top = Math.min(bounds.top, bounds.bottom);
    const bottom = Math.max(bounds.top, bounds.bottom);
    const left = Math.min(bounds.left, bounds.right);
    const right = Math.max(bounds.left, bounds.right);
    if (bottom <= top || right <= left) return null;
    return { top, left, bottom, right };
  };

  const frameBounds = frameSources.map((frame) => finiteBounds(frame.bounds)).filter((bounds): bounds is NonNullable<typeof bounds> => bounds !== null);
  if (frameBounds.length === 0) return null;

  const pageBounds = spread.pages.map((page) => finiteBounds(page.geometricBounds)).filter((bounds): bounds is NonNullable<typeof bounds> => bounds !== null);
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
    const bounds = finiteBounds(source.bounds);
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

