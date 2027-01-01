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

    const spreadStoryIds = new Set(
      textFrames
        .filter((f) => f.isVisible && f.spreadType === 'document-spread' && f.parentStoryId)
        .map((f) => f.parentStoryId!)
    );
    const spreadActiveStories = report.stories.filter(
      (s) => s.isActive && s.storyContext === 'document-active' && spreadStoryIds.has(s.storyId)
    );
    const normalizeTr = (value: string) => value.normalize('NFC').toLocaleLowerCase('tr-TR');
    const allAppliedStylesNormalized = spreadActiveStories.flatMap((s) => [
      ...s.appliedParagraphStyles.map(normalizeTr),
      ...s.appliedCharacterStyles.map(normalizeTr),
    ]);
    const hasTables =
      spreadActiveStories.some((s) => s.unsupportedConstructs.includes('Table')) ||
      allAppliedStylesNormalized.some((s) => /(?:tablo|table)/.test(s));
    const hasFootnotes =
      spreadActiveStories.some((s) => s.unsupportedConstructs.includes('Footnote')) ||
      typography.detectedRoles.some((r) => r.role === 'footnote');
    const hasQuestionAnswerPattern = allAppliedStylesNormalized.some((s) =>
      /(?:soru|cevap|r[öo]portaj|s[öo]yle[şs][iı]|[iı]nterv[iı]ew|quest[iı]on|answer|konu[şs]mac[ıi]|speaker|q&a)/.test(s)
    );
    const totalStoryWords = spreadActiveStories.reduce((sum, s) => sum + s.wordCount, 0);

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
      storySignals: {
        hasTables,
        hasFootnotes,
        hasQuestionAnswerPattern,
        activeStoryCount: spreadActiveStories.length,
        totalStoryWords,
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

  // Story-weighted mode across spreads that actually observe a given token
  const spreadWeight = (s: ExtractedSpreadFeatures) =>
    Math.max(
      1,
      s.storySignals?.totalStoryWords ??
        s.threads.reduce((sum, t) => sum + (t.spreadWordCapacity ?? t.estimatedWordCapacity ?? 0), 0),
    );

  const weightedModeString = (read: (s: ExtractedSpreadFeatures) => string | null): string | null => {
    const tally = new Map<string, { weight: number; count: number }>();
    for (const s of spreadsFeatures) {
      const value = read(s);
      if (value === null || value.trim() === '') continue;
      const prev = tally.get(value) ?? { weight: 0, count: 0 };
      tally.set(value, { weight: prev.weight + spreadWeight(s), count: prev.count + 1 });
    }
    if (tally.size === 0) return null;
    return [...tally.entries()].sort(
      (a, b) => b[1].weight - a[1].weight || b[1].count - a[1].count || a[0].localeCompare(b[0], 'tr-TR')
    )[0]![0];
  };

  const weightedModeNumber = (read: (s: ExtractedSpreadFeatures) => number | null): number | null => {
    const tally = new Map<number, { weight: number; count: number }>();
    for (const s of spreadsFeatures) {
      const value = read(s);
      if (value === null || !Number.isFinite(value)) continue;
      const prev = tally.get(value) ?? { weight: 0, count: 0 };
      tally.set(value, { weight: prev.weight + spreadWeight(s), count: prev.count + 1 });
    }
    if (tally.size === 0) return null;
    return [...tally.entries()].sort(
      (a, b) => b[1].weight - a[1].weight || b[1].count - a[1].count || a[0] - b[0]
    )[0]![0];
  };

  // Most frequent / story-weighted column count across text-bearing spreads
  const colCountMode = weightedModeNumber((s) => s.grid.columnCount);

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
      primaryBodyFontFamily: weightedModeString((s) => s.typography.primaryBodyFontFamily),
      primaryBodySizePt: weightedModeNumber((s) => s.typography.primaryBodyPointSizePt),
      primaryLeadingPt: weightedModeNumber((s) => s.typography.primaryBodyLeadingPt),
      primaryHeadlineFontFamily: weightedModeString((s) => s.typography.primaryHeadingFontFamily),
    },
  };
}

// Convenient alias matching PROJECT.md interface contract
export const extractLayoutFeatures = extractPublicationLayoutFeatures;
