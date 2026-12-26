import {
  SCHEMA_VERSION,
  EditorialContentRole,
  ProvenanceRichLayoutArchetype,
  ProvenanceRichLayoutArchetypeSchema,
  ArchetypeSlot,
  LayoutProvenance,
  inferEditorialContentRoleHint,
} from '../../../contracts/src/index.ts';
import { ExtractedPublicationFeatures, ExtractedSpreadFeatures } from '../extractor/types.ts';
import { DETERMINISTIC_EXTRACTION_TIMESTAMP } from '../canonical.ts';

export function deriveLayoutArchetypes(
  features: ExtractedPublicationFeatures,
  eraId = 'era-default',
  options: { extractedAt?: string } = {}
): ProvenanceRichLayoutArchetype[] {
  return features.spreads
    .map((spread, index) =>
      deriveArchetypeFromSpread(spread, features.issueId, features.fileName, features.sha256, eraId, index, options)
    )
    .filter((item): item is ProvenanceRichLayoutArchetype => item !== null);
}

export function deriveArchetypeFromSpread(
  spread: ExtractedSpreadFeatures,
  issueId: string,
  fileName: string,
  sha256: string,
  eraId: string,
  _spreadIndex: number,
  options: { extractedAt?: string } = {}
): ProvenanceRichLayoutArchetype | null {
  if (spread.pages.length === 0 || spread.pages.length > 2) return null;
  const primary = spread.pages[0];
  const isSpread = spread.pages.length >= 2;
  const frameIds = [
    spread.titleZone.titleFrameId,
    ...spread.threads.flatMap((t) => t.frameIdsOrdered),
    ...spread.occupancy.frames.map((f) => f.frameId),
  ].filter((id): id is string => Boolean(id));
  const uniqueFrameIds = [...new Set(frameIds)].sort();
  if (!primary.pageBounds || uniqueFrameIds.length === 0) return null;

  const observedRoles = new Set(spread.typography.detectedRoles.map((r) => r.role));
  const hasTableEvidence =
    observedRoles.has('table') || spread.threads.some((t) => t.hasTables === true);
  const hasFootnoteEvidence =
    observedRoles.has('footnote') || spread.threads.some((t) => t.hasFootnotes === true);
  const hasStoryEvidence =
    spread.threads.length > 0 || spread.typography.detectedRoles.length > 0;

  const capacity = spread.threads.reduce((sum, t) => sum + t.estimatedWordCapacity, 0);
  const wordCapacityEstimate = capacity > 0 ? capacity : null;

  // Multi-signal editorial content role classification (no naive 2-thread interview shortcut)
  const styleRoleHint = inferEditorialContentRoleHint(spread.typography.appliedParagraphStyles);
  const substantialThreads = spread.threads.filter((t) => t.estimatedWordCapacity >= 150);

  let contentRole: EditorialContentRole;
  if (spread.occupancy.imageOccupancyRatio !== null && spread.occupancy.imageOccupancyRatio >= 0.45) {
    contentRole = 'photo-essay';
  } else if (
    styleRoleHint === 'interview' ||
    (isSpread && spread.occupancy.hasHeroImage && observedRoles.has('pullquote') && substantialThreads.length >= 2)
  ) {
    contentRole = 'interview';
  } else if (styleRoleHint === 'poetry') {
    contentRole = 'poetry';
  } else if (styleRoleHint === 'review') {
    contentRole = 'review';
  } else if (!isSpread) {
    contentRole = 'column';
  } else if (capacity > 1500 || (hasTableEvidence && capacity >= 600)) {
    contentRole = 'dossier';
  } else {
    contentRole = 'essay';
  }

  const slots: ArchetypeSlot[] = [];
  const emittedRoles = new Set<ArchetypeSlot['role']>();

  // Measured title zone slot
  if (spread.titleZone.availability === 'observed' && spread.titleZone.normalizedBounds) {
    slots.push({
      slotId: `slot-title-${spread.spreadId}`,
      role: 'headline',
      isRequired: true,
      relativeBounds: spread.titleZone.normalizedBounds,
      coordinateSpace: 'page',
      columnSpan: spread.grid.columnCount ?? undefined,
      targetFrameId: spread.titleZone.titleFrameId ?? undefined,
      pageId: spread.titleZone.pageId ?? undefined,
    });
    emittedRoles.add('headline');
  } else if (observedRoles.has('headline')) {
    slots.push({
      slotId: `slot-headline-${spread.spreadId}`,
      role: 'headline',
      isRequired: true,
      relativeBounds: null,
      pageId: primary.pageId,
    });
    emittedRoles.add('headline');
  }

  // Observed body-flow slot
  if (observedRoles.has('body') || spread.threads.length > 0) {
    slots.push({
      slotId: `slot-body-flow-${spread.spreadId}`,
      role: 'body-flow',
      isRequired: true,
      relativeBounds: null,
      columnSpan: spread.grid.columnCount ?? undefined,
      targetFrameId: spread.threads[0]?.frameIdsOrdered[0],
      pageId: primary.pageId,
    });
    emittedRoles.add('body-flow');
  }

  // Observed structural editorial slots
  const structuralRoleMap: Array<{ observed: boolean; role: ArchetypeSlot['role']; idSuffix: string }> = [
    { observed: observedRoles.has('subtitle'), role: 'subtitle', idSuffix: 'subtitle' },
    { observed: observedRoles.has('byline'), role: 'byline', idSuffix: 'byline' },
    { observed: observedRoles.has('pullquote'), role: 'pullquote', idSuffix: 'pullquote' },
    { observed: observedRoles.has('caption'), role: 'caption', idSuffix: 'caption' },
    { observed: hasFootnoteEvidence, role: 'footnote-zone', idSuffix: 'footnote-zone' },
    { observed: hasTableEvidence, role: 'table-zone', idSuffix: 'table-zone' },
  ];

  for (const item of structuralRoleMap) {
    if (item.observed && !emittedRoles.has(item.role)) {
      slots.push({
        slotId: `slot-${item.idSuffix}-${spread.spreadId}`,
        role: item.role,
        isRequired: false,
        relativeBounds: null,
        pageId: primary.pageId,
      });
      emittedRoles.add(item.role);
    }
  }

  // Measured image slots
  const boundedPages = spread.pages.filter((page) => page.pageBounds !== null);
  if (boundedPages.length === spread.pages.length) {
    for (const image of spread.occupancy.frames) {
      const page = boundedPages.find((item) => item.pageId === image.pageId);
      if (!page?.pageBounds) continue;
      const { top, left, bottom, right } = page.pageBounds;
      const h = bottom - top;
      const w = right - left;
      if (h <= 0 || w <= 0) continue;
      const normalized = {
        top: (image.bounds.top - top) / h,
        left: (image.bounds.left - left) / w,
        bottom: (image.bounds.bottom - top) / h,
        right: (image.bounds.right - left) / w,
      };
      if (Object.values(normalized).every((n) => n >= 0 && n <= 1)) {
        slots.push({
          slotId: `slot-image-${image.frameId}`,
          role: image.isHero ? 'hero-image' : 'secondary-image',
          isRequired: image.isHero,
          relativeBounds: {
            top: Number(normalized.top.toFixed(4)),
            left: Number(normalized.left.toFixed(4)),
            bottom: Number(normalized.bottom.toFixed(4)),
            right: Number(normalized.right.toFixed(4)),
          },
          coordinateSpace: 'page',
          targetFrameId: image.frameId,
          pageId: image.pageId,
        });
      }
    }
  }

  const provenance: LayoutProvenance = {
    issueId,
    issueFileName: fileName,
    sourceSha256: sha256,
    spreadId: spread.spreadId,
    pageId: spread.titleZone.pageId ?? primary.pageId,
    storyId: spread.threads[0]?.storyId,
    frameIds: uniqueFrameIds,
    extractedAt: options.extractedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
    reviewLifecycleStatus: 'inferred',
  };

  const positive = (value: number | null) => (value !== null && value > 0 ? value : undefined);
  const ratio = (value: number | null) => (value === null ? undefined : Math.max(0, Math.min(1, value)));
  const typographyFieldsPresent = [
    spread.typography.primaryBodyFontFamily !== null,
    spread.typography.primaryBodyPointSizePt !== null,
    spread.typography.primaryBodyLeadingPt !== null,
  ].filter(Boolean).length;

  const supportsTables = hasTableEvidence ? true : hasStoryEvidence ? false : undefined;
  const supportsFootnotes = hasFootnoteEvidence ? true : hasStoryEvidence ? false : undefined;

  const archetype: ProvenanceRichLayoutArchetype = {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: `arch-${issueId}-${spread.spreadId}`.toLowerCase().replace(/[^a-z0-9_-]/g, '_'),
    designEraId: eraId,
    label: `${contentRole.toUpperCase()} — ${isSpread ? '2-Sayfa Açılım' : '1-Sayfa'}`,
    granularity: isSpread ? 'spread' : 'single-page',
    pageCount: isSpread ? 2 : 1,
    contentRole,
    provenance,
    secondaryEvidence: [],
    grid: {
      columnCount: spread.grid.columnCount ?? undefined,
      columnWidthPt: positive(spread.grid.columnWidthPt),
      gutterWidthPt: spread.grid.gutterWidthPt ?? undefined,
      baselineGridPt: spread.grid.baselineGridPt,
      marginsPt: primary.marginsPt ?? undefined,
    },
    metrics: {
      whitespaceRatio: ratio(spread.whitespace.totalWhitespaceRatio),
      imageOccupancyRatio: ratio(spread.occupancy.imageOccupancyRatio),
      characterCapacityEstimate: wordCapacityEstimate === null ? undefined : Math.round(wordCapacityEstimate * 6),
      wordCapacityEstimate: wordCapacityEstimate ?? undefined,
    },
    typography: {
      bodyFontFamily: spread.typography.primaryBodyFontFamily ?? undefined,
      bodyPointSizePt: positive(spread.typography.primaryBodyPointSizePt),
      bodyLeadingPt: positive(spread.typography.primaryBodyLeadingPt),
      headingFontFamily: spread.typography.primaryHeadingFontFamily ?? undefined,
      headingPointSizePt: positive(spread.typography.primaryHeadingPointSizePt),
      appliedParagraphStyles: spread.typography.appliedParagraphStyles,
      appliedCharacterStyles: spread.typography.appliedCharacterStyles,
    },
    slots,
    hardConstraints: {
      minWords: wordCapacityEstimate === null ? undefined : Math.floor(wordCapacityEstimate * 0.5),
      maxWords: wordCapacityEstimate === null ? undefined : Math.ceil(wordCapacityEstimate * 1.5),
      minImages: spread.occupancy.hasHeroImage ? 1 : 0,
      maxImages: spread.occupancy.imageCount,
      supportsTables,
      supportsFootnotes,
    },
    softConstraints: {
      optimalWords: wordCapacityEstimate ?? undefined,
      targetWhitespaceRatio: ratio(spread.whitespace.totalWhitespaceRatio),
      preferredImageOrientation: 'any',
    },
    adjustableGeometry: true,
    supportCount: 1,
    measurementAvailability: {
      pageDimensions: primary.widthPt !== null && primary.heightPt !== null ? 'measured' : 'unknown',
      margins: primary.marginsPt === null ? 'unknown' : 'measured',
      grid: spread.grid.columnCount === null ? 'unknown' : 'measured',
      imageOccupancy: spread.occupancy.imageOccupancyRatio === null ? 'unknown' : 'measured',
      whitespace: spread.whitespace.totalWhitespaceRatio === null ? 'unknown' : 'measured',
      typography: typographyFieldsPresent === 3 ? 'measured' : typographyFieldsPresent > 0 ? 'partial' : 'unknown',
      wordCapacity: wordCapacityEstimate === null ? 'unknown' : 'estimated',
    },
    status: 'inferred-candidate',
  };
  return ProvenanceRichLayoutArchetypeSchema.parse(archetype);
}
