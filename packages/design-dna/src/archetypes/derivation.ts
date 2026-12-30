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

function positiveOrUndefined(value: number | null): number | undefined {
  return value !== null && value > 0 ? value : undefined;
}

function clampRatio(value: number | null): number | undefined {
  return value === null ? undefined : Math.max(0, Math.min(1, value));
}

function isMultiSignalInterview(
  spread: ExtractedSpreadFeatures,
  isSpread: boolean,
  observedRoles: ReadonlySet<string>
): boolean {
  if (!isSpread || !spread.occupancy.hasHeroImage) return false;
  if (!observedRoles.has('pullquote')) return false;
  const substantialThreads = spread.threads.filter((t) => t.estimatedWordCapacity >= 150);
  return substantialThreads.length >= 2;
}

function classifySpreadContentRole(
  spread: ExtractedSpreadFeatures,
  isSpread: boolean,
  observedRoles: ReadonlySet<string>,
  hasTableEvidence: boolean,
  capacity: number
): EditorialContentRole {
  if (spread.occupancy.imageOccupancyRatio !== null && spread.occupancy.imageOccupancyRatio >= 0.45) {
    return 'photo-essay';
  }

  const styleRoleHint = inferEditorialContentRoleHint(spread.typography.appliedParagraphStyles);
  if (styleRoleHint === 'interview' || isMultiSignalInterview(spread, isSpread, observedRoles)) {
    return 'interview';
  }
  if (styleRoleHint === 'poetry') return 'poetry';
  if (styleRoleHint === 'review') return 'review';
  if (!isSpread) return 'column';
  if (capacity > 1500 || (hasTableEvidence && capacity >= 600)) return 'dossier';
  return 'essay';
}

function buildHeadlineSlot(
  spread: ExtractedSpreadFeatures,
  primaryPageId: string,
  observedRoles: ReadonlySet<string>
): ArchetypeSlot | null {
  if (spread.titleZone.availability === 'observed' && spread.titleZone.normalizedBounds) {
    return {
      slotId: `slot-title-${spread.spreadId}`,
      role: 'headline',
      isRequired: true,
      relativeBounds: spread.titleZone.normalizedBounds,
      coordinateSpace: 'page',
      columnSpan: spread.grid.columnCount ?? undefined,
      targetFrameId: spread.titleZone.titleFrameId ?? undefined,
      pageId: spread.titleZone.pageId ?? undefined,
    };
  }
  if (!observedRoles.has('headline')) return null;
  return {
    slotId: `slot-headline-${spread.spreadId}`,
    role: 'headline',
    isRequired: true,
    relativeBounds: null,
    pageId: primaryPageId,
  };
}

function buildBodyFlowSlot(
  spread: ExtractedSpreadFeatures,
  primaryPageId: string,
  observedRoles: ReadonlySet<string>
): ArchetypeSlot | null {
  if (!observedRoles.has('body') && spread.threads.length === 0) return null;
  return {
    slotId: `slot-body-flow-${spread.spreadId}`,
    role: 'body-flow',
    isRequired: true,
    relativeBounds: null,
    columnSpan: spread.grid.columnCount ?? undefined,
    targetFrameId: spread.threads[0]?.frameIdsOrdered[0],
    pageId: primaryPageId,
  };
}

function collectStructuralSlots(
  spreadId: string,
  primaryPageId: string,
  observedRoles: ReadonlySet<string>,
  hasFootnoteEvidence: boolean,
  hasTableEvidence: boolean,
  emittedRoles: ReadonlySet<ArchetypeSlot['role']>
): ArchetypeSlot[] {
  const structuralRoleMap: Array<{ observed: boolean; role: ArchetypeSlot['role']; idSuffix: string }> = [
    { observed: observedRoles.has('subtitle'), role: 'subtitle', idSuffix: 'subtitle' },
    { observed: observedRoles.has('byline'), role: 'byline', idSuffix: 'byline' },
    { observed: observedRoles.has('pullquote'), role: 'pullquote', idSuffix: 'pullquote' },
    { observed: observedRoles.has('caption'), role: 'caption', idSuffix: 'caption' },
    { observed: hasFootnoteEvidence, role: 'footnote-zone', idSuffix: 'footnote-zone' },
    { observed: hasTableEvidence, role: 'table-zone', idSuffix: 'table-zone' },
  ];

  return structuralRoleMap
    .filter((item) => item.observed && !emittedRoles.has(item.role))
    .map((item) => ({
      slotId: `slot-${item.idSuffix}-${spreadId}`,
      role: item.role,
      isRequired: false,
      relativeBounds: null,
      pageId: primaryPageId,
    }));
}

function buildNormalizedImageSlot(
  image: ExtractedSpreadFeatures['occupancy']['frames'][number],
  page: ExtractedSpreadFeatures['pages'][number] | undefined
): ArchetypeSlot | null {
  if (!page?.pageBounds) return null;
  const { top, left, bottom, right } = page.pageBounds;
  const height = bottom - top;
  const width = right - left;
  if (height <= 0 || width <= 0) return null;

  const normalized = {
    top: (image.bounds.top - top) / height,
    left: (image.bounds.left - left) / width,
    bottom: (image.bounds.bottom - top) / height,
    right: (image.bounds.right - left) / width,
  };
  if (!Object.values(normalized).every((n) => n >= 0 && n <= 1)) return null;

  return {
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
  };
}

function collectImageSlots(spread: ExtractedSpreadFeatures): ArchetypeSlot[] {
  const boundedPages = spread.pages.filter((page) => page.pageBounds !== null);
  if (boundedPages.length !== spread.pages.length) return [];

  const pageById = new Map(boundedPages.map((page) => [page.pageId, page]));
  return spread.occupancy.frames
    .map((image) => buildNormalizedImageSlot(image, pageById.get(image.pageId)))
    .filter((slot): slot is ArchetypeSlot => slot !== null);
}

function buildSpreadSlots(
  spread: ExtractedSpreadFeatures,
  primaryPageId: string,
  observedRoles: ReadonlySet<string>,
  hasFootnoteEvidence: boolean,
  hasTableEvidence: boolean
): ArchetypeSlot[] {
  const slots: ArchetypeSlot[] = [];
  const emittedRoles = new Set<ArchetypeSlot['role']>();

  const headlineSlot = buildHeadlineSlot(spread, primaryPageId, observedRoles);
  if (headlineSlot) {
    slots.push(headlineSlot);
    emittedRoles.add(headlineSlot.role);
  }

  const bodyFlowSlot = buildBodyFlowSlot(spread, primaryPageId, observedRoles);
  if (bodyFlowSlot) {
    slots.push(bodyFlowSlot);
    emittedRoles.add(bodyFlowSlot.role);
  }

  slots.push(
    ...collectStructuralSlots(
      spread.spreadId,
      primaryPageId,
      observedRoles,
      hasFootnoteEvidence,
      hasTableEvidence,
      emittedRoles
    )
  );
  slots.push(...collectImageSlots(spread));
  return slots;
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
  const contentRole = classifySpreadContentRole(
    spread,
    isSpread,
    observedRoles,
    hasTableEvidence,
    capacity
  );
  const slots = buildSpreadSlots(
    spread,
    primary.pageId,
    observedRoles,
    hasFootnoteEvidence,
    hasTableEvidence
  );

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
      columnWidthPt: positiveOrUndefined(spread.grid.columnWidthPt),
      gutterWidthPt: spread.grid.gutterWidthPt ?? undefined,
      baselineGridPt: spread.grid.baselineGridPt,
      marginsPt: primary.marginsPt ?? undefined,
    },
    metrics: {
      whitespaceRatio: clampRatio(spread.whitespace.totalWhitespaceRatio),
      imageOccupancyRatio: clampRatio(spread.occupancy.imageOccupancyRatio),
      characterCapacityEstimate: wordCapacityEstimate === null ? undefined : Math.round(wordCapacityEstimate * 6),
      wordCapacityEstimate: wordCapacityEstimate ?? undefined,
    },
    typography: {
      bodyFontFamily: spread.typography.primaryBodyFontFamily ?? undefined,
      bodyPointSizePt: positiveOrUndefined(spread.typography.primaryBodyPointSizePt),
      bodyLeadingPt: positiveOrUndefined(spread.typography.primaryBodyLeadingPt),
      headingFontFamily: spread.typography.primaryHeadingFontFamily ?? undefined,
      headingPointSizePt: positiveOrUndefined(spread.typography.primaryHeadingPointSizePt),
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
      targetWhitespaceRatio: clampRatio(spread.whitespace.totalWhitespaceRatio),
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
