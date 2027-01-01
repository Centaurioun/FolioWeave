import {
  ArchetypeSlot,
  collapseStyleName,
  EditorialContentRole,
  inferEditorialContentRoleHint,
  LayoutProvenance,
  ProvenanceRichLayoutArchetype,
  ProvenanceRichLayoutArchetypeSchema,
  SCHEMA_VERSION,
} from '../../../contracts/src/index.ts';
import { DETERMINISTIC_EXTRACTION_TIMESTAMP } from '../canonical.ts';
import {
  ExtractedPageGeometry,
  ExtractedPublicationFeatures,
  ExtractedSpreadFeatures,
} from '../extractor/types.ts';

export type ArchetypeEditorialSlotKey =
  | 'title'
  | 'kicker'
  | 'byline'
  | 'body'
  | 'spot'
  | 'caption'
  | 'credit'
  | 'folio'
  | 'fixed'
  | 'ad';

export interface RoleSlotObservationSummary {
  role: ArchetypeEditorialSlotKey;
  observationCount: number;
  slotIds: string[];
}
export interface SignatureBylineDuplicationReport {
  detected: boolean;
  bylineSlotIds: string[];
  signatureSlotIds: string[];
  requiresEditorDecision: boolean;
  rationale: string;
}

const DETECTED_ROLE_TO_SLOT_ROLE: Readonly<Record<string, ArchetypeSlot['role']>> = {
  subtitle: 'subtitle',
  byline: 'byline',
  body: 'body-flow',
  pullquote: 'pullquote',
  footnote: 'footnote-zone',
  caption: 'caption',
  table: 'table-zone',
};

const ARCHETYPE_SLOT_TO_EDITORIAL_KEY: Readonly<Record<ArchetypeSlot['role'], ArchetypeEditorialSlotKey>> = {
  headline: 'title',
  subtitle: 'spot',
  byline: 'byline',
  'lead-paragraph': 'kicker',
  'body-flow': 'body',
  pullquote: 'spot',
  'author-bio': 'byline',
  'footnote-zone': 'body',
  'hero-image': 'caption',
  'secondary-image': 'caption',
  'author-portrait': 'byline',
  thumbnail: 'caption',
  caption: 'caption',
  'table-zone': 'body',
};

const positiveOrUndefined = (value: number | null): number | undefined =>
  value !== null && value > 0 ? value : undefined;

const clampedRatioOrUndefined = (value: number | null): number | undefined =>
  value === null ? undefined : Math.max(0, Math.min(1, value));

function resolveThreadWordCapacity(
  thread: ExtractedSpreadFeatures['threads'][number],
): number | null {
  return thread.spreadWordCapacity !== undefined
    ? thread.spreadWordCapacity
    : thread.estimatedWordCapacity;
}

function isMultiSignalInterview(
  spread: ExtractedSpreadFeatures,
  isSpread: boolean,
  observedRoles: ReadonlySet<string>,
): boolean {
  if (!isSpread || !spread.occupancy.hasHeroImage) return false;
  if (!observedRoles.has('pullquote')) return false;
  const substantialThreads = spread.threads.filter((t) => {
    const cap = resolveThreadWordCapacity(t);
    return cap !== null && cap >= 150;
  });
  return substantialThreads.length >= 2;
}

function classifySpreadContentRole(
  spread: ExtractedSpreadFeatures,
  isSpread: boolean,
  observedRoles: ReadonlySet<string>,
  hasTableEvidence: boolean,
  capacity: number,
): EditorialContentRole {
  const imageRatio = spread.occupancy.imageOccupancyRatio;
  if (imageRatio !== null && imageRatio >= 0.45) return 'photo-essay';

  const styleRoleHint = inferEditorialContentRoleHint(spread.typography.appliedParagraphStyles);
  if (styleRoleHint === 'interview' || isMultiSignalInterview(spread, isSpread, observedRoles)) {
    return 'interview';
  }
  if (styleRoleHint === 'poetry') return 'poetry';
  if (styleRoleHint === 'review') return 'review';
  if (!isSpread) return 'column';
  const hasLargeThread = spread.threads.some(
    (t) => t.estimatedWordCapacity !== null && t.estimatedWordCapacity > 1500,
  );
  if (hasLargeThread || capacity > 1500) return 'dossier';
  if (hasTableEvidence && capacity >= 600) return 'dossier';
  return 'essay';
}

interface PrimaryTextFrame {
  storyId: string;
  frameId: string;
  pageId?: string;
}

function collectSpreadFrames(spread: ExtractedSpreadFeatures) {
  const ids = new Set(spread.occupancy.frames.map((frame) => frame.frameId));
  if (spread.titleZone.titleFrameId) ids.add(spread.titleZone.titleFrameId);
  let primaryFrame: PrimaryTextFrame | undefined;
  for (const thread of spread.threads) {
    // Older features can establish local frame membership only for single-spread stories.
    const frames = thread.spreadFrames ?? (thread.continuationType === 'cross-spread'
      ? []
      : thread.frameIdsOrdered.map((frameId) => ({ frameId, pageId: spread.pages[0]?.pageId })));
    for (const frame of frames) {
      ids.add(frame.frameId);
      primaryFrame ??= { ...frame, storyId: thread.storyId };
    }
  }
  const pageId = spread.titleZone.pageId ?? (primaryFrame ? primaryFrame.pageId : spread.pages[0]?.pageId);
  return { frameIds: [...ids].sort(), primaryFrame, pageId };
}

function toNormalizedImageSlot(
  image: ExtractedSpreadFeatures['occupancy']['frames'][number],
  page: ExtractedPageGeometry,
): ArchetypeSlot | null {
  if (!page.pageBounds) return null;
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

function buildImageSlots(
  spread: ExtractedSpreadFeatures,
  boundedPages: readonly ExtractedPageGeometry[],
): ArchetypeSlot[] {
  if (boundedPages.length !== spread.pages.length) return [];
  const pageById = new Map(boundedPages.map((page) => [page.pageId, page]));
  const slots: ArchetypeSlot[] = [];
  for (const image of spread.occupancy.frames) {
    const page = pageById.get(image.pageId);
    if (!page) continue;
    const slot = toNormalizedImageSlot(image, page);
    if (slot) slots.push(slot);
  }
  return slots;
}

interface SpreadSlotContext {
  observedRoles: ReadonlySet<string>;
  hasFootnoteEvidence: boolean;
  hasTableEvidence: boolean;
  primaryFrame?: PrimaryTextFrame;
  pageId?: string;
}

function buildHeadlineSlot(
  spread: ExtractedSpreadFeatures,
  context: SpreadSlotContext,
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
  if (!context.observedRoles.has('headline')) return null;
  return {
    slotId: `slot-headline-${spread.spreadId}`,
    role: 'headline',
    isRequired: true,
    relativeBounds: null,
    ...(context.pageId ? { pageId: context.pageId } : {}),
  };
}

function resolveDetectedTextSlotRole(role: string, styleName: string): ArchetypeSlot['role'] | undefined {
  const normStyle = collapseStyleName(styleName);
  if (/ustimza|marjimza|marginbyline|kenarimza/.test(normStyle)) return 'byline';
  if (/sonimza|endsignature|authorbio|yazarnotu|imza|signature/.test(normStyle)) return 'author-bio';
  if (/kicker|ustbaslik/.test(normStyle)) return 'lead-paragraph';
  return DETECTED_ROLE_TO_SLOT_ROLE[role];
}

function buildObservedTextRoleSlots(
  spread: ExtractedSpreadFeatures,
  emittedRoles: Set<ArchetypeSlot['role']>,
  primaryFrame?: PrimaryTextFrame,
): ArchetypeSlot[] {
  const slots: ArchetypeSlot[] = [];

  for (const detected of spread.typography.detectedRoles) {
    const slotRole = resolveDetectedTextSlotRole(detected.role, detected.styleName);
    if (!slotRole || emittedRoles.has(slotRole)) continue;
    emittedRoles.add(slotRole);
    slots.push({
      slotId: `slot-${slotRole}-${spread.spreadId}`,
      role: slotRole,
      isRequired: slotRole === 'body-flow',
      relativeBounds: null,
      ...(slotRole === 'body-flow' && spread.grid.columnCount !== null
        ? { columnSpan: spread.grid.columnCount }
        : {}),
      ...(primaryFrame ? { targetFrameId: primaryFrame.frameId } : {}),
      ...(primaryFrame?.pageId ? { pageId: primaryFrame.pageId } : {}),
    });
  }
  return slots;
}

function buildSupplementarySlots(
  spread: ExtractedSpreadFeatures,
  context: SpreadSlotContext,
  emittedRoles: Set<ArchetypeSlot['role']>,
): ArchetypeSlot[] {
  const slots: ArchetypeSlot[] = [];
  const { primaryFrame, hasFootnoteEvidence, hasTableEvidence, pageId } = context;

  if (spread.threads.length > 0 && !emittedRoles.has('body-flow')) {
    emittedRoles.add('body-flow');
    slots.push({
      slotId: `slot-body-flow-${spread.spreadId}`,
      role: 'body-flow',
      isRequired: true,
      relativeBounds: null,
      columnSpan: spread.grid.columnCount ?? undefined,
      ...(primaryFrame ? { targetFrameId: primaryFrame.frameId } : {}),
      ...(primaryFrame?.pageId ? { pageId: primaryFrame.pageId } : {}),
    });
  }

  const extraZones: Array<{ observed: boolean; role: ArchetypeSlot['role'] }> = [
    { observed: hasFootnoteEvidence, role: 'footnote-zone' },
    { observed: hasTableEvidence, role: 'table-zone' },
  ];
  for (const zone of extraZones) {
    if (!zone.observed || emittedRoles.has(zone.role)) continue;
    emittedRoles.add(zone.role);
    slots.push({
      slotId: `slot-${zone.role}-${spread.spreadId}`,
      role: zone.role,
      isRequired: false,
      relativeBounds: null,
      ...(pageId ? { pageId } : {}),
    });
  }
  return slots;
}

function buildSpreadSlots(
  spread: ExtractedSpreadFeatures,
  context: SpreadSlotContext,
): ArchetypeSlot[] {
  const slots: ArchetypeSlot[] = [];
  const emittedRoles = new Set<ArchetypeSlot['role']>();

  const headlineSlot = buildHeadlineSlot(spread, context);
  if (headlineSlot) {
    slots.push(headlineSlot);
    emittedRoles.add(headlineSlot.role);
  }

  const boundedPages = spread.pages.filter((page) => page.pageBounds !== null);
  slots.push(...buildImageSlots(spread, boundedPages));
  slots.push(...buildObservedTextRoleSlots(spread, emittedRoles, context.primaryFrame));
  slots.push(...buildSupplementarySlots(spread, context, emittedRoles));
  return slots;
}

function buildTypographyProfile(
  spread: ExtractedSpreadFeatures,
): {
  typography: ProvenanceRichLayoutArchetype['typography'];
  availability: NonNullable<ProvenanceRichLayoutArchetype['measurementAvailability']>['typography'];
} {
  const {
    primaryBodyFontFamily,
    primaryBodyPointSizePt,
    primaryBodyLeadingPt,
    primaryHeadingFontFamily,
    primaryHeadingPointSizePt,
  } = spread.typography;
  const fieldsPresent = [
    primaryBodyFontFamily !== null,
    primaryBodyPointSizePt !== null,
    primaryBodyLeadingPt !== null,
  ].filter(Boolean).length;
  return {
    typography: {
      bodyFontFamily: primaryBodyFontFamily ?? undefined,
      bodyPointSizePt: positiveOrUndefined(primaryBodyPointSizePt),
      bodyLeadingPt: positiveOrUndefined(primaryBodyLeadingPt),
      headingFontFamily: primaryHeadingFontFamily ?? undefined,
      headingPointSizePt: positiveOrUndefined(primaryHeadingPointSizePt),
      appliedParagraphStyles: spread.typography.appliedParagraphStyles,
      appliedCharacterStyles: spread.typography.appliedCharacterStyles,
    },
    availability: fieldsPresent === 3 ? 'measured' : fieldsPresent > 0 ? 'partial' : 'unknown',
  };
}

function buildArchetypeProperties(
  spread: ExtractedSpreadFeatures,
  primary: ExtractedPageGeometry,
  wordCapacityEstimate: number | null,
  supportsTables: boolean | undefined,
  supportsFootnotes: boolean | undefined,
) {
  const typo = buildTypographyProfile(spread);
  const whitespaceRatio = clampedRatioOrUndefined(spread.whitespace.totalWhitespaceRatio);
  const imageOccupancyRatio = clampedRatioOrUndefined(spread.occupancy.imageOccupancyRatio);
  const columnCount = spread.grid.columnCount;

  return {
    grid: {
      columnCount: columnCount !== null ? Math.max(1, Math.min(6, columnCount)) : undefined,
      columnWidthPt: positiveOrUndefined(spread.grid.columnWidthPt),
      gutterWidthPt: spread.grid.gutterWidthPt ?? undefined,
      baselineGridPt: spread.grid.baselineGridPt,
      marginsPt: primary.marginsPt ?? undefined,
    },
    metrics: {
      whitespaceRatio,
      imageOccupancyRatio,
      characterCapacityEstimate:
        wordCapacityEstimate === null ? undefined : Math.round(wordCapacityEstimate * 6),
      wordCapacityEstimate: wordCapacityEstimate ?? undefined,
    },
    typography: typo.typography,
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
      targetWhitespaceRatio: whitespaceRatio,
      preferredImageOrientation: 'any' as const,
    },
    measurementAvailability: {
      pageDimensions: primary.widthPt !== null && primary.heightPt !== null ? 'measured' : 'unknown',
      margins: primary.marginsPt === null ? 'unknown' : 'measured',
      grid: columnCount === null ? 'unknown' : 'measured',
      imageOccupancy: spread.occupancy.imageOccupancyRatio === null ? 'unknown' : 'measured',
      whitespace: spread.whitespace.totalWhitespaceRatio === null ? 'unknown' : 'measured',
      typography: typo.availability,
      wordCapacity: wordCapacityEstimate === null ? 'unknown' : 'estimated',
    } as const,
  };
}

export function deriveLayoutArchetypes(
  features: ExtractedPublicationFeatures,
  eraId = 'era-default',
  options: { extractedAt?: string } = {},
): ProvenanceRichLayoutArchetype[] {
  return features.spreads
    .map((spread, index) =>
      deriveArchetypeFromSpread(
        spread,
        features.issueId,
        features.fileName,
        features.sha256,
        eraId,
        index,
        options,
      ),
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
  options: { extractedAt?: string } = {},
): ProvenanceRichLayoutArchetype | null {
  if (spread.pages.length === 0 || spread.pages.length > 2) return null;
  const primary = spread.pages[0]!;
  const isSpread = spread.pages.length >= 2;
  const { frameIds, primaryFrame, pageId } = collectSpreadFrames(spread);
  if (!primary.pageBounds || frameIds.length === 0) return null;

  const observedRoles = new Set(spread.typography.detectedRoles.map((r) => r.role));
  const hasTableEvidence =
    observedRoles.has('table') || spread.threads.some((t) => t.hasTables === true);
  const hasFootnoteEvidence =
    observedRoles.has('footnote') || spread.threads.some((t) => t.hasFootnotes === true);
  const hasStoryEvidence =
    spread.threads.length > 0 || spread.typography.detectedRoles.length > 0;

  const measuredCapacities = spread.threads
    .map(resolveThreadWordCapacity)
    .filter((value): value is number => value !== null && value > 0);
  const capacity = measuredCapacities.reduce((sum, value) => sum + value, 0);
  const wordCapacityEstimate = measuredCapacities.length > 0 && capacity > 0 ? capacity : null;
  const contentRole = classifySpreadContentRole(
    spread,
    isSpread,
    observedRoles,
    hasTableEvidence,
    capacity,
  );
  const slots = buildSpreadSlots(spread, {
    observedRoles,
    hasFootnoteEvidence,
    hasTableEvidence,
    primaryFrame,
    pageId,
  });
  const provenance: LayoutProvenance = {
    issueId,
    issueFileName: fileName,
    sourceSha256: sha256,
    spreadId: spread.spreadId,
    pageId,
    storyId: primaryFrame?.storyId,
    frameIds,
    extractedAt: options.extractedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP,
    reviewLifecycleStatus: 'inferred',
  };

  const supportsTables = hasTableEvidence ? true : hasStoryEvidence ? false : undefined;
  const supportsFootnotes = hasFootnoteEvidence ? true : hasStoryEvidence ? false : undefined;
  const properties = buildArchetypeProperties(
    spread,
    primary,
    wordCapacityEstimate,
    supportsTables,
    supportsFootnotes,
  );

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
    slots,
    adjustableGeometry: true,
    supportCount: 1,
    status: 'inferred-candidate',
    ...properties,
  };
  return ProvenanceRichLayoutArchetypeSchema.parse(archetype);
}

export function summarizeArchetypeRoleSlots(
  archetypes: readonly ProvenanceRichLayoutArchetype[],
): RoleSlotObservationSummary[] {
  const grouped = new Map<ArchetypeEditorialSlotKey, { count: number; slotIds: Set<string> }>();
  for (const archetype of archetypes) {
    const multiplier = Math.max(1, archetype.supportCount ?? 1);
    for (const slot of archetype.slots) {
      const key = ARCHETYPE_SLOT_TO_EDITORIAL_KEY[slot.role] ?? 'body';
      const current = grouped.get(key) ?? { count: 0, slotIds: new Set<string>() };
      current.count += multiplier;
      current.slotIds.add(slot.slotId);
      grouped.set(key, current);
    }
  }
  return [...grouped.entries()]
    .map(([role, entry]) => ({
      role,
      observationCount: entry.count,
      slotIds: [...entry.slotIds].sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => b.observationCount - a.observationCount || a.role.localeCompare(b.role));
}

export function detectSignatureVsMarginBylineDuplication(
  archetype: ProvenanceRichLayoutArchetype,
): SignatureBylineDuplicationReport {
  const bylineSlotIds = archetype.slots
    .filter((slot) => slot.role === 'byline')
    .map((slot) => slot.slotId);
  const signatureSlotIds = archetype.slots
    .filter((slot) => slot.role === 'author-bio')
    .map((slot) => slot.slotId);
  const detected = bylineSlotIds.length > 0 && signatureSlotIds.length > 0;
  return {
    detected,
    bylineSlotIds,
    signatureSlotIds,
    requiresEditorDecision: detected,
    rationale: detected
      ? 'Arketipte hem üst/kenar yazar künyesi (byline) hem de yazı sonu imza (author-bio) yuvası bulundu; hiçbiri sessizce silinmeden editör onayına sunulmalıdır.'
      : 'Çift yazar künyesi/imza yuvası saptanmadı.',
  };
}
