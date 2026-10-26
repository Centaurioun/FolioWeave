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
    const grid = extractGridStructure(textFrames, report.styles, pages);
    const whitespace = extractWhitespaceMetrics(pages, textFrames, imageFrames);
    const typography = extractTypographyHierarchy(report.stories, report.styles, textFrames);
    const occupancy = extractImageOccupancy(imageFrames, pages);
    const titleZone = extractTitlePlacementZones(textFrames, pages);
    const threads = extractStoryThreading(report.stories, textFrames);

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
  const avgWidthMm =
    allPages.length > 0
      ? Number((allPages.reduce((sum, p) => sum + p.widthMm, 0) / allPages.length).toFixed(1))
      : 210;
  const avgHeightMm =
    allPages.length > 0
      ? Number((allPages.reduce((sum, p) => sum + p.heightMm, 0) / allPages.length).toFixed(1))
      : 297;

  // Most frequent column count
  const colCounts = spreadsFeatures.map((s) => s.grid.columnCount);
  const colCountMode =
    colCounts.length > 0
      ? colCounts.sort(
          (a, b) =>
            colCounts.filter((v) => v === a).length - colCounts.filter((v) => v === b).length
        ).pop() || 2
      : 2;

  // Average margins
  const topMargins = allPages.map((p) => p.marginsMm.top);
  const bottomMargins = allPages.map((p) => p.marginsMm.bottom);
  const insideMargins = allPages.map((p) => p.marginsMm.inside);
  const outsideMargins = allPages.map((p) => p.marginsMm.outside);

  const avgMargin = (arr: number[]) =>
    arr.length > 0 ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(1)) : 15;

  const primaryTypography =
    spreadsFeatures.length > 0
      ? spreadsFeatures[0].typography
      : {
          primaryBodyFontFamily: 'Minion Pro',
          primaryBodyPointSizePt: 10,
          primaryBodyLeadingPt: 14,
          primaryHeadingFontFamily: 'Minion Pro',
        };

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
      defaultMarginsMm: {
        top: avgMargin(topMargins),
        bottom: avgMargin(bottomMargins),
        inside: avgMargin(insideMargins),
        outside: avgMargin(outsideMargins),
      },
    },
    aggregateBaselineTypography: {
      primaryBodyFontFamily: primaryTypography.primaryBodyFontFamily,
      primaryBodySizePt: primaryTypography.primaryBodyPointSizePt,
      primaryLeadingPt: primaryTypography.primaryBodyLeadingPt,
      primaryHeadlineFontFamily:
        primaryTypography.primaryHeadingFontFamily || primaryTypography.primaryBodyFontFamily,
    },
  };
}

// Convenient alias matching PROJECT.md interface contract
export const extractLayoutFeatures = extractPublicationLayoutFeatures;
