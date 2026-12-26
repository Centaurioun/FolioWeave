import { IdmlInspectionReport } from '../../../contracts/src/index.ts';
import { extractPageGeometries } from './geometry.ts';
import { extractGridStructure } from './grids.ts';
import { extractWhitespaceMetrics } from './whitespace.ts';
import { extractTypographyHierarchy } from './typography.ts';
import { extractImageOccupancy } from './occupancy.ts';
import { extractTitlePlacementZones } from './zones.ts';
import { extractStoryThreading } from './threading.ts';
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
export { extractStoryThreading } from './threading.ts';

export function extractPublicationLayoutFeatures(
  report: IdmlInspectionReport
): ExtractedPublicationFeatures {
  const spreadsFeatures: ExtractedSpreadFeatures[] = [];

  // Filter spreads: only document-spreads for layout archetypes
  const docSpreads = report.spreads.filter((s) => s.spreadType === 'document-spread');

  for (let spreadIdx = 0; spreadIdx < docSpreads.length; spreadIdx++) {
    const spread = docSpreads[spreadIdx];
    const textFrames = report.textFrames.filter((f) => f.spreadId === spread.spreadId);
    const imageFrames = report.imageFrames.filter((f) => f.spreadId === spread.spreadId);

    const pages = extractPageGeometries(spread, textFrames, imageFrames);
    const grid = extractGridStructure(textFrames, report.styles, pages, report.stories);
    const whitespace = extractWhitespaceMetrics(pages, textFrames, imageFrames);
    const typography = extractTypographyHierarchy(report.stories, report.styles, textFrames);
    const occupancy = extractImageOccupancy(imageFrames, pages);
    const titleZone = extractTitlePlacementZones(textFrames, pages);
    const threads = extractStoryThreading(report.stories, textFrames, typography);

    spreadFeaturesPush: spreadsFeatures.push({
      spreadId: spread.spreadId,
      spreadIndex: spreadIdx,
      spreadType: spread.spreadType,
      pageCount: pages.length,
      pages,
      grid,
      whitespace,
      typography,
      occupancy,
      titleZone,
      threads,
    });
  }

  // Calculate baseline aggregates across all spreads
  const allPages = spreadsFeatures.flatMap((s) => s.pages);
  const average = (values: Array<number | null>): number | null => {
    const observed = values.filter((value): value is number => value !== null && Number.isFinite(value));
    return observed.length === values.length && observed.length > 0 ? Number((observed.reduce((sum, value) => sum + value, 0) / observed.length).toFixed(1)) : null;
  };
  const avgWidthMm = average(allPages.map((p) => p.widthMm));
  const avgHeightMm = average(allPages.map((p) => p.heightMm));

  // Most frequent column count across spreads with measured grid evidence
  const dominantNumber = (values: Array<number | null>): number | null => {
    const counts = new Map<number, number>();
    for (const value of values) {
      if (value === null || !Number.isFinite(value)) continue;
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    if (counts.size === 0) return null;
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
  };

  const dominantString = (values: Array<string | null>): string | null => {
    const counts = new Map<string, number>();
    for (const value of values) {
      if (value === null || value.trim().length === 0) continue;
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    if (counts.size === 0) return null;
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
  };

  const colCountMode = dominantNumber(spreadsFeatures.map((s) => s.grid.columnCount));

  // Average margins
  const topMargins = allPages.map((p) => p.marginsMm?.top ?? null);
  const bottomMargins = allPages.map((p) => p.marginsMm?.bottom ?? null);
  const insideMargins = allPages.map((p) => p.marginsMm?.inside ?? null);
  const outsideMargins = allPages.map((p) => p.marginsMm?.outside ?? null);

  const avgMargin = (arr: Array<number | null>) => average(arr);
  const avgTop = avgMargin(topMargins), avgBottom = avgMargin(bottomMargins), avgInside = avgMargin(insideMargins), avgOutside = avgMargin(outsideMargins);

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
