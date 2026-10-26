import {
  SCHEMA_VERSION,
  EditorialContentRole,
  ProvenanceRichLayoutArchetype,
  ProvenanceRichLayoutArchetypeSchema,
  ArchetypeSlot,
  LayoutProvenance,
} from '../../../contracts/src/index.ts';
import { ExtractedPublicationFeatures, ExtractedSpreadFeatures } from '../extractor/types.ts';

export function deriveLayoutArchetypes(
  publicationFeatures: ExtractedPublicationFeatures,
  designEraId = 'era-default'
): ProvenanceRichLayoutArchetype[] {
  const archetypes: ProvenanceRichLayoutArchetype[] = [];

  for (let sIdx = 0; sIdx < publicationFeatures.spreads.length; sIdx++) {
    const spread = publicationFeatures.spreads[sIdx];
    const derived = deriveArchetypeFromSpread(
      spread,
      publicationFeatures.issueId,
      publicationFeatures.fileName,
      publicationFeatures.sha256,
      designEraId,
      sIdx
    );
    if (derived) {
      archetypes.push(derived);
    }
  }

  return archetypes;
}

export function deriveArchetypeFromSpread(
  spread: ExtractedSpreadFeatures,
  issueId: string,
  issueFileName: string,
  sourceSha256: string,
  designEraId: string,
  spreadIndex: number
): ProvenanceRichLayoutArchetype | null {
  if (spread.pages.length === 0) return null;

  const isSpread = spread.pageCount >= 2;
  const primaryPage = spread.pages[0];
  const pageNumber = parseInt(primaryPage.pageName, 10) || (spreadIndex * 2 + 1);

  // Collect frame IDs involved
  const frameIds: string[] = [];
  if (spread.titleZone.titleFrameId) {
    frameIds.push(spread.titleZone.titleFrameId);
  }
  for (const t of spread.threads) {
    frameIds.push(...t.frameIdsOrdered);
  }
  for (const img of spread.occupancy.frames) {
    frameIds.push(img.frameId);
  }
  const uniqueFrameIds = Array.from(new Set(frameIds));
  if (uniqueFrameIds.length === 0) {
    uniqueFrameIds.push(`virtual-frame-${spread.spreadId}`);
  }

  // 1. Editorial role classification
  let contentRole: EditorialContentRole = 'essay';
  const whitespace = spread.whitespace.totalWhitespaceRatio;
  const imgRatio = spread.occupancy.imageOccupancyRatio;

  if (imgRatio >= 0.45) {
    contentRole = 'photo-essay';
  } else if (whitespace >= 0.50 && spread.occupancy.imageCount <= 1) {
    contentRole = 'poetry';
  } else if (spread.occupancy.hasHeroImage && spread.threads.length >= 2) {
    contentRole = 'interview';
  } else if (!isSpread) {
    contentRole = 'column';
  } else if (spread.threads.some((t) => t.estimatedWordCapacity > 1500)) {
    contentRole = 'dossier';
  }

  // 2. Slots construction
  const slots: ArchetypeSlot[] = [];

  // Title slot if present
  if (spread.titleZone.hasTitle) {
    slots.push({
      slotId: `slot-title-${spread.spreadId}`,
      role: 'headline',
      isRequired: true,
      relativeBounds: {
        top: 0.05,
        left: 0.08,
        bottom: 0.22,
        right: 0.92,
      },
      columnSpan: spread.grid.columnCount,
      targetFrameId: spread.titleZone.titleFrameId ?? undefined,
    });
    slots.push({
      slotId: `slot-byline-${spread.spreadId}`,
      role: 'byline',
      isRequired: false,
      relativeBounds: {
        top: 0.23,
        left: 0.08,
        bottom: 0.27,
        right: 0.50,
      },
    });
  }

  // Body flow slots
  const threadCapacity = spread.threads.reduce(
    (acc, t) => acc + t.estimatedWordCapacity,
    0
  );
  const wordCapacityEstimate = Math.max(200, threadCapacity || (isSpread ? 1200 : 600));

  slots.push({
    slotId: `slot-body-${spread.spreadId}`,
    role: 'body-flow',
    isRequired: true,
    relativeBounds: {
      top: spread.titleZone.hasTitle ? 0.28 : 0.08,
      left: 0.08,
      bottom: 0.92,
      right: 0.92,
    },
    columnSpan: spread.grid.columnCount,
  });

  // Image slots
  if (spread.occupancy.imageCount > 0) {
    for (let i = 0; i < spread.occupancy.frames.length; i++) {
      const f = spread.occupancy.frames[i];
      slots.push({
        slotId: `slot-img-${i + 1}-${spread.spreadId}`,
        role: f.isHero ? 'hero-image' : 'secondary-image',
        isRequired: f.isHero,
        relativeBounds: {
          top: 0.30,
          left: 0.55,
          bottom: 0.85,
          right: 0.92,
        },
        targetFrameId: f.frameId,
      });
    }
  }

  // 3. Provenance construction (9 key fields)
  const provenance: LayoutProvenance = {
    issueId,
    issueFileName,
    sourceSha256,
    spreadId: spread.spreadId,
    pageId: primaryPage.pageId,
    pageNumber,
    storyId: spread.threads[0]?.storyId,
    frameIds: uniqueFrameIds,
    measurementConfidence: 0.95,
    extractedAt: new Date().toISOString(),
    reviewLifecycleStatus: 'inferred',
  };

  // 4. Hard and soft constraints
  const minWords = Math.max(50, Math.round(wordCapacityEstimate * 0.5));
  const maxWords = Math.round(wordCapacityEstimate * 1.5);
  const optimalWords = wordCapacityEstimate;

  const minImages = spread.occupancy.hasHeroImage ? 1 : 0;
  const maxImages = Math.max(minImages, spread.occupancy.imageCount + 1);

  const archetype: ProvenanceRichLayoutArchetype = {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: `arch-${issueId}-${spread.spreadId}`.toLowerCase().replace(/[^a-z0-9_-]/g, '_'),
    designEraId,
    label: `${contentRole.toUpperCase()} — ${isSpread ? '2-Sayfa Açılım' : '1-Sayfa'} (${spread.grid.columnCount} Kolon)`,
    description: `IDML ${spread.spreadId} yayılımından çıkarılan ${spread.grid.columnCount}-kolonlu ${contentRole} mizanpaj arketipleri.`,
    granularity: isSpread ? 'spread' : 'single-page',
    pageCount: isSpread ? 2 : 1,
    contentRole,
    provenance,
    secondaryEvidence: [],
    grid: {
      columnCount: spread.grid.columnCount,
      columnWidthPt: spread.grid.columnWidthPt,
      gutterWidthPt: spread.grid.gutterWidthPt,
      baselineGridPt: spread.grid.baselineGridPt,
      marginsPt: {
        top: primaryPage.marginsPt.top,
        bottom: primaryPage.marginsPt.bottom,
        inside: primaryPage.marginsPt.inside,
        outside: primaryPage.marginsPt.outside,
      },
    },
    metrics: {
      whitespaceRatio: spread.whitespace.totalWhitespaceRatio,
      imageOccupancyRatio: spread.occupancy.imageOccupancyRatio,
      liveAreaRatio: Number(
        (
          spread.pages.reduce((a, p) => a + p.liveAreaPt2, 0) /
          Math.max(1, spread.pages.reduce((a, p) => a + p.totalAreaPt2, 0))
        ).toFixed(3)
      ),
      characterCapacityEstimate: wordCapacityEstimate * 6,
      wordCapacityEstimate,
    },
    typography: {
      bodyFontFamily: spread.typography.primaryBodyFontFamily,
      bodyPointSizePt: spread.typography.primaryBodyPointSizePt,
      bodyLeadingPt: spread.typography.primaryBodyLeadingPt,
      headingFontFamily: spread.typography.primaryHeadingFontFamily || undefined,
      headingPointSizePt: spread.typography.primaryHeadingPointSizePt || undefined,
      appliedParagraphStyles: spread.typography.appliedParagraphStyles,
      appliedCharacterStyles: spread.typography.appliedCharacterStyles,
    },
    slots,
    hardConstraints: {
      minWords,
      maxWords,
      minImages,
      maxImages,
      requiresOpener: spread.titleZone.hasTitle,
      supportsTables: spread.grid.columnCount >= 2,
      supportsFootnotes: spread.pages.some((p) => p.marginsPt.bottom >= 35),
    },
    softConstraints: {
      optimalWords,
      targetWhitespaceRatio: spread.whitespace.totalWhitespaceRatio,
      preferredImageOrientation: spread.occupancy.frames[0]?.orientation ?? 'landscape',
    },
    adjustableGeometry: true,
    supportCount: 1,
    status: 'inferred-candidate',
  };

  return ProvenanceRichLayoutArchetypeSchema.parse(archetype);
}
