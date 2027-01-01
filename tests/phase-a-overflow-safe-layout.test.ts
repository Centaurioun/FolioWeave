import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  TypographyMutationError,
  analyzeStoryFlows,
  assertTypographyUnchanged,
  computeOverflowFrameAssignmentsHash,
  computeOverflowSourceTextHash,
  estimateFrameCapacity,
  segmentGraphemeClusters,
  solveOverflowLayout,
  splitOversizedToken,
  verifySourceTextBijection,
  wrapTextPreservingExactCharacters,
  type EditorialFlowBlock,
  type FrameFlowAssignment,
  type LayoutFrameGeometry,
  type OverflowExpansionPolicy,
  type TypographyLockSpec,
} from '../packages/story-flow/src/index.ts';
import {
  allocateMultiFrameSlots,
  composeIdmlStories,
  composeMultiFrameIdmlFromOverflowLayout,
  composeMultiFrameIdmlPackage,
  extractStoryParagraphsFromXml,
  validateOverflowLayoutBinding,
} from '../packages/idml-core/src/composer/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/index.ts';
import {
  FIXED_ZIP_DATE,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { estimateFrameAwarePageFit } from '../packages/issue-planner/src/page-fit.ts';
import {
  DocxPlacementError,
  placeDocxIntoNativeStory,
  validateOverflowLayoutBeforePlacement,
} from '../packages/native-bridge/src/story-placement-service.ts';

function sha256(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function makeBaseFrame(overrides: Partial<LayoutFrameGeometry> = {}): LayoutFrameGeometry {
  return {
    frameId: 'tf_headline_12',
    pageIndex: 0,
    pageId: 'p12',
    spreadId: 'u101',
    widthPt: 220,
    heightPt: 140,
    columnCount: 1,
    columnGutterPt: 12,
    ...overrides,
  };
}

function makeBasePolicy(overrides: Partial<OverflowExpansionPolicy> = {}): OverflowExpansionPolicy {
  return {
    allowFrameExpansion: false,
    allowPageExpansion: false,
    maxContinuationFrames: 0,
    maxContinuationPages: 0,
    targetPageBudget: 1,
    templatePageGeometry: {
      pageWidthPt: 595,
      pageHeightPt: 842,
      frameWidthPt: 220,
      frameHeightPt: 140,
      columnCount: 1,
      columnGutterPt: 12,
    },
    ...overrides,
  };
}

function makeTurkishFeatureBlocks(): EditorialFlowBlock[] {
  return [
    {
      sourceBlockId: 'b-headline',
      orderIndex: 0,
      role: 'headline',
      text: 'İstanbul’un Eski Matbaalarında Yeni Tipografi Arayışları',
      styleName: 'Baslik_Ana',
      headingLevel: 1,
    },
    {
      sourceBlockId: 'b-byline',
      orderIndex: 1,
      role: 'byline',
      text: 'Hazırlayan: Çağla Şahin — Özel Dosya',
      styleName: 'Spot_Giris',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b-body-1',
      orderIndex: 2,
      role: 'body',
      text: '«Harflerin düzeni» yalnız estetik bir tercih değil; okurun gözünü yormadan anlamı taşıyan sessiz bir mimaridir. Cağaloğlu’ndaki köklü atölyelerde ğ, ş, ı, İ, ö, ü ve ç harflerinin dengesi özenle korunur.',
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b-quote',
      orderIndex: 3,
      role: 'pullQuote',
      text: '“Doğru satır aralığı, düşüncenin sayfada nefes almasını sağlar.”',
      styleName: 'Spot_Giris',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b-heading-2',
      orderIndex: 4,
      role: 'heading',
      text: 'Sayısal Dizgide Ölçülü Çoklu Çerçeve Akışı',
      styleName: 'Baslik_Ana',
      headingLevel: 2,
    },
    {
      sourceBlockId: 'b-body-2',
      orderIndex: 5,
      role: 'body',
      text: 'Uzun metinler tek bir çerçeveye sıkıştırılmamalı; tasarım şablonunun izin verdiği bağlı çerçevelere ve devam sayfalarına tipografi bozulmadan aktarılmalıdır. Bu yaklaşım taşma riskini yapısal düzeyde görünür kılar.',
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b-body-3',
      orderIndex: 6,
      role: 'body',
      text: 'Okur\u00A0deneyimi için noktalama işaretleri — tırnaklar, tireler ve yumuşak\u00ADtireler — kaynak metindeki özgün konumlarında eksiksiz biçimde korunur. Hiçbir paragraf sessizce kırpılmaz veya yeniden yazılmaz.',
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
  ];
}

// ---------------------------------------------------------------------------
// Criterion 1: Exact source-text preservation (zero NFC/NFD rewrite, no trim)
// ---------------------------------------------------------------------------
test('C1: exact Unicode codepoint preservation with zero NFC/NFD rewrite or trimming', async () => {
  const nfdCombined = '  I\u0307stanbul  ve  i\u0307nsanlık\t—  çift  boşluk  ';
  const nfcPrecomposed = '  İstanbul ve insanlık\t— çift boşluk  ';
  assert.notEqual(nfdCombined, nfcPrecomposed);

  const blocks: EditorialFlowBlock[] = [
    {
      sourceBlockId: 'b-nfd',
      orderIndex: 0,
      role: 'body',
      text: nfdCombined,
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b-nfc',
      orderIndex: 1,
      role: 'body',
      text: nfcPrecomposed,
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
  ];

  const sourceConcat = blocks.map((b) => b.text).join('');
  const result = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [makeBaseFrame({ heightPt: 260 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy({
      allowFrameExpansion: true,
      allowPageExpansion: true,
      maxContinuationFrames: 2,
      maxContinuationPages: 2,
      targetPageBudget: 3,
    }),
  });

  assert.equal(result.status, 'fit');
  assert.equal(result.hasOverset, false);
  const placedConcat = result.frameAssignments.map((f) => f.assignedText).join('');
  assert.equal(placedConcat, sourceConcat);
  assert.equal(sha256(placedConcat), sha256(sourceConcat));
  assert.equal(placedConcat.includes('i\u0307'), true);
  assert.equal(placedConcat.includes('I\u0307'), true);

  // Round-trip through multi-frame IDML Story XML
  let sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const sourceWithCustomPath = await JSZip.loadAsync(sourceIdml);
  const originalSpreadXml = await sourceWithCustomPath.file('Spreads/Spread_u101.xml')!.async('string');
  const customPathXml = `<Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray><PathPointType Anchor="0 0" LeftDirection="0 0" RightDirection="0 0"/><PathPointType Anchor="0 124" LeftDirection="0 124" RightDirection="0 124"/><PathPointType Anchor="62 196" LeftDirection="62 196" RightDirection="62 196"/><PathPointType Anchor="124 124" LeftDirection="124 124" RightDirection="124 124"/></PathPointArray></GeometryPathType></PathGeometry></Properties>`;
  sourceWithCustomPath.file('Spreads/Spread_u101.xml', originalSpreadXml.replace(
    '<TextFramePreference TextColumnCount="1"/>',
    `<TextFramePreference TextColumnCount="1"/>${customPathXml}`,
  ));
  sourceIdml = await sourceWithCustomPath.generateAsync({ type: 'nodebuffer' });
  const composed = await composeMultiFrameIdmlPackage({
    source: sourceIdml,
    storyId: 'u201',
    paragraphs: [
      { text: nfdCombined, paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
      { text: nfcPrecomposed, paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
    frames: [
      { frameId: 'tf_headline_12', spreadId: 'u101', pageId: 'p12' },
    ],
  });

  assert.equal(composed.extractedParagraphs[0]?.text, nfdCombined);
  assert.equal(composed.extractedParagraphs[1]?.text, nfcPrecomposed);
  assert.equal(sha256(composed.extractedText), sha256(`${nfdCombined}\n${nfcPrecomposed}`));
  const outputZip = await JSZip.loadAsync(composed.buffer);
  const outputSpreadXml = await outputZip.file('Spreads/Spread_u101.xml')!.async('string');
  assert.ok(outputSpreadXml.includes(customPathXml), 'existing custom PathGeometry remains unchanged when the slot omits geometricBounds');
});

// ---------------------------------------------------------------------------
// Criterion 2: Stable story/thread ordering, no cycles or ambiguous links
// ---------------------------------------------------------------------------
test('C2: analyzeStoryFlows verifies emitted chain and solver rejects cyclic/ambiguous links', async () => {
  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const baseReport = await inspectIdmlBuffer(sourceIdml, {
    fileId: 'base',
    fileName: 'minimal.idml',
  });
  const slots = allocateMultiFrameSlots({
    report: baseReport,
    existingFrameIds: ['tf_headline_12'],
    newFrameCount: 2,
    templatePageBounds: [0, 0, 842, 595],
    templateFrameBounds: [36, 36, 400, 300],
    oneFramePerNewSpread: true,
  });

  const composed = await composeMultiFrameIdmlPackage({
    source: sourceIdml,
    storyId: 'u201',
    paragraphs: [
      { text: 'Birinci paragraf.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
      { text: 'İkinci paragraf.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
    frames: slots,
  });

  const outReport = await inspectIdmlBuffer(composed.buffer, {
    fileId: 'out',
    fileName: 'out.idml',
  });
  const flows = analyzeStoryFlows(outReport);
  const targetFlow = flows.find((f) => f.storyId === 'u201');
  assert.ok(targetFlow);
  assert.equal(targetFlow.status, 'verified-structural-chain');
  assert.deepEqual(
    targetFlow.orderedFrameIds,
    slots.map((s) => s.frameId)
  );
  assert.equal(targetFlow.nativeLayoutVerified, false);

  // Cyclic links rejected by solver
  const f1 = makeBaseFrame({ frameId: 'f1' });
  const f2 = makeBaseFrame({ frameId: 'f2' });
  const cyclic = solveOverflowLayout({
    storyId: 'u201',
    blocks: makeTurkishFeatureBlocks().slice(0, 2),
    initialFrames: [f1, f2],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy(),
    existingLinks: [
      { frameId: 'f1', previousFrameId: 'f2', nextFrameId: 'f2' },
      { frameId: 'f2', previousFrameId: 'f1', nextFrameId: 'f1' },
    ],
  });
  assert.equal(cyclic.status, 'overflow-refused');
  assert.equal(cyclic.hasOverset, true);
  assert.equal(cyclic.threadCheck.status, 'invalid');
  assert.ok(cyclic.diagnostics.some((d) => d.code === 'CYCLIC_OR_AMBIGUOUS_THREAD'));

  // Multiple heads (ambiguous thread) rejected by solver
  const ambiguous = solveOverflowLayout({
    storyId: 'u201',
    blocks: makeTurkishFeatureBlocks().slice(0, 2),
    initialFrames: [f1, f2],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy(),
    existingLinks: [
      { frameId: 'f1', previousFrameId: null, nextFrameId: null },
      { frameId: 'f2', previousFrameId: null, nextFrameId: null },
    ],
  });
  assert.equal(ambiguous.status, 'overflow-refused');
  assert.equal(ambiguous.hasOverset, true);
  assert.equal(ambiguous.threadCheck.status, 'invalid');
  assert.ok(ambiguous.diagnostics.some((d) => d.code === 'CYCLIC_OR_AMBIGUOUS_THREAD'));
});

// ---------------------------------------------------------------------------
// Criterion 3: Multi-frame continuation on same spread with reciprocal links
// ---------------------------------------------------------------------------
test('C3: multi-frame continuation on same spread creates reciprocal frame links', async () => {
  const blocks = makeTurkishFeatureBlocks();
  const result = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [makeBaseFrame({ widthPt: 220, heightPt: 110 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy({
      allowFrameExpansion: true,
      allowPageExpansion: false,
      maxContinuationFrames: 6,
      maxContinuationPages: 0,
      targetPageBudget: 1,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 220,
        frameHeightPt: 110,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });

  assert.equal(result.status, 'fit');
  assert.equal(result.hasOverset, false);
  assert.equal(result.totalPagesUsed, 1);
  assert.ok(result.totalFramesUsed >= 2);
  assert.equal(result.generatedPages.length, 0);

  // Verify reciprocal links in solver output
  for (let i = 0; i < result.frameAssignments.length; i++) {
    const f = result.frameAssignments[i]!;
    assert.equal(f.spreadId, 'u101');
    assert.equal(f.previousFrameId, i === 0 ? null : result.frameAssignments[i - 1]!.frameId);
    assert.equal(
      f.nextFrameId,
      i === result.frameAssignments.length - 1 ? null : result.frameAssignments[i + 1]!.frameId
    );
  }

  // Same-spread multi-frame IDML composition
  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const composed = await composeMultiFrameIdmlPackage({
    source: sourceIdml,
    storyId: 'u201',
    paragraphs: blocks.map((b) => ({
      text: b.text,
      paragraphStyleId: 'ParagraphStyle/Govde_Metin',
    })),
    frames: [
      { frameId: 'tf_headline_12', spreadId: 'u101', pageId: 'p12' },
      {
        frameId: 'tf_cont_same_spread_1',
        spreadId: 'u101',
        pageId: 'p12',
        geometricBounds: [180, 36, 360, 260],
      },
      {
        frameId: 'tf_cont_same_spread_2',
        spreadId: 'u101',
        pageId: 'p13',
        geometricBounds: [36, 330, 360, 560],
      },
    ],
  });

  assert.equal(composed.storyFlowStatus, 'verified-structural-chain');
  assert.equal(composed.addedSpreadPaths.length, 0);
  assert.deepEqual(composed.spreadIds, ['u101']);
  assert.deepEqual(composed.orderedFrameIds, [
    'tf_headline_12',
    'tf_cont_same_spread_1',
    'tf_cont_same_spread_2',
  ]);
});

// ---------------------------------------------------------------------------
// Criterion 4: Multi-page continuation & designmap.xml spread registration
// ---------------------------------------------------------------------------
test('C4: multi-page continuation registers spreads in designmap.xml and resolves pages unambiguously', async () => {
  const blocks = makeTurkishFeatureBlocks();
  const result = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [makeBaseFrame({ widthPt: 220, heightPt: 110 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy({
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages: 5,
      targetPageBudget: 6,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 220,
        frameHeightPt: 110,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });

  assert.equal(result.status, 'fit');
  assert.equal(result.hasOverset, false);
  assert.ok(result.totalPagesUsed >= 2);
  assert.ok(result.generatedPages.length >= 1);

  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const baseReport = await inspectIdmlBuffer(sourceIdml, {
    fileId: 'base',
    fileName: 'minimal.idml',
  });
  const slots = allocateMultiFrameSlots({
    report: baseReport,
    existingFrameIds: ['tf_headline_12'],
    newFrameCount: result.generatedPages.length,
    templatePageBounds: [0, 0, 842, 595],
    templateFrameBounds: [36, 36, 400, 300],
    oneFramePerNewSpread: true,
  });

  const composed = await composeMultiFrameIdmlPackage({
    source: sourceIdml,
    storyId: 'u201',
    paragraphs: blocks.map((b) => ({
      text: b.text,
      paragraphStyleId: 'ParagraphStyle/Govde_Metin',
    })),
    frames: slots,
  });

  assert.equal(composed.addedSpreadPaths.length, result.generatedPages.length);
  const zip = await JSZip.loadAsync(composed.buffer);
  const designMapXml = await zip.file('designmap.xml')!.async('string');
  for (const spreadPath of composed.addedSpreadPaths) {
    assert.ok(
      designMapXml.includes(`<idPkg:Spread src="${spreadPath}"`),
      `designmap.xml must register ${spreadPath}`
    );
  }

  const outReport = await inspectIdmlBuffer(composed.buffer, {
    fileId: 'out',
    fileName: 'multipage.idml',
  });
  for (const frameId of composed.orderedFrameIds) {
    const tf = outReport.textFrames.find((f) => f.frameId === frameId);
    assert.ok(tf, `Frame ${frameId} missing`);
    assert.ok(tf.pageId, `Frame ${frameId} must resolve to a page`);
    assert.notEqual(tf.geometry?.pageAssignment?.status, 'ambiguous');
  }
});

test('R17 regression: paragraph marks and page-local frame paths survive non-zero page and spread origins', async () => {
  const sourceZip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('minimal-valid'));
  const spreadPath = 'Spreads/Spread_u101.xml';
  const spreadXml = await sourceZip.file(spreadPath)!.async('string');
  const positionedSpreadXml = spreadXml
    .replace('<Spread Self="u101">', '<Spread Self="u101" ItemTransform="1 0 0 1 100 50">')
    .replace(
      '<Page Self="p13" Name="13" AppliedMaster="u_master_A" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"/>',
      '<Page Self="p13" Name="13" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 595.28 12"/>',
    );
  assert.notEqual(positionedSpreadXml, spreadXml);
  sourceZip.file(spreadPath, positionedSpreadXml);
  const source = await sourceZip.generateAsync({ type: 'nodebuffer' });

  const composed = await composeMultiFrameIdmlPackage({
    source,
    storyId: 'u201',
    paragraphs: [
      { text: 'Birinci', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
      { text: 'İkinci', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
    frames: [
      { frameId: 'tf_headline_12', spreadId: 'u101', pageId: 'p12' },
      { frameId: 'tf_r17_geom', spreadId: 'u101', pageId: 'p13', geometricBounds: [40, 60, 140, 260] },
    ],
  });
  const outputZip = await JSZip.loadAsync(composed.buffer);
  const outputSpread = await outputZip.file(spreadPath)!.async('string');
  const frameXml = outputSpread.match(/<TextFrame Self="tf_r17_geom"[\s\S]*?<\/TextFrame>/)?.[0];
  assert.ok(frameXml, 'generated frame is present');
  assert.match(frameXml, /GeometricBounds="0 0 100 200"/);
  assert.match(frameXml, /ItemTransform="1 0 0 1 655\.28 52"/);
  assert.match(frameXml, /<GeometryPathType PathOpen="false"><PathPointArray>/);
  assert.equal((frameXml.match(/<PathPointType /g) ?? []).length, 4);
  const report = await inspectIdmlBuffer(composed.buffer, { fileId: 'r17-geometry', fileName: 'r17-geometry.idml' });
  const frame = report.textFrames.find((item) => item.frameId === 'tf_r17_geom')!;
  assert.deepEqual(frame.worldBounds, { top: 52, left: 655.28, bottom: 152, right: 855.28 });
  // Frame coordinates are spread-local; the parent Spread ItemTransform is
  // the final mapping into document coordinates and must remain intact.
  const documentBounds = {
    top: frame.worldBounds!.top + 50,
    left: frame.worldBounds!.left + 100,
    bottom: frame.worldBounds!.bottom + 50,
    right: frame.worldBounds!.right + 100,
  };
  assert.deepEqual(documentBounds, { top: 102, left: 755.28, bottom: 202, right: 955.28 });
  assert.equal(report.stories.find((item) => item.storyId === 'u201')?.paragraphCount, 2);

  const storyXml = await outputZip.file('Stories/Story_u201.xml')!.async('string');
  assert.equal((storyXml.match(/<Br\/>/g) ?? []).length, 1, 'N paragraphs have N-1 paragraph marks');
  assert.deepEqual(extractStoryParagraphsFromXml(storyXml).map((paragraph) => paragraph.text), ['Birinci', 'İkinci']);
  const missingSeparator = storyXml.replace('<Br/>', '');
  assert.throws(() => extractStoryParagraphsFromXml(missingSeparator), /missing.*<Br\/>/i);
  const duplicateMarks = storyXml.replace('<Br/>', '<Br/><Br/>');
  assert.deepEqual(extractStoryParagraphsFromXml(duplicateMarks).map((paragraph) => paragraph.text), ['Birinci', '', 'İkinci']);

  const malformedZip = await JSZip.loadAsync(composed.buffer);
  malformedZip.file(spreadPath, outputSpread.replace('Anchor="0 0"', 'Anchor="bad"'));
  const malformedReport = await inspectIdmlBuffer(await malformedZip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'r17-malformed-path', fileName: 'r17-malformed-path.idml',
  });
  assert.equal(malformedReport.textFrames.find((item) => item.frameId === 'tf_r17_geom')?.worldBounds, null);
});

// ---------------------------------------------------------------------------
// Criterion 5: No duplicated or missing paragraphs (verifySourceTextBijection)
// ---------------------------------------------------------------------------
test('C5: verifySourceTextBijection enforces 1:1 block fidelity and detects defects', () => {
  const blocks = makeTurkishFeatureBlocks();
  const result = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [makeBaseFrame({ widthPt: 220, heightPt: 110 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy({
      allowFrameExpansion: true,
      allowPageExpansion: true,
      maxContinuationFrames: 6,
      maxContinuationPages: 3,
      targetPageBudget: 4,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 220,
        frameHeightPt: 110,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });

  assert.equal(result.fidelityCheck.exactMatch, true);
  assert.deepEqual(result.fidelityCheck.missingBlockIds, []);
  assert.deepEqual(result.fidelityCheck.duplicatedBlockIds, []);
  assert.deepEqual(result.fidelityCheck.reorderedBlockIds, []);
  assert.deepEqual(result.fidelityCheck.mismatchedBlockIds, []);
  assert.equal(result.fidelityCheck.silentDrops, 0);

  // Negative check: drop a block
  const dropped: FrameFlowAssignment[] = result.frameAssignments.map((f) => ({
    ...f,
    segments: f.segments.filter((s) => s.sourceBlockId !== 'b-body-3'),
  }));
  const droppedCheck = verifySourceTextBijection(blocks, dropped);
  assert.equal(droppedCheck.exactMatch, false);
  assert.deepEqual(droppedCheck.missingBlockIds, ['b-body-3']);
  assert.equal(droppedCheck.silentDrops, 1);

  // Negative check: duplicate a segment
  const firstSeg = result.frameAssignments[0]!.segments[0]!;
  const duplicated: FrameFlowAssignment[] = result.frameAssignments.map((f, idx) =>
    idx === 0 ? { ...f, segments: [firstSeg, ...f.segments] } : f
  );
  const dupCheck = verifySourceTextBijection(blocks, duplicated);
  assert.equal(dupCheck.exactMatch, false);
  assert.ok(dupCheck.duplicatedBlockIds.includes(firstSeg.sourceBlockId));
});

// ---------------------------------------------------------------------------
// Criterion 6: No unauthorized typography changes
// ---------------------------------------------------------------------------
test('C6: typography lock rejects mutations and IDML preserves Resources/Styles.xml byte-identically', async () => {
  const base = DEFAULT_TURKISH_TYPOGRAPHY_LOCK;
  const mutations: Array<[string, TypographyLockSpec]> = [
    ['fontSizePt', { ...base, fontSizePt: 9.5 }],
    ['leadingPt', { ...base, leadingPt: 12 }],
    ['marginsPt.top', { ...base, marginsPt: { ...base.marginsPt, top: 20 } }],
    ['insetPt.left', { ...base, insetPt: { ...base.insetPt, left: 4 } }],
    ['paragraphSpaceBeforePt', { ...base, paragraphSpaceBeforePt: 2 }],
    ['paragraphSpaceAfterPt', { ...base, paragraphSpaceAfterPt: 4 }],
    ['tracking', { ...base, tracking: -10 }],
    ['horizontalScale', { ...base, horizontalScale: 0.95 }],
    ['avgCharWidthRatio', { ...base, avgCharWidthRatio: 0.45 }],
  ];

  for (const [label, mutated] of mutations) {
    assert.throws(
      () => assertTypographyUnchanged(base, mutated),
      (err: unknown) =>
        err instanceof TypographyMutationError &&
        err.code === 'TYPOGRAPHY_MUTATION_FORBIDDEN' &&
        err.mutations.some((m) => m.startsWith(label))
    );

    const refused = solveOverflowLayout({
      storyId: 'u201',
      blocks: makeTurkishFeatureBlocks().slice(0, 2),
      initialFrames: [makeBaseFrame()],
      typography: base,
      proposedTypography: mutated,
      policy: makeBasePolicy(),
    });
    assert.equal(refused.status, 'overflow-refused');
    assert.equal(refused.hasOverset, true);
    assert.equal(refused.typographyCheck.unchanged, false);
    assert.ok(refused.diagnostics.some((d) => d.code === 'TYPOGRAPHY_MUTATION_FORBIDDEN'));
  }

  // IDML Styles.xml byte-identity & style preservation
  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const composed = await composeMultiFrameIdmlPackage({
    source: sourceIdml,
    storyId: 'u201',
    paragraphs: [
      {
        text: 'Başlık metni',
        paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
        characterStyleId: 'CharacterStyle/Konusmaci_Kalin',
      },
      {
        text: 'Gövde metni',
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        characterStyleId: 'CharacterStyle/Vurgu_Italik',
      },
    ],
    frames: [{ frameId: 'tf_headline_12', spreadId: 'u101', pageId: 'p12' }],
  });

  const beforeZip = await JSZip.loadAsync(sourceIdml);
  const afterZip = await JSZip.loadAsync(composed.buffer);
  const beforeStyles = await beforeZip.file('Resources/Styles.xml')!.async('nodebuffer');
  const afterStyles = await afterZip.file('Resources/Styles.xml')!.async('nodebuffer');
  assert.ok(beforeStyles.equals(afterStyles));

  const afterStoryXml = await afterZip.file('Stories/Story_u201.xml')!.async('string');
  const extracted = extractStoryParagraphsFromXml(afterStoryXml);
  assert.equal(extracted[0]?.paragraphStyleId, 'ParagraphStyle/Baslik_Ana');
  assert.equal(extracted[0]?.characterStyleId, 'CharacterStyle/Konusmaci_Kalin');
  assert.equal(extracted[1]?.paragraphStyleId, 'ParagraphStyle/Govde_Metin');
  assert.equal(extracted[1]?.characterStyleId, 'CharacterStyle/Vurgu_Italik');
});

// ---------------------------------------------------------------------------
// Criterion 7: Deterministic output for identical inputs
// ---------------------------------------------------------------------------
test('C7: deterministic output across repeated solver, composer, and fixture builds', async () => {
  const blocks = makeTurkishFeatureBlocks();
  const policy = makeBasePolicy({
    allowFrameExpansion: true,
    allowPageExpansion: true,
    maxContinuationFrames: 2,
    maxContinuationPages: 3,
    targetPageBudget: 4,
    templatePageGeometry: {
      pageWidthPt: 595,
      pageHeightPt: 842,
      frameWidthPt: 220,
      frameHeightPt: 110,
      columnCount: 1,
      columnGutterPt: 12,
    },
  });

  const run1 = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [makeBaseFrame({ widthPt: 220, heightPt: 110 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy,
  });
  const run2 = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [makeBaseFrame({ widthPt: 220, heightPt: 110 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy,
  });
  assert.equal(JSON.stringify(run1), JSON.stringify(run2));

  // Synthetic fixtures byte-identity (FIXED_ZIP_DATE)
  const idmlA = await buildSyntheticIdmlBuffer('minimal-valid');
  const idmlB = await buildSyntheticIdmlBuffer('minimal-valid');
  assert.equal(sha256(idmlA), sha256(idmlB));

  const docxA = await buildSyntheticDocxBuffer('simple-article');
  const docxB = await buildSyntheticDocxBuffer('simple-article');
  assert.equal(sha256(docxA), sha256(docxB));

  const idmlZip = await JSZip.loadAsync(idmlA);
  for (const entry of Object.values(idmlZip.files)) {
    assert.equal(entry.date.getTime(), FIXED_ZIP_DATE.getTime());
  }

  // Multi-frame IDML composer byte-identity
  const baseReport = await inspectIdmlBuffer(idmlA, { fileId: 'b', fileName: 'b.idml' });
  const slots = allocateMultiFrameSlots({
    report: baseReport,
    existingFrameIds: ['tf_headline_12'],
    newFrameCount: 2,
    templatePageBounds: [0, 0, 842, 595],
    templateFrameBounds: [36, 36, 400, 300],
  });
  const comp1 = await composeMultiFrameIdmlPackage({
    source: idmlA,
    storyId: 'u201',
    paragraphs: blocks.map((b) => ({ text: b.text, paragraphStyleId: 'ParagraphStyle/Govde_Metin' })),
    frames: slots,
  });
  const comp2 = await composeMultiFrameIdmlPackage({
    source: idmlB,
    storyId: 'u201',
    paragraphs: blocks.map((b) => ({ text: b.text, paragraphStyleId: 'ParagraphStyle/Govde_Metin' })),
    frames: slots,
  });
  assert.equal(comp1.outputSha256, comp2.outputSha256);
  assert.ok(comp1.buffer.equals(comp2.buffer));
});

// ---------------------------------------------------------------------------
// Criterion 8: Turkish characters, punctuation, and grapheme-cluster wrapping
// ---------------------------------------------------------------------------
test('C8: Turkish characters, punctuation, NBSP, soft hyphen, and grapheme-safe oversized tokens', async () => {
  const sample =
    'ğĞıİöÖşŞüÜçÇ — “Alıntı”, ‘tek’, «guillemet», yıl–ay… T.C.\u00A0İçişleri yumuşak\u00ADtire i\u0307stanbul';
  const wrapped = wrapTextPreservingExactCharacters(sample, 18);
  assert.equal(wrapped.map((l) => l.text).join(''), sample);

  // Oversized indivisible token containing combining dot above and surrogate pair
  const oversized = 'i\u0307şğüöçİI😀i\u0307şğüöç';
  const chunks = splitOversizedToken(oversized, 4);
  assert.equal(chunks.map((c) => c.text).join(''), oversized);
  for (const chunk of chunks) {
    assert.ok(!/^\p{M}/u.test(chunk.text), 'Chunk must never start with a detached combining mark');
    assert.ok(
      segmentGraphemeClusters(chunk.text).length <= 4,
      'Each chunk respects max grapheme clusters per line'
    );
  }

  // Round-trip through IDML Story XML
  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const composed = await composeMultiFrameIdmlPackage({
    source: sourceIdml,
    storyId: 'u201',
    paragraphs: [
      { text: sample, paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
      { text: oversized, paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
    frames: [{ frameId: 'tf_headline_12', spreadId: 'u101', pageId: 'p12' }],
  });
  assert.equal(composed.extractedParagraphs[0]?.text, sample);
  assert.equal(composed.extractedParagraphs[1]?.text, oversized);
});

// ---------------------------------------------------------------------------
// Criterion 9: Headings, quotations, bylines, pageBreakBefore & boundaries
// ---------------------------------------------------------------------------
test('C9: keepWithNext, intact pullQuote, and explicit pageBreakBefore behave safely', () => {
  const typography: TypographyLockSpec = {
    ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    paragraphSpaceAfterPt: 0,
  };
  const tightFrame = makeBaseFrame({ widthPt: 200, heightPt: 42 }); // 3 lines exact (leadingPt=14)
  const cap = estimateFrameCapacity(tightFrame, typography);
  assert.equal(cap.ok, true);
  if (!cap.ok) return;
  assert.equal(cap.estimate.totalLines, 3);

  const blocks: EditorialFlowBlock[] = [
    {
      sourceBlockId: 'b-intro',
      orderIndex: 0,
      role: 'body',
      text: 'Kısa giriş satırı.\nİkinci satır.',
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b-heading',
      orderIndex: 1,
      role: 'heading',
      text: 'Yeni Bölüm',
      styleName: 'Baslik_Ana',
      headingLevel: 2,
      keepWithNext: true,
    },
    {
      sourceBlockId: 'b-after-heading',
      orderIndex: 2,
      role: 'body',
      text: 'Başlıkla birlikte başlayan paragraf metni.',
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b-quote',
      orderIndex: 3,
      role: 'pullQuote',
      text: '“Alıntı tek çerçevede bütün kalır.”',
      styleName: 'Spot_Giris',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b-next-page',
      orderIndex: 4,
      role: 'body',
      text: 'Yeni sayfada başlayan bölüm.',
      styleName: 'Govde_Metin',
      headingLevel: null,
      pageBreakBefore: true,
    },
  ];

  const result = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [tightFrame],
    typography,
    policy: makeBasePolicy({
      allowFrameExpansion: true,
      allowPageExpansion: true,
      maxContinuationFrames: 4,
      maxContinuationPages: 3,
      targetPageBudget: 4,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 200,
        frameHeightPt: 42,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });

  assert.equal(result.status, 'fit');
  assert.equal(result.hasOverset, false);
  assert.equal(result.fidelityCheck.exactMatch, true);

  // Heading must NOT be stranded alone at the bottom of frame 0
  const headingFrameIdx = result.frameAssignments.findIndex((f) =>
    f.segments.some((s) => s.sourceBlockId === 'b-heading')
  );
  assert.ok(headingFrameIdx >= 1, 'Heading should move to next frame with its follower');
  assert.ok(
    result.frameAssignments[headingFrameIdx]!.segments.some(
      (s) => s.sourceBlockId === 'b-after-heading'
    )
  );

  // pullQuote must remain intact (single segment, isPartial: false)
  const quoteSegs = result.frameAssignments.flatMap((f) =>
    f.segments.filter((s) => s.sourceBlockId === 'b-quote')
  );
  assert.equal(quoteSegs.length, 1);
  assert.equal(quoteSegs[0]?.isPartial, false);
  assert.equal(quoteSegs[0]?.totalSegments, 1);

  // pageBreakBefore must place b-next-page on a higher pageIndex than b-quote
  const quotePage = result.frameAssignments.find((f) =>
    f.segments.some((s) => s.sourceBlockId === 'b-quote')
  )!.pageIndex;
  const nextPage = result.frameAssignments.find((f) =>
    f.segments.some((s) => s.sourceBlockId === 'b-next-page')
  )!.pageIndex;
  assert.ok(nextPage > quotePage);
});

// ---------------------------------------------------------------------------
// Criterion 10: Explicit fail-closed behavior on impossible constraints
// ---------------------------------------------------------------------------
test('C10: fail-closed diagnostics for locked frame, disallowed expansion, budget exhaustion, oversized indivisible blocks, invalid geometry, and unsupported roles', () => {
  const blocks = makeTurkishFeatureBlocks();

  const cases: Array<{
    name: string;
    run: () => ReturnType<typeof solveOverflowLayout>;
    expectedCode: string;
    expectNoGeneratedPages?: boolean;
  }> = [
    {
      name: 'locked frame overflow',
      run: () =>
        solveOverflowLayout({
          storyId: 'u201',
          blocks,
          initialFrames: [makeBaseFrame({ widthPt: 220, heightPt: 110 })],
          typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
          policy: makeBasePolicy({ lockedFrameIds: ['tf_headline_12'] }),
        }),
      expectedCode: 'LOCKED_FRAME_OVERFLOW',
    },
    {
      name: 'disallowed frame/page expansion',
      run: () =>
        solveOverflowLayout({
          storyId: 'u201',
          blocks,
          initialFrames: [makeBaseFrame({ widthPt: 220, heightPt: 110 })],
          typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
          policy: makeBasePolicy({ allowFrameExpansion: false, allowPageExpansion: false }),
        }),
      expectedCode: 'FRAME_EXPANSION_DISALLOWED',
    },
    {
      name: 'disallowed page expansion on explicit pageBreakBefore',
      run: () =>
        solveOverflowLayout({
          storyId: 'u201',
          blocks: [
            blocks[0]!,
            { ...blocks[2]!, pageBreakBefore: true },
          ],
          initialFrames: [makeBaseFrame({ widthPt: 300, heightPt: 300 })],
          typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
          policy: makeBasePolicy({ allowPageExpansion: false }),
        }),
      expectedCode: 'PAGE_EXPANSION_DISALLOWED',
    },
    {
      name: 'exhausted maxContinuationPages',
      run: () =>
        solveOverflowLayout({
          storyId: 'u201',
          blocks,
          initialFrames: [makeBaseFrame({ widthPt: 220, heightPt: 110 })],
          typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
          policy: makeBasePolicy({
            allowPageExpansion: true,
            maxContinuationPages: 1,
            targetPageBudget: 2,
            templatePageGeometry: {
              pageWidthPt: 595,
              pageHeightPt: 842,
              frameWidthPt: 220,
              frameHeightPt: 110,
              columnCount: 1,
              columnGutterPt: 12,
            },
          }),
        }),
      expectedCode: 'PAGE_BUDGET_EXHAUSTED',
    },
    {
      name: 'oversized indivisible pullQuote fails immediately',
      run: () =>
        solveOverflowLayout({
          storyId: 'u201',
          blocks: [
            {
              sourceBlockId: 'b-huge-quote',
              orderIndex: 0,
              role: 'pullQuote',
              text: 'Tek çerçeveye sığmayan çok uzun alıntı metni '.repeat(12),
              styleName: 'Spot_Giris',
              headingLevel: null,
            },
          ],
          initialFrames: [makeBaseFrame({ widthPt: 180, heightPt: 42 })],
          typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
          policy: makeBasePolicy({
            allowPageExpansion: true,
            maxContinuationPages: 5,
            targetPageBudget: 6,
            templatePageGeometry: {
              pageWidthPt: 595,
              pageHeightPt: 842,
              frameWidthPt: 180,
              frameHeightPt: 42,
              columnCount: 1,
              columnGutterPt: 12,
            },
          }),
        }),
      expectedCode: 'OVERSET_CAPACITY_EXHAUSTED',
      expectNoGeneratedPages: true,
    },
    {
      name: 'oversized keepWithNext group fails immediately',
      run: () =>
        solveOverflowLayout({
          storyId: 'u201',
          blocks: [
            {
              sourceBlockId: 'b-huge-head',
              orderIndex: 0,
              role: 'headline',
              text: 'Aşırı uzun başlık satırı '.repeat(10),
              styleName: 'Baslik_Ana',
              headingLevel: 1,
              keepWithNext: true,
            },
            {
              sourceBlockId: 'b-follow',
              orderIndex: 1,
              role: 'body',
              text: 'Devam metni.',
              styleName: 'Govde_Metin',
              headingLevel: null,
            },
          ],
          initialFrames: [makeBaseFrame({ widthPt: 180, heightPt: 42 })],
          typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
          policy: makeBasePolicy({
            allowPageExpansion: true,
            maxContinuationPages: 5,
            targetPageBudget: 6,
            templatePageGeometry: {
              pageWidthPt: 595,
              pageHeightPt: 842,
              frameWidthPt: 180,
              frameHeightPt: 42,
              columnCount: 1,
              columnGutterPt: 12,
            },
          }),
        }),
      expectedCode: 'OVERSET_CAPACITY_EXHAUSTED',
      expectNoGeneratedPages: true,
    },
    {
      name: 'invalid frame geometry (usable area collapsed by gutter)',
      run: () =>
        solveOverflowLayout({
          storyId: 'u201',
          blocks: [blocks[0]!],
          initialFrames: [makeBaseFrame({ widthPt: 20, heightPt: 100, columnCount: 3, columnGutterPt: 15 })],
          typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
          policy: makeBasePolicy(),
        }),
      expectedCode: 'INVALID_FRAME_GEOMETRY',
    },
    {
      name: 'unsupported block role (table)',
      run: () =>
        solveOverflowLayout({
          storyId: 'u201',
          blocks: [
            {
              sourceBlockId: 'b-table',
              orderIndex: 0,
              role: 'table',
              text: 'Sütun 1 | Sütun 2',
              styleName: null,
              headingLevel: null,
            },
          ],
          initialFrames: [makeBaseFrame()],
          typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
          policy: makeBasePolicy(),
        }),
      expectedCode: 'UNSUPPORTED_BLOCK_ROLE',
    },
  ];

  for (const tc of cases) {
    const res = tc.run();
    assert.equal(res.status, 'overflow-refused', `${tc.name}: expected overflow-refused`);
    assert.equal(res.hasOverset, true, `${tc.name}: expected hasOverset: true`);
    assert.ok(
      res.diagnostics.some((d) => d.code === tc.expectedCode),
      `${tc.name}: expected diagnostic ${tc.expectedCode}, got ${res.diagnostics.map((d) => d.code).join(',')}`
    );
    if (tc.expectNoGeneratedPages) {
      assert.equal(res.generatedPages.length, 0, `${tc.name}: must fail immediately without generating pages`);
    }
  }
});

// ---------------------------------------------------------------------------
// Criterion 11: No unsupported silent content loss
// ---------------------------------------------------------------------------
test('C11: zero silent content loss and composer refuses dropping existing story frames', async () => {
  const unsupported = solveOverflowLayout({
    storyId: 'u201',
    blocks: [
      {
        sourceBlockId: 'b-unsupported',
        orderIndex: 0,
        role: 'unsupported',
        text: 'Desteklenmeyen içerik',
        styleName: null,
        headingLevel: null,
      },
    ],
    initialFrames: [makeBaseFrame()],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy(),
  });
  assert.equal(unsupported.status, 'overflow-refused');
  assert.equal(unsupported.remainingBlocks.length, 1);
  assert.equal(unsupported.remainingBlocks[0]?.sourceBlockId, 'b-unsupported');
  assert.equal(unsupported.remainingText, 'Desteklenmeyen içerik');

  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  await assert.rejects(
    () =>
      composeMultiFrameIdmlPackage({
        source: sourceIdml,
        storyId: 'u201',
        paragraphs: [{ text: 'Metin', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
        frames: [
          {
            frameId: 'tf_replacement_only',
            spreadId: 'u101',
            pageId: 'p12',
            geometricBounds: [36, 36, 200, 200],
          },
        ],
      }),
    /missing from the requested frame chain/i
  );
});

// ---------------------------------------------------------------------------
// Criterion 12: Before/after synthetic overflow evidence (hasOverset: true -> false)
// ---------------------------------------------------------------------------
test('C12: before/after synthetic overflow evidence transitions hasOverset true -> false honestly', () => {
  const blocks = makeTurkishFeatureBlocks();
  const singleTightFrame = makeBaseFrame({ widthPt: 220, heightPt: 110 });

  // BEFORE: single frame, no expansion -> hasOverset: true
  const before = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [singleTightFrame],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy({
      allowFrameExpansion: false,
      allowPageExpansion: false,
      maxContinuationFrames: 0,
      maxContinuationPages: 0,
      targetPageBudget: 1,
    }),
  });
  assert.equal(before.status, 'overflow-refused');
  assert.equal(before.hasOverset, true);
  assert.ok(before.remainingBlocks.length > 0);
  assert.equal(before.nativeLayoutVerified, false);
  assert.equal(before.proofLabel, 'approximate-structural-idml');

  // AFTER: multi-frame/multi-page expansion enabled -> hasOverset: false
  const after = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [singleTightFrame],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy({
      allowFrameExpansion: true,
      allowPageExpansion: true,
      maxContinuationFrames: 2,
      maxContinuationPages: 4,
      targetPageBudget: 5,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 220,
        frameHeightPt: 110,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });
  assert.equal(after.status, 'fit');
  assert.equal(after.hasOverset, false);
  assert.equal(after.remainingBlocks.length, 0);
  assert.equal(after.remainingText, '');
  assert.equal(after.fidelityCheck.exactMatch, true);
  assert.equal(after.typographyCheck.unchanged, true);
  assert.equal(after.threadCheck.status, 'verified-structural-chain');
  assert.equal(after.nativeLayoutVerified, false);
  assert.equal(after.proofLabel, 'approximate-structural-idml');
  assert.ok(after.totalFramesUsed > before.totalFramesUsed);

  // Verify issue-planner bridge preserves honest offline classification
  const bridged = estimateFrameAwarePageFit({
    storyId: 'u201',
    articleId: 'art-tr-feature',
    contentRole: 'essay',
    metrics: {
      wordCount: 110,
      characterCount: blocks.reduce((acc, b) => acc + b.text.length, 0),
      paragraphCount: blocks.length,
      imageCount: 0,
      tableCount: 0,
      footnoteCount: 0,
      hasSubtitle: false,
      hasByline: true,
      pullquoteCount: 1,
      referenceCount: 0,
    },
    blocks,
    initialFrames: [singleTightFrame],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy({
      allowFrameExpansion: true,
      allowPageExpansion: true,
      maxContinuationFrames: 2,
      maxContinuationPages: 4,
      targetPageBudget: 5,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 220,
        frameHeightPt: 110,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });
  assert.equal(bridged.hasOverset, false);
  assert.equal(bridged.nativeLayoutVerified, false);
  assert.equal(bridged.proofLabel, 'approximate-structural-idml');
});

// ---------------------------------------------------------------------------
// Regression: composeIdmlStories strict invariants remain intact
// ---------------------------------------------------------------------------
test('regression: composeIdmlStories preserves exact entry set and referencedByFrameIds', async () => {
  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const beforeReport = await inspectIdmlBuffer(sourceIdml, {
    fileId: 'before',
    fileName: 'minimal.idml',
  });
  const beforeZip = await JSZip.loadAsync(sourceIdml);
  const beforeEntries = Object.keys(beforeZip.files).sort();
  const beforeStory = beforeReport.stories.find((s) => s.storyId === 'u201')!;

  const composed = await composeIdmlStories({
    source: sourceIdml,
    replacements: [
      {
        storyId: 'u201',
        paragraphs: [
          { text: 'Değişmeyen çerçeve bağlantısı.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
        ],
      },
    ],
  });

  const afterZip = await JSZip.loadAsync(composed.buffer);
  const afterEntries = Object.keys(afterZip.files).sort();
  assert.deepEqual(afterEntries, beforeEntries);

  const afterReport = await inspectIdmlBuffer(composed.buffer, {
    fileId: 'after',
    fileName: 'after.idml',
  });
  const afterStory = afterReport.stories.find((s) => s.storyId === 'u201')!;
  assert.deepEqual(afterStory.referencedByFrameIds, beforeStory.referencedByFrameIds);
});

// ---------------------------------------------------------------------------
// Permanent Regression: Wide-to-narrow cross-width block splitting
// ---------------------------------------------------------------------------
test('regression: wide-to-narrow cross-width block splitting recomputes usedLines accurately and fails closed when narrow frame is too short', () => {
  const typography: TypographyLockSpec = {
    ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    paragraphSpaceAfterPt: 0,
  };
  const longBlock: EditorialFlowBlock = {
    sourceBlockId: 'b-cross-width',
    orderIndex: 0,
    role: 'body',
    text: 'Kelime '.repeat(40),
    styleName: 'Govde_Metin',
    headingLevel: null,
  };

  // Frame 1: wide & short (charsPerLine = 50, totalLines = 2)
  // Frame 2: narrow & tall (charsPerLine = 20, totalLines = 15)
  const wideShort = makeBaseFrame({ frameId: 'f-wide', widthPt: 250, heightPt: 28, pageIndex: 0 });
  const narrowTall = makeBaseFrame({ frameId: 'f-narrow', widthPt: 100, heightPt: 210, pageIndex: 1, pageId: 'p13' });

  const fitRes = solveOverflowLayout({
    storyId: 'u201',
    blocks: [longBlock],
    initialFrames: [wideShort, narrowTall],
    typography,
    policy: makeBasePolicy({ targetPageBudget: 2 }),
  });

  assert.equal(fitRes.status, 'fit');
  assert.equal(fitRes.hasOverset, false);
  assert.equal(fitRes.fidelityCheck.exactMatch, true);
  assert.equal(fitRes.frameAssignments[0]?.usedLines, 2);
  const narrowSeg = fitRes.frameAssignments[1]!.segments[0]!;
  const expectedNarrowLines = wrapTextPreservingExactCharacters(
    narrowSeg.text,
    fitRes.frameAssignments[1]!.capacity.charsPerLine
  ).length;
  assert.equal(fitRes.frameAssignments[1]?.usedLines, expectedNarrowLines);
  assert.ok(fitRes.frameAssignments[1]!.usedLines > 4, 'Narrow frame must consume more lines for wrapped remainder');

  // Now shrink narrow frame so it cannot hold the re-wrapped remainder
  const narrowTooShort = makeBaseFrame({
    frameId: 'f-narrow-short',
    widthPt: 100,
    heightPt: 56, // 4 lines at charsPerLine=20
    pageIndex: 1,
    pageId: 'p13',
  });
  const refusedRes = solveOverflowLayout({
    storyId: 'u201',
    blocks: [longBlock],
    initialFrames: [wideShort, narrowTooShort],
    typography,
    policy: makeBasePolicy({ targetPageBudget: 2 }),
  });
  assert.equal(refusedRes.status, 'overflow-refused');
  assert.equal(refusedRes.hasOverset, true);
  assert.ok(refusedRes.remainingText.length > 0);
});

// ---------------------------------------------------------------------------
// Permanent Regression: Mixed wide-short + narrow-tall indivisible pullQuote
// ---------------------------------------------------------------------------
test('regression: mixed wide-short and narrow-tall frames refuse oversized indivisible pullQuote immediately', () => {
  const typography: TypographyLockSpec = {
    ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    paragraphSpaceAfterPt: 0,
  };
  const wideShort = makeBaseFrame({ frameId: 'f-wide-short', widthPt: 250, heightPt: 28, pageIndex: 0 });
  const narrowTall = makeBaseFrame({ frameId: 'f-narrow-tall', widthPt: 80, heightPt: 84, pageIndex: 1, pageId: 'p13' });

  // Needs > 2 lines at wide width AND > 6 lines at narrow width, even though
  // charsPerLine(wide) * totalLines(narrow) would overestimate a single frame's capacity.
  const quote: EditorialFlowBlock = {
    sourceBlockId: 'b-mixed-quote',
    orderIndex: 0,
    role: 'pullQuote',
    text: 'Ölçülü tipografi ve bütünlük ilkesi '.repeat(5),
    styleName: 'Spot_Giris',
    headingLevel: null,
  };

  const res = solveOverflowLayout({
    storyId: 'u201',
    blocks: [quote],
    initialFrames: [wideShort, narrowTall],
    typography,
    policy: makeBasePolicy({
      allowPageExpansion: true,
      maxContinuationPages: 4,
      targetPageBudget: 6,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 80,
        frameHeightPt: 84,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });

  assert.equal(res.status, 'overflow-refused');
  assert.equal(res.hasOverset, true);
  assert.equal(res.generatedPages.length, 0);
  assert.ok(
    res.diagnostics.some(
      (d) =>
        d.code === 'OVERSET_CAPACITY_EXHAUSTED' &&
        d.blockedByConstraint === 'indivisible-pull-quote'
    )
  );
});

// ---------------------------------------------------------------------------
// Permanent Regression: Tampered designmap.xml missing <idPkg:Spread src="..."/>
// ---------------------------------------------------------------------------
test('regression: composeMultiFrameIdmlPackage rejects designmap.xml missing target <idPkg:Spread src="..."/>', async () => {
  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(sourceIdml);
  const originalDesignMap = await zip.file('designmap.xml')!.async('string');
  const tamperedDesignMap = originalDesignMap.replace(/<idPkg:Spread\s+src="Spreads\/Spread_u101\.xml"\s*\/>/, '');
  assert.notEqual(tamperedDesignMap, originalDesignMap, 'Fixture should contain Spread_u101.xml reference');
  zip.file('designmap.xml', tamperedDesignMap, { date: FIXED_ZIP_DATE, createFolders: false });
  const tamperedIdml = await zip.generateAsync({ type: 'nodebuffer' });

  await assert.rejects(
    () =>
      composeMultiFrameIdmlPackage({
        source: tamperedIdml,
        storyId: 'u201',
        paragraphs: [{ text: 'Deneme metni.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
        frames: [{ frameId: 'tf_headline_12', spreadId: 'u101', pageId: 'p12' }],
      }),
    /not registered via <idPkg:Spread/i
  );
});

// ---------------------------------------------------------------------------
// Native-Bridge Boundary: validateOverflowLayoutBeforePlacement & pre-flight guard
// ---------------------------------------------------------------------------
test('native-bridge: validateOverflowLayoutBeforePlacement and placeDocxIntoNativeStory enforce pre-flight fail-closed checks', async () => {
  const blocks = makeTurkishFeatureBlocks().slice(0, 2);
  const eligibleLayout = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [makeBaseFrame({ widthPt: 300, heightPt: 200 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy(),
  });
  assert.equal(eligibleLayout.status, 'fit');

  // 1. Eligible
  const okRes = validateOverflowLayoutBeforePlacement(eligibleLayout, {
    expectedStoryId: 'u201',
    expectedBlockCount: blocks.length,
    requireZeroOverset: true,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 'eligible');
  assert.equal(okRes.nativeLayoutVerified, false);
  assert.equal(okRes.proofLabel, 'approximate-structural-idml');

  // 2. Story ID mismatch
  const badStory = validateOverflowLayoutBeforePlacement(eligibleLayout, {
    expectedStoryId: 'other-story',
  });
  assert.equal(badStory.ok, false);
  assert.equal(badStory.status, 'refused');
  assert.ok(badStory.reasons.some((r) => r.startsWith('STORY_ID_MISMATCH')));

  // 3. Block count mismatch
  const badCount = validateOverflowLayoutBeforePlacement(eligibleLayout, {
    expectedBlockCount: blocks.length + 1,
  });
  assert.equal(badCount.ok, false);
  assert.ok(badCount.reasons.some((r) => r.startsWith('BLOCK_COUNT_MISMATCH')));

  // 4. Schema mismatch
  const badSchema = validateOverflowLayoutBeforePlacement({ storyId: 'u201' } as never);
  assert.equal(badSchema.ok, false);
  assert.deepEqual(badSchema.reasons, ['INVALID_OVERFLOW_LAYOUT_SCHEMA']);

  // 5. Tampered fidelityCheck.exactMatch, typographyCheck.unchanged, remainingText
  const tampered = validateOverflowLayoutBeforePlacement({
    ...eligibleLayout,
    fidelityCheck: { ...eligibleLayout.fidelityCheck, exactMatch: false },
    typographyCheck: { unchanged: false, mutations: ['fontSizePt: 10 -> 9'] },
    remainingText: 'artık metin',
  });
  assert.equal(tampered.ok, false);
  assert.ok(tampered.reasons.some((r) => r.startsWith('SOURCE_TEXT_MISMATCH')));
  assert.ok(tampered.reasons.some((r) => r.startsWith('TYPOGRAPHY_MUTATION_FORBIDDEN')));
  assert.ok(tampered.reasons.some((r) => r.startsWith('REMAINING_UNPLACED_CONTENT')));

  // 6. Refused / overset layout
  const refusedLayout = solveOverflowLayout({
    storyId: 'u201',
    blocks: makeTurkishFeatureBlocks(),
    initialFrames: [makeBaseFrame({ widthPt: 220, heightPt: 110 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy(),
  });
  const refusedCheck = validateOverflowLayoutBeforePlacement(refusedLayout);
  assert.equal(refusedCheck.ok, false);
  assert.equal(refusedCheck.status, 'refused');
  assert.equal(refusedCheck.hasOverset, true);
  assert.ok(refusedCheck.reasons.some((r) => r.startsWith('OVERFLOW_STATUS_REFUSED')));
  assert.ok(refusedCheck.reasons.includes('OVERSET_DETECTED'));

  // 7. placeDocxIntoNativeStory rejects refused overflowLayout BEFORE dispatching runner
  const docxBuf = await buildSyntheticDocxBuffer('simple-article');
  const docxHash = sha256(docxBuf);
  let runnerDispatched = false;
  await assert.rejects(
    () =>
      placeDocxIntoNativeStory({
        runDir: '/tmp/nonexistent-fw-preflight',
        docxBuffer: docxBuf,
        docxSha256: docxHash,
        targetDocument: {
          nativeDocumentId: 101,
          filePath: '/tmp/nonexistent-fw-preflight/copy.indd',
        },
        targetStoryId: 'u201',
        semanticContext: {
          fingerprint: 'fp-phase-a-preflight',
          activeStoryIds: new Set(['u201']),
          orphanStoryIds: new Set(),
          knownFrameIds: new Set(['tf_headline_12']),
          knownArchetypeIds: new Set(),
          approvedOperationIds: new Set(['op-phase-a-preflight']),
        },
        expectedVersion: 1,
        currentPlanVersion: 1,
        operationId: 'op-phase-a-preflight',
        overflowLayout: refusedLayout,
        runner: async () => {
          runnerDispatched = true;
          throw new Error('Runner must not be invoked when pre-flight fails');
        },
      }),
    (err: unknown) =>
      err instanceof DocxPlacementError && err.code === 'OVERFLOW_YERLESIM_REDDEDILDI'
  );
  assert.equal(runnerDispatched, false);
});

// ---------------------------------------------------------------------------
// R10-01: Physical frame geometry & collision safety
// ---------------------------------------------------------------------------
test('R10-01: same-page continuation respects pageBoundsPt, marginsPt, occupiedFrames, reservedRegions, and touching edges', () => {
  const typography: TypographyLockSpec = {
    ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    marginsPt: { top: 20, right: 20, bottom: 20, left: 20 },
    paragraphSpaceAfterPt: 0,
  };
  const smallPageBounds = { top: 0, left: 0, bottom: 240, right: 240 };
  const initialFrame = makeBaseFrame({
    frameId: 'tf_r10_head',
    pageIndex: 0,
    topPt: 20,
    leftPt: 20,
    widthPt: 90,
    heightPt: 84, // 6 lines exact
    pageBoundsPt: smallPageBounds,
  });

  // Only room on the 240x240 page (usable 200x200) for one more 90x84 frame at top:20,left:120
  // because left:20..110 + gap:10 + 90 = 200 <= 220 (margin right 20). Touching edge allowed when gap=0.
  const blocks: EditorialFlowBlock[] = [
    {
      sourceBlockId: 'r10-b1',
      orderIndex: 0,
      role: 'body',
      text: 'Birinci kısa paragraf metni taşma ve çakışma testi için hazırlanmıştır.',
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
    {
      sourceBlockId: 'r10-b2',
      orderIndex: 1,
      role: 'body',
      text: 'İkinci kısa paragraf metni aynı sayfa kapasitesi tükendiğinde yeni sayfaya geçer.',
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
    {
      sourceBlockId: 'r10-b3',
      orderIndex: 2,
      role: 'body',
      text: 'Üçüncü kısa paragraf metni kilitli alanlarla ve mevcut çerçevelerle çakışmamalıdır.',
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
  ];

  // Case A: allowPageExpansion=true -> emits SAME_PAGE_CAPACITY_EXHAUSTED warning and continues onto new page
  const expanded = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [initialFrame],
    typography,
    pageBoundsPt: smallPageBounds,
    continuationFrameGapPt: 10,
    reservedRegions: [
      {
        id: 'res-bottom-strip',
        pageIndex: 0,
        boundsPt: { top: 114, left: 20, bottom: 220, right: 220 },
        reason: 'Locked advertisement',
        locked: true,
      },
    ],
    occupiedFrames: [
      {
        frameId: 'occ-right-slot',
        pageIndex: 0,
        boundsPt: { top: 20, left: 120, bottom: 104, right: 210 },
      },
    ],
    policy: makeBasePolicy({
      allowFrameExpansion: true,
      allowPageExpansion: true,
      maxContinuationFrames: 6,
      maxContinuationPages: 5,
      targetPageBudget: 6,
      templatePageGeometry: {
        pageWidthPt: 240,
        pageHeightPt: 240,
        frameWidthPt: 90,
        frameHeightPt: 84,
        columnCount: 1,
        columnGutterPt: 0,
      },
    }),
  });

  assert.equal(expanded.status, 'fit');
  assert.equal(expanded.hasOverset, false);
  assert.ok(expanded.generatedPages.length >= 1);
  assert.ok(
    expanded.diagnostics.some(
      (d) => d.code === 'SAME_PAGE_CAPACITY_EXHAUSTED' && d.severity === 'warning'
    ),
    'Expected SAME_PAGE_CAPACITY_EXHAUSTED warning when same-page slots are blocked'
  );
  // No generated frame on page 0 may overlap occupied or reserved regions
  for (const gf of expanded.generatedFrames.filter((f) => f.pageIndex === 0)) {
    const t = gf.topPt ?? 0;
    const l = gf.leftPt ?? 0;
    const b = t + gf.heightPt;
    const r = l + gf.widthPt;
    const overlaps = (o: { top: number; left: number; bottom: number; right: number }) =>
      l < o.right && r > o.left && t < o.bottom && b > o.top;
    assert.equal(overlaps({ top: 114, left: 20, bottom: 220, right: 220 }), false);
    assert.equal(overlaps({ top: 20, left: 120, bottom: 104, right: 210 }), false);
  }

  // Case B: allowPageExpansion=false -> emits SAME_PAGE_CAPACITY_EXHAUSTED error and refuses
  const refused = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [initialFrame],
    typography,
    pageBoundsPt: smallPageBounds,
    continuationFrameGapPt: 10,
    reservedRegions: [
      {
        id: 'res-bottom-strip',
        pageIndex: 0,
        boundsPt: { top: 114, left: 20, bottom: 220, right: 220 },
      },
    ],
    occupiedFrames: [
      {
        frameId: 'occ-right-slot',
        pageIndex: 0,
        boundsPt: { top: 20, left: 120, bottom: 104, right: 210 },
      },
    ],
    policy: makeBasePolicy({
      allowFrameExpansion: true,
      allowPageExpansion: false,
      maxContinuationFrames: 6,
      maxContinuationPages: 0,
      targetPageBudget: 1,
      templatePageGeometry: {
        pageWidthPt: 240,
        pageHeightPt: 240,
        frameWidthPt: 90,
        frameHeightPt: 84,
        columnCount: 1,
        columnGutterPt: 0,
      },
    }),
  });
  assert.equal(refused.status, 'overflow-refused');
  assert.equal(refused.hasOverset, true);
  assert.ok(
    refused.diagnostics.some(
      (d) => d.code === 'SAME_PAGE_CAPACITY_EXHAUSTED' && d.severity === 'error'
    )
  );

  // Case C: Touching edges (gap = 0, occupied ends at left=110 where initial frame ends) are allowed
  const touching = solveOverflowLayout({
    storyId: 'u201',
    blocks: blocks.slice(0, 2),
    initialFrames: [initialFrame],
    typography,
    pageBoundsPt: smallPageBounds,
    continuationFrameGapPt: 0,
    occupiedFrames: [
      {
        frameId: 'occ-touching-left',
        pageIndex: 0,
        boundsPt: { top: 20, left: 0, bottom: 104, right: 20 }, // touches initial left edge at x=20
      },
    ],
    policy: makeBasePolicy({
      allowFrameExpansion: true,
      allowPageExpansion: false,
      maxContinuationFrames: 2,
      maxContinuationPages: 0,
      targetPageBudget: 1,
      templatePageGeometry: {
        pageWidthPt: 240,
        pageHeightPt: 240,
        frameWidthPt: 90,
        frameHeightPt: 84,
        columnCount: 1,
        columnGutterPt: 0,
      },
    }),
  });
  assert.equal(touching.status, 'fit');
  assert.equal(touching.hasOverset, false);
});

// ---------------------------------------------------------------------------
// R10-02: Solver-to-composer identity & geometry binding (end-to-end + negative)
// ---------------------------------------------------------------------------
test('R10-02: composeMultiFrameIdmlFromOverflowLayout binds exact solver output and rejects any tampering/drift', async () => {
  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const sourceHash = sha256(sourceIdml);
  const blocks = makeTurkishFeatureBlocks();

  const layout = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [
      makeBaseFrame({
        frameId: 'tf_headline_12',
        pageIndex: 0,
        pageId: 'p12',
        spreadId: 'u101',
        topPt: 36,
        leftPt: 36,
        widthPt: 220,
        heightPt: 110,
      }),
    ],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    planRevision: 3,
    sourceDocumentSha256: sourceHash,
    policy: makeBasePolicy({
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages: 5,
      targetPageBudget: 6,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 220,
        frameHeightPt: 110,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });
  assert.equal(layout.status, 'fit');
  assert.equal(layout.hasOverset, false);

  // Integrated end-to-end composition directly from solver output
  const composed = await composeMultiFrameIdmlFromOverflowLayout(sourceIdml, layout, {
    paragraphStyleId: 'ParagraphStyle/Govde_Metin',
    expectedStoryId: 'u201',
    expectedSourceTextHash: layout.binding.sourceTextHash,
    expectedPlanRevision: 3,
    expectedSourceDocumentSha256: sourceHash,
    expectedFrameAssignmentsHash: layout.binding.frameAssignmentsHash,
  });

  assert.equal(composed.storyFlowStatus, 'verified-structural-chain');
  assert.equal(composed.nativeLayoutVerified, false);
  assert.equal(composed.proofLabel, 'approximate-structural-idml');
  assert.deepEqual(composed.orderedFrameIds, layout.binding.orderedFrameIds);
  assert.deepEqual(composed.extractedParagraphs.map((p) => p.text), blocks.map((b) => b.text));

  const outReport = await inspectIdmlBuffer(composed.buffer, { fileId: 'r10', fileName: 'r10.idml' });
  const flows = analyzeStoryFlows(outReport);
  const flow = flows.find((f) => f.storyId === 'u201')!;
  assert.equal(flow.status, 'verified-structural-chain');
  assert.deepEqual(flow.orderedFrameIds, layout.binding.orderedFrameIds);

  // Styles.xml byte-identical
  const beforeZip = await JSZip.loadAsync(sourceIdml);
  const afterZip = await JSZip.loadAsync(composed.buffer);
  const beforeStyles = await beforeZip.file('Resources/Styles.xml')!.async('nodebuffer');
  const afterStyles = await afterZip.file('Resources/Styles.xml')!.async('nodebuffer');
  assert.ok(beforeStyles.equals(afterStyles));

  // Verify every generated frame has exact GeometricBounds matching solver output
  for (const assign of layout.frameAssignments.filter((a) => a.isGenerated)) {
    const tf = outReport.textFrames.find((f) => f.frameId === assign.frameId);
    assert.ok(tf, `Generated frame ${assign.frameId} must exist in composed IDML`);
    assert.ok(tf.pageId, `Generated frame ${assign.frameId} must resolve to a page`);
    assert.ok(assign.boundsPt);
    const poly = tf.geometry?.polygon;
    assert.ok(poly && poly.length === 4, `Generated frame ${assign.frameId} must have a 4-point polygon`);
    const derivedBounds = [
      Math.min(...poly.map((p) => p.y)),
      Math.min(...poly.map((p) => p.x)),
      Math.max(...poly.map((p) => p.y)),
      Math.max(...poly.map((p) => p.x)),
    ];
    assert.deepEqual(derivedBounds, [
      assign.boundsPt.top,
      assign.boundsPt.left,
      assign.boundsPt.bottom,
      assign.boundsPt.right,
    ]);
  }

  // Negative binding checks (every one must fail closed with OVERFLOW_BINDING_MISMATCH)
  await assert.rejects(
    () =>
      composeMultiFrameIdmlFromOverflowLayout(
        sourceIdml,
        { ...layout, binding: { ...layout.binding, sourceTextHash: '0'.repeat(64) } },
        { paragraphStyleId: 'ParagraphStyle/Govde_Metin' }
      ),
    /OVERFLOW_BINDING_MISMATCH/
  );
  await assert.rejects(
    () =>
      composeMultiFrameIdmlFromOverflowLayout(
        sourceIdml,
        { ...layout, binding: { ...layout.binding, frameAssignmentsHash: 'f'.repeat(64) } },
        { paragraphStyleId: 'ParagraphStyle/Govde_Metin' }
      ),
    /OVERFLOW_BINDING_MISMATCH/
  );
  await assert.rejects(
    () =>
      composeMultiFrameIdmlFromOverflowLayout(sourceIdml, layout, {
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        orderedFrameIds: [...layout.binding.orderedFrameIds].reverse(),
      }),
    /OVERFLOW_BINDING_MISMATCH/
  );
  await assert.rejects(
    () =>
      composeMultiFrameIdmlFromOverflowLayout(sourceIdml, layout, {
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        targetFrameSpecs: layout.frameAssignments.map((a, i) => ({
          frameId: a.frameId,
          spreadId: a.spreadId,
          pageId: a.pageId,
          geometricBounds: i === layout.frameAssignments.length - 1 ? [0, 0, 999, 999] : undefined,
        })),
      }),
    /OVERFLOW_BINDING_MISMATCH/
  );
  await assert.rejects(
    () =>
      composeMultiFrameIdmlFromOverflowLayout(sourceIdml, layout, {
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        paragraphs: blocks.map((b, i) => (i === 0 ? 'Değiştirilmiş metin' : b.text)),
      }),
    /OVERFLOW_BINDING_MISMATCH/
  );
  await assert.rejects(
    () =>
      composeMultiFrameIdmlFromOverflowLayout(sourceIdml, layout, {
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        expectedPlanRevision: 99,
      }),
    /OVERFLOW_BINDING_MISMATCH/
  );
});

// ---------------------------------------------------------------------------
// R10-03: Page index collision avoidance & zero-fit capacity edge cases
// ---------------------------------------------------------------------------
test('R10-03: generated pages start >= existingTotalPageCount and physically inadequate frames fail with zero capacity', () => {
  const blocks = makeTurkishFeatureBlocks();
  const res = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [makeBaseFrame({ pageIndex: 0, widthPt: 220, heightPt: 110 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    existingTotalPageCount: 5, // Pages 0..4 already exist in the document
    policy: makeBasePolicy({
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages: 5,
      targetPageBudget: 10,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 220,
        frameHeightPt: 110,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });

  assert.equal(res.status, 'fit');
  assert.ok(res.generatedPages.length >= 1);
  for (const gp of res.generatedPages) {
    assert.ok(
      gp.pageIndex >= 5,
      `Generated pageIndex ${gp.pageIndex} must be >= existingTotalPageCount (5)`
    );
  }

  // Zero-fit capacity: usableHeightPt < leadingPt
  const tooShort = estimateFrameCapacity(
    makeBaseFrame({ widthPt: 200, heightPt: 10 }), // leadingPt=14 > 10
    DEFAULT_TURKISH_TYPOGRAPHY_LOCK
  );
  assert.equal(tooShort.ok, false);
  if (!tooShort.ok) {
    assert.equal(tooShort.diagnostic.code, 'INVALID_FRAME_GEOMETRY');
  }

  // Zero-fit capacity: usableWidthPt < effectiveCharWidthPt
  const tooNarrow = estimateFrameCapacity(
    makeBaseFrame({ widthPt: 3, heightPt: 200 }), // charWidthPt = 10*0.5 = 5 > 3
    DEFAULT_TURKISH_TYPOGRAPHY_LOCK
  );
  assert.equal(tooNarrow.ok, false);
  if (!tooNarrow.ok) {
    assert.equal(tooNarrow.diagnostic.code, 'INVALID_FRAME_GEOMETRY');
  }
});

// ---------------------------------------------------------------------------
// R10-04: Native preflight evidence integrity (stale/unrelated layout rejected)
// ---------------------------------------------------------------------------
test('R10-04: validateOverflowLayoutBeforePlacement and placeDocxIntoNativeStory enforce DOCX SHA, text hash, geometry hash, and plan revision', async () => {
  const docxBuf = await buildSyntheticDocxBuffer('simple-article');
  const docxHash = sha256(docxBuf);
  const ledger = await buildDocxContentLedger(docxBuf);
  const exactBlocks: EditorialFlowBlock[] = ledger.blocks
    .filter((b) => b.kind === 'paragraph')
    .map((b) => ({
      sourceBlockId: b.id,
      orderIndex: b.sourceOrder,
      role: 'body',
      text: b.text,
      styleName: b.styleName ?? null,
      headingLevel: null,
    }));
  const exactTextHash = computeOverflowSourceTextHash(exactBlocks);

  const boundLayout = solveOverflowLayout({
    storyId: 'u201',
    blocks: exactBlocks,
    initialFrames: [makeBaseFrame({ widthPt: 400, heightPt: 600 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    sourceDocumentSha256: docxHash,
    planRevision: 2,
    policy: makeBasePolicy(),
  });
  assert.equal(boundLayout.status, 'fit');

  // 1. Genuinely bound layout passes pre-flight validation
  const okCheck = validateOverflowLayoutBeforePlacement(boundLayout, {
    expectedStoryId: 'u201',
    expectedBlockCount: exactBlocks.length,
    expectedSourceDocumentSha256: docxHash,
    expectedSourceTextHash: exactTextHash,
    expectedFrameAssignmentsHash: boundLayout.binding.frameAssignmentsHash,
    expectedPlanRevision: 2,
  });
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.status, 'eligible');

  // 2. Wrong DOCX SHA-256
  const badSha = validateOverflowLayoutBeforePlacement(boundLayout, {
    expectedSourceDocumentSha256: 'a'.repeat(64),
  });
  assert.equal(badSha.ok, false);
  assert.ok(badSha.reasons.some((r) => r.startsWith('SOURCE_DOCUMENT_SHA_MISMATCH')));

  // 3. Wrong exact text hash
  const badText = validateOverflowLayoutBeforePlacement(boundLayout, {
    expectedSourceTextHash: 'b'.repeat(64),
  });
  assert.equal(badText.ok, false);
  assert.ok(badText.reasons.some((r) => r.startsWith('SOURCE_TEXT_HASH_MISMATCH')));

  // 4. Wrong geometry / frameAssignmentsHash
  const badGeom = validateOverflowLayoutBeforePlacement(boundLayout, {
    expectedFrameAssignmentsHash: 'c'.repeat(64),
  });
  assert.equal(badGeom.ok, false);
  assert.ok(badGeom.reasons.some((r) => r.startsWith('GEOMETRY_BINDING_MISMATCH')));

  // 5. Wrong planRevision
  const badRev = validateOverflowLayoutBeforePlacement(boundLayout, {
    expectedPlanRevision: 99,
  });
  assert.equal(badRev.ok, false);
  assert.ok(badRev.reasons.some((r) => r.startsWith('PLAN_REVISION_MISMATCH')));

  // 6. placeDocxIntoNativeStory rejects stale layout with same storyId & block count BEFORE runner dispatch
  const staleLayout = {
    ...boundLayout,
    binding: { ...boundLayout.binding, sourceDocumentSha256: 'd'.repeat(64) },
  };
  let dispatched = false;
  await assert.rejects(
    () =>
      placeDocxIntoNativeStory({
        runDir: '/tmp/nonexistent-fw-r10',
        docxBuffer: docxBuf,
        docxSha256: docxHash,
        targetDocument: { nativeDocumentId: 101, filePath: '/tmp/nonexistent-fw-r10/copy.indd' },
        targetStoryId: 'u201',
        semanticContext: {
          fingerprint: 'fp-r10',
          activeStoryIds: new Set(['u201']),
          orphanStoryIds: new Set(),
          knownFrameIds: new Set(['tf_headline_12']),
          knownArchetypeIds: new Set(),
          approvedOperationIds: new Set(['op-r10']),
        },
        expectedVersion: 2,
        currentPlanVersion: 2,
        operationId: 'op-r10',
        overflowLayout: staleLayout,
        runner: async () => {
          dispatched = true;
          throw new Error('Runner must not be invoked on stale overflow binding');
        },
      }),
    (err: unknown) =>
      err instanceof DocxPlacementError && err.code === 'OVERFLOW_YERLESIM_REDDEDILDI'
  );
  assert.equal(dispatched, false);

  // 7. Genuinely bound layout passes pre-flight guard inside placeDocxIntoNativeStory and reaches runner
  let boundDispatched = false;
  const SENTINEL = new Error('RUNNER_REACHED_AFTER_PREFLIGHT_PASS');
  await assert.rejects(
    () =>
      placeDocxIntoNativeStory({
        runDir: '/tmp/nonexistent-fw-r10',
        docxBuffer: docxBuf,
        docxSha256: docxHash,
        targetDocument: { nativeDocumentId: 101, filePath: '/tmp/nonexistent-fw-r10/copy.indd' },
        targetStoryId: 'u201',
        semanticContext: {
          fingerprint: 'fp-r10',
          activeStoryIds: new Set(['u201']),
          orphanStoryIds: new Set(),
          knownFrameIds: new Set(['tf_headline_12']),
          knownArchetypeIds: new Set(),
          approvedOperationIds: new Set(['op-r10']),
        },
        expectedVersion: 2,
        currentPlanVersion: 2,
        operationId: 'op-r10',
        overflowLayout: boundLayout,
        runner: async () => {
          boundDispatched = true;
          throw SENTINEL;
        },
      }),
    (err: unknown) => err === SENTINEL
  );
  assert.equal(boundDispatched, true);
});

// ---------------------------------------------------------------------------
// Gate 2b nit regression: unknown nextFrameId in existingLinks
// ---------------------------------------------------------------------------
test('regression: unknown nextFrameId in existingLinks does not emit misleading "reached 2 of 1 linked frames"', () => {
  const res = solveOverflowLayout({
    storyId: 'u201',
    blocks: makeTurkishFeatureBlocks().slice(0, 1),
    initialFrames: [makeBaseFrame({ frameId: 'f1' })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy(),
    existingLinks: [
      { frameId: 'f1', previousFrameId: null, nextFrameId: 'ghost_frame_99' },
    ],
  });

  assert.equal(res.status, 'overflow-refused');
  assert.equal(res.threadCheck.status, 'invalid');
  const joined = res.threadCheck.diagnostics.join(' | ');
  assert.equal(joined.includes('ghost_frame_99'), true);
  assert.equal(joined.includes('reached 2 of 1'), false);
});

// ---------------------------------------------------------------------------
// R11-01: Actual IDML source buffer SHA-256 verification
// ---------------------------------------------------------------------------
test('R11-01: composeMultiFrameIdmlFromOverflowLayout verifies actual source IDML buffer SHA-256', async () => {
  const idmlA = await buildSyntheticIdmlBuffer('minimal-valid');
  const composedB = await composeIdmlStories({
    source: idmlA,
    replacements: [
      {
        storyId: 'u201',
        paragraphs: [
          {
            text: 'Farklı kaynak baytlarına sahip aynı story kimliği.',
            paragraphStyleId: 'ParagraphStyle/Govde_Metin',
          },
        ],
      },
    ],
  });
  const idmlB = composedB.buffer;
  const shaA = sha256(idmlA);
  const shaB = sha256(idmlB);
  assert.notEqual(shaA, shaB, 'Two distinct IDML inputs must have distinct SHA-256 hashes');

  const blocks = makeTurkishFeatureBlocks().slice(0, 2);
  const layoutA = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [
      makeBaseFrame({
        frameId: 'tf_headline_12',
        pageIndex: 0,
        pageId: 'p12',
        spreadId: 'u101',
        topPt: 36,
        leftPt: 36,
        widthPt: 320,
        heightPt: 200,
      }),
    ],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    sourceDocumentSha256: shaA,
    planRevision: 1,
    policy: makeBasePolicy(),
  });
  assert.equal(layoutA.status, 'fit');

  // Positive: matching actual source IDML buffer succeeds
  const okComposed = await composeMultiFrameIdmlFromOverflowLayout(idmlA, layoutA, {
    paragraphStyleId: 'ParagraphStyle/Govde_Metin',
  });
  assert.equal(okComposed.sourceSha256, shaA);
  assert.equal(okComposed.nativeLayoutVerified, false);

  // Negative 1: swapped IDML with identical storyId u201 rejected
  await assert.rejects(
    () =>
      composeMultiFrameIdmlFromOverflowLayout(idmlB, layoutA, {
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      }),
    /OVERFLOW_BINDING_MISMATCH/
  );

  // Negative 2: forged caller expectedSourceDocumentSha256 still rejected against actual idmlB bytes
  await assert.rejects(
    () =>
      composeMultiFrameIdmlFromOverflowLayout(idmlB, layoutA, {
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        expectedSourceDocumentSha256: shaA,
      }),
    /OVERFLOW_BINDING_MISMATCH/
  );

  // Negative 3: missing binding.sourceDocumentSha256 rejected
  const layoutNoSha = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [
      makeBaseFrame({
        frameId: 'tf_headline_12',
        pageIndex: 0,
        pageId: 'p12',
        spreadId: 'u101',
        topPt: 36,
        leftPt: 36,
        widthPt: 320,
        heightPt: 200,
      }),
    ],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy(),
  });
  await assert.rejects(
    () =>
      composeMultiFrameIdmlFromOverflowLayout(idmlA, layoutNoSha, {
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      }),
    /OVERFLOW_BINDING_MISMATCH/
  );
});

// ---------------------------------------------------------------------------
// R11-02: Complete ordered page/frame identity binding
// ---------------------------------------------------------------------------
test('R11-02: frameAssignmentsHash binds storyId, frameId, order, pageIndex, pageId, spreadId, boundsPt, and typography', async () => {
  const baseFrames = [
    {
      frameId: 'f1',
      pageIndex: 0,
      pageId: 'p12',
      spreadId: 'u101',
      storyId: 'u201',
      boundsPt: { top: 36, left: 36, bottom: 200, right: 300 },
    },
    {
      frameId: 'f2',
      pageIndex: 1,
      pageId: 'p13',
      spreadId: 'u102',
      storyId: 'u201',
      boundsPt: { top: 36, left: 36, bottom: 200, right: 300 },
    },
  ];
  const baseHash = computeOverflowFrameAssignmentsHash(
    baseFrames,
    DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    'u201'
  );

  // Each independent mutation must change the hash
  const hashVariants: Array<[string, string]> = [
    [
      'storyId',
      computeOverflowFrameAssignmentsHash(
        baseFrames.map((f) => ({ ...f, storyId: 'u202' })),
        DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
        'u202'
      ),
    ],
    [
      'frameId',
      computeOverflowFrameAssignmentsHash(
        [{ ...baseFrames[0]!, frameId: 'f1_alt' }, baseFrames[1]!],
        DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
        'u201'
      ),
    ],
    [
      'order',
      computeOverflowFrameAssignmentsHash(
        [baseFrames[1]!, baseFrames[0]!],
        DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
        'u201'
      ),
    ],
    [
      'pageIndex',
      computeOverflowFrameAssignmentsHash(
        [{ ...baseFrames[0]!, pageIndex: 2 }, baseFrames[1]!],
        DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
        'u201'
      ),
    ],
    [
      'pageId',
      computeOverflowFrameAssignmentsHash(
        [{ ...baseFrames[0]!, pageId: 'p99' }, baseFrames[1]!],
        DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
        'u201'
      ),
    ],
    [
      'spreadId',
      computeOverflowFrameAssignmentsHash(
        [{ ...baseFrames[0]!, spreadId: 'u999' }, baseFrames[1]!],
        DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
        'u201'
      ),
    ],
    [
      'boundsPt',
      computeOverflowFrameAssignmentsHash(
        [{ ...baseFrames[0]!, boundsPt: { top: 36, left: 36, bottom: 201, right: 300 } }, baseFrames[1]!],
        DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
        'u201'
      ),
    ],
    [
      'typography',
      computeOverflowFrameAssignmentsHash(
        baseFrames,
        { ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK, leadingPt: 15 },
        'u201'
      ),
    ],
  ];
  for (const [label, mutatedHash] of hashVariants) {
    assert.notEqual(mutatedHash, baseHash, `Mutating ${label} must change frameAssignmentsHash`);
  }

  // Tampering pageId, spreadId, frame ordering, or boundsPt on a solved result
  // must fail BOTH validateOverflowLayoutBinding / composer AND validateOverflowLayoutBeforePlacement.
  const idml = await buildSyntheticIdmlBuffer('minimal-valid');
  const idmlSha = sha256(idml);
  const solved = solveOverflowLayout({
    storyId: 'u201',
    blocks: makeTurkishFeatureBlocks(),
    initialFrames: [
      makeBaseFrame({
        frameId: 'tf_headline_12',
        pageIndex: 0,
        pageId: 'p12',
        spreadId: 'u101',
        topPt: 36,
        leftPt: 36,
        widthPt: 220,
        heightPt: 110,
      }),
    ],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    sourceDocumentSha256: idmlSha,
    policy: makeBasePolicy({
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages: 5,
      targetPageBudget: 6,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 220,
        frameHeightPt: 110,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });
  assert.equal(solved.status, 'fit');
  assert.ok(solved.frameAssignments.length >= 2);

  const tamperedResults: Array<[string, typeof solved]> = [
    [
      'pageId',
      {
        ...solved,
        frameAssignments: solved.frameAssignments.map((a, i) =>
          i === 0 ? { ...a, pageId: 'p_tampered' } : a
        ),
      },
    ],
    [
      'spreadId',
      {
        ...solved,
        frameAssignments: solved.frameAssignments.map((a, i) =>
          i === 0 ? { ...a, spreadId: 'u_tampered' } : a
        ),
      },
    ],
    [
      'order',
      {
        ...solved,
        frameAssignments: [...solved.frameAssignments].reverse(),
      },
    ],
    [
      'boundsPt',
      {
        ...solved,
        frameAssignments: solved.frameAssignments.map((a, i) =>
          i === 0 && a.boundsPt
            ? { ...a, boundsPt: { ...a.boundsPt, right: a.boundsPt.right + 1 } }
            : a
        ),
      },
    ],
  ];

  for (const [label, tampered] of tamperedResults) {
    assert.throws(
      () => validateOverflowLayoutBinding(tampered),
      /OVERFLOW_BINDING_MISMATCH/,
      `validateOverflowLayoutBinding must reject tampered ${label}`
    );
    await assert.rejects(
      () =>
        composeMultiFrameIdmlFromOverflowLayout(idml, tampered, {
          paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        }),
      /OVERFLOW_BINDING_MISMATCH/,
      `composeMultiFrameIdmlFromOverflowLayout must reject tampered ${label}`
    );
    const preflight = validateOverflowLayoutBeforePlacement(tampered);
    assert.equal(preflight.ok, false, `validateOverflowLayoutBeforePlacement must reject tampered ${label}`);
    assert.ok(
      preflight.reasons.some((r) => r.startsWith('BINDING_HASH_MISMATCH')),
      `Expected BINDING_HASH_MISMATCH for tampered ${label}, got: ${preflight.reasons.join(' | ')}`
    );
  }
});

// ---------------------------------------------------------------------------
// Insight e7361006: Canonical existingLinks ordering & collision-free IDs
// ---------------------------------------------------------------------------
test('existingLinks canonical ordering: reverse and scrambled initialFrames follow head-to-tail chain deterministically', () => {
  const frameA = makeBaseFrame({ frameId: 'frameA', pageIndex: 0, pageId: 'p1', spreadId: 'u101', widthPt: 220, heightPt: 90 });
  const frameB = makeBaseFrame({ frameId: 'frameB', pageIndex: 0, pageId: 'p1', spreadId: 'u101', widthPt: 220, heightPt: 240 });
  const blocks = makeTurkishFeatureBlocks().slice(0, 3);

  const reverseInput = {
    storyId: 'u201',
    blocks,
    initialFrames: [frameB, frameA],
    existingLinks: [
      { frameId: 'frameB', previousFrameId: 'frameA', nextFrameId: null },
      { frameId: 'frameA', previousFrameId: null, nextFrameId: 'frameB' },
    ],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy({ allowFrameExpansion: false, allowPageExpansion: false }),
  };

  const run1 = solveOverflowLayout(reverseInput);
  const run2 = solveOverflowLayout(reverseInput);

  assert.equal(run1.status, 'fit');
  assert.equal(run1.threadCheck.status, 'verified-structural-chain');
  assert.deepEqual(run1.binding.orderedFrameIds, ['frameA', 'frameB']);
  assert.deepEqual(run1.threadCheck.orderedFrameIds, ['frameA', 'frameB']);
  assert.equal(run1.frameAssignments[0]!.frameId, 'frameA');
  assert.equal(run1.frameAssignments[0]!.previousFrameId, null);
  assert.equal(run1.frameAssignments[0]!.nextFrameId, 'frameB');
  assert.equal(run1.frameAssignments[1]!.frameId, 'frameB');
  assert.equal(run1.frameAssignments[1]!.previousFrameId, 'frameA');
  assert.equal(run1.frameAssignments[1]!.nextFrameId, null);
  // Text begins in head frameA rather than tail frameB
  assert.equal(run1.frameAssignments[0]!.segments[0]!.sourceBlockId, blocks[0]!.sourceBlockId);
  // Byte-identical determinism
  assert.deepEqual(run2.binding.orderedFrameIds, run1.binding.orderedFrameIds);
  assert.equal(run2.binding.frameAssignmentsHash, run1.binding.frameAssignmentsHash);

  // 3-frame scrambled XML order [frameC, frameA, frameB] with chain frameA -> frameB -> frameC
  const frameC = makeBaseFrame({ frameId: 'frameC', pageIndex: 1, pageId: 'p2', spreadId: 'u102', widthPt: 220, heightPt: 240 });
  const threeFrame = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [frameC, frameA, frameB],
    existingLinks: [
      { frameId: 'frameC', previousFrameId: 'frameB', nextFrameId: null },
      { frameId: 'frameA', previousFrameId: null, nextFrameId: 'frameB' },
      { frameId: 'frameB', previousFrameId: 'frameA', nextFrameId: 'frameC' },
    ],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy({ allowFrameExpansion: false, allowPageExpansion: false }),
  });
  assert.equal(threeFrame.status, 'fit');
  assert.deepEqual(threeFrame.binding.orderedFrameIds, ['frameA', 'frameB', 'frameC']);
  assert.equal(threeFrame.frameAssignments[0]!.nextFrameId, 'frameB');
  assert.equal(threeFrame.frameAssignments[1]!.previousFrameId, 'frameA');
  assert.equal(threeFrame.frameAssignments[1]!.nextFrameId, 'frameC');
  assert.equal(threeFrame.frameAssignments[2]!.previousFrameId, 'frameB');
  assert.equal(threeFrame.frameAssignments[2]!.nextFrameId, null);

  // Incomplete existingLinks omitting an initial frame must fail closed
  const incomplete = solveOverflowLayout({
    storyId: 'u201',
    blocks: blocks.slice(0, 1),
    initialFrames: [frameA, frameB, frameC],
    existingLinks: [
      { frameId: 'frameA', previousFrameId: null, nextFrameId: 'frameB' },
      { frameId: 'frameB', previousFrameId: 'frameA', nextFrameId: null },
    ],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: makeBasePolicy(),
  });
  assert.equal(incomplete.status, 'overflow-refused');
  assert.equal(incomplete.threadCheck.status, 'invalid');
  assert.ok(incomplete.diagnostics.some((d) => d.code === 'CYCLIC_OR_AMBIGUOUS_THREAD'));
});

test('story-scoped continuation IDs are XML-safe, injective across distinct storyIds, and skip reserved IDs', () => {
  const blocks = makeTurkishFeatureBlocks();
  const basePolicy = makeBasePolicy({
    allowFrameExpansion: false,
    allowPageExpansion: true,
    maxContinuationFrames: 0,
    maxContinuationPages: 4,
    targetPageBudget: 5,
    templatePageGeometry: {
      pageWidthPt: 595,
      pageHeightPt: 842,
      frameWidthPt: 220,
      frameHeightPt: 110,
      columnCount: 1,
      columnGutterPt: 12,
    },
  });

  const storyIds = ['story/1', 'story_1', 'story:1', 'story-1'];
  const allGeneratedFrameIds = new Set<string>();
  const allGeneratedPageIds = new Set<string>();
  const allGeneratedSpreadIds = new Set<string>();

  for (const storyId of storyIds) {
    const res = solveOverflowLayout({
      storyId,
      blocks,
      initialFrames: [makeBaseFrame({ frameId: `init-${storyId}`, widthPt: 220, heightPt: 110 })],
      typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      policy: basePolicy,
    });
    assert.equal(res.status, 'fit');
    assert.ok(res.generatedFrames.length >= 1);
    assert.ok(res.generatedPages.length >= 1);
    for (const f of res.generatedFrames) {
      assert.match(f.frameId, /^[A-Za-z0-9_-]+$/);
      assert.equal(allGeneratedFrameIds.has(f.frameId), false, `Duplicate generated frameId ${f.frameId}`);
      allGeneratedFrameIds.add(f.frameId);
    }
    for (const p of res.generatedPages) {
      assert.match(p.pageId, /^[A-Za-z0-9_-]+$/);
      assert.match(p.spreadId, /^[A-Za-z0-9_-]+$/);
      assert.equal(allGeneratedPageIds.has(p.pageId), false, `Duplicate generated pageId ${p.pageId}`);
      assert.equal(allGeneratedSpreadIds.has(p.spreadId), false, `Duplicate generated spreadId ${p.spreadId}`);
      allGeneratedPageIds.add(p.pageId);
      allGeneratedSpreadIds.add(p.spreadId);
    }
  }

  // Reserved sets skip colliding continuation IDs deterministically
  const withReserved = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [makeBaseFrame({ frameId: 'tf_initial', widthPt: 220, heightPt: 110 })],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: basePolicy,
    reservedFrameIds: new Set(['cont-u201-frame-1', 'cont-u201-frame-2']),
    reservedPageIds: ['cont-u201-page-1'],
    reservedSpreadIds: ['cont-u201-spread-1'],
  });
  assert.equal(withReserved.status, 'fit');
  assert.equal(withReserved.generatedFrames[0]!.frameId, 'cont-u201-frame-3');
  assert.equal(withReserved.generatedPages[0]!.pageId, 'cont-u201-page-2');
  assert.equal(withReserved.generatedPages[0]!.spreadId, 'cont-u201-spread-2');
});

type InspectedIdmlReport = Awaited<ReturnType<typeof inspectIdmlBuffer>>;

interface ToTestLayoutFrameInput {
  frame: InspectedIdmlReport['textFrames'][number];
  pageIndex: number;
  fallbackPageId: string;
  pageBoundsPt: NonNullable<InspectedIdmlReport['spreads'][number]['pages'][number]['rawBounds']>;
}

function toTestLayoutFrame(input: ToTestLayoutFrameInput): LayoutFrameGeometry {
  const { frame, pageIndex, fallbackPageId, pageBoundsPt } = input;
  const bounds = frame.bounds;
  return {
    frameId: frame.frameId,
    pageIndex,
    pageId: frame.pageId ?? fallbackPageId,
    spreadId: frame.spreadId,
    widthPt: 220,
    heightPt: 110,
    columnCount: 1,
    columnGutterPt: 12,
    topPt: bounds ? bounds.top : 56,
    leftPt: bounds ? bounds.left : 56,
    pageBoundsPt,
  };
}

function isVisibleDocumentStoryFrame(
  frame: InspectedIdmlReport['textFrames'][number],
  storyId: string
): boolean {
  if (frame.parentStoryId !== storyId) return false;
  if (!frame.isVisible) return false;
  return frame.spreadType === 'document-spread';
}

function extractReversedStoryOverflowInputs(report: InspectedIdmlReport, storyId: string) {
  const storyFrames = report.textFrames.filter((f) => isVisibleDocumentStoryFrame(f, storyId));
  assert.ok(storyFrames.length >= 1);

  // Deliberately reverse initialFrames when multiple frames exist to verify canonical ordering
  const reversedFrames = [...storyFrames].reverse();
  const firstFrame = storyFrames[0]!;
  const spread = report.spreads.find((s) => s.spreadId === firstFrame.spreadId);
  assert.ok(spread);
  const page = spread.pages.find((p) => p.pageId === firstFrame.pageId);
  assert.ok(page);
  assert.ok(page.rawBounds);
  const pageBoundsPt = page.rawBounds;

  const initialFrames = reversedFrames.map((frame, pageIndex) =>
    toTestLayoutFrame({ frame, pageIndex, fallbackPageId: firstFrame.pageId!, pageBoundsPt })
  );
  const existingLinks = reversedFrames.map((f) => ({
    frameId: f.frameId,
    previousFrameId: f.previousFrameId,
    nextFrameId: f.nextFrameId,
  }));

  return {
    initialFrames,
    existingLinks,
    pageBoundsPt,
    pageWidthPt: Number((pageBoundsPt.right - pageBoundsPt.left).toFixed(4)),
    pageHeightPt: Number((pageBoundsPt.bottom - pageBoundsPt.top).toFixed(4)),
  };
}

interface ComposeOverflowStoryInput {
  archiveBuf: Buffer;
  storyId: string;
  blocks: readonly EditorialFlowBlock[];
  planRevision: number;
  maxContinuationPages: number;
}

async function composeOverflowStoryIntoArchive(input: ComposeOverflowStoryInput) {
  const { archiveBuf, storyId, blocks, planRevision, maxContinuationPages } = input;
  const report = await inspectIdmlBuffer(archiveBuf, {
    fileId: `report-${storyId}-${planRevision}`,
    fileName: `report-${storyId}-${planRevision}.idml`,
  });
  const flow = analyzeStoryFlows(report).find((f) => f.storyId === storyId);
  assert.equal(flow?.status, 'verified-structural-chain');

  const inputs = extractReversedStoryOverflowInputs(report, storyId);
  const layout = solveOverflowLayout({
    storyId,
    blocks: [...blocks],
    initialFrames: inputs.initialFrames,
    existingLinks: inputs.existingLinks,
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    existingTotalPageCount: report.counts.pages,
    pageBoundsPt: inputs.pageBoundsPt,
    reservedFrameIds: report.textFrames.map((f) => f.frameId),
    reservedPageIds: report.spreads.flatMap((s) => s.pages.map((p) => p.pageId)),
    reservedSpreadIds: report.spreads.map((s) => s.spreadId),
    planRevision,
    sourceDocumentSha256: report.sha256,
    policy: makeBasePolicy({
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages,
      targetPageBudget: report.counts.pages + maxContinuationPages + 2,
      templatePageGeometry: {
        pageWidthPt: inputs.pageWidthPt,
        pageHeightPt: inputs.pageHeightPt,
        frameWidthPt: 220,
        frameHeightPt: 110,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });
  assert.equal(layout.status, 'fit');
  assert.equal(layout.hasOverset, false);
  assert.ok(layout.generatedFrames.length >= 1, `Expected overflow continuation frames for ${storyId}`);

  const paragraphStyle = report.styles.find((s) => s.kind === 'paragraph');
  const composed = await composeMultiFrameIdmlFromOverflowLayout(archiveBuf, layout, {
    paragraphStyleId: paragraphStyle ? paragraphStyle.styleId : 'ParagraphStyle/$ID/NormalParagraphStyle',
    expectedStoryId: storyId,
    expectedSourceDocumentSha256: report.sha256,
    expectedPlanRevision: planRevision,
    expectedFrameAssignmentsHash: layout.binding.frameAssignmentsHash,
  });
  return { report, layout, composed };
}

function assertGeneratedIdsDisjointFromReport(
  report: InspectedIdmlReport,
  layout: ReturnType<typeof solveOverflowLayout>
): void {
  const existingFrameSet = new Set(report.textFrames.map((f) => f.frameId));
  const existingPageSet = new Set(report.spreads.flatMap((s) => s.pages.map((p) => p.pageId)));
  const existingSpreadSet = new Set(report.spreads.map((s) => s.spreadId));
  for (const gf of layout.generatedFrames) {
    assert.equal(existingFrameSet.has(gf.frameId), false);
  }
  for (const gp of layout.generatedPages) {
    assert.equal(existingPageSet.has(gp.pageId), false);
    assert.equal(existingSpreadSet.has(gp.spreadId), false);
  }
}

test('sequential multi-story overflow composition and derivative re-composition produce zero ID collisions', async () => {
  const baseIdml = await buildSyntheticIdmlBuffer('three-active-stories');
  const baseReport = await inspectIdmlBuffer(baseIdml, {
    fileId: 'multi-story-base',
    fileName: 'multi-story-base.idml',
  });
  const activeStories = baseReport.stories.filter(
    (s) => s.isActive && s.storyContext === 'document-active' && s.editSafety === 'safe-editable'
  );
  assert.ok(activeStories.length >= 2, 'Expected at least 2 active stories in three-active-stories fixture');

  const story1Id = activeStories[0]!.storyId;
  const story2Id = activeStories[1]!.storyId;
  const blocks = makeTurkishFeatureBlocks();

  // Step 1: Compose overflowing Story 1 into base IDML
  const step1 = await composeOverflowStoryIntoArchive({ archiveBuf: baseIdml, storyId: story1Id, blocks, planRevision: 1, maxContinuationPages: 6 });
  // Step 2: Compose overflowing Story 2 into the derivative IDML from Step 1
  const step2 = await composeOverflowStoryIntoArchive({ archiveBuf: step1.composed.buffer, storyId: story2Id, blocks, planRevision: 2, maxContinuationPages: 6 });

  const afterStep2Report = await inspectIdmlBuffer(step2.composed.buffer, {
    fileId: 'after-step-2',
    fileName: 'after-step-2.idml',
  });
  const flowsAfterStep2 = analyzeStoryFlows(afterStep2Report);
  const flow1 = flowsAfterStep2.find((f) => f.storyId === story1Id);
  const flow2 = flowsAfterStep2.find((f) => f.storyId === story2Id);
  assert.equal(flow1?.status, 'verified-structural-chain');
  assert.equal(flow2?.status, 'verified-structural-chain');
  assert.deepEqual(flow1!.orderedFrameIds, step1.layout.binding.orderedFrameIds);
  assert.deepEqual(flow2!.orderedFrameIds, step2.layout.binding.orderedFrameIds);

  // Step 3: Re-compose Story 1 with even longer text on top of the derivative archive
  const longerBlocks: EditorialFlowBlock[] = [
    ...blocks,
    ...blocks.map((b, i) => ({
      ...b,
      sourceBlockId: `extra-block-${i + 1}`,
      orderIndex: blocks.length + i,
    })),
  ];
  const step3 = await composeOverflowStoryIntoArchive({ archiveBuf: step2.composed.buffer, storyId: story1Id, blocks: longerBlocks, planRevision: 3, maxContinuationPages: 8 });
  // Original head-to-tail order of Story 1 preserved as prefix before newly allocated continuation frames
  assert.deepEqual(
    step3.layout.binding.orderedFrameIds.slice(0, flow1!.orderedFrameIds.length),
    flow1!.orderedFrameIds
  );
  // Newly allocated continuation IDs must not collide with any pre-existing archive IDs
  assertGeneratedIdsDisjointFromReport(step3.report, step3.layout);

  const afterStep3Report = await inspectIdmlBuffer(step3.composed.buffer, {
    fileId: 'after-step-3',
    fileName: 'after-step-3.idml',
  });
  const finalFlows = analyzeStoryFlows(afterStep3Report);
  assert.deepEqual(
    finalFlows.find((f) => f.storyId === story1Id)?.orderedFrameIds,
    step3.layout.binding.orderedFrameIds
  );
  assert.deepEqual(
    finalFlows.find((f) => f.storyId === story2Id)?.orderedFrameIds,
    step2.layout.binding.orderedFrameIds
  );
});

test('continuation Self IDs remain distinct across frame, page and spread types after IDML composition', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('minimal-valid'));
  const path = 'Spreads/Spread_u101.xml';
  const xml = await zip.file(path)!.async('string');
  const renamed = xml
    .replace('Self="p12"', 'Self="cont-u201-frame-1"')
    .replace('Self="p13"', 'Self="cont-u201-spread-1"')
    .replace('Self="tf_headline_12"', 'Self="cont-u201-page-1"');
  zip.file(path, renamed, { date: FIXED_ZIP_DATE, createFolders: false });
  const { composed } = await composeOverflowStoryIntoArchive({
    archiveBuf: await zip.generateAsync({ type: 'nodebuffer' }),
    storyId: 'u201', blocks: makeTurkishFeatureBlocks(), planRevision: 1, maxContinuationPages: 6,
  });
  const report = await inspectIdmlBuffer(composed.buffer, {
    fileId: 'distinct-ids', fileName: 'distinct-ids.idml',
  });
  const ids = [
    ...report.textFrames.map((frame) => frame.frameId),
    ...report.spreads.flatMap((spread) => [spread.spreadId, ...spread.pages.map((page) => page.pageId)]),
  ];
  assert.equal(new Set(ids).size, ids.length);
});

test('composeMultiFrameIdmlFromOverflowLayout preserves existing frame ItemTransform, GeometricBounds, and centered PathGeometry', async () => {
  const baseIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(baseIdml);
  const spreadPath = 'Spreads/Spread_u101.xml';
  const spreadXml = await zip.file(spreadPath)!.async('string');

  const centeredPathXml =
    '<Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray>' +
    '<PathPointType Anchor="-110 -55" LeftDirection="-110 -55" RightDirection="-110 -55"/>' +
    '<PathPointType Anchor="-110 55" LeftDirection="-110 55" RightDirection="-110 55"/>' +
    '<PathPointType Anchor="110 55" LeftDirection="110 55" RightDirection="110 55"/>' +
    '<PathPointType Anchor="110 -55" LeftDirection="110 -55" RightDirection="110 -55"/>' +
    '</PathPointArray></GeometryPathType></PathGeometry></Properties>';
  const customTransform = '1 0 0 1 146 91';
  const mutatedSpread = spreadXml.replace(
    /<TextFrame Self="tf_headline_12"[^>]*>[\s\S]*?<\/TextFrame>/,
    `<TextFrame Self="tf_headline_12" Name="tf_headline_12" ParentStory="u201" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemLayer="u_layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="-55 -110 55 110" ItemTransform="${customTransform}"><TextFramePreference TextColumnCount="1"/>${centeredPathXml}</TextFrame>`,
  );
  assert.notEqual(mutatedSpread, spreadXml);
  zip.file(spreadPath, mutatedSpread);
  const sourceIdml = await zip.generateAsync({ type: 'nodebuffer' });
  const sourceHash = sha256(sourceIdml);

  const blocks = makeTurkishFeatureBlocks();
  const layout = solveOverflowLayout({
    storyId: 'u201',
    blocks,
    initialFrames: [
      makeBaseFrame({
        frameId: 'tf_headline_12',
        pageIndex: 0,
        pageId: 'p12',
        spreadId: 'u101',
        topPt: 36,
        leftPt: 36,
        widthPt: 220,
        heightPt: 110,
      }),
    ],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    planRevision: 1,
    sourceDocumentSha256: sourceHash,
    policy: makeBasePolicy({
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages: 5,
      targetPageBudget: 6,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 220,
        frameHeightPt: 110,
        columnCount: 1,
        columnGutterPt: 12,
      },
    }),
  });
  assert.equal(layout.status, 'fit');
  assert.ok(layout.totalFramesUsed > 1, 'overflow should generate continuation frames');

  const composed = await composeMultiFrameIdmlFromOverflowLayout(sourceIdml, layout, {
    paragraphStyleId: 'ParagraphStyle/Govde_Metin',
    expectedStoryId: 'u201',
    expectedSourceTextHash: layout.binding.sourceTextHash,
    expectedPlanRevision: 1,
    expectedSourceDocumentSha256: sourceHash,
    expectedFrameAssignmentsHash: layout.binding.frameAssignmentsHash,
  });

  const outZip = await JSZip.loadAsync(composed.buffer);
  const outSpreadXml = await outZip.file(spreadPath)!.async('string');
  const existingFrameXml = outSpreadXml.match(/<TextFrame Self="tf_headline_12"[\s\S]*?<\/TextFrame>/)?.[0];
  assert.ok(existingFrameXml, 'existing TextFrame must remain in spread XML');
  assert.match(existingFrameXml, new RegExp(`ItemTransform="${customTransform}"`));
  assert.match(existingFrameXml, /GeometricBounds="-55 -110 55 110"/);
  assert.ok(existingFrameXml.includes(centeredPathXml), 'existing centered PathGeometry must be preserved verbatim');
  assert.match(existingFrameXml, new RegExp(`NextTextFrame="${layout.binding.orderedFrameIds[1]}"`));
});

test('inspectIdmlBuffer exposes page itemTransform and MarginPreference with Resources/Preferences.xml fallback', async () => {
  const baseIdml = await buildSyntheticIdmlBuffer('turkish-multipage-base');

  // 1. Missing MarginPreference everywhere -> marginsPt is null, itemTransform is exposed
  const baseReport = await inspectIdmlBuffer(baseIdml, { fileId: 'margin-none', fileName: 'margin-none.idml' });
  const basePage = baseReport.spreads.find((s) => s.spreadType === 'document-spread')!.pages[0]!;
  assert.equal(basePage.itemTransform, '1 0 0 1 0 0');
  assert.equal(basePage.marginsPt, null);

  // 2. Document-level MarginPreference in Resources/Preferences.xml -> inherited by pages without page-level MarginPreference
  const docPrefsZip = await JSZip.loadAsync(baseIdml);
  const prefsXml = await docPrefsZip.file('Resources/Preferences.xml')!.async('string');
  docPrefsZip.file(
    'Resources/Preferences.xml',
    prefsXml.replace(
      '</idPkg:Preferences>',
      '  <MarginPreference Top="48" Right="42" Bottom="50" Left="44"/>\n</idPkg:Preferences>',
    ),
  );
  const docPrefsReport = await inspectIdmlBuffer(await docPrefsZip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'margin-doc',
    fileName: 'margin-doc.idml',
  });
  const docPrefsPage = docPrefsReport.spreads.find((s) => s.spreadType === 'document-spread')!.pages[0]!;
  assert.deepEqual(docPrefsPage.marginsPt, { top: 48, right: 42, bottom: 50, left: 44 });

  const { extractPageGeometries } = await import('../packages/design-dna/src/extractor/geometry.ts');
  const [geometry] = extractPageGeometries(docPrefsReport.spreads.find(s => s.spreadType === 'document-spread')!, [], []);
  assert.deepEqual(geometry?.marginsPt, { top: 48, bottom: 50, inside: 44, outside: 42 });

  // 3. Page-level MarginPreference overrides document-level MarginPreference
  const pagePrefsZip = await JSZip.loadAsync(await docPrefsZip.generateAsync({ type: 'nodebuffer' }));
  const spreadXml = await pagePrefsZip.file('Spreads/Spread_u101.xml')!.async('string');
  pagePrefsZip.file(
    'Spreads/Spread_u101.xml',
    spreadXml.replace(
      '<Page Self="p1" Name="1" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>',
      '<Page Self="p1" Name="1" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 -297.64 -420.945"><MarginPreference Top="36" Right="36" Bottom="36" Left="36"/></Page>',
    ),
  );
  const pagePrefsReport = await inspectIdmlBuffer(await pagePrefsZip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'margin-page',
    fileName: 'margin-page.idml',
  });
  const pagePrefsPage = pagePrefsReport.spreads.find((s) => s.spreadType === 'document-spread')!.pages[0]!;
  assert.equal(pagePrefsPage.itemTransform, '1 0 0 1 -297.64 -420.945');
  assert.deepEqual(pagePrefsPage.marginsPt, { top: 36, right: 36, bottom: 36, left: 36 });
});
