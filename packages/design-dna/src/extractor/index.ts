import { IdmlInspectionReport } from '../../../contracts/src/index.ts';
import { extractPageGeometries } from './geometry.ts';
import { resolveFramePage } from './geometry-evidence.ts';
import { extractGridStructure } from './grids.ts';
import { extractWhitespaceMetrics } from './whitespace.ts';
import { extractTypographyHierarchy } from './typography.ts';
import { extractImageOccupancy } from './occupancy.ts';
import { extractTitlePlacementZones } from './zones.ts';
import { estimateFrameCapacity, extractStoryThreading } from './threading.ts';
import {
  ExtractedPublicationFeatures,
  ExtractedSpreadFeatures,
} from './types.ts';

export * from './types.ts';
export { extractPageGeometries } from './geometry.ts';
export { extractGridStructure } from './grids.ts';
export { extractWhitespaceMetrics } from './whitespace.ts';
export { extractTypographyHierarchy } from './typography.ts';
export { extractImageOccupancy } from './occupancy.ts';
export { extractTitlePlacementZones } from './zones.ts';
export { extractStoryThreading, computeWordsPerPt2 } from './threading.ts';

function averageMeasured(values: Array<number | null>): number | null {
  const observed = values.filter((value): value is number => value !== null && Number.isFinite(value));
  if (observed.length !== values.length || observed.length === 0) return null;
  return Number((observed.reduce((sum, value) => sum + value, 0) / observed.length).toFixed(1));
}

function dominantNumber(values: Array<number | null>): number | null {
  const observed = values.filter((value): value is number => value !== null && Number.isFinite(value));
  if (observed.length === 0) return null;
  const counts = new Map<number, number>();
  for (const value of observed) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
}

function dominantString(values: Array<string | null>): string | null {
  const observed = values.filter((value): value is string => value !== null && value.trim().length > 0);
  if (observed.length === 0) return null;
  const counts = new Map<string, number>();
  for (const value of observed) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
}

function projectThreadsToSpread(
  threads: ExtractedSpreadFeatures['threads'],
  textFrames: IdmlInspectionReport['textFrames'],
  pages: ExtractedSpreadFeatures['pages'],
  typography: ExtractedSpreadFeatures['typography'],
): ExtractedSpreadFeatures['threads'] {
  const byId = new Map(textFrames.map((frame) => [frame.frameId, frame]));
  return threads.flatMap((thread) => {
    const frames = thread.frameIdsOrdered.flatMap((id) => {
      const frame = byId.get(id);
      return frame?.parentStoryId === thread.storyId ? [frame] : [];
    });
    if (!frames.length) return [];
    return [{
      ...thread,
      spreadFrames: frames.filter((frame) => frame.isVisible).map((frame) => ({
        frameId: frame.frameId,
        pageId: resolveFramePage(frame, pages)?.pageId,
      })),
      spreadWordCapacity: thread.continuationType === 'cross-spread'
        ? estimateFrameCapacity(frames, typography).wordCapacity
        : thread.estimatedWordCapacity,
    }];
  });
}

function extractSingleSpreadFeatures(
  report: IdmlInspectionReport,
  spread: IdmlInspectionReport['spreads'][number],
  spreadIndex: number,
  publicationThreads: ExtractedSpreadFeatures['threads'],
): ExtractedSpreadFeatures {
  const textFrames = report.textFrames.filter((f) => f.spreadId === spread.spreadId);
  const imageFrames = report.imageFrames.filter((f) => f.spreadId === spread.spreadId);

  const pages = extractPageGeometries(spread, textFrames, imageFrames);
  const grid = extractGridStructure(textFrames, report.styles, pages, report.stories);
  const whitespace = extractWhitespaceMetrics(pages, textFrames, imageFrames);
  const typography = extractTypographyHierarchy(report.stories, report.styles, textFrames);
  const occupancy = extractImageOccupancy(imageFrames, pages);
  const titleZone = extractTitlePlacementZones(textFrames, pages);
  const threads = projectThreadsToSpread(publicationThreads, textFrames, pages, typography);

  return {
    spreadId: spread.spreadId,
    spreadIndex,
    spreadType: spread.spreadType,
    pageCount: pages.length,
    pages,
    grid,
    whitespace,
    typography,
    occupancy,
    titleZone,
    threads,
  };
}

export function extractPublicationLayoutFeatures(
  report: IdmlInspectionReport
): ExtractedPublicationFeatures {
  // Filter spreads: only document-spreads for layout archetypes
  const publicationTypography = extractTypographyHierarchy(
    report.stories,
    report.styles,
    report.textFrames,
  );
  const publicationThreads = extractStoryThreading(
    report.stories,
    report.textFrames,
    publicationTypography,
  );
  const spreadsFeatures = report.spreads
    .filter((s) => s.spreadType === 'document-spread')
    .map((spread, spreadIdx) =>
      extractSingleSpreadFeatures(report, spread, spreadIdx, publicationThreads),
    );

  // Calculate baseline aggregates across all spreads
  const allPages = spreadsFeatures.flatMap((s) => s.pages);
  const avgWidthMm = averageMeasured(allPages.map((p) => p.widthMm));
  const avgHeightMm = averageMeasured(allPages.map((p) => p.heightMm));
  const colCountMode = dominantNumber(spreadsFeatures.map((s) => s.grid.columnCount));

  // Average margins
  const avgTop = averageMeasured(allPages.map((p) => p.marginsMm?.top ?? null));
  const avgBottom = averageMeasured(allPages.map((p) => p.marginsMm?.bottom ?? null));
  const avgInside = averageMeasured(allPages.map((p) => p.marginsMm?.inside ?? null));
  const avgOutside = averageMeasured(allPages.map((p) => p.marginsMm?.outside ?? null));

  return {
    issueId: report.fileId,
    fileName: report.fileName,
    sha256: report.sha256,
    documentFingerprint: report.documentFingerprint,
    spreads: spreadsFeatures,
    aggregateBaselineGeometry: {
      trimWidthMm: avgWidthMm,
      trimHeightMm: avgHeightMm,
      defaultColumns: colCountMode,
      defaultMarginsMm: avgTop !== null && avgBottom !== null && avgInside !== null && avgOutside !== null ? {
        top: avgTop,
        bottom: avgBottom,
        inside: avgInside,
        outside: avgOutside,
      } : null,
    },
    aggregateBaselineTypography: {
      primaryBodyFontFamily: dominantString(spreadsFeatures.map((s) => s.typography.primaryBodyFontFamily)),
      primaryBodySizePt: dominantNumber(spreadsFeatures.map((s) => s.typography.primaryBodyPointSizePt)),
      primaryLeadingPt: dominantNumber(spreadsFeatures.map((s) => s.typography.primaryBodyLeadingPt)),
      primaryHeadlineFontFamily: dominantString(spreadsFeatures.map((s) => s.typography.primaryHeadingFontFamily)),
    },
  };
}

// Convenient alias matching PROJECT.md interface contract
export const extractLayoutFeatures = extractPublicationLayoutFeatures;
