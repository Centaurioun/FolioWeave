import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  extractPageGeometries,
  extractTypographyHierarchy,
  extractGridStructure,
  extractStoryThreading,
  extractPublicationLayoutFeatures,
  deriveLayoutArchetypes,
  deriveArchetypeFromSpread,
  partitionDesignEras,
  calculateStyleDrift,
  evaluateHardConstraints,
  scoreCandidateArchetype,
} from '../packages/design-dna/src/index.ts';
import { deriveArchetypesFromIdml } from '../packages/issue-planner/src/index.ts';
import {
  SCHEMA_VERSION,
  IdmlSpreadRecordSchema,
  DesignEraSchema,
  type IdmlInspectionReport,
  type ArchetypeRetrievalRequest,
} from '../packages/contracts/src/index.ts';

async function buildIdmlWithMarginsAndMultiStyles(options: {
  includeMargins?: boolean;
  includeTable?: boolean;
  includeFootnote?: boolean;
  includeInterview?: boolean;
} = {}): Promise<Buffer> {
  const {
    includeMargins = true,
    includeTable = false,
    includeFootnote = false,
    includeInterview = false,
  } = options;

  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.adobe.indesign-idml-package', { compression: 'STORE' });
  zip.file(
    'designmap.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="18.0" Self="doc">
  <idPkg:Styles src="Resources/Styles.xml" />
  <idPkg:Spread src="Spreads/Spread_u100.xml" />
  <idPkg:Story src="Stories/Story_u200.xml" />
  <idPkg:Story src="Stories/Story_u201.xml" />
</Document>`
  );

  zip.file(
    'Resources/Styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Styles xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging">
  <RootParagraphStyleGroup Self="rpsg">
    <ParagraphStyle Self="ParagraphStyle/Title" Name="Title" PointSize="28">
      <Properties><AppliedFont type="string">Display Serif</AppliedFont><Leading type="unit">32</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Subhead" Name="Subhead" PointSize="15">
      <Properties><AppliedFont type="string">Display Serif</AppliedFont><Leading type="unit">19</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Section Heading" Name="Section Heading" PointSize="13">
      <Properties><AppliedFont type="string">Sans Bold</AppliedFont><Leading type="unit">16</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Ara Baslik" Name="Ara Baslik" PointSize="12">
      <Properties><AppliedFont type="string">Sans Bold</AppliedFont><Leading type="unit">15</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Resim Alti" Name="Resim Alti" PointSize="8.5">
      <Properties><AppliedFont type="string">Sans Regular</AppliedFont><Leading type="unit">11</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Pullquote" Name="Pullquote" PointSize="14">
      <Properties><AppliedFont type="string">Display Italic</AppliedFont><Leading type="unit">18</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Byline" Name="Byline" PointSize="9">
      <Properties><AppliedFont type="string">Sans Medium</AppliedFont><Leading type="unit">12</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Body" Name="Body" PointSize="10">
      <Properties><AppliedFont type="string">Body Serif</AppliedFont><Leading type="unit">14</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Body First" Name="Body First" PointSize="10">
      <Properties><AppliedFont type="string">Body Serif</AppliedFont><Leading type="unit">14</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Footnote" Name="Footnote" PointSize="7.5">
      <Properties><AppliedFont type="string">Body Serif</AppliedFont><Leading type="unit">9.5</Leading></Properties>
    </ParagraphStyle>
    <ParagraphStyle Self="ParagraphStyle/Soru" Name="Soru" PointSize="10">
      <Properties><AppliedFont type="string">Sans Bold</AppliedFont><Leading type="unit">14</Leading></Properties>
    </ParagraphStyle>
  </RootParagraphStyleGroup>
</idPkg:Styles>`
  );

  const marginXml = includeMargins
    ? `<MarginPreference Top="36" Bottom="42" Left="48" Right="36" ColumnCount="2" ColumnGutter="12" />`
    : '';

  zip.file(
    'Spreads/Spread_u100.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging">
  <Spread Self="u100">
    <Page Self="p1" Name="1" GeometricBounds="0 0 842 595" ItemTransform="1 0 0 1 0 0">
      ${marginXml}
    </Page>
    <Page Self="p2" Name="2" GeometricBounds="0 0 842 595" ItemTransform="1 0 0 1 595 0">
      ${marginXml}
    </Page>
    <TextFrame Self="tf-head" ParentStory="u200" AppliedObjectStyle="ObjectStyle/Title" ItemTransform="1 0 0 1 0 0" GeometricBounds="40 48 90 559">
      <TextFramePreference TextColumnCount="1" />
    </TextFrame>
    <TextFrame Self="tf-body-1" ParentStory="u201" ItemTransform="1 0 0 1 0 0" GeometricBounds="110 48 790 559" NextTextFrame="tf-body-2">
      <TextFramePreference TextColumnCount="2" />
    </TextFrame>
    <TextFrame Self="tf-body-2" ParentStory="u201" ItemTransform="1 0 0 1 595 0" GeometricBounds="110 48 790 559" PreviousTextFrame="tf-body-1">
      <TextFramePreference TextColumnCount="2" />
    </TextFrame>
    <Rectangle Self="img-hero" ItemTransform="1 0 0 1 595 0" GeometricBounds="40 48 340 559">
      <Image Self="img-hero-inner"><Link LinkResourceURI="file:///hero.jpg" /></Image>
    </Rectangle>
  </Spread>
</idPkg:Spread>`
  );

  zip.file(
    'Stories/Story_u200.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging">
  <Story Self="u200">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Title">
      <CharacterStyleRange><Content>Main Feature Headline</Content></CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Subhead">
      <CharacterStyleRange><Content>Editorial deck summary</Content></CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Byline">
      <CharacterStyleRange><Content>By Jane Author</Content></CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
  );

  const extraParagraphs = [
    includeFootnote
      ? `<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Footnote"><CharacterStyleRange><Content>Footnote reference detail.</Content></CharacterStyleRange></ParagraphStyleRange>`
      : '',
    includeTable
      ? `<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Body"><Table Self="tbl-1"><Cell Self="c1"><ParagraphStyleRange><CharacterStyleRange><Content>Cell</Content></CharacterStyleRange></ParagraphStyleRange></Cell></Table></ParagraphStyleRange>`
      : '',
    includeInterview
      ? `<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Soru"><CharacterStyleRange><Content>Soru: Bu tasarım nasıl gelişti?</Content></CharacterStyleRange></ParagraphStyleRange>`
      : '',
  ].join('\n');

  zip.file(
    'Stories/Story_u201.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging">
  <Story Self="u201">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Body First">
      <CharacterStyleRange><Content>Opening paragraph with drop cap styling.</Content></CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Body">
      <CharacterStyleRange><Content>Primary body text flowing across two columns of the magazine spread.</Content></CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Section Heading">
      <CharacterStyleRange><Content>Section Heading</Content></CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Ara Baslik">
      <CharacterStyleRange><Content>Ara Baslik</Content></CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Resim Alti">
      <CharacterStyleRange><Content>Photograph caption text.</Content></CharacterStyleRange>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Pullquote">
      <CharacterStyleRange><Content>Highlighted pullquote from the article.</Content></CharacterStyleRange>
    </ParagraphStyleRange>
    ${extraParagraphs}
  </Story>
</idPkg:Story>`
  );

  return zip.generateAsync({ type: 'nodebuffer' });
}

test('Req 1 & 2: IDML MarginPreference parsing populates additive page margins and live area while staying null when absent', async () => {
  const withMarginsBuf = await buildIdmlWithMarginsAndMultiStyles({ includeMargins: true });
  const report = await inspectIdmlBuffer(withMarginsBuf, {
    fileId: 'issue-margins-1',
    fileName: 'issue-margins-1.idml',
  });

  const spread = report.spreads[0];
  IdmlSpreadRecordSchema.parse(spread);
  assert.deepEqual(spread.pages[0].marginPreference, {
    top: 36,
    bottom: 42,
    left: 48,
    right: 36,
    columnCount: 2,
    columnGutter: 12,
  });

  const features = extractPublicationLayoutFeatures(report);
  const page0 = features.spreads[0].pages[0];
  assert.deepEqual(page0.marginsPt, { top: 36, bottom: 42, inside: 48, outside: 36 });
  assert.ok(page0.marginsMm !== null);
  assert.equal(page0.marginsMm!.top, 12.7);
  assert.deepEqual(page0.liveAreaBounds, { top: 36, left: 48, bottom: 800, right: 559 });
  assert.equal(page0.liveAreaPt2, (595 - 48 - 36) * (842 - 36 - 42));
  assert.equal(page0.columnGutterPt, 12);

  // Legacy report without MarginPreference keeps margins null
  const withoutMarginsBuf = await buildIdmlWithMarginsAndMultiStyles({ includeMargins: false });
  const legacyReport = await inspectIdmlBuffer(withoutMarginsBuf, {
    fileId: 'issue-legacy-1',
    fileName: 'issue-legacy-1.idml',
  });
  assert.equal(legacyReport.spreads[0].pages[0].marginPreference, undefined);
  const legacyFeatures = extractPublicationLayoutFeatures(legacyReport);
  assert.equal(legacyFeatures.spreads[0].pages[0].marginsPt, null);
  assert.equal(legacyFeatures.spreads[0].pages[0].marginsMm, null);
  assert.equal(legacyFeatures.spreads[0].pages[0].liveAreaBounds, null);
  assert.equal(legacyFeatures.spreads[0].pages[0].liveAreaPt2, null);

  // Invalid MarginPreference exceeding page bounds stays null
  const [invalidMarginPage] = extractPageGeometries(
    {
      spreadId: 's-invalid',
      filePath: 'Spreads/S.xml',
      spreadType: 'document-spread',
      pageCount: 1,
      pages: [
        {
          pageId: 'p-bad',
          name: '1',
          appliedMaster: null,
          geometricBounds: { top: 0, left: 0, bottom: 100, right: 100 },
          marginPreference: { top: 60, bottom: 60, left: 10, right: 10 },
        },
      ],
      textFrameIds: [],
      imageFrameIds: [],
    },
    [],
    []
  );
  assert.equal(invalidMarginPage.marginsPt, null);
  assert.equal(invalidMarginPage.liveAreaBounds, null);
});

test('Req 3: partitionDesignEras produces DesignEra entries from measured MarginPreference and degrades gracefully on legacy reports', async () => {
  const buf = await buildIdmlWithMarginsAndMultiStyles({ includeMargins: true });
  const report1 = await inspectIdmlBuffer(buf, { fileId: 'issue-1', fileName: 'issue-1.idml' });
  const eras = partitionDesignEras([report1], 'Test Magazine', { 'issue-1': 1 });
  assert.equal(eras.length, 1);
  const parsedEra = DesignEraSchema.parse(eras[0]);
  assert.ok(parsedEra.baselineGeometry.defaultMarginsMm !== null);
  assert.equal(parsedEra.baselineGeometry.defaultMarginsMm!.top, 12.7);
  assert.equal(parsedEra.baselineGeometry.defaultColumns, 2);
  assert.equal(parsedEra.baselineTypography.primaryBodyFontFamily, 'Body Serif');

  // Legacy report without MarginPreference still partitions with defaultMarginsMm: null
  const legacyBuf = await buildIdmlWithMarginsAndMultiStyles({ includeMargins: false });
  const legacyReport = await inspectIdmlBuffer(legacyBuf, { fileId: 'issue-legacy', fileName: 'issue-legacy.idml' });
  const legacyEras = partitionDesignEras([legacyReport], 'Test Magazine', { 'issue-legacy': 1 });
  assert.equal(legacyEras.length, 1);
  assert.equal(legacyEras[0].baselineGeometry.defaultMarginsMm, null);

  // Style drift between measured and legacy (null margins) eras succeeds without throwing
  const drift = calculateStyleDrift(eras[0], legacyEras[0]);
  assert.equal(drift.geometricShift.marginsChanged, false);
  assert.equal(drift.classification, 'identical');
});

test('Req 4: Multi-style spread selects canonical Body over Body First and populates typography ratios', async () => {
  const buf = await buildIdmlWithMarginsAndMultiStyles({ includeMargins: true });
  const report = await inspectIdmlBuffer(buf, { fileId: 'multi-style', fileName: 'multi-style.idml' });
  const features = extractPublicationLayoutFeatures(report);
  const typo = features.spreads[0].typography;

  assert.equal(typo.primaryBodyFontFamily, 'Body Serif');
  assert.equal(typo.primaryBodyPointSizePt, 10);
  assert.equal(typo.primaryBodyLeadingPt, 14);
  assert.equal(typo.primaryHeadingFontFamily, 'Display Serif');
  assert.equal(typo.primaryHeadingPointSizePt, 28);
  assert.equal(typo.headlineToBodyRatio, 2.8);
  assert.equal(typo.bodyLeadingRatio, 1.4);

  // Story usage weighting: style used in more active stories wins
  const weightedStyles = [
    { styleId: 'p-body-a', name: 'Body', kind: 'paragraph' as const, basedOn: null, fontFamily: 'Minor Serif', pointSize: 11, leading: '15pt' },
    { styleId: 'p-body-b', name: 'Body Main', kind: 'paragraph' as const, basedOn: null, fontFamily: 'Dominant Serif', pointSize: 9.5, leading: '13pt' },
  ];
  const weightedStories = [
    { storyId: 's1', filePath: 's1.xml', characterCount: 100, wordCount: 20, paragraphCount: 1, sampleExcerpt: '', appliedParagraphStyles: ['p-body-a'], appliedCharacterStyles: [], referencedByFrameIds: ['f1'], referencedOnSpreadIds: ['sp1'], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], isActive: true, storyContext: 'document-active' as const, editSafety: 'safe-editable' as const, unsupportedConstructs: [] },
    { storyId: 's2', filePath: 's2.xml', characterCount: 600, wordCount: 120, paragraphCount: 4, sampleExcerpt: '', appliedParagraphStyles: ['p-body-b'], appliedCharacterStyles: [], referencedByFrameIds: ['f2'], referencedOnSpreadIds: ['sp1'], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], isActive: true, storyContext: 'document-active' as const, editSafety: 'safe-editable' as const, unsupportedConstructs: [] },
    { storyId: 's3', filePath: 's3.xml', characterCount: 600, wordCount: 120, paragraphCount: 4, sampleExcerpt: '', appliedParagraphStyles: ['p-body-b'], appliedCharacterStyles: [], referencedByFrameIds: ['f3'], referencedOnSpreadIds: ['sp1'], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], isActive: true, storyContext: 'document-active' as const, editSafety: 'safe-editable' as const, unsupportedConstructs: [] },
  ];
  const weightedFrames = ['f1', 'f2', 'f3'].map((frameId, idx) => ({
    frameId,
    spreadId: 'sp1',
    spreadType: 'document-spread' as const,
    isVisible: true,
    parentStoryId: `s${idx + 1}`,
    parentStoryResolved: true,
    previousFrameId: null,
    nextFrameId: null,
    nestingDepth: 0,
    resolutionConfidence: 'exact' as const,
    bounds: { top: 0, left: 0, bottom: 100, right: 100 },
  }));
  const weightedResult = extractTypographyHierarchy(weightedStories, weightedStyles, weightedFrames);
  assert.equal(weightedResult.primaryBodyFontFamily, 'Dominant Serif');
});

test('Req 5: Mixed 1-col headline + 2-col body spread and 2-col-only spread compute dominant columnCount, columnWidthPt, and asymmetry', () => {
  const pages = extractPageGeometries(
    {
      spreadId: 'sp-grid',
      filePath: 'Spreads/S.xml',
      spreadType: 'document-spread',
      pageCount: 1,
      pages: [
        {
          pageId: 'p1',
          name: '1',
          appliedMaster: null,
          geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 },
          marginPreference: { top: 36, bottom: 42, left: 48, right: 36, columnCount: 2, columnGutter: 12 },
        },
      ],
      textFrameIds: [],
      imageFrameIds: [],
    },
    [],
    []
  );

  const mixedFrames = [
    {
      frameId: 'tf-head',
      spreadId: 'sp-grid',
      spreadType: 'document-spread' as const,
      isVisible: true,
      pageId: 'p1',
      parentStoryId: 's1',
      parentStoryResolved: true,
      previousFrameId: null,
      nextFrameId: null,
      nestingDepth: 0,
      resolutionConfidence: 'exact' as const,
      bounds: { top: 40, left: 48, bottom: 90, right: 559 }, // width 511, area 25,550
      columnCount: 1,
    },
    {
      frameId: 'tf-body',
      spreadId: 'sp-grid',
      spreadType: 'document-spread' as const,
      isVisible: true,
      pageId: 'p1',
      parentStoryId: 's2',
      parentStoryResolved: true,
      previousFrameId: null,
      nextFrameId: null,
      nestingDepth: 0,
      resolutionConfidence: 'exact' as const,
      bounds: { top: 110, left: 48, bottom: 790, right: 559 }, // width 511, area 347,480
      columnCount: 2,
    },
  ];

  const mixedGrid = extractGridStructure(mixedFrames, [], pages);
  assert.equal(mixedGrid.columnCount, 2);
  assert.equal(mixedGrid.gutterWidthPt, 12);
  // (511 - 12) / 2 = 249.5
  assert.equal(mixedGrid.columnWidthPt, 249.5);
  assert.equal(mixedGrid.isAsymmetric, false);

  // 2-column-only spread without gutter still outputs non-null columnWidthPt
  const noGutterPages = [{ ...pages[0], columnGutterPt: null }];
  const twoColOnly = extractGridStructure([mixedFrames[1]], [], noGutterPages);
  assert.equal(twoColOnly.columnCount, 2);
  assert.equal(twoColOnly.columnWidthPt, 255.5);

  // Asymmetric 2-col frames set isAsymmetric: true
  const asymmetricGrid = extractGridStructure(
    [
      mixedFrames[1],
      {
        ...mixedFrames[1],
        frameId: 'tf-sidebar',
        bounds: { top: 110, left: 48, bottom: 400, right: 260 }, // width 212 -> perCol 100 vs 249.5
      },
    ],
    [],
    pages
  );
  assert.equal(asymmetricGrid.isAsymmetric, true);
});

test('Req 6: Null or invalid bounds yield 0 word capacity (unknown in archetype) and valid bounds scale with typography', () => {
  const story = {
    storyId: 's-null',
    filePath: 'Stories/S.xml',
    characterCount: 100,
    wordCount: 20,
    paragraphCount: 1,
    sampleExcerpt: '',
    appliedParagraphStyles: ['Body'],
    appliedCharacterStyles: [],
    referencedByFrameIds: ['tf-null'],
    referencedOnSpreadIds: ['sp-1'],
    referencedByMasterFrameIds: [],
    referencedOnMasterSpreadIds: [],
    isActive: true,
    storyContext: 'document-active' as const,
    editSafety: 'safe-editable' as const,
    unsupportedConstructs: [],
  };
  const nullFrame = {
    frameId: 'tf-null',
    spreadId: 'sp-1',
    spreadType: 'document-spread' as const,
    isVisible: true,
    parentStoryId: 's-null',
    parentStoryResolved: true,
    previousFrameId: null,
    nextFrameId: null,
    nestingDepth: 0,
    resolutionConfidence: 'exact' as const,
    bounds: null,
  };

  const [nullThread] = extractStoryThreading([story], [nullFrame]);
  assert.equal(nullThread.estimatedWordCapacity, 0);
  assert.equal(nullThread.estimatedCharacterCapacity, 0);

  const [page] = extractPageGeometries(
    {
      spreadId: 'sp-1',
      filePath: 'Spreads/S.xml',
      spreadType: 'document-spread',
      pageCount: 1,
      pages: [{ pageId: 'p1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
      textFrameIds: ['tf-null'],
      imageFrameIds: [],
    },
    [],
    []
  );
  const arch = deriveArchetypeFromSpread(
    {
      spreadId: 'sp-1',
      spreadIndex: 0,
      spreadType: 'document-spread',
      pageCount: 1,
      pages: [page],
      grid: { columnCount: null, columnWidthPt: null, gutterWidthPt: null, baselineGridPt: null, baselineGridConformance: null, isAsymmetric: null },
      whitespace: { totalWhitespaceRatio: null, internalLiveAreaWhitespaceRatio: null, marginWhitespaceRatio: null, contentAreaPt2: null },
      typography: { primaryBodyFontFamily: null, primaryBodyPointSizePt: null, primaryBodyLeadingPt: null, primaryHeadingFontFamily: null, primaryHeadingPointSizePt: null, headlineToBodyRatio: null, bodyLeadingRatio: null, detectedRoles: [], appliedParagraphStyles: [], appliedCharacterStyles: [] },
      occupancy: { imageCount: 0, totalImageAreaPt2: 0, imageOccupancyRatio: 0, hasHeroImage: false, frames: [] },
      titleZone: { hasTitle: false, availability: 'no-candidate', titleFrameId: null, pageId: null, verticalZone: null, horizontalZone: null, normalizedCentroid: null, normalizedBounds: null },
      threads: [nullThread],
    },
    'issue-null',
    'issue-null.idml',
    'a'.repeat(64),
    'era-1',
    0
  );
  assert.ok(arch);
  assert.equal(arch.measurementAvailability?.wordCapacity, 'unknown');
  assert.equal(arch.metrics.wordCapacityEstimate, undefined);

  // Typography density scaling: 8pt/11pt holds more words than 12pt/16pt in identical area
  const validFrame = { ...nullFrame, bounds: { top: 0, left: 0, bottom: 500, right: 400 } };
  const [denseThread] = extractStoryThreading([story], [validFrame], { primaryBodyPointSizePt: 8, primaryBodyLeadingPt: 11 });
  const [airyThread] = extractStoryThreading([story], [validFrame], { primaryBodyPointSizePt: 12, primaryBodyLeadingPt: 16 });
  assert.ok(denseThread.estimatedWordCapacity > airyThread.estimatedWordCapacity);
});

test('Req 7: deriveLayoutArchetypes emits structural slots, sets boolean table/footnote flags, and guards interview classification', async () => {
  // 2-thread hero essay spread with tables and footnotes (NO interview signals)
  const essayBuf = await buildIdmlWithMarginsAndMultiStyles({
    includeMargins: true,
    includeTable: true,
    includeFootnote: true,
    includeInterview: false,
  });
  const essayReport = await inspectIdmlBuffer(essayBuf, { fileId: 'essay-rich', fileName: 'essay-rich.idml' });
  const essayFeatures = extractPublicationLayoutFeatures(essayReport);
  const [essayArch] = deriveLayoutArchetypes(essayFeatures, 'era-2026');

  assert.ok(essayArch);
  assert.notEqual(essayArch.contentRole, 'interview', '2-thread hero essay must not be misclassified as interview');

  const slotRoles = new Set(essayArch.slots.map((s) => s.role));
  for (const expectedRole of ['headline', 'body-flow', 'subtitle', 'byline', 'pullquote', 'caption', 'footnote-zone', 'table-zone', 'hero-image']) {
    assert.ok(slotRoles.has(expectedRole as never), `Expected slot role "${expectedRole}" in derived archetype`);
  }
  assert.equal(essayArch.hardConstraints.supportsTables, true);
  assert.equal(essayArch.hardConstraints.supportsFootnotes, true);

  // Retrieval hard filter and structural scoring succeed for manuscript with tables, footnotes, subtitle, byline, pullquote
  const approvedArch = {
    ...essayArch,
    status: 'approved' as const,
    provenance: { ...essayArch.provenance, measurementConfidence: 0.9, reviewLifecycleStatus: 'approved' as const },
  };
  const request: ArchetypeRetrievalRequest = {
    schemaVersion: SCHEMA_VERSION,
    requestId: 'req-rich',
    targetDesignEraId: 'era-2026',
    editorialContentRole: essayArch.contentRole,
    manuscriptMetrics: {
      wordCount: approvedArch.softConstraints.optimalWords ?? 1000,
      characterCount: (approvedArch.softConstraints.optimalWords ?? 1000) * 6,
      paragraphCount: 15,
      imageCount: 1,
      tableCount: 1,
      footnoteCount: 2,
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
  const filterEval = evaluateHardConstraints(approvedArch, request);
  assert.equal(filterEval.passed, true, `Expected hard filter pass, got: ${filterEval.reason?.disqualificationDetail}`);
  const scored = scoreCandidateArchetype(approvedArch, request);
  assert.equal(scored.factorBreakdown.structuralFit.score, 1.0);

  // Spread WITHOUT tables or footnotes sets explicit false (not undefined)
  const plainBuf = await buildIdmlWithMarginsAndMultiStyles({ includeMargins: true });
  const plainReport = await inspectIdmlBuffer(plainBuf, { fileId: 'plain', fileName: 'plain.idml' });
  const [plainArch] = deriveLayoutArchetypes(extractPublicationLayoutFeatures(plainReport), 'era-2026');
  assert.equal(plainArch.hardConstraints.supportsTables, false);
  assert.equal(plainArch.hardConstraints.supportsFootnotes, false);

  // Explicit interview/Q&A signal classifies as interview
  const interviewBuf = await buildIdmlWithMarginsAndMultiStyles({ includeMargins: true, includeInterview: true });
  const interviewReport = await inspectIdmlBuffer(interviewBuf, { fileId: 'interview', fileName: 'interview.idml' });
  const [interviewArch] = deriveLayoutArchetypes(extractPublicationLayoutFeatures(interviewReport), 'era-2026');
  assert.equal(interviewArch.contentRole, 'interview');
});

test('Req 8: deriveArchetypesFromIdml retains body alongside headline/caption and infers coherent contentRole', async () => {
  const buf = await buildIdmlWithMarginsAndMultiStyles({ includeMargins: true, includeTable: true, includeFootnote: true });
  const report = await inspectIdmlBuffer(buf, { fileId: 'planner-rich', fileName: 'planner-rich.idml' });
  const [candidate] = deriveArchetypesFromIdml(report);

  assert.ok(candidate);
  assert.ok(candidate.expectedSlots.includes('body'), 'Expected body slot alongside headline and caption');
  assert.ok(candidate.expectedSlots.includes('headline'));
  assert.ok(candidate.expectedSlots.includes('caption'));
  assert.ok(candidate.expectedSlots.includes('footnote'));
  assert.ok(candidate.expectedSlots.includes('table'));
  assert.equal(candidate.contentRole, 'essay');

  // Interview spread infers interview role
  const interviewBuf = await buildIdmlWithMarginsAndMultiStyles({ includeMargins: true, includeInterview: true });
  const interviewReport = await inspectIdmlBuffer(interviewBuf, { fileId: 'planner-int', fileName: 'planner-int.idml' });
  const [interviewCandidate] = deriveArchetypesFromIdml(interviewReport);
  assert.equal(interviewCandidate.contentRole, 'interview');

  // Unclassified text frame alongside a headline frame retains body
  const mixedUnclassifiedReport: IdmlInspectionReport = {
    ...report,
    stories: [
      { ...report.stories[0], storyId: 'st-title', appliedParagraphStyles: ['Title'], unsupportedConstructs: [] },
      { ...report.stories[1], storyId: 'st-plain', appliedParagraphStyles: ['Custom Editorial Prose'], unsupportedConstructs: [] },
    ],
    textFrames: [
      { ...report.textFrames[0], frameId: 'f-title', parentStoryId: 'st-title' },
      { ...report.textFrames[1], frameId: 'f-plain', parentStoryId: 'st-plain' },
    ],
    imageFrames: [],
  };
  const [mixedCandidate] = deriveArchetypesFromIdml(mixedUnclassifiedReport);
  assert.ok(mixedCandidate.expectedSlots.includes('headline'));
  assert.ok(mixedCandidate.expectedSlots.includes('body'));
});
