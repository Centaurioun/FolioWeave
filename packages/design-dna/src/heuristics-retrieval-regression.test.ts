import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractTypographyHierarchy,
  extractGridStructure,
  extractStoryThreading,
  extractPublicationLayoutFeatures,
} from './extractor/index.ts';
import { deriveArchetypeFromSpread } from './archetypes/derivation.ts';
import { synthesizeDesignRules } from './archetypes/rules.ts';
import { evaluateHardConstraints } from './retrieval/filters.ts';
import { scoreCandidateArchetype } from './retrieval/scoring.ts';
import { rankArchetypesForContent } from './retrieval/engine.ts';
import { ArchetypeLibraryStore } from './archetypes/library.ts';
import { partitionDesignEras } from './eras/change-point.ts';
import { calculateStyleDrift } from './eras/drift.ts';
import {
  DesignEraSchema,
  SCHEMA_VERSION,
  StyleDriftReportSchema,
  type ArchetypeRetrievalRequest,
  type IdmlInspectionReport,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type IdmlTextFrameRecord,
  type ProvenanceRichLayoutArchetype,
} from '../../contracts/src/index.ts';
import type { ExtractedPageGeometry, ExtractedPublicationFeatures } from './extractor/types.ts';

const SHA_A = '1'.repeat(64);
const SHA_B = '2'.repeat(64);

function makeStory(
  storyId: string,
  appliedParagraphStyles: string[],
  wordCount = 100,
  frameIds: string[] = ['f-1']
): IdmlStoryRecord {
  return {
    storyId,
    filePath: `Stories/Story_${storyId}.xml`,
    characterCount: wordCount * 6,
    wordCount,
    paragraphCount: Math.max(1, Math.round(wordCount / 30)),
    sampleExcerpt: 'Örnek metin',
    appliedParagraphStyles,
    appliedCharacterStyles: [],
    referencedByFrameIds: frameIds,
    referencedOnSpreadIds: ['spread-1'],
    referencedByMasterFrameIds: [],
    referencedOnMasterSpreadIds: [],
    isActive: true,
    storyContext: 'document-active',
    editSafety: 'safe-editable',
    unsupportedConstructs: [],
  };
}

function makeFrame(
  frameId: string,
  parentStoryId: string | null,
  overrides: Partial<IdmlTextFrameRecord> = {}
): IdmlTextFrameRecord {
  return {
    frameId,
    spreadId: 'spread-1',
    spreadType: 'document-spread',
    isVisible: true,
    pageId: 'page-1',
    pageName: '1',
    parentStoryId,
    parentStoryResolved: parentStoryId !== null,
    previousFrameId: null,
    nextFrameId: null,
    nestingDepth: 0,
    resolutionConfidence: 'exact',
    bounds: { top: 20, left: 20, bottom: 220, right: 220 },
    columnCount: 1,
    ...overrides,
  };
}

function makeStyle(
  styleId: string,
  name: string,
  fontFamily: string | null = 'Minion Pro',
  pointSize: number | null = 10,
  leading: string | null = '14pt'
): IdmlStyleRecord {
  return {
    styleId,
    name,
    kind: 'paragraph',
    basedOn: null,
    fontFamily,
    pointSize,
    leading,
  };
}

const samplePage: ExtractedPageGeometry = {
  pageId: 'page-1',
  pageName: '1',
  pageIndex: 0,
  widthPt: 595,
  heightPt: 842,
  widthMm: 210,
  heightMm: 297,
  aspectRatio: 0.7067,
  parity: 'single',
  pageBounds: { top: 0, left: 0, bottom: 842, right: 595 },
  marginsPt: null,
  marginsMm: null,
  liveAreaBounds: null,
  liveAreaPt2: null,
  totalAreaPt2: 500990,
};

test('multi-style typography classifies Turkish & English compound roles without regex shadowing and resolves consensus/coverage primary tokens', () => {
  const styles: IdmlStyleRecord[] = [
    makeStyle('p-baslik', 'Başlık', 'Playfair Display', 28, '32pt'),
    makeStyle('p-altbaslik', 'Altbaşlık', 'Playfair Display', 15, '19pt'),
    makeStyle('p-arabaslik', 'Ara Başlık', 'Source Sans 3', 14, '18pt'),
    makeStyle('p-resimalti', 'Resim Altı', 'Source Sans 3', 8, '10pt'),
    makeStyle('p-alinti', 'Alıntı', 'Minion Pro', 14, '18pt'),
    makeStyle('p-yazar', 'Yazar', 'Source Sans 3', 11, '14pt'),
    makeStyle('p-dipnot', 'Dipnot', 'Minion Pro', 7.5, '9.5pt'),
    makeStyle('p-govde-1', 'Gövde', 'Minion Pro', 10, '14pt'),
    makeStyle('p-govde-2', 'Gövde İlk Paragraf', 'Minion Pro', 10, '14pt'),
  ];
  const stories: IdmlStoryRecord[] = [
    makeStory('story-main', styles.map((s) => s.styleId), 600, ['f-main']),
  ];
  const frames: IdmlTextFrameRecord[] = [makeFrame('f-main', 'story-main')];

  const hierarchy = extractTypographyHierarchy(stories, styles, frames);
  const roleByName = Object.fromEntries(hierarchy.detectedRoles.map((r) => [r.styleName, r.role]));

  assert.equal(roleByName['Başlık'], 'headline');
  assert.equal(roleByName['Altbaşlık'], 'subtitle');
  assert.equal(roleByName['Ara Başlık'], 'heading');
  assert.equal(roleByName['Resim Altı'], 'caption');
  assert.equal(roleByName['Alıntı'], 'pullquote');
  assert.equal(roleByName['Yazar'], 'byline');
  assert.equal(roleByName['Dipnot'], 'footnote');
  assert.equal(roleByName['Gövde'], 'body');
  assert.equal(roleByName['Gövde İlk Paragraf'], 'body');

  // Consensus across multiple identical body styles resolves primary body token
  assert.equal(hierarchy.primaryBodyFontFamily, 'Minion Pro');
  assert.equal(hierarchy.primaryBodyPointSizePt, 10);
  assert.equal(hierarchy.primaryBodyLeadingPt, 14);
  assert.equal(hierarchy.primaryHeadingFontFamily, 'Playfair Display');
  assert.equal(hierarchy.primaryHeadingPointSizePt, 28);

  // Divergent body styles select the one with largest story coverage
  const divergentStyles: IdmlStyleRecord[] = [
    makeStyle('p-body-major', 'Body Major', 'Source Serif 4', 10.5, '15pt'),
    makeStyle('p-body-sidebar', 'Body Sidebar', 'Inter', 8.5, '11pt'),
  ];
  const divergentStories: IdmlStoryRecord[] = [
    makeStory('story-long', ['p-body-major'], 950, ['f-long']),
    makeStory('story-short', ['p-body-sidebar'], 80, ['f-short']),
  ];
  const divergentFrames: IdmlTextFrameRecord[] = [
    makeFrame('f-long', 'story-long'),
    makeFrame('f-short', 'story-short'),
  ];
  const coverageResult = extractTypographyHierarchy(divergentStories, divergentStyles, divergentFrames);
  assert.equal(coverageResult.primaryBodyFontFamily, 'Source Serif 4');
  assert.equal(coverageResult.primaryBodyPointSizePt, 10.5);
  assert.equal(coverageResult.primaryBodyLeadingPt, 15);
});

test('extractPublicationLayoutFeatures skips null-typography and null-grid photo spreads when computing baselines', () => {
  const report = {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'issue-multi',
    fileName: 'multi-spread.idml',
    sha256: SHA_A,
    documentFingerprint: 'fp-multi',
    inspectedAt: '2026-01-01T00:00:00.000Z',
    status: 'parsed',
    previewMode: 'approximate-structural-idml',
    isSampleData: true,
    warnings: [],
    spreads: [
      {
        spreadId: 'spread-photo',
        filePath: 'Spreads/Spread_1.xml',
        spreadType: 'document-spread',
        pageCount: 1,
        pages: [{ pageId: 'p-1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
        textFrameIds: [],
        imageFrameIds: [],
      },
      {
        spreadId: 'spread-article',
        filePath: 'Spreads/Spread_2.xml',
        spreadType: 'document-spread',
        pageCount: 1,
        pages: [{ pageId: 'p-2', name: '2', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
        textFrameIds: ['f-article'],
        imageFrameIds: [],
      },
    ],
    stories: [
      {
        ...makeStory('s-article', ['p-body', 'p-head'], 400, ['f-article']),
        referencedOnSpreadIds: ['spread-article'],
      },
    ],
    styles: [
      makeStyle('p-body', 'Gövde', 'Minion Pro', 10, '14pt'),
      makeStyle('p-head', 'Başlık', 'Playfair Display', 26, '30pt'),
    ],
    textFrames: [
      makeFrame('f-article', 's-article', { spreadId: 'spread-article', pageId: 'p-2', pageName: '2', columnCount: 2 }),
    ],
    imageFrames: [],
  } as unknown as IdmlInspectionReport;

  const features = extractPublicationLayoutFeatures(report);
  assert.equal(features.aggregateBaselineTypography.primaryBodyFontFamily, 'Minion Pro');
  assert.equal(features.aggregateBaselineTypography.primaryBodySizePt, 10);
  assert.equal(features.aggregateBaselineTypography.primaryLeadingPt, 14);
  assert.equal(features.aggregateBaselineTypography.primaryHeadlineFontFamily, 'Playfair Display');
  assert.equal(features.aggregateBaselineGeometry.defaultColumns, 2);
});

test('extractGridStructure selects modal columnCount and averages columnWidthPt across single-column and multi-column frames', () => {
  const frames: IdmlTextFrameRecord[] = [
    makeFrame('f-head', 's-1', { columnCount: 1, bounds: { top: 20, left: 20, bottom: 80, right: 200 } }), // 180pt / 1 = 180pt
    makeFrame('f-body-1', 's-2', { columnCount: 2, bounds: { top: 100, left: 20, bottom: 400, right: 380 } }), // 360pt / 2 = 180pt
    makeFrame('f-body-2', 's-2', { columnCount: 2, bounds: { top: 420, left: 20, bottom: 720, right: 380 } }), // 360pt / 2 = 180pt
  ];

  const grid = extractGridStructure(frames, [], [samplePage]);
  assert.equal(grid.columnCount, 2);
  assert.equal(grid.columnWidthPt, 180);
});

test('extractStoryThreading uses usableFrameBounds and returns null capacity on null or unusable bounds', () => {
  const story = makeStory('s-null', ['p-body'], 100, ['f-null', 'f-ambig']);
  const frames: IdmlTextFrameRecord[] = [
    makeFrame('f-null', 's-null', { bounds: null }),
    makeFrame('f-ambig', 's-null', {
      bounds: { top: 0, left: 0, bottom: 500, right: 400 },
      resolutionConfidence: 'ambiguous',
    }),
  ];

  const [thread] = extractStoryThreading([story], frames);
  assert.equal(thread.estimatedWordCapacity, null);
  assert.equal(thread.estimatedCharacterCapacity, null);
});

test('deriveArchetypeFromSpread emits body-flow and detected role slots and avoids 2-thread interview misclassification', () => {
  const pages: ExtractedPageGeometry[] = [
    { ...samplePage, pageId: 'left', pageName: '2', pageIndex: 0 },
    { ...samplePage, pageId: 'right', pageName: '3', pageIndex: 1 },
  ];
  const spread = {
    spreadId: 'spread-essay',
    spreadIndex: 0,
    spreadType: 'document-spread' as const,
    pageCount: 2,
    pages,
    grid: { columnCount: 2, columnWidthPt: 180, gutterWidthPt: null, baselineGridPt: null, baselineGridConformance: null, isAsymmetric: null },
    whitespace: { totalWhitespaceRatio: 0.35, internalLiveAreaWhitespaceRatio: null, marginWhitespaceRatio: null, contentAreaPt2: 300000 },
    typography: {
      primaryBodyFontFamily: 'Minion Pro',
      primaryBodyPointSizePt: 10,
      primaryBodyLeadingPt: 14,
      primaryHeadingFontFamily: 'Playfair Display',
      primaryHeadingPointSizePt: 26,
      headlineToBodyRatio: 2.6,
      bodyLeadingRatio: 1.4,
      detectedRoles: [
        { role: 'headline', styleName: 'Başlık', fontFamily: 'Playfair Display', pointSize: 26, leading: 30 },
        { role: 'subtitle', styleName: 'Altbaşlık', fontFamily: 'Playfair Display', pointSize: 15, leading: 19 },
        { role: 'byline', styleName: 'Yazar', fontFamily: 'Source Sans 3', pointSize: 11, leading: 14 },
        { role: 'pullquote', styleName: 'Alıntı', fontFamily: 'Minion Pro', pointSize: 14, leading: 18 },
        { role: 'footnote', styleName: 'Dipnot', fontFamily: 'Minion Pro', pointSize: 7.5, leading: 9.5 },
        { role: 'caption', styleName: 'Resim Altı', fontFamily: 'Source Sans 3', pointSize: 8, leading: 10 },
        { role: 'body', styleName: 'Gövde', fontFamily: 'Minion Pro', pointSize: 10, leading: 14 },
      ],
      appliedParagraphStyles: ['Başlık', 'Altbaşlık', 'Yazar', 'Alıntı', 'Dipnot', 'Resim Altı', 'Gövde'],
      appliedCharacterStyles: [],
    },
    occupancy: {
      imageCount: 1,
      totalImageAreaPt2: 60000,
      imageOccupancyRatio: 0.12,
      hasHeroImage: true,
      frames: [
        {
          frameId: 'img-1',
          pageId: 'left',
          bounds: { top: 40, left: 40, bottom: 240, right: 340 },
          widthPt: 300,
          heightPt: 200,
          aspectRatio: 1.5,
          orientation: 'landscape' as const,
          isHero: true,
        },
      ],
    },
    titleZone: {
      hasTitle: false,
      availability: 'no-candidate' as const,
      titleFrameId: null,
      pageId: null,
      verticalZone: null,
      horizontalZone: null,
      normalizedCentroid: null,
      normalizedBounds: null,
    },
    threads: [
      {
        storyId: 's-title',
        isActive: true,
        storyContext: 'document-active' as const,
        frameCount: 1,
        frameIdsOrdered: ['f-title'],
        pageSpanCount: 1,
        continuationType: 'single-page' as const,
        hasCycle: false,
        isReciprocal: true,
        estimatedWordCapacity: 40,
        estimatedCharacterCapacity: 240,
      },
      {
        storyId: 's-body',
        isActive: true,
        storyContext: 'document-active' as const,
        frameCount: 2,
        frameIdsOrdered: ['f-body-1', 'f-body-2'],
        pageSpanCount: 2,
        continuationType: 'intra-spread' as const,
        hasCycle: false,
        isReciprocal: true,
        estimatedWordCapacity: 800,
        estimatedCharacterCapacity: 4800,
      },
    ],
  };

  const archetype = deriveArchetypeFromSpread(spread, 'issue-1', 'issue-1.idml', SHA_A, 'era-1', 0)!;
  assert.equal(archetype.contentRole, 'essay');
  const slotRoles = new Set(archetype.slots.map((s) => s.role));
  for (const expectedRole of ['body-flow', 'headline', 'subtitle', 'byline', 'pullquote', 'footnote-zone', 'caption', 'hero-image'] as const) {
    assert.ok(slotRoles.has(expectedRole), `Expected derived archetype to contain slot role "${expectedRole}"`);
  }
  const bodySlot = archetype.slots.find((s) => s.role === 'body-flow')!;
  assert.equal(bodySlot.relativeBounds, null);
});

test('synthesizeDesignRules scans all spreads for headline point size instead of only spreads[0]', () => {
  const pub: ExtractedPublicationFeatures = {
    issueId: 'issue-1',
    fileName: 'issue-1.idml',
    sha256: SHA_A,
    documentFingerprint: 'fp-1',
    spreads: [
      {
        spreadId: 'spread-cover',
        spreadIndex: 0,
        spreadType: 'document-spread',
        pageCount: 1,
        pages: [samplePage],
        grid: { columnCount: null, columnWidthPt: null, gutterWidthPt: null, baselineGridPt: null, baselineGridConformance: null, isAsymmetric: null },
        whitespace: { totalWhitespaceRatio: null, internalLiveAreaWhitespaceRatio: null, marginWhitespaceRatio: null, contentAreaPt2: null },
        typography: {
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
        },
        occupancy: { imageCount: 0, totalImageAreaPt2: null, imageOccupancyRatio: null, hasHeroImage: false, frames: [] },
        titleZone: { hasTitle: false, availability: 'no-candidate', titleFrameId: null, pageId: null, verticalZone: null, horizontalZone: null, normalizedCentroid: null, normalizedBounds: null },
        threads: [],
      },
      {
        spreadId: 'spread-feature',
        spreadIndex: 1,
        spreadType: 'document-spread',
        pageCount: 1,
        pages: [{ ...samplePage, pageId: 'page-2', pageName: '2', pageIndex: 1 }],
        grid: { columnCount: 2, columnWidthPt: 180, gutterWidthPt: null, baselineGridPt: null, baselineGridConformance: null, isAsymmetric: null },
        whitespace: { totalWhitespaceRatio: null, internalLiveAreaWhitespaceRatio: null, marginWhitespaceRatio: null, contentAreaPt2: null },
        typography: {
          primaryBodyFontFamily: 'Minion Pro',
          primaryBodyPointSizePt: 10,
          primaryBodyLeadingPt: 14,
          primaryHeadingFontFamily: 'Playfair Display',
          primaryHeadingPointSizePt: 24,
          headlineToBodyRatio: 2.4,
          bodyLeadingRatio: 1.4,
          detectedRoles: [],
          appliedParagraphStyles: ['Başlık', 'Gövde'],
          appliedCharacterStyles: [],
        },
        occupancy: { imageCount: 0, totalImageAreaPt2: null, imageOccupancyRatio: null, hasHeroImage: false, frames: [] },
        titleZone: { hasTitle: false, availability: 'no-candidate', titleFrameId: null, pageId: null, verticalZone: null, horizontalZone: null, normalizedCentroid: null, normalizedBounds: null },
        threads: [],
      },
    ],
    aggregateBaselineGeometry: { trimWidthMm: 210, trimHeightMm: 297, defaultColumns: 2, defaultMarginsMm: null },
    aggregateBaselineTypography: { primaryBodyFontFamily: 'Minion Pro', primaryBodySizePt: 10, primaryLeadingPt: 14, primaryHeadlineFontFamily: 'Playfair Display' },
  };

  const rules = synthesizeDesignRules([pub], { eraId: 'era-1', contributingIssueHashes: [SHA_A] });
  const headingRule = rules.find((r) => r.predicate.metricName === 'headingPointSizePt');
  assert.ok(headingRule, 'Expected headline point size rule synthesized from spread 1');
  assert.equal(headingRule.predicate.expectedValue, 24);
});

test('retrieval hard-rejects explicit false table/footnote flags while passing undefined capabilities with confidence penalty and review warnings', () => {
  const baseCandidate: ProvenanceRichLayoutArchetype = {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: 'arch-unverified',
    designEraId: 'era-2026',
    label: 'ESSAY — 2-Sayfa Açılım',
    granularity: 'spread',
    pageCount: 2,
    contentRole: 'essay',
    provenance: {
      issueId: 'issue-1',
      issueFileName: 'issue-1.idml',
      sourceSha256: SHA_A,
      spreadId: 'spread-1',
      pageId: 'page-1',
      frameIds: ['f-1'],
      measurementConfidence: 0.9,
      extractedAt: '2026-01-01T00:00:00.000Z',
      reviewLifecycleStatus: 'approved',
    },
    secondaryEvidence: [],
    grid: { columnCount: 2, baselineGridPt: null },
    metrics: { wordCapacityEstimate: 600, characterCapacityEstimate: 3600 },
    typography: { appliedParagraphStyles: ['Gövde'], appliedCharacterStyles: [] },
    slots: [
      { slotId: 'slot-body', role: 'body-flow', isRequired: true, relativeBounds: null },
      { slotId: 'slot-sub', role: 'subtitle', isRequired: false, relativeBounds: null },
      { slotId: 'slot-by', role: 'byline', isRequired: false, relativeBounds: null },
    ],
    hardConstraints: {
      minWords: 300,
      maxWords: 900,
      minImages: 0,
      maxImages: 2,
      supportsTables: undefined,
      supportsFootnotes: undefined,
    },
    softConstraints: {
      optimalWords: 600,
      preferredImageOrientation: 'any',
    },
    adjustableGeometry: true,
    supportCount: 1,
    status: 'approved',
  };

  const request: ArchetypeRetrievalRequest = {
    schemaVersion: SCHEMA_VERSION,
    requestId: 'req-tables-footnotes',
    targetDesignEraId: 'era-2026',
    editorialContentRole: 'essay',
    manuscriptMetrics: {
      wordCount: 600,
      characterCount: 3600,
      paragraphCount: 10,
      imageCount: 0,
      tableCount: 2,
      footnoteCount: 4,
      hasSubtitle: true,
      hasByline: true,
      pullquoteCount: 0,
    },
    editorialPreferences: {
      targetPageBudget: 2,
      allowPageBudgetFlexibility: false,
      minimumConfidenceThreshold: 0.5,
    },
  };

  // Explicit false still hard-rejects
  const noTables = { ...baseCandidate, hardConstraints: { ...baseCandidate.hardConstraints, supportsTables: false } };
  const noFootnotes = { ...baseCandidate, hardConstraints: { ...baseCandidate.hardConstraints, supportsFootnotes: false } };
  assert.equal(evaluateHardConstraints(noTables, request).passed, false);
  assert.equal(evaluateHardConstraints(noTables, request).reason?.code, 'TABLES_UNSUPPORTED_IN_ERA');
  assert.equal(evaluateHardConstraints(noFootnotes, request).passed, false);
  assert.equal(evaluateHardConstraints(noFootnotes, request).reason?.code, 'FOOTNOTES_UNSUPPORTED_IN_ERA');

  // Undefined passes hard filter, gets penalized confidence and explicit warnings
  assert.equal(evaluateHardConstraints(baseCandidate, request).passed, true);

  const verifiedCandidate: ProvenanceRichLayoutArchetype = {
    ...baseCandidate,
    archetypeId: 'arch-verified',
    slots: [
      ...baseCandidate.slots,
      { slotId: 'slot-table', role: 'table-zone', isRequired: false, relativeBounds: null },
      { slotId: 'slot-fn', role: 'footnote-zone', isRequired: false, relativeBounds: null },
    ],
    hardConstraints: {
      ...baseCandidate.hardConstraints,
      supportsTables: true,
      supportsFootnotes: true,
    },
  };

  const unverifiedScore = scoreCandidateArchetype(baseCandidate, request);
  const verifiedScore = scoreCandidateArchetype(verifiedCandidate, request);

  assert.ok(unverifiedScore.confidence < verifiedScore.confidence, 'Unverified capabilities must receive lower confidence than verified true');
  assert.ok(
    unverifiedScore.suggestedAdjustments.some((adj) => adj.includes('tablo') && adj.includes('unverified')),
    'Must surface explicit table unverified warning'
  );
  assert.ok(
    unverifiedScore.suggestedAdjustments.some((adj) => adj.includes('dipnot') && adj.includes('unverified')),
    'Must surface explicit footnote unverified warning'
  );

  // End-to-end rankArchetypesForContent matches unverified candidate instead of returning empty no-match
  const store = new ArchetypeLibraryStore('lib-unverified-cap');
  store.registerArchetype(baseCandidate);
  const result = rankArchetypesForContent(request, store);
  assert.equal(result.status, 'matched');
  if (result.status === 'matched') {
    assert.equal(result.candidates[0].archetypeId, 'arch-unverified');
    assert.ok(result.candidates[0].suggestedAdjustments.length >= 2);
  }
});

test('partitionDesignEras and calculateStyleDrift succeed when defaultMarginsMm is null', () => {
  const pub1: ExtractedPublicationFeatures = {
    issueId: 'issue-1',
    fileName: 'issue-1.idml',
    sha256: SHA_A,
    documentFingerprint: 'fp-1',
    spreads: [],
    aggregateBaselineGeometry: { trimWidthMm: 210, trimHeightMm: 297, defaultColumns: 2, defaultMarginsMm: null },
    aggregateBaselineTypography: { primaryBodyFontFamily: 'Minion Pro', primaryBodySizePt: 10, primaryLeadingPt: 14, primaryHeadlineFontFamily: 'Playfair Display' },
  };
  const pub2: ExtractedPublicationFeatures = {
    ...pub1,
    issueId: 'issue-2',
    fileName: 'issue-2.idml',
    sha256: SHA_B,
    documentFingerprint: 'fp-2',
    aggregateBaselineGeometry: { trimWidthMm: 195, trimHeightMm: 270, defaultColumns: 3, defaultMarginsMm: null },
  };

  const eras = partitionDesignEras([pub1, pub2], 'Test Dergi', { 'issue-1': 1, 'issue-2': 2 });
  assert.equal(eras.length, 2);
  assert.equal(DesignEraSchema.parse(eras[0]).baselineGeometry.defaultMarginsMm, null);
  assert.equal(DesignEraSchema.parse(eras[1]).baselineGeometry.defaultMarginsMm, null);

  const drift = calculateStyleDrift(eras[0], eras[1]);
  const parsedDrift = StyleDriftReportSchema.parse(drift);
  assert.equal(parsedDrift.geometricShift.marginsChanged, false);
  assert.equal(parsedDrift.geometricShift.pageSizeChanged, true);
  assert.equal(parsedDrift.classification, 'breaking-redesign');
});
