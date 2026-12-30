import { SCHEMA_VERSION, EditorialContentRole, ProvenanceRichLayoutArchetype, ProvenanceRichLayoutArchetypeSchema, ArchetypeSlot, LayoutProvenance, collapseStyleName, normalizeStyleName } from '../../../contracts/src/index.ts';
import { ExtractedPublicationFeatures, ExtractedSpreadFeatures } from '../extractor/types.ts';
import { DETERMINISTIC_EXTRACTION_TIMESTAMP } from '../canonical.ts';

interface SpreadSignals {
  detectedRoles: Set<string>;
  hasBodyFlow: boolean;
  hasTableEvidence: boolean;
  hasFootnoteEvidence: boolean;
  hasInterviewEvidence: boolean;
}

const INTERVIEW_STYLE_PATTERN = /(?:interview|soylesi|roportaj|soru|cevap|question|answer)/;

function detectSpreadSignals(spread: ExtractedSpreadFeatures): SpreadSignals {
  const detectedRoles = new Set(spread.typography.detectedRoles.map((r) => r.role));
  const allAppliedStyles = [
    ...spread.typography.appliedParagraphStyles,
    ...spread.typography.appliedCharacterStyles,
  ];
  const hasBodyFlow = detectedRoles.has('body') || spread.threads.length > 0;
  const hasTableEvidence =
    Boolean(spread.structuralSignals?.hasTables) ||
    allAppliedStyles.some((s) => /tablo|table/.test(collapseStyleName(s)));
  const hasFootnoteEvidence =
    Boolean(spread.structuralSignals?.hasFootnotes) || detectedRoles.has('footnote');
  const hasInterviewEvidence =
    Boolean(spread.structuralSignals?.hasInterviewSignals) ||
    allAppliedStyles.some(
      (s) => INTERVIEW_STYLE_PATTERN.test(collapseStyleName(s)) || /\bq&?a\b/.test(normalizeStyleName(s))
    );
  return { detectedRoles, hasBodyFlow, hasTableEvidence, hasFootnoteEvidence, hasInterviewEvidence };
}

function inferSpreadContentRole(
  spread: ExtractedSpreadFeatures,
  isSpread: boolean,
  hasInterviewEvidence: boolean
): EditorialContentRole {
  if (spread.occupancy.imageOccupancyRatio !== null && spread.occupancy.imageOccupancyRatio >= 0.45) {
    return 'photo-essay';
  }
  if (hasInterviewEvidence) return 'interview';
  if (!isSpread) return 'column';
  if (spread.threads.some((t) => t.estimatedWordCapacity > 1500)) return 'dossier';
  return 'essay';
}

function buildOptionalRoleSlots(
  spreadId: string,
  primaryPageId: string,
  signals: SpreadSignals
): ArchetypeSlot[] {
  const candidates: Array<[boolean, ArchetypeSlot['role']]> = [
    [signals.detectedRoles.has('subtitle'), 'subtitle'],
    [signals.detectedRoles.has('byline'), 'byline'],
    [signals.detectedRoles.has('pullquote'), 'pullquote'],
    [signals.detectedRoles.has('caption'), 'caption'],
    [signals.hasFootnoteEvidence, 'footnote-zone'],
    [signals.hasTableEvidence, 'table-zone'],
  ];
  return candidates
    .filter(([present]) => present)
    .map(([, role]) => ({
      slotId: `slot-${role}-${spreadId}`,
      role,
      isRequired: false,
      relativeBounds: null,
      pageId: primaryPageId,
    }));
}

function buildNormalizedImageSlot(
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

function collectSpreadSlots(
  spread: ExtractedSpreadFeatures,
  primaryPageId: string,
  signals: SpreadSignals
): ArchetypeSlot[] {
  const slots: ArchetypeSlot[] = [];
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
  }
  if (signals.hasBodyFlow) {
    slots.push({
      slotId: `slot-body-${spread.spreadId}`,
      role: 'body-flow',
      isRequired: true,
      relativeBounds: null,
      columnSpan: spread.grid.columnCount ?? undefined,
      targetFrameId: spread.threads[0]?.frameIdsOrdered[0],
      pageId: primaryPageId,
    });
  }
  slots.push(...buildOptionalRoleSlots(spread.spreadId, primaryPageId, signals));
  const boundedPages = spread.pages.filter((page) => page.pageBounds !== null);
  if (boundedPages.length === spread.pages.length) {
    const imageSlots = spread.occupancy.frames
      .map((image) => buildNormalizedImageSlot(image, boundedPages))
      .filter((slot): slot is ArchetypeSlot => slot !== null);
    slots.push(...imageSlots);
  }
  return slots;
}

const positiveOrUndefined = (value: number | null) => (value !== null && value > 0 ? value : undefined);
const clampedRatioOrUndefined = (value: number | null) =>
  value === null ? undefined : Math.max(0, Math.min(1, value));

function countPresentTypographyFields(typography: ExtractedSpreadFeatures['typography']): number {
  return [
    typography.primaryBodyFontFamily !== null,
    typography.primaryBodyPointSizePt !== null,
    typography.primaryBodyLeadingPt !== null,
  ].filter(Boolean).length;
}

function buildMeasurementAvailability(
  spread: ExtractedSpreadFeatures,
  primary: ExtractedSpreadFeatures['pages'][number],
  wordCapacityEstimate: number | null
): ProvenanceRichLayoutArchetype['measurementAvailability'] {
  const typographyFieldsPresent = countPresentTypographyFields(spread.typography);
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

function buildArchetypeConstraints(
  spread: ExtractedSpreadFeatures,
  signals: SpreadSignals,
  wordCapacityEstimate: number | null
): Pick<ProvenanceRichLayoutArchetype, 'hardConstraints' | 'softConstraints'> {
  return {
    hardConstraints: {
      minWords: wordCapacityEstimate === null ? undefined : Math.floor(wordCapacityEstimate * 0.5),
      maxWords: wordCapacityEstimate === null ? undefined : Math.ceil(wordCapacityEstimate * 1.5),
      minImages: spread.occupancy.hasHeroImage ? 1 : 0,
      maxImages: spread.occupancy.imageCount,
      supportsTables: signals.hasTableEvidence,
      supportsFootnotes: signals.hasFootnoteEvidence,
    },
    softConstraints: {
      optimalWords: wordCapacityEstimate ?? undefined,
      targetWhitespaceRatio: clampedRatioOrUndefined(spread.whitespace.totalWhitespaceRatio),
      preferredImageOrientation: 'any',
    },
  };
}

function buildArchetypeMetricsAndTypography(
  spread: ExtractedSpreadFeatures,
  primary: ExtractedSpreadFeatures['pages'][number],
  wordCapacityEstimate: number | null
): Pick<ProvenanceRichLayoutArchetype, 'grid' | 'metrics' | 'typography'> {
  return {
    grid: {
      columnCount: spread.grid.columnCount ?? undefined,
      columnWidthPt: positiveOrUndefined(spread.grid.columnWidthPt),
      gutterWidthPt: spread.grid.gutterWidthPt ?? undefined,
      baselineGridPt: spread.grid.baselineGridPt,
      marginsPt: primary.marginsPt ?? undefined,
    },
    metrics: {
      whitespaceRatio: clampedRatioOrUndefined(spread.whitespace.totalWhitespaceRatio),
      imageOccupancyRatio: clampedRatioOrUndefined(spread.occupancy.imageOccupancyRatio),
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
  };
}

export function deriveLayoutArchetypes(features:ExtractedPublicationFeatures,eraId='era-default',options:{extractedAt?:string}={}):ProvenanceRichLayoutArchetype[]{
 return features.spreads.map((spread,index)=>deriveArchetypeFromSpread(spread,features.issueId,features.fileName,features.sha256,eraId,index,options)).filter((item):item is ProvenanceRichLayoutArchetype=>item!==null);
}

export function deriveArchetypeFromSpread(
  spread: ExtractedSpreadFeatures,
  issueId: string,
  fileName: string,
  sha256: string,
  eraId: string,
  spreadIndex: number,
  options: { extractedAt?: string } = {}
): ProvenanceRichLayoutArchetype | null {
  void spreadIndex;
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

  const signals = detectSpreadSignals(spread);
  const contentRole = inferSpreadContentRole(spread, isSpread, signals.hasInterviewEvidence);
  const slots = collectSpreadSlots(spread, primary.pageId, signals);
  const capacity = spread.threads.reduce((sum, t) => sum + t.estimatedWordCapacity, 0);
  const wordCapacityEstimate = capacity > 0 ? capacity : null;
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
    ...buildArchetypeMetricsAndTypography(spread, primary, wordCapacityEstimate),
    slots,
    ...buildArchetypeConstraints(spread, signals, wordCapacityEstimate),
    adjustableGeometry: true,
    supportCount: 1,
    measurementAvailability: buildMeasurementAvailability(spread, primary, wordCapacityEstimate),
    status: 'inferred-candidate',
  };
  return ProvenanceRichLayoutArchetypeSchema.parse(archetype);
}
