import { IdmlInspectionReport, collapseStyleName, normalizeStyleName } from '../../../contracts/src/index.ts';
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

export function extractPublicationLayoutFeatures(
  report: IdmlInspectionReport
): ExtractedPublicationFeatures {
  const spreadsFeatures: ExtractedSpreadFeatures[] = [];

  // Filter spreads: only document-spreads for layout archetypes
  const docSpreads = report.spreads.filter((s) => s.spreadType === 'document-spread');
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
    const threads = projectThreadsToSpread(publicationThreads, textFrames, pages, typography);

    const activeSpreadStoryIds = new Set(threads.map((t) => t.storyId));
    const activeSpreadStories = report.stories.filter((s) => activeSpreadStoryIds.has(s.storyId));
    const spreadStyleNames = [
      ...typography.appliedParagraphStyles,
      ...typography.appliedCharacterStyles,
    ];
    const hasTables =
      activeSpreadStories.some((s) => s.unsupportedConstructs.some((c) => /table/i.test(c))) ||
      spreadStyleNames.some((s) => /tablo|table/.test(collapseStyleName(s)));
    const hasFootnotes =
      activeSpreadStories.some((s) => s.unsupportedConstructs.some((c) => /footnote|endnote/i.test(c))) ||
      typography.detectedRoles.some((r) => r.role === 'footnote');
    const hasInterviewSignals =
      spreadStyleNames.some((s) =>
        /(?:interview|soylesi|roportaj|soru|cevap|question|answer)/.test(collapseStyleName(s)) ||
        /\bq&?a\b/.test(normalizeStyleName(s))
      ) ||
      activeSpreadStories.some((s) => {
        const text = `${s.storyTitle ?? ''} ${s.sampleExcerpt ?? ''}`;
        const normalized = normalizeStyleName(text);
        return /\b(?:interview|soylesi|roportaj)\b/.test(normalized) ||
          /(?:^|\n)\s*(?:soru|cevap|q|a)\s*:/i.test(text);
      });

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
      structuralSignals: {
        hasTables,
        hasFootnotes,
        hasInterviewSignals,
      },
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

  // Most frequent column count
  const colCounts = spreadsFeatures.map((s) => s.grid.columnCount);
  const colCountMode =
    colCounts.length > 0 && colCounts.every((value) => value !== null)
      ? colCounts.filter((v): v is number => v !== null).sort(
          (a, b) =>
            colCounts.filter((v) => v === a).length - colCounts.filter((v) => v === b).length ||
            a - b
        ).pop() ?? null
      : null;

  // Average margins
  const topMargins = allPages.map((p) => p.marginsMm?.top ?? null);
  const bottomMargins = allPages.map((p) => p.marginsMm?.bottom ?? null);
  const insideMargins = allPages.map((p) => p.marginsMm?.inside ?? null);
  const outsideMargins = allPages.map((p) => p.marginsMm?.outside ?? null);

  const avgMargin = (arr: Array<number | null>) => average(arr);
  const avgTop = avgMargin(topMargins), avgBottom = avgMargin(bottomMargins), avgInside = avgMargin(insideMargins), avgOutside = avgMargin(outsideMargins);

  const primaryTypography =
    spreadsFeatures.length > 0
      ? spreadsFeatures[0].typography
      : {
          primaryBodyFontFamily: null,
          primaryBodyPointSizePt: null,
          primaryBodyLeadingPt: null,
          primaryHeadingFontFamily: null,
          primaryHeadingPointSizePt: null,
          headlineToBodyRatio: null,
          bodyLeadingRatio: null,
          detectedRoles: [],
          appliedParagraphStyles: [],
          appliedCharacterStyles: [],
        };
  const consistentString = (values: Array<string | null>) => values.length > 0 && values.every((value) => value !== null && value === values[0]) ? values[0] : null;
  const consistentNumber = (values: Array<number | null>) => values.length > 0 && values.every((value) => value !== null && value === values[0]) ? values[0] : null;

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
      primaryBodyFontFamily: consistentString(spreadsFeatures.map((s) => s.typography.primaryBodyFontFamily)),
      primaryBodySizePt: consistentNumber(spreadsFeatures.map((s) => s.typography.primaryBodyPointSizePt)),
      primaryLeadingPt: consistentNumber(spreadsFeatures.map((s) => s.typography.primaryBodyLeadingPt)),
      primaryHeadlineFontFamily: consistentString(spreadsFeatures.map((s) => s.typography.primaryHeadingFontFamily)),
    },
  };
}

// Convenient alias matching PROJECT.md interface contract
export const extractLayoutFeatures = extractPublicationLayoutFeatures;
