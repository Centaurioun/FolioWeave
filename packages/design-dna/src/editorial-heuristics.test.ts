import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyEditorialStyleRole,
  normalizeEditorialStyleName,
  DesignEraSchema,
  type ArchetypeRetrievalRequest,
  type IdmlInspectionReport,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type IdmlTextFrameRecord,
} from '../../contracts/src/index.ts';
import { extractTypographyHierarchy } from './extractor/typography.ts';
import { extractGridStructure } from './extractor/grids.ts';
import { extractStoryThreading } from './extractor/threading.ts';
import { extractPublicationLayoutFeatures } from './extractor/index.ts';
import { extractPageGeometries } from './extractor/geometry.ts';
import { deriveArchetypeFromSpread, deriveLayoutArchetypes } from './archetypes/derivation.ts';
import { synthesizeDesignRules } from './archetypes/rules.ts';
import { partitionDesignEras } from './eras/change-point.ts';
import { calculateStyleDrift } from './eras/drift.ts';
import { evaluateHardConstraints } from './retrieval/filters.ts';
import { scoreCandidateArchetype } from './retrieval/scoring.ts';
import type { ExtractedPublicationFeatures } from './extractor/types.ts';

function makeStory(overrides: Partial<IdmlStoryRecord> & { storyId: string }): IdmlStoryRecord {
  return {
    filePath: `Stories/Story_${overrides.storyId}.xml`,
    characterCount: 600,
    wordCount: 100,
    paragraphCount: 4,
    sampleExcerpt: 'Örnek metin',
    appliedParagraphStyles: [],
    appliedCharacterStyles: [],
    referencedByFrameIds: [],
    referencedOnSpreadIds: ['sp-1'],
    referencedByMasterFrameIds: [],
    referencedOnMasterSpreadIds: [],
    isActive: true,
    storyContext: 'document-active',
    editSafety: 'safe-editable',
    unsupportedConstructs: [],
    ...overrides,
  };
}

function makeFrame(overrides: Partial<IdmlTextFrameRecord> & { frameId: string }): IdmlTextFrameRecord {
  return {
    spreadId: 'sp-1',
    spreadType: 'document-spread',
    isVisible: true,
    pageId: 'p-1',
    pageName: '1',
    parentStoryId: null,
    parentStoryResolved: true,
    previousFrameId: null,
    nextFrameId: null,
    nestingDepth: 0,
    resolutionConfidence: 'exact',
    bounds: { top: 40, left: 40, bottom: 700, right: 520 },
    columnCount: 2,
    ...overrides,
  };
}

function makeStyle(overrides: Partial<IdmlStyleRecord> & { styleId: string; name: string }): IdmlStyleRecord {
  return {
    kind: 'paragraph',
    basedOn: null,
    fontFamily: 'Minion Pro',
    pointSize: 10,
    leading: '14pt',
    ...overrides,
  };
}

test('shared editorial role classifier distinguishes compound Turkish and English roles without shadowing', () => {
  const cases: Array<[string, string]> = [
    ['Title', 'headline'],
    ['TITLE', 'headline'],
    ['Ana Başlık', 'headline'],
    ['BAŞLIK_ANA', 'headline'],
    ['Subhead', 'subtitle'],
    ['Subtitle', 'subtitle'],
    ['Altbaşlık', 'subtitle'],
    ['Alt Başlık', 'subtitle'],
    ['ALTBAŞLIK', 'subtitle'],
    ['Spot_Metin', 'subtitle'],
    ['Section Heading', 'heading'],
    ['Ara Baslik', 'heading'],
    ['Ara Başlık', 'heading'],
    ['ARA BAŞLIK', 'heading'],
    ['Heading_Bolum', 'heading'],
    ['Resim Alti', 'caption'],
    ['Resim Altı', 'caption'],
    ['RESİM ALTI', 'caption'],
    ['ALTYAZI_GORSEL', 'caption'],
    ['Caption', 'caption'],
    ['Pullquote', 'pullquote'],
    ['Alıntı', 'pullquote'],
    ['ALINTI_KUTUSU', 'pullquote'],
    ['Byline', 'byline'],
    ['YAZAR_IMZA', 'byline'],
    ['Yazar İmza', 'byline'],
    ['Dipnot', 'footnote'],
    ['DİPNOT', 'footnote'],
    ['Footnote', 'footnote'],
    ['Tablo', 'table'],
    ['Table_Header', 'table'],
    ['Body', 'body'],
    ['Body First', 'body'],
    ['Gövde_Metin', 'body'],
  ];

  for (const [styleName, expected] of cases) {
    assert.equal(
      classifyEditorialStyleRole(styleName),
      expected,
      `Expected "${styleName}" to classify as "${expected}"`
    );
  }

  // NFD vs NFC equivalence with Turkish diacritics (İ, ı, ş, ğ, ü, ö, ç)
  const nfc = 'İçerik Altbaşlık Şiir Ğüöç';
  const nfd = nfc.normalize('NFD');
  assert.equal(normalizeEditorialStyleName(nfd), normalizeEditorialStyleName(nfc));
  assert.equal(classifyEditorialStyleRole('Ara Bas\u0327l\u0131k'), 'heading');
});

test('multi-style probe spread produces non-null typography, 2-column body grid, and accurate per-column width', () => {
  const styles: IdmlStyleRecord[] = [
    makeStyle({ styleId: 's-title', name: 'Title', fontFamily: 'Playfair Display', pointSize: 28, leading: '32pt' }),
    makeStyle({ styleId: 's-subhead', name: 'Subhead', fontFamily: 'Playfair Display', pointSize: 15, leading: '19pt' }),
    makeStyle({ styleId: 's-heading', name: 'Section Heading', fontFamily: 'Source Sans 3', pointSize: 13, leading: '16pt' }),
    makeStyle({ styleId: 's-ara', name: 'Ara Baslik', fontFamily: 'Source Sans 3', pointSize: 13, leading: '16pt' }),
    makeStyle({ styleId: 's-caption', name: 'Resim Alti', fontFamily: 'Source Sans 3', pointSize: 8, leading: '10pt' }),
    makeStyle({ styleId: 's-quote', name: 'Pullquote', fontFamily: 'Playfair Display', pointSize: 14, leading: '18pt' }),
    makeStyle({ styleId: 's-body', name: 'Body', fontFamily: 'Source Serif 4', pointSize: 10, leading: '14pt' }),
    makeStyle({ styleId: 's-body-first', name: 'Body First', fontFamily: 'Source Serif 4', pointSize: 10, leading: '14pt' }),
  ];

  const stories: IdmlStoryRecord[] = [
    makeStory({ storyId: 'st-head', wordCount: 12, appliedParagraphStyles: ['s-title', 's-subhead'], referencedByFrameIds: ['tf-head'] }),
    makeStory({
      storyId: 'st-body',
      wordCount: 850,
      appliedParagraphStyles: ['s-body', 's-body-first', 's-heading', 's-ara', 's-quote'],
      referencedByFrameIds: ['tf-body-1', 'tf-body-2'],
    }),
    makeStory({ storyId: 'st-cap', wordCount: 18, appliedParagraphStyles: ['s-caption'], referencedByFrameIds: ['tf-cap'] }),
  ];

  const frames: IdmlTextFrameRecord[] = [
    makeFrame({ frameId: 'tf-head', parentStoryId: 'st-head', columnCount: 1, bounds: { top: 40, left: 40, bottom: 110, right: 520 }, objectStyle: 'Headline' }),
    makeFrame({ frameId: 'tf-body-1', parentStoryId: 'st-body', columnCount: 2, bounds: { top: 130, left: 40, bottom: 720, right: 520 }, nextFrameId: 'tf-body-2' }),
    makeFrame({ frameId: 'tf-body-2', parentStoryId: 'st-body', pageId: 'p-2', pageName: '2', columnCount: 2, bounds: { top: 40, left: 640, bottom: 720, right: 1120 }, previousFrameId: 'tf-body-1' }),
    makeFrame({ frameId: 'tf-cap', parentStoryId: 'st-cap', pageId: 'p-2', pageName: '2', columnCount: 1, bounds: { top: 730, left: 640, bottom: 760, right: 840 } }),
  ];

  const typography = extractTypographyHierarchy(stories, styles, frames);
  const roleByStyle = Object.fromEntries(typography.detectedRoles.map((r) => [r.styleName, r.role]));
  assert.equal(roleByStyle['Title'], 'headline');
  assert.equal(roleByStyle['Subhead'], 'subtitle');
  assert.equal(roleByStyle['Section Heading'], 'heading');
  assert.equal(roleByStyle['Ara Baslik'], 'heading');
  assert.equal(roleByStyle['Resim Alti'], 'caption');
  assert.equal(roleByStyle['Pullquote'], 'pullquote');
  assert.equal(roleByStyle['Body'], 'body');
  assert.equal(roleByStyle['Body First'], 'body');

  assert.equal(typography.primaryBodyFontFamily, 'Source Serif 4');
  assert.equal(typography.primaryBodyPointSizePt, 10);
  assert.equal(typography.primaryBodyLeadingPt, 14);
  assert.equal(typography.primaryHeadingFontFamily, 'Playfair Display');
  assert.equal(typography.primaryHeadingPointSizePt, 28);
  assert.equal(typography.headlineToBodyRatio, 2.8);

  const pages = extractPageGeometries(
    {
      spreadId: 'sp-1',
      filePath: 'Spreads/Spread_1.xml',
      spreadType: 'document-spread',
      pageCount: 2,
      pages: [
        { pageId: 'p-1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } },
        { pageId: 'p-2', name: '2', appliedMaster: null, geometricBounds: { top: 0, left: 600, bottom: 842, right: 1195 } },
      ],
      textFrameIds: frames.map((f) => f.frameId),
      imageFrameIds: [],
    },
    frames,
    []
  );

  const grid = extractGridStructure(frames, styles, pages, stories);
  assert.equal(grid.columnCount, 2, 'Dominant body-frame column count must be 2');
  assert.equal(grid.columnWidthPt, 240, 'Per-column width must be body frame width (480) / 2 = 240pt');

  // Unmeasured frames must still return null grid metrics
  const nullBoundsFrames = frames.map((f) => ({ ...f, bounds: null }));
  const emptyGrid = extractGridStructure(nullBoundsFrames, styles, pages, stories);
  assert.equal(emptyGrid.columnCount, null);
  assert.equal(emptyGrid.columnWidthPt, null);
});

test('threading uses usableFrameBounds, scales density by typography, and reports null capacity on null bounds', () => {
  const story = makeStory({ storyId: 'st-1', wordCount: 300, appliedParagraphStyles: ['Body'] });
  const nullFrame = makeFrame({ frameId: 'tf-null', parentStoryId: 'st-1', bounds: null });
  const [nullThread] = extractStoryThreading([story], [nullFrame]);
  assert.equal(nullThread.estimatedWordCapacity, null);
  assert.equal(nullThread.estimatedCharacterCapacity, null);

  // Rotated raw-object polygon must be rejected by usableFrameBounds -> null capacity
  const rotatedFrame = makeFrame({
    frameId: 'tf-rot',
    parentStoryId: 'st-1',
    bounds: { top: 0, left: 0, bottom: 200, right: 200 },
    worldBounds: { top: 0, left: 0, bottom: 200, right: 200 },
    geometry: {
      version: '1.0.0',
      coordinateFrame: 'raw-object',
      geometryResolution: 'resolved',
      polygon: [
        { x: 100, y: 0 },
        { x: 200, y: 100 },
        { x: 100, y: 200 },
        { x: 0, y: 100 },
      ],
    },
  });
  const [rotatedThread] = extractStoryThreading([story], [rotatedFrame]);
  assert.equal(rotatedThread.estimatedWordCapacity, null);

  // Density scales inversely with point size and leading
  const measuredFrame = makeFrame({ frameId: 'tf-ok', parentStoryId: 'st-1', bounds: { top: 0, left: 0, bottom: 500, right: 400 } });
  const [smallType] = extractStoryThreading([story], [measuredFrame], {
    primaryBodyPointSizePt: 9,
    primaryBodyLeadingPt: 12,
  });
  const [largeType] = extractStoryThreading([story], [measuredFrame], {
    primaryBodyPointSizePt: 12,
    primaryBodyLeadingPt: 18,
  });
  assert.ok(
    smallType.estimatedWordCapacity !== null &&
      largeType.estimatedWordCapacity !== null &&
      smallType.estimatedWordCapacity > largeType.estimatedWordCapacity,
  );
});

test('deriveArchetypeFromSpread emits structural slots, truthful table/footnote flags, and passes retrieval scoring & filters', () => {
  const report: IdmlInspectionReport = {
    schemaVersion: '1.0.0',
    fileId: 'issue-multi-style',
    fileName: 'karabatak-multi.idml',
    sha256: 'a'.repeat(64),
    documentFingerprint: 'fp-multi',
    inspectedAt: '2026-01-01T00:00:00.000Z',
    idmlVersion: '19.0',
    status: 'parsed',
    isSampleData: false,
    previewMode: 'approximate-structural-idml',
    counts: {
      zipEntries: 10,
      totalUncompressedBytes: 4096,
      spreads: 2,
      masterSpreads: 0,
      pages: 4,
      storiesTotal: 2,
      storiesActive: 2,
      storiesOrphan: 0,
      storiesMasterOnly: 0,
      textFrames: 2,
      imageFrames: 2,
      nestedGroupFrames: 0,
      paragraphStyles: 8,
      characterStyles: 0,
      objectStyles: 1,
      swatches: 0,
    },
    zipManifest: [],
    spreads: [
      {
        spreadId: 'sp-editorial',
        filePath: 'Spreads/Spread_1.xml',
        spreadType: 'document-spread',
        pageCount: 2,
        pages: [
          { pageId: 'p-1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } },
          { pageId: 'p-2', name: '2', appliedMaster: null, geometricBounds: { top: 0, left: 600, bottom: 842, right: 1195 } },
        ],
        textFrameIds: ['tf-head', 'tf-body'],
        imageFrameIds: ['img-1'],
      },
      {
        // Photo-only spread with no text frames must not collapse publication baseline typography
        spreadId: 'sp-photo',
        filePath: 'Spreads/Spread_2.xml',
        spreadType: 'document-spread',
        pageCount: 2,
        pages: [
          { pageId: 'p-3', name: '3', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } },
          { pageId: 'p-4', name: '4', appliedMaster: null, geometricBounds: { top: 0, left: 600, bottom: 842, right: 1195 } },
        ],
        textFrameIds: [],
        imageFrameIds: ['img-2'],
      },
    ],
    stories: [
      makeStory({
        storyId: 'st-head',
        wordCount: 15,
        appliedParagraphStyles: ['Title', 'Subhead', 'Byline'],
        referencedByFrameIds: ['tf-head'],
        referencedOnSpreadIds: ['sp-editorial'],
      }),
      makeStory({
        storyId: 'st-body',
        wordCount: 900,
        appliedParagraphStyles: ['Body', 'Body First', 'Pullquote', 'Resim Altı', 'Dipnot'],
        referencedByFrameIds: ['tf-body'],
        referencedOnSpreadIds: ['sp-editorial'],
        unsupportedConstructs: ['Table', 'Footnote'],
      }),
    ],
    textFrames: [
      makeFrame({
        frameId: 'tf-head',
        spreadId: 'sp-editorial',
        pageId: 'p-1',
        parentStoryId: 'st-head',
        columnCount: 1,
        objectStyle: 'Headline',
        bounds: { top: 40, left: 40, bottom: 110, right: 520 },
      }),
      makeFrame({
        frameId: 'tf-body',
        spreadId: 'sp-editorial',
        pageId: 'p-2',
        parentStoryId: 'st-body',
        columnCount: 2,
        bounds: { top: 40, left: 640, bottom: 760, right: 1120 },
      }),
    ],
    imageFrames: [
      {
        frameId: 'img-1',
        spreadId: 'sp-editorial',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'p-1',
        pageName: '1',
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        linkedResourceUri: null,
        bounds: { top: 140, left: 40, bottom: 440, right: 440 },
      },
      {
        frameId: 'img-2',
        spreadId: 'sp-photo',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'p-3',
        pageName: '3',
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        linkedResourceUri: null,
        bounds: { top: 20, left: 20, bottom: 800, right: 575 },
      },
    ],
    styles: [
      makeStyle({ styleId: 'Title', name: 'Title', fontFamily: 'Playfair Display', pointSize: 28, leading: '32pt' }),
      makeStyle({ styleId: 'Subhead', name: 'Subhead', fontFamily: 'Playfair Display', pointSize: 15, leading: '19pt' }),
      makeStyle({ styleId: 'Byline', name: 'Byline', fontFamily: 'Source Sans 3', pointSize: 9, leading: '12pt' }),
      makeStyle({ styleId: 'Body', name: 'Body', fontFamily: 'Source Serif 4', pointSize: 10, leading: '14pt' }),
      makeStyle({ styleId: 'Body First', name: 'Body First', fontFamily: 'Source Serif 4', pointSize: 10, leading: '14pt' }),
      makeStyle({ styleId: 'Pullquote', name: 'Pullquote', fontFamily: 'Playfair Display', pointSize: 14, leading: '18pt' }),
      makeStyle({ styleId: 'Resim Altı', name: 'Resim Altı', fontFamily: 'Source Sans 3', pointSize: 8, leading: '10pt' }),
      makeStyle({ styleId: 'Dipnot', name: 'Dipnot', fontFamily: 'Source Serif 4', pointSize: 8, leading: '10pt' }),
    ],
    fonts: [],
    swatches: [],
    findings: [],
  };

  const features = extractPublicationLayoutFeatures(report);
  // Publication baseline typography survives photo-only spread
  assert.equal(features.aggregateBaselineTypography.primaryBodyFontFamily, 'Source Serif 4');
  assert.equal(features.aggregateBaselineTypography.primaryBodySizePt, 10);
  assert.equal(features.aggregateBaselineTypography.primaryLeadingPt, 14);
  assert.equal(features.aggregateBaselineTypography.primaryHeadlineFontFamily, 'Playfair Display');
  assert.equal(features.aggregateBaselineGeometry.defaultColumns, 2);
  assert.equal(features.aggregateBaselineGeometry.defaultMarginsMm, null);

  const [archetype] = deriveLayoutArchetypes(features, 'era-2026');
  const slotRoles = new Set(archetype.slots.map((s) => s.role));
  for (const requiredRole of [
    'headline',
    'body-flow',
    'subtitle',
    'byline',
    'pullquote',
    'caption',
    'footnote-zone',
    'table-zone',
  ] as const) {
    assert.ok(slotRoles.has(requiredRole), `Expected derived archetype to contain slot role "${requiredRole}"`);
  }
  assert.equal(archetype.hardConstraints.supportsTables, true);
  assert.equal(archetype.hardConstraints.supportsFootnotes, true);
  // Two threads (small headline + large body) with a hero image must NOT trigger naive interview shortcut
  assert.notEqual(archetype.contentRole, 'interview');

  // Verify retrieval hard constraints & structural fit scoring
  const approvedCandidate = {
    ...archetype,
    status: 'approved' as const,
    provenance: {
      ...archetype.provenance,
      measurementConfidence: 0.9,
      reviewLifecycleStatus: 'approved' as const,
    },
  };
  const request: ArchetypeRetrievalRequest = {
    schemaVersion: '1.0.0',
    requestId: 'req-tables-footnotes',
    targetDesignEraId: 'era-2026',
    editorialContentRole: approvedCandidate.contentRole,
    manuscriptMetrics: {
      wordCount: approvedCandidate.softConstraints.optimalWords!,
      characterCount: approvedCandidate.softConstraints.optimalWords! * 6,
      paragraphCount: 10,
      imageCount: 1,
      tableCount: 1,
      footnoteCount: 3,
      hasSubtitle: true,
      hasByline: true,
      pullquoteCount: 1,
    },
    editorialPreferences: {
      targetPageBudget: 2,
      allowPageBudgetFlexibility: false,
      minimumConfidenceThreshold: 0.5,
    },
  };

  const hardEval = evaluateHardConstraints(approvedCandidate, request);
  assert.equal(hardEval.passed, true, `Expected hard constraints to pass, got: ${hardEval.reason?.message}`);
  const scored = scoreCandidateArchetype(approvedCandidate, request);
  assert.equal(scored.factorBreakdown.structuralFit.score, 1.0);

  // Zero/null-capacity spread reports wordCapacity: 'unknown'
  const zeroSpread = {
    ...features.spreads[0],
    threads: features.spreads[0].threads.map((t) => ({
      ...t,
      estimatedWordCapacity: null,
      estimatedCharacterCapacity: null,
      spreadWordCapacity: null,
    })),
  };
  const zeroArch = deriveArchetypeFromSpread(zeroSpread, 'issue-0', 'zero.idml', 'b'.repeat(64), 'era-2026', 0)!;
  assert.equal(zeroArch.measurementAvailability?.wordCapacity, 'unknown');
  assert.equal(zeroArch.metrics.wordCapacityEstimate, undefined);
});

test('synthesizeDesignRules aggregates headline point size across all spreads when spreads[0] has no headline', () => {
  const pub: ExtractedPublicationFeatures = {
    issueId: 'issue-1',
    fileName: 'issue-1.idml',
    sha256: 'c'.repeat(64),
    documentFingerprint: 'fp-1',
    spreads: [
      {
        spreadId: 'sp-cover',
        spreadIndex: 0,
        spreadType: 'document-spread',
        pageCount: 1,
        pages: [{ pageId: 'p-1', pageName: '1', pageIndex: 0, widthPt: 595, heightPt: 842, widthMm: 210, heightMm: 297, aspectRatio: 0.7, parity: 'single', pageBounds: { top: 0, left: 0, bottom: 842, right: 595 }, marginsPt: null, marginsMm: null, liveAreaBounds: null, liveAreaPt2: null, totalAreaPt2: 500990 }],
        grid: { columnCount: null, columnWidthPt: null, gutterWidthPt: null, baselineGridPt: null, baselineGridConformance: null, isAsymmetric: null },
        whitespace: { totalWhitespaceRatio: null, internalLiveAreaWhitespaceRatio: null, marginWhitespaceRatio: null, contentAreaPt2: null },
        typography: { primaryBodyFontFamily: null, primaryBodyPointSizePt: null, primaryBodyLeadingPt: null, primaryHeadingFontFamily: null, primaryHeadingPointSizePt: null, headlineToBodyRatio: null, bodyLeadingRatio: null, detectedRoles: [], appliedParagraphStyles: [], appliedCharacterStyles: [] },
        occupancy: { imageCount: 1, totalImageAreaPt2: 400000, imageOccupancyRatio: 0.8, hasHeroImage: true, frames: [] },
        titleZone: { hasTitle: false, availability: 'no-candidate', titleFrameId: null, pageId: null, verticalZone: null, horizontalZone: null, normalizedCentroid: null, normalizedBounds: null },
        threads: [],
      },
      {
        spreadId: 'sp-article',
        spreadIndex: 1,
        spreadType: 'document-spread',
        pageCount: 2,
        pages: [{ pageId: 'p-2', pageName: '2', pageIndex: 0, widthPt: 595, heightPt: 842, widthMm: 210, heightMm: 297, aspectRatio: 0.7, parity: 'unknown', pageBounds: { top: 0, left: 0, bottom: 842, right: 595 }, marginsPt: null, marginsMm: null, liveAreaBounds: null, liveAreaPt2: null, totalAreaPt2: 500990 }],
        grid: { columnCount: 2, columnWidthPt: 240, gutterWidthPt: null, baselineGridPt: null, baselineGridConformance: null, isAsymmetric: null },
        whitespace: { totalWhitespaceRatio: null, internalLiveAreaWhitespaceRatio: null, marginWhitespaceRatio: null, contentAreaPt2: null },
        typography: { primaryBodyFontFamily: 'Source Serif 4', primaryBodyPointSizePt: 10, primaryBodyLeadingPt: 14, primaryHeadingFontFamily: 'Playfair Display', primaryHeadingPointSizePt: 26, headlineToBodyRatio: 2.6, bodyLeadingRatio: 1.4, detectedRoles: [], appliedParagraphStyles: [], appliedCharacterStyles: [] },
        occupancy: { imageCount: 0, totalImageAreaPt2: 0, imageOccupancyRatio: 0, hasHeroImage: false, frames: [] },
        titleZone: { hasTitle: false, availability: 'no-candidate', titleFrameId: null, pageId: null, verticalZone: null, horizontalZone: null, normalizedCentroid: null, normalizedBounds: null },
        threads: [],
      },
    ],
    aggregateBaselineGeometry: { trimWidthMm: 210, trimHeightMm: 297, defaultColumns: 2, defaultMarginsMm: null },
    aggregateBaselineTypography: { primaryBodyFontFamily: 'Source Serif 4', primaryBodySizePt: 10, primaryLeadingPt: 14, primaryHeadlineFontFamily: 'Playfair Display' },
  };

  const rules = synthesizeDesignRules([pub], { eraId: 'era-1', contributingIssueHashes: [pub.sha256] });
  const headRule = rules.find((r) => r.predicate.metricName === 'headingPointSizePt');
  assert.ok(headRule, 'Expected headline point size rule from non-first spread');
  assert.equal(headRule.predicate.expectedValue, 26);
});

test('partitionDesignEras and calculateStyleDrift succeed when defaultMarginsMm is null', () => {
  const issue1: ExtractedPublicationFeatures = {
    issueId: 'issue-10',
    fileName: 'issue-10.idml',
    sha256: '1'.repeat(64),
    documentFingerprint: 'fp-10',
    spreads: [],
    aggregateBaselineGeometry: {
      trimWidthMm: 210,
      trimHeightMm: 297,
      defaultColumns: 2,
      defaultMarginsMm: null,
    },
    aggregateBaselineTypography: {
      primaryBodyFontFamily: 'Source Serif 4',
      primaryBodySizePt: 10,
      primaryLeadingPt: 14,
      primaryHeadlineFontFamily: 'Playfair Display',
    },
  };

  const issue2: ExtractedPublicationFeatures = {
    ...issue1,
    issueId: 'issue-20',
    fileName: 'issue-20.idml',
    sha256: '2'.repeat(64),
    documentFingerprint: 'fp-20',
    aggregateBaselineGeometry: {
      trimWidthMm: 195,
      trimHeightMm: 265,
      defaultColumns: 3,
      defaultMarginsMm: null,
    },
    aggregateBaselineTypography: {
      primaryBodyFontFamily: 'Garamond',
      primaryBodySizePt: 9.5,
      primaryLeadingPt: 13,
      primaryHeadlineFontFamily: 'Futura',
    },
  };

  const eras = partitionDesignEras([issue2, issue1], 'Karabatak', { 'issue-10': 10, 'issue-20': 20 });
  assert.equal(eras.length, 2);
  assert.equal(DesignEraSchema.parse(eras[0]).baselineGeometry.defaultMarginsMm, null);
  assert.equal(DesignEraSchema.parse(eras[1]).baselineGeometry.defaultMarginsMm, null);

  const drift = calculateStyleDrift(eras[0], eras[1]);
  assert.equal(drift.classification, 'breaking-redesign');
  assert.equal(drift.geometricShift.pageSizeChanged, true);
  assert.equal(drift.geometricShift.marginsChanged, false);
  assert.ok(drift.geometricDrift > 0 && drift.geometricDrift <= 1);

  const selfDrift = calculateStyleDrift(eras[0], eras[0]);
  assert.equal(selfDrift.classification, 'identical');
  assert.equal(selfDrift.geometricDrift, 0);
});
