import {
  SCHEMA_VERSION,
  EditorialContentRole,
  ProvenanceRichLayoutArchetype,
  ProvenanceRichLayoutArchetypeSchema,
  ArchetypeSlot,
  LayoutProvenance,
  normalizeStyleName,
  collapseStyleName,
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

const positive = (value: number | null): number | undefined => (value !== null && value > 0 ? value : undefined);
const ratio = (value: number | null): number | undefined =>
  value === null ? undefined : Math.max(0, Math.min(1, value));

function hasInterviewStyle(styleName: string): boolean {
  const normalized = normalizeStyleName(styleName);
  const collapsed = collapseStyleName(styleName);
  return (
    /(?:soylesi|roportaj|interview|soru|cevap|question|answer)/.test(collapsed) ||
    /\bq\s*&?\s*a\b/.test(normalized)
  );
}

function collectSpreadSignals(spread: ExtractedSpreadFeatures) {
  const detectedRoleSet = new Set(spread.typography.detectedRoles.map((r) => r.role));
  const allStyleNames = [
    ...spread.typography.appliedParagraphStyles,
    ...spread.typography.appliedCharacterStyles,
    ...spread.typography.detectedRoles.map((r) => r.styleName),
  ];
  const hasInterviewSignal = allStyleNames.some(hasInterviewStyle);
  const supportsTables =
    detectedRoleSet.has('table') ||
    spread.threads.some((t) => t.hasTables === true) ||
    allStyleNames.some((styleName) => /(?:tablo|table)/.test(normalizeStyleName(styleName)));
  const supportsFootnotes =
    detectedRoleSet.has('footnote') ||
    spread.threads.some((t) => t.hasFootnotes === true) ||
    allStyleNames.some((styleName) => /(?:dipnot|footnote)/.test(normalizeStyleName(styleName)));
  const capacity = spread.threads.reduce((sum, t) => sum + t.estimatedWordCapacity, 0);
  return {
    detectedRoleSet,
    hasInterviewSignal,
    supportsTables,
    supportsFootnotes,
    capacity,
    wordCapacityEstimate: capacity > 0 ? capacity : null,
  };
}

function deriveContentRole(
  spread: ExtractedSpreadFeatures,
  isSpread: boolean,
  hasInterviewSignal: boolean,
  capacity: number
): EditorialContentRole {
  if (spread.occupancy.imageOccupancyRatio !== null && spread.occupancy.imageOccupancyRatio >= 0.45) {
    return 'photo-essay';
  }
  if (hasInterviewSignal) return 'interview';
  if (!isSpread) return 'column';
  if (capacity > 1500 || spread.threads.some((t) => t.estimatedWordCapacity > 1500)) {
    return 'dossier';
  }
  return 'essay';
}

function buildHeadlineSlot(
  spread: ExtractedSpreadFeatures,
  detectedRoleSet: Set<string>,
  primaryPageId: string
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
  if (detectedRoleSet.has('headline')) {
    return {
      slotId: `slot-headline-${spread.spreadId}`,
      role: 'headline',
      isRequired: true,
      relativeBounds: null,
      columnSpan: spread.grid.columnCount ?? undefined,
      pageId: primaryPageId,
    };
  }
  return null;
}

function buildOptionalRoleSlots(
  spreadId: string,
  primaryPageId: string,
  detectedRoleSet: Set<string>,
  supportsFootnotes: boolean,
  supportsTables: boolean
): ArchetypeSlot[] {
  const optionalRoleSlots: Array<{ present: boolean; role: ArchetypeSlot['role']; prefix: string }> = [
    { present: detectedRoleSet.has('subtitle'), role: 'subtitle', prefix: 'slot-subtitle' },
    { present: detectedRoleSet.has('byline'), role: 'byline', prefix: 'slot-byline' },
    { present: detectedRoleSet.has('pullquote'), role: 'pullquote', prefix: 'slot-pullquote' },
    { present: detectedRoleSet.has('caption'), role: 'caption', prefix: 'slot-caption' },
    { present: supportsFootnotes, role: 'footnote-zone', prefix: 'slot-footnote' },
    { present: supportsTables, role: 'table-zone', prefix: 'slot-table' },
  ];
  return optionalRoleSlots
    .filter((entry) => entry.present)
    .map((entry) => ({
      slotId: `${entry.prefix}-${spreadId}`,
      role: entry.role,
      isRequired: false,
      relativeBounds: null,
      pageId: primaryPageId,
    }));
}

function buildImageSlot(
  image: ExtractedSpreadFeatures['occupancy']['frames'][number],
  boundedPages: ExtractedSpreadFeatures['pages']
): ArchetypeSlot | null {
  const page = boundedPages.find((item) => item.pageId === image.pageId);
  if (!page?.pageBounds) return null;
  const { top, left, bottom, right } = page.pageBounds;
  const h = bottom - top;
  const w = right - left;
  if (h <= 0 || w <= 0) return null;
  const normalized = {
    top: (image.bounds.top - top) / h,
    left: (image.bounds.left - left) / w,
    bottom: (image.bounds.bottom - top) / h,
    right: (image.bounds.right - left) / w,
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

function buildImageSlots(spread: ExtractedSpreadFeatures): ArchetypeSlot[] {
  const boundedPages = spread.pages.filter((page) => page.pageBounds !== null);
  if (boundedPages.length !== spread.pages.length) return [];
  return spread.occupancy.frames
    .map((image) => buildImageSlot(image, boundedPages))
    .filter((slot): slot is ArchetypeSlot => slot !== null);
}

function buildArchetypeSlots(
  spread: ExtractedSpreadFeatures,
  detectedRoleSet: Set<string>,
  primaryPageId: string,
  supportsFootnotes: boolean,
  supportsTables: boolean
): ArchetypeSlot[] {
  const slots: ArchetypeSlot[] = [];
  const headlineSlot = buildHeadlineSlot(spread, detectedRoleSet, primaryPageId);
  if (headlineSlot) slots.push(headlineSlot);
  if (spread.threads.length > 0 || detectedRoleSet.has('body')) {
    slots.push({
      slotId: `slot-body-${spread.spreadId}`,
      role: 'body-flow',
      isRequired: true,
      relativeBounds: null,
      columnSpan: spread.grid.columnCount ?? undefined,
      targetFrameId: spread.threads[0]?.frameIdsOrdered[0] ?? undefined,
      pageId: primaryPageId,
    });
  }
  slots.push(
    ...buildOptionalRoleSlots(spread.spreadId, primaryPageId, detectedRoleSet, supportsFootnotes, supportsTables),
    ...buildImageSlots(spread)
  );
  return slots;
}

function buildMeasurementAvailability(
  spread: ExtractedSpreadFeatures,
  primary: ExtractedSpreadFeatures['pages'][number],
  wordCapacityEstimate: number | null
): ProvenanceRichLayoutArchetype['measurementAvailability'] {
  const typographyFieldsPresent = [
    spread.typography.primaryBodyFontFamily !== null,
    spread.typography.primaryBodyPointSizePt !== null,
    spread.typography.primaryBodyLeadingPt !== null,
  ].filter(Boolean).length;

  return {
    pageDimensions: primary.widthPt !== null && primary.heightPt !== null ? 'measured' : 'unknown',
    margins: primary.marginsPt === null ? 'unknown' : 'measured',
    grid: spread.grid.columnCount === null ? 'unknown' : 'measured',
    imageOccupancy: spread.occupancy.imageOccupancyRatio === null ? 'unknown' : 'measured',
    whitespace: spread.whitespace.totalWhitespaceRatio === null ? 'unknown' : 'measured',
    typography: typographyFieldsPresent === 3 ? 'measured' : typographyFieldsPresent > 0 ? 'partial' : 'unknown',
    wordCapacity: wordCapacityEstimate === null ? 'unknown' : 'estimated',
  };
}

function buildGridAndTypography(
  spread: ExtractedSpreadFeatures,
  primary: ExtractedSpreadFeatures['pages'][number]
): Pick<ProvenanceRichLayoutArchetype, 'grid' | 'typography'> {
  return {
    grid: {
      columnCount: spread.grid.columnCount ?? undefined,
      columnWidthPt: positive(spread.grid.columnWidthPt),
      gutterWidthPt: spread.grid.gutterWidthPt ?? undefined,
      baselineGridPt: spread.grid.baselineGridPt,
      marginsPt: primary.marginsPt ?? undefined,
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
  };
}

function buildMetricsAndConstraints(
  spread: ExtractedSpreadFeatures,
  wordCapacityEstimate: number | null,
  supportsTables: boolean,
  supportsFootnotes: boolean
): Pick<ProvenanceRichLayoutArchetype, 'metrics' | 'hardConstraints' | 'softConstraints'> {
  const targetWhitespaceRatio = ratio(spread.whitespace.totalWhitespaceRatio);
  return {
    metrics: {
      whitespaceRatio: targetWhitespaceRatio,
      imageOccupancyRatio: ratio(spread.occupancy.imageOccupancyRatio),
      characterCapacityEstimate: wordCapacityEstimate === null ? undefined : Math.round(wordCapacityEstimate * 6),
      wordCapacityEstimate: wordCapacityEstimate ?? undefined,
    },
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
      targetWhitespaceRatio,
      preferredImageOrientation: 'any',
    },
  };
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

  const { detectedRoleSet, hasInterviewSignal, supportsTables, supportsFootnotes, capacity, wordCapacityEstimate } =
    collectSpreadSignals(spread);
  const contentRole = deriveContentRole(spread, isSpread, hasInterviewSignal, capacity);
  const slots = buildArchetypeSlots(spread, detectedRoleSet, primary.pageId, supportsFootnotes, supportsTables);
  const { grid, typography } = buildGridAndTypography(spread, primary);
  const { metrics, hardConstraints, softConstraints } = buildMetricsAndConstraints(
    spread,
    wordCapacityEstimate,
    supportsTables,
    supportsFootnotes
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
    grid,
    metrics,
    typography,
    slots,
    hardConstraints,
    softConstraints,
    adjustableGeometry: true,
    supportCount: 1,
    measurementAvailability: buildMeasurementAvailability(spread, primary, wordCapacityEstimate),
    status: 'inferred-candidate',
  };
  return ProvenanceRichLayoutArchetypeSchema.parse(archetype);
}
