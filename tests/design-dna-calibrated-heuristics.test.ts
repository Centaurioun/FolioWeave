import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  extractPageGeometries,
  extractGridStructure,
  extractTypographyHierarchy,
  extractStoryThreading,
  extractPublicationLayoutFeatures,
  deriveLayoutArchetypes,
  deriveArchetypeFromSpread,
  synthesizeDesignRules,
  partitionDesignEras,
  calculateStyleDrift,
  evaluateHardConstraints,
  scoreCandidateArchetype,
  type ExtractedPublicationFeatures,
} from '../packages/design-dna/src/index.ts';
import {
  DesignEraSchema,
  type ArchetypeRetrievalRequest,
} from '../packages/contracts/src/index.ts';

async function buildCalibratedMagazineIdml(options: {
  margins: { top: number; bottom: number; inside: number; outside: number };
  gutterPt: number;
  columnCount: number;
  bodySizePt?: number;
  bodyLeadingPt?: number;
}): Promise<Buffer> {
  const { margins, gutterPt, columnCount } = options;
  const bodySize = options.bodySizePt ?? 10;
  const bodyLeading = options.bodyLeadingPt ?? 14;
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.adobe.indesign-idml-package', { compression: 'STORE' });
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="designmap.xml" media-type="text/xml"/></rootfiles>
</container>`
  );
  zip.file(
    'designmap.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Spread src="Spreads/Spread_u100.xml"/>
  <idPkg:Story src="Stories/Story_u200.xml"/>
  <idPkg:Story src="Stories/Story_u201.xml"/>
</Document>`
  );
  zip.file(
    'Resources/Styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Styles xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <RootParagraphStyleGroup Self="u_ps">
    <ParagraphStyle Self="ParagraphStyle/Ana_Baslik" Name="Ana Başlık" PointSize="28">
      <Properties><AppliedFont type="string">Fraunces</AppliedFont><Leading type="unit">32</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Altbaslik" Name="Altbaşlık" PointSize="14">
      <Properties><AppliedFont type="string">Plus Jakarta Sans</AppliedFont><Leading type="unit">18</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Govde_Metin" Name="Gövde Metin" PointSize="${bodySize}">
      <Properties><AppliedFont type="string">Source Serif 4</AppliedFont><Leading type="unit">${bodyLeading}</Leading></Properties>
    </ParagraphStyle>
  </RootParagraphStyleGroup>
</idPkg:Styles>`
  );
  zip.file(
    'Spreads/Spread_u100.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="u100" PageCount="2">
    <Page Self="u101" Name="2" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 -595.28 0">
      <MarginPreference Top="${margins.top}" Bottom="${margins.bottom}" Inside="${margins.inside}" Outside="${margins.outside}"/>
    </Page>
    <Page Self="u102" Name="3" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0">
      <MarginPreference Top="${margins.top}" Bottom="${margins.bottom}" Inside="${margins.inside}" Outside="${margins.outside}"/>
    </Page>
    <TextFrame Self="u301" ParentStory="u200" PreviousTextFrame="n" NextTextFrame="n" AppliedObjectStyle="ObjectStyle/Headline" GeometricBounds="40 40 120 540" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="1"/>
    </TextFrame>
    <TextFrame Self="u302" ParentStory="u201" PreviousTextFrame="n" NextTextFrame="n" GeometricBounds="140 40 780 532" ItemTransform="1 0 0 1 0 0">
      <TextFramePreference TextColumnCount="${columnCount}" TextColumnGutter="${gutterPt}"/>
    </TextFrame>
  </Spread>
</idPkg:Spread>`
  );
  zip.file(
    'Stories/Story_u200.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u200">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Ana_Baslik">
      <CharacterStyleRange><Content>Kültür ve Şehir</Content></CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Altbaslik">
      <CharacterStyleRange><Content>Modern dergicilikte mizanpaj ilkeleri</Content></CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
  );
  zip.file(
    'Stories/Story_u201.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u201">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange><Content>${'Kelime '.repeat(220).trim()}</Content></CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('extractPageGeometries computes exact marginsMm, liveAreaBounds, and liveAreaPt2 when margins exist', () => {
  const spread = {
    spreadId: 'sp-1',
    filePath: 'Spreads/Spread_1.xml',
    spreadType: 'document-spread' as const,
    pageCount: 2,
    pages: [
      {
        pageId: 'p-left',
        name: '2',
        appliedMaster: null,
        geometricBounds: { top: 0, left: -595.28, bottom: 841.89, right: 0 },
        marginsPt: { top: 36, bottom: 54, inside: 54, outside: 36 },
      },
      {
        pageId: 'p-right',
        name: '3',
        appliedMaster: null,
        geometricBounds: { top: 0, left: 0, bottom: 841.89, right: 595.28 },
        marginsPt: { top: 36, bottom: 54, inside: 54, outside: 36 },
      },
    ],
    textFrameIds: [],
    imageFrameIds: [],
  };

  const [leftPage, rightPage] = extractPageGeometries(spread as never, [], []);
  assert.deepEqual(leftPage.marginsPt, { top: 36, bottom: 54, inside: 54, outside: 36 });
  assert.deepEqual(leftPage.marginsMm, { top: 12.7, bottom: 19.05, inside: 19.05, outside: 12.7 });
  // Left page: left = -595.28 + 36 (outside) = -559.28, right = 0 - 54 (inside) = -54
  assert.deepEqual(leftPage.liveAreaBounds, { top: 36, left: -559.28, bottom: 787.89, right: -54 });
  // Right page: left = 0 + 54 (inside) = 54, right = 595.28 - 36 (outside) = 559.28
  assert.deepEqual(rightPage.liveAreaBounds, { top: 36, left: 54, bottom: 787.89, right: 559.28 });
  const expectedLiveArea = Number(((595.28 - 90) * (841.89 - 90)).toFixed(2));
  assert.equal(leftPage.liveAreaPt2, expectedLiveArea);
  assert.equal(rightPage.liveAreaPt2, expectedLiveArea);
});

test('extractGridStructure selects dominant body-frame columnCount and computes exact multi-column width with gutter', () => {
  const [page] = extractPageGeometries({
    spreadId: 'sp-1',
    filePath: 'Spreads/Spread_1.xml',
    spreadType: 'document-spread',
    pageCount: 1,
    pages: [{ pageId: 'p1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 841.89, right: 595.28 } }],
    textFrameIds: ['tf-head', 'tf-body'],
    imageFrameIds: [],
  } as never, [], []);

  const frames = [
    // Small 1-column headline frame (width 492, height 50 -> area 24,600)
    {
      frameId: 'tf-head',
      spreadId: 'sp-1',
      spreadType: 'document-spread',
      isVisible: true,
      pageId: 'p1',
      parentStoryId: 's-head',
      parentStoryResolved: true,
      previousFrameId: null,
      nextFrameId: null,
      bounds: { top: 40, left: 50, bottom: 90, right: 542 },
      columnCount: 1,
      columnGutterPt: null,
    },
    // Large 2-column body frame (width 492, height 600 -> area 295,200, gutter 12pt)
    {
      frameId: 'tf-body',
      spreadId: 'sp-1',
      spreadType: 'document-spread',
      isVisible: true,
      pageId: 'p1',
      parentStoryId: 's-body',
      parentStoryResolved: true,
      previousFrameId: null,
      nextFrameId: null,
      bounds: { top: 110, left: 50, bottom: 710, right: 542 },
      columnCount: 2,
      columnGutterPt: 12,
    },
  ];

  const grid = extractGridStructure(frames as never, [], [page]);
  assert.equal(grid.columnCount, 2);
  assert.equal(grid.gutterWidthPt, 12);
  // (492 - (2 - 1) * 12) / 2 = 240
  assert.equal(grid.columnWidthPt, 240);

  // Without measured gutter on multi-column frame, gutterWidthPt and columnWidthPt stay null
  const noGutterGrid = extractGridStructure(
    frames.map((f) => ({ ...f, columnGutterPt: null })) as never,
    [],
    [page]
  );
  assert.equal(noGutterGrid.columnCount, 2);
  assert.equal(noGutterGrid.gutterWidthPt, null);
  assert.equal(noGutterGrid.columnWidthPt, null);
});

test('extractTypographyHierarchy classifies compound Turkish/English roles accurately and selects story-weighted primary styles', () => {
  // Include NFD-decomposed Turkish strings (I + combining dot above, s + cedilla) to verify NFC normalization
  const nfdAltBaslik = 'ALTBAŞLIK'.normalize('NFD');
  const nfdAraBaslik = 'ARA BAŞLIK'.normalize('NFD');
  const styles = [
    { styleId: 'p-head-main', name: 'Ana Başlık', kind: 'paragraph', basedOn: null, fontFamily: 'Fraunces', pointSize: 32, leading: '36' },
    { styleId: 'p-head-small', name: 'HEADLINE_KICKER', kind: 'paragraph', basedOn: null, fontFamily: 'Fraunces', pointSize: 22, leading: '26' },
    { styleId: 'p-sub', name: nfdAltBaslik, kind: 'paragraph', basedOn: null, fontFamily: 'Plus Jakarta Sans', pointSize: 15, leading: '20' },
    { styleId: 'p-sub-en', name: 'SUBTITLE', kind: 'paragraph', basedOn: null, fontFamily: 'Plus Jakarta Sans', pointSize: 14, leading: '18' },
    { styleId: 'p-ara', name: nfdAraBaslik, kind: 'paragraph', basedOn: null, fontFamily: 'Plus Jakarta Sans', pointSize: 14, leading: '18' },
    { styleId: 'p-heading-en', name: 'HEADING 2', kind: 'paragraph', basedOn: null, fontFamily: 'Plus Jakarta Sans', pointSize: 14, leading: '18' },
    { styleId: 'p-byline', name: 'YAZAR_İMZA', kind: 'paragraph', basedOn: null, fontFamily: 'Plus Jakarta Sans', pointSize: 13, leading: '16' },
    { styleId: 'p-quote', name: 'ALINTI_KUTU', kind: 'paragraph', basedOn: null, fontFamily: 'Fraunces', pointSize: 16, leading: '22' },
    { styleId: 'p-caption', name: 'RESİM ALTI', kind: 'paragraph', basedOn: null, fontFamily: 'Plus Jakarta Sans', pointSize: 12, leading: '14' },
    { styleId: 'p-footnote', name: 'DİPNOT', kind: 'paragraph', basedOn: null, fontFamily: 'Source Serif 4', pointSize: 8, leading: '10' },
    { styleId: 'p-body-main', name: 'Gövde Metin', kind: 'paragraph', basedOn: null, fontFamily: 'Source Serif 4', pointSize: 10, leading: '14' },
    { styleId: 'p-body-alt', name: 'Body_Sidebar', kind: 'paragraph', basedOn: null, fontFamily: 'Inter', pointSize: 9, leading: '12' },
  ];

  const stories = [
    {
      storyId: 'st-head',
      filePath: 'Stories/1.xml',
      characterCount: 120,
      wordCount: 20,
      paragraphCount: 4,
      sampleExcerpt: '',
      appliedParagraphStyles: ['p-head-main', 'p-sub', 'p-sub-en', 'p-byline'],
      appliedCharacterStyles: [],
      referencedByFrameIds: ['tf-1'],
      referencedOnSpreadIds: ['sp-1'],
      isActive: true,
      storyContext: 'document-active',
      unsupportedConstructs: [],
    },
    {
      storyId: 'st-body',
      filePath: 'Stories/2.xml',
      characterCount: 4200,
      wordCount: 650,
      paragraphCount: 14,
      sampleExcerpt: '',
      appliedParagraphStyles: ['p-body-main', 'p-ara', 'p-heading-en', 'p-quote', 'p-caption', 'p-footnote'],
      appliedCharacterStyles: [],
      referencedByFrameIds: ['tf-2'],
      referencedOnSpreadIds: ['sp-1'],
      isActive: true,
      storyContext: 'document-active',
      unsupportedConstructs: [],
    },
    {
      storyId: 'st-sidebar',
      filePath: 'Stories/3.xml',
      characterCount: 180,
      wordCount: 30,
      paragraphCount: 2,
      sampleExcerpt: '',
      appliedParagraphStyles: ['p-body-alt', 'p-head-small'],
      appliedCharacterStyles: [],
      referencedByFrameIds: ['tf-3'],
      referencedOnSpreadIds: ['sp-1'],
      isActive: true,
      storyContext: 'document-active',
      unsupportedConstructs: [],
    },
  ];

  const frames = ['tf-1', 'tf-2', 'tf-3'].map((frameId, idx) => ({
    frameId,
    spreadId: 'sp-1',
    spreadType: 'document-spread',
    isVisible: true,
    parentStoryId: stories[idx]!.storyId,
    parentStoryResolved: true,
    previousFrameId: null,
    nextFrameId: null,
    bounds: { top: 0, left: 0, bottom: 100, right: 100 },
  }));

  const typo = extractTypographyHierarchy(stories as never, styles as never, frames as never);
  const roleByStyle = new Map(typo.detectedRoles.map((r) => [r.styleName, r.role]));

  assert.equal(roleByStyle.get('Ana Başlık'), 'headline');
  assert.equal(roleByStyle.get(nfdAltBaslik), 'subtitle');
  assert.equal(roleByStyle.get('SUBTITLE'), 'subtitle');
  assert.equal(roleByStyle.get(nfdAraBaslik), 'heading');
  assert.equal(roleByStyle.get('HEADING 2'), 'heading');
  assert.equal(roleByStyle.get('YAZAR_İMZA'), 'byline');
  assert.equal(roleByStyle.get('ALINTI_KUTU'), 'pullquote');
  assert.equal(roleByStyle.get('RESİM ALTI'), 'caption');
  assert.equal(roleByStyle.get('DİPNOT'), 'footnote');
  assert.equal(roleByStyle.get('Gövde Metin'), 'body');
  assert.equal(roleByStyle.get('Body_Sidebar'), 'body');

  // Story-weighted primary body picks Gövde Metin (650 words) over Body_Sidebar (30 words)
  assert.equal(typo.primaryBodyFontFamily, 'Source Serif 4');
  assert.equal(typo.primaryBodyPointSizePt, 10);
  assert.equal(typo.primaryBodyLeadingPt, 14);
  assert.equal(typo.primaryHeadingFontFamily, 'Fraunces');
  assert.equal(typo.primaryHeadingPointSizePt, 32);
});

test('extractStoryThreading uses usableFrameBounds, scales with typography, and removes 50-word floor on null/zero bounds', () => {
  const story = {
    storyId: 'st-1',
    filePath: 'Stories/1.xml',
    characterCount: 0,
    wordCount: 0,
    paragraphCount: 1,
    sampleExcerpt: '',
    appliedParagraphStyles: [],
    appliedCharacterStyles: [],
    referencedByFrameIds: ['tf-1'],
    referencedOnSpreadIds: ['sp-1'],
    isActive: true,
    storyContext: 'document-active',
    unsupportedConstructs: [],
  };

  // Null bounds -> null capacity (no 50-word floor)
  const nullBoundsResult = extractStoryThreading([story] as never, [
    {
      frameId: 'tf-1',
      spreadId: 'sp-1',
      spreadType: 'document-spread',
      isVisible: true,
      parentStoryId: 'st-1',
      parentStoryResolved: true,
      previousFrameId: null,
      nextFrameId: null,
      bounds: null,
    },
  ] as never);
  assert.equal(nullBoundsResult[0]!.estimatedWordCapacity, null);
  assert.equal(nullBoundsResult[0]!.estimatedCharacterCapacity, null);

  // Ambiguous resolutionConfidence frame -> usableFrameBounds returns null -> null capacity
  const ambiguousResult = extractStoryThreading([story] as never, [
    {
      frameId: 'tf-1',
      spreadId: 'sp-1',
      spreadType: 'document-spread',
      isVisible: true,
      parentStoryId: 'st-1',
      parentStoryResolved: true,
      previousFrameId: null,
      nextFrameId: null,
      resolutionConfidence: 'ambiguous',
      bounds: { top: 0, left: 0, bottom: 500, right: 400 },
    },
  ] as never);
  assert.equal(ambiguousResult[0]!.estimatedWordCapacity, null);

  // Valid frame scales inversely with (bodyPointSizePt * bodyLeadingPt)
  const validFrame = [
    {
      frameId: 'tf-1',
      spreadId: 'sp-1',
      spreadType: 'document-spread',
      isVisible: true,
      parentStoryId: 'st-1',
      parentStoryResolved: true,
      previousFrameId: null,
      nextFrameId: null,
      bounds: { top: 0, left: 0, bottom: 500, right: 200 }, // 100,000 pt^2
    },
  ];
  const baseCap = extractStoryThreading([story] as never, validFrame as never, {
    bodyPointSizePt: 10,
    bodyLeadingPt: 14,
  })[0]!.estimatedWordCapacity;
  const smallTextCap = extractStoryThreading([story] as never, validFrame as never, {
    bodyPointSizePt: 8,
    bodyLeadingPt: 10,
  })[0]!.estimatedWordCapacity;
  const largeTextCap = extractStoryThreading([story] as never, validFrame as never, {
    bodyPointSizePt: 12,
    bodyLeadingPt: 18,
  })[0]!.estimatedWordCapacity;

  assert.equal(baseCap, 420);
  assert.ok(
    smallTextCap !== null && baseCap !== null && smallTextCap > baseCap,
    `8pt/10pt capacity (${smallTextCap}) must exceed 10pt/14pt (${baseCap})`
  );
  assert.ok(
    largeTextCap !== null && baseCap !== null && largeTextCap < baseCap,
    `12pt/18pt capacity (${largeTextCap}) must be less than 10pt/14pt (${baseCap})`
  );
});

test('deriveArchetypeFromSpread emits all observed structural slots, derives table/footnote support, and fixes interview rule', () => {
  const spread = {
    spreadId: 'sp-feature',
    spreadIndex: 0,
    spreadType: 'document-spread' as const,
    pageCount: 2,
    pages: [
      { pageId: 'p1', pageName: '2', pageIndex: 0, widthPt: 595, heightPt: 842, widthMm: 210, heightMm: 297, aspectRatio: 0.7067, parity: 'unknown' as const, pageBounds: { top: 0, left: -595, bottom: 842, right: 0 }, marginsPt: { top: 36, bottom: 36, inside: 48, outside: 36 }, marginsMm: { top: 12.7, bottom: 12.7, inside: 16.93, outside: 12.7 }, liveAreaBounds: { top: 36, left: -559, bottom: 806, right: -48 }, liveAreaPt2: 393470, totalAreaPt2: 500990 },
      { pageId: 'p2', pageName: '3', pageIndex: 1, widthPt: 595, heightPt: 842, widthMm: 210, heightMm: 297, aspectRatio: 0.7067, parity: 'unknown' as const, pageBounds: { top: 0, left: 0, bottom: 842, right: 595 }, marginsPt: { top: 36, bottom: 36, inside: 48, outside: 36 }, marginsMm: { top: 12.7, bottom: 12.7, inside: 16.93, outside: 12.7 }, liveAreaBounds: { top: 36, left: 48, bottom: 806, right: 559 }, liveAreaPt2: 393470, totalAreaPt2: 500990 },
    ],
    grid: { columnCount: 2, columnWidthPt: 240, gutterWidthPt: 12, baselineGridPt: null, baselineGridConformance: null, isAsymmetric: null },
    whitespace: { totalWhitespaceRatio: 0.35, internalLiveAreaWhitespaceRatio: null, marginWhitespaceRatio: null, contentAreaPt2: 650000 },
    typography: {
      primaryBodyFontFamily: 'Source Serif 4',
      primaryBodyPointSizePt: 10,
      primaryBodyLeadingPt: 14,
      primaryHeadingFontFamily: 'Fraunces',
      primaryHeadingPointSizePt: 28,
      headlineToBodyRatio: 2.8,
      bodyLeadingRatio: 1.4,
      detectedRoles: [
        { role: 'headline', styleName: 'Başlık', fontFamily: 'Fraunces', pointSize: 28, leading: 32 },
        { role: 'subtitle', styleName: 'Altbaşlık', fontFamily: 'Plus Jakarta Sans', pointSize: 14, leading: 18 },
        { role: 'byline', styleName: 'Yazar', fontFamily: 'Plus Jakarta Sans', pointSize: 11, leading: 14 },
        { role: 'body', styleName: 'Gövde Metin', fontFamily: 'Source Serif 4', pointSize: 10, leading: 14 },
        { role: 'pullquote', styleName: 'Alıntı', fontFamily: 'Fraunces', pointSize: 16, leading: 20 },
        { role: 'caption', styleName: 'Resim Altı', fontFamily: 'Plus Jakarta Sans', pointSize: 8.5, leading: 11 },
        { role: 'footnote', styleName: 'Dipnot', fontFamily: 'Source Serif 4', pointSize: 8, leading: 10 },
      ],
      appliedParagraphStyles: ['Başlık', 'Altbaşlık', 'Yazar', 'Gövde Metin', 'Alıntı', 'Resim Altı', 'Dipnot'],
      appliedCharacterStyles: [],
    },
    occupancy: {
      imageCount: 1,
      totalImageAreaPt2: 120000,
      imageOccupancyRatio: 0.12,
      hasHeroImage: true,
      frames: [{ frameId: 'img-1', pageId: 'p2', bounds: { top: 40, left: 60, bottom: 340, right: 460 }, widthPt: 400, heightPt: 300, aspectRatio: 1.33, orientation: 'landscape' as const, isHero: true }],
    },
    titleZone: { hasTitle: false, availability: 'no-candidate' as const, titleFrameId: null, pageId: null, verticalZone: null, horizontalZone: null, normalizedCentroid: null, normalizedBounds: null },
    threads: [
      { storyId: 'st-title', isActive: true, storyContext: 'document-active' as const, frameCount: 1, frameIdsOrdered: ['tf-1'], pageSpanCount: 1, continuationType: 'single-page' as const, hasCycle: false, isReciprocal: true, estimatedWordCapacity: 40, estimatedCharacterCapacity: 240 },
      { storyId: 'st-body', isActive: true, storyContext: 'document-active' as const, frameCount: 2, frameIdsOrdered: ['tf-2', 'tf-3'], pageSpanCount: 2, continuationType: 'intra-spread' as const, hasCycle: false, isReciprocal: true, estimatedWordCapacity: 800, estimatedCharacterCapacity: 4800 },
    ],
    storySignals: {
      hasTables: true,
      hasFootnotes: true,
      hasQuestionAnswerPattern: false,
      activeStoryCount: 2,
      totalStoryWords: 700,
    },
  };

  const arch = deriveArchetypeFromSpread(spread, 'issue-1', 'issue-1.idml', 'a'.repeat(64), 'era-1', 0)!;
  // Normal 2-thread spread with hero image must NOT be misclassified as interview
  assert.equal(arch.contentRole, 'essay');
  assert.equal(arch.hardConstraints.supportsTables, true);
  assert.equal(arch.hardConstraints.supportsFootnotes, true);

  const slotRoles = new Set(arch.slots.map((s) => s.role));
  for (const expectedRole of ['headline', 'body-flow', 'subtitle', 'byline', 'pullquote', 'caption', 'footnote-zone', 'table-zone', 'hero-image']) {
    assert.ok(slotRoles.has(expectedRole as never), `Expected slot role "${expectedRole}" to be emitted`);
  }

  // Verify retrieval hard constraints & structuralFit work on approved derived archetype
  const approvedArch = {
    ...arch,
    status: 'approved' as const,
    provenance: { ...arch.provenance, reviewLifecycleStatus: 'approved' as const, measurementConfidence: 0.9 },
  };
  const request: ArchetypeRetrievalRequest = {
    schemaVersion: '1.0.0',
    requestId: 'req-1',
    targetDesignEraId: 'era-1',
    editorialContentRole: 'essay',
    manuscriptMetrics: {
      wordCount: 820,
      characterCount: 4920,
      paragraphCount: 12,
      imageCount: 1,
      tableCount: 1,
      footnoteCount: 2,
      pullquoteCount: 1,
      hasSubtitle: true,
      hasByline: true,
    },
    editorialPreferences: { targetPageBudget: 2, allowPageBudgetFlexibility: false, minimumConfidenceThreshold: 0.5 },
  };
  const filterRes = evaluateHardConstraints(approvedArch, request);
  assert.equal(filterRes.passed, true);
  const scored = scoreCandidateArchetype(approvedArch, request);
  assert.equal(scored.factorBreakdown.structuralFit.score, 1);

  // When Q&A interview pattern IS present, contentRole becomes interview
  const interviewArch = deriveArchetypeFromSpread(
    { ...spread, storySignals: { ...spread.storySignals, hasQuestionAnswerPattern: true } },
    'issue-1',
    'issue-1.idml',
    'a'.repeat(64),
    'era-1',
    0
  )!;
  assert.equal(interviewArch.contentRole, 'interview');
});

test('synthesizeDesignRules aggregates headline point size across all spreads even when spreads[0] has no headline', () => {
  const pub = {
    issueId: 'i1',
    fileName: 'i1.idml',
    sha256: 'a'.repeat(64),
    documentFingerprint: 'i1',
    spreads: [
      { spreadId: 'sp-cover', spreadIndex: 0, spreadType: 'document-spread', pageCount: 1, pages: [{ pageId: 'p1', pageName: '1', pageIndex: 0 }], grid: {}, whitespace: {}, typography: { primaryHeadingPointSizePt: null }, occupancy: {}, titleZone: {}, threads: [] },
      { spreadId: 'sp-article-1', spreadIndex: 1, spreadType: 'document-spread', pageCount: 2, pages: [{ pageId: 'p2', pageName: '2', pageIndex: 0 }], grid: {}, whitespace: {}, typography: { primaryHeadingPointSizePt: 28 }, occupancy: {}, titleZone: {}, threads: [] },
      { spreadId: 'sp-article-2', spreadIndex: 2, spreadType: 'document-spread', pageCount: 2, pages: [{ pageId: 'p4', pageName: '4', pageIndex: 0 }], grid: {}, whitespace: {}, typography: { primaryHeadingPointSizePt: 28 }, occupancy: {}, titleZone: {}, threads: [] },
    ],
    aggregateBaselineGeometry: { trimWidthMm: 210, trimHeightMm: 297, defaultColumns: 2, defaultMarginsMm: { top: 12.7, bottom: 12.7, inside: 16.9, outside: 12.7 } },
    aggregateBaselineTypography: { primaryBodyFontFamily: 'Source Serif 4', primaryBodySizePt: 10, primaryLeadingPt: 14, primaryHeadlineFontFamily: 'Fraunces' },
  } as unknown as ExtractedPublicationFeatures;

  const rules = synthesizeDesignRules([pub], { eraId: 'era-1', contributingIssueHashes: ['a'.repeat(64)] });
  const headingRule = rules.find((r) => r.predicate.metricName === 'headingPointSizePt');
  assert.ok(headingRule, 'Headline rule must be synthesized from non-zero spreads');
  assert.equal(headingRule!.predicate.expectedValue, 28);
});

test('end-to-end IDML margin and gutter extraction powers partitionDesignEras and calculateStyleDrift margin-shift detection', async () => {
  const bufEra1 = await buildCalibratedMagazineIdml({
    margins: { top: 36, bottom: 36, inside: 48, outside: 36 }, // ~12.7/12.7/16.93/12.7 mm
    gutterPt: 12,
    columnCount: 2,
  });
  const bufEra2 = await buildCalibratedMagazineIdml({
    margins: { top: 54, bottom: 54, inside: 66, outside: 54 }, // ~19.05/19.05/23.28/19.05 mm (>2mm shift!)
    gutterPt: 15,
    columnCount: 2,
  });

  const report1 = await inspectIdmlBuffer(bufEra1, { fileId: 'issue-01', fileName: 'issue-01.idml' });
  const report2 = await inspectIdmlBuffer(bufEra2, { fileId: 'issue-02', fileName: 'issue-02.idml' });

  const feat1 = extractPublicationLayoutFeatures(report1);
  const feat2 = extractPublicationLayoutFeatures(report2);

  // Verify measured margins, live area, gutter, and exact column width
  assert.ok(feat1.aggregateBaselineGeometry.defaultMarginsMm !== null);
  assert.equal(feat1.spreads[0]!.grid.columnCount, 2);
  assert.equal(feat1.spreads[0]!.grid.gutterWidthPt, 12);
  // Frame width = 532 - 40 = 492 -> (492 - 12) / 2 = 240
  assert.equal(feat1.spreads[0]!.grid.columnWidthPt, 240);
  assert.equal(feat2.spreads[0]!.grid.gutterWidthPt, 15);
  // Frame width = 492 -> (492 - 15) / 2 = 238.5
  assert.equal(feat2.spreads[0]!.grid.columnWidthPt, 238.5);

  // partitionDesignEras succeeds with real extracted features and detects the margin shift!
  const eras = partitionDesignEras([feat1, feat2], 'Karabatak', { 'issue-01': 1, 'issue-02': 2 });
  assert.equal(eras.length, 2, 'Margin shift > 2mm must partition into 2 distinct eras');
  const era1 = DesignEraSchema.parse(eras[0]);
  const era2 = DesignEraSchema.parse(eras[1]);

  const drift = calculateStyleDrift(era1, era2);
  assert.equal(drift.geometricShift.marginsChanged, true);
  assert.notEqual(drift.classification, 'identical');
  assert.ok(drift.warnings.some((w) => w.includes('Kenar boşlukları değişti')));

  // Archetypes derived from the extracted IDML carry measured margins and gutter
  const archetypes = deriveLayoutArchetypes(feat1, era1.eraId);
  assert.equal(archetypes.length, 1);
  assert.equal(archetypes[0]!.measurementAvailability?.margins, 'measured');
  assert.equal(archetypes[0]!.grid.gutterWidthPt, 12);
  assert.equal(archetypes[0]!.grid.columnWidthPt, 240);
});
