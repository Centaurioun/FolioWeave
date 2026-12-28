import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import {
  IdmlInspectionReportSchema,
  IdmlSpreadRecordSchema,
  SCHEMA_VERSION,
  orderDeclaredSpreads,
  type IdmlInspectionReport,
  type IdmlSpreadRecord,
} from '../packages/contracts/src/index.ts';
import { extractPublicationLayoutFeatures } from '../packages/design-dna/src/extractor/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  allocateMultiFrameSlots,
  composeMultiFrameIdmlPackage,
} from '../packages/idml-core/src/composer/index.ts';
import {
  inspectIdmlArchiveSession,
  inspectIdmlBuffer,
} from '../packages/idml-core/src/index.ts';
import { buildComposedIdmlPageLookup } from '../packages/native-bridge/src/composed-idml-pre-dispatch.ts';
import {
  buildAndVerifyIdmlToNativeIdentityMapping,
  type NativeComposedInspectionReport,
} from '../packages/native-bridge/src/composed-idml-verification.ts';

function makeSpreadXml(spreadId: string, pageId: string, pageName: string, frameId?: string, storyId?: string): string {
  const frameXml = frameId && storyId
    ? `<TextFrame Self="${frameId}" ParentStory="${storyId}" PreviousTextFrame="n" NextTextFrame="n" ItemTransform="1 0 0 1 0 0" Visible="true"><Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray><PathPointType Anchor="36 36" LeftDirection="36 36" RightDirection="36 36"/><PathPointType Anchor="36 300" LeftDirection="36 300" RightDirection="36 300"/><PathPointType Anchor="300 300" LeftDirection="300 300" RightDirection="300 300"/><PathPointType Anchor="300 36" LeftDirection="300 36" RightDirection="300 36"/></PathPointArray></GeometryPathType></PathGeometry></Properties></TextFrame>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="${spreadId}" PageCount="1">
    <Page Self="${pageId}" Name="${pageName}" AppliedMaster="n" GeometricBounds="0 0 842 595" ItemTransform="1 0 0 1 0 0" />
    ${frameXml}
  </Spread>
</idPkg:Spread>`;
}

function makeMasterSpreadXml(spreadId: string, pageId: string, pageName: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:MasterSpread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <MasterSpread Self="${spreadId}" PageCount="1">
    <Page Self="${pageId}" Name="${pageName}" AppliedMaster="n" GeometricBounds="0 0 842 595" ItemTransform="1 0 0 1 0 0" />
  </MasterSpread>
</idPkg:MasterSpread>`;
}

test('inspectIdmlArchiveSession populates declaredOrder from designmap.xml and flags undeclared spreads while preserving ZIP enumeration', async () => {
  const baseBuf = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(baseBuf);

  // Add spreads whose alphabetical ZIP paths are reversed relative to designmap.xml declaration order
  zip.file('Spreads/Spread_uA_last.xml', makeSpreadXml('uA_last', 'page_a', '1'));
  zip.file('Spreads/Spread_uM_middle.xml', makeSpreadXml('uM_middle', 'page_m', 'ii'));
  zip.file('Spreads/Spread_uZ_first.xml', makeSpreadXml('uZ_first', 'page_z', 'i'));
  zip.file('Spreads/Spread_uOrphan.xml', makeSpreadXml('uOrphan', 'page_orphan', '99'));

  zip.file('MasterSpreads/MasterSpread_uM1.xml', makeMasterSpreadXml('uM1', 'mp_1', 'A'));
  zip.file('MasterSpreads/MasterSpread_uMOrphan.xml', makeMasterSpreadXml('uMOrphan', 'mp_orphan', 'Z'));

  const designMapXml = await zip.file('designmap.xml')!.async('string');
  const injectedSpreads = [
    '<idPkg:Spread src="Spreads/Spread_uZ_first.xml" />',
    '<idPkg:Spread src="Spreads/Spread_uM_middle.xml" />',
    '<idPkg:Spread src="Spreads/Spread_uA_last.xml" />',
  ].join('\n  ');
  // Replace existing spread and master-spread declarations with explicit non-alphabetical order
  const updatedDesignMap = designMapXml
    .replace(/<idPkg:MasterSpread\s+src="[^"]+"\s*\/>/g, '<idPkg:MasterSpread src="MasterSpreads/MasterSpread_uM1.xml" />')
    .replace(/<idPkg:Spread\s+src="[^"]+"\s*\/>/g, injectedSpreads);
  zip.file('designmap.xml', updatedDesignMap);

  const modifiedBuf = await zip.generateAsync({ type: 'nodebuffer' });
  const session = await inspectIdmlArchiveSession(modifiedBuf, {
    fileId: 'forensic-idml',
    fileName: 'forensic.idml',
  });
  const report = session.report;

  // Report remains schema-valid
  assert.equal(IdmlInspectionReportSchema.safeParse(report).success, true);

  // ZIP manifest enumeration preserves undeclared spreads for archive forensics
  const byId = new Map(report.spreads.map((s) => [s.spreadId, s]));
  assert.ok(byId.has('uOrphan'), 'undeclared document spread must still be present for forensics');
  assert.ok(byId.has('uMOrphan'), 'undeclared master spread must still be present for forensics');

  assert.equal(byId.get('uZ_first')?.declaredInDesignMap, true);
  assert.equal(byId.get('uZ_first')?.declaredOrder, 0);
  assert.equal(byId.get('uM_middle')?.declaredInDesignMap, true);
  assert.equal(byId.get('uM_middle')?.declaredOrder, 1);
  assert.equal(byId.get('uA_last')?.declaredInDesignMap, true);
  assert.equal(byId.get('uA_last')?.declaredOrder, 2);

  assert.equal(byId.get('uOrphan')?.declaredInDesignMap, false);
  assert.equal(byId.get('uOrphan')?.declaredOrder, null);

  assert.equal(byId.get('uM1')?.declaredInDesignMap, true);
  assert.equal(byId.get('uM1')?.declaredOrder, 0);
  assert.equal(byId.get('uMOrphan')?.declaredInDesignMap, false);
  assert.equal(byId.get('uMOrphan')?.declaredOrder, null);

  // Canonical ordering helper filters undeclared spreads and restores designmap.xml sequence
  const orderedDocs = orderDeclaredSpreads(report.spreads, 'document-spread');
  assert.deepEqual(
    orderedDocs.map((s) => s.spreadId),
    ['uZ_first', 'uM_middle', 'uA_last'],
  );
});

test('IdmlSpreadRecordSchema and orderDeclaredSpreads preserve backward compatibility with legacy reports', () => {
  const legacySpreads: IdmlSpreadRecord[] = [
    {
      spreadId: 'legacy_2',
      filePath: 'Spreads/Spread_legacy_2.xml',
      spreadType: 'document-spread',
      pageCount: 1,
      pages: [{ pageId: 'p2', name: '2', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
      textFrameIds: [],
      imageFrameIds: [],
    },
    {
      spreadId: 'legacy_1',
      filePath: 'Spreads/Spread_legacy_1.xml',
      spreadType: 'document-spread',
      pageCount: 1,
      pages: [{ pageId: 'p1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
      textFrameIds: [],
      imageFrameIds: [],
    },
  ];

  for (const spread of legacySpreads) {
    assert.equal(IdmlSpreadRecordSchema.safeParse(spread).success, true);
  }

  // Without declaredOrder / declaredInDesignMap, legacy array order is preserved
  const ordered = orderDeclaredSpreads(legacySpreads, 'document-spread');
  assert.deepEqual(
    ordered.map((s) => s.spreadId),
    ['legacy_2', 'legacy_1'],
  );
});

test('allocateMultiFrameSlots and composeMultiFrameIdmlPackage emit 4-digit zero-padded spread IDs and preserve exact slot order in designmap.xml', async () => {
  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const sourceZip = await JSZip.loadAsync(sourceIdml);
  const sourceStylesBytes = await sourceZip.file('Resources/Styles.xml')!.async('nodebuffer');

  const baseReport = await inspectIdmlBuffer(sourceIdml, {
    fileId: 'base-12',
    fileName: 'minimal.idml',
  });

  const slots = allocateMultiFrameSlots({
    report: baseReport,
    existingFrameIds: ['tf_headline_12'],
    newFrameCount: 12,
    templatePageBounds: [0, 0, 842, 595],
    templateFrameBounds: [36, 36, 400, 300],
    oneFramePerNewSpread: true,
  });

  const expectedNewSpreadIds = Array.from(
    { length: 12 },
    (_, i) => `fw_spread_${String(i + 1).padStart(4, '0')}`,
  );
  assert.deepEqual(
    slots.slice(1).map((s) => s.spreadId),
    expectedNewSpreadIds,
  );

  const composed = await composeMultiFrameIdmlPackage({
    source: sourceIdml,
    storyId: 'u201',
    paragraphs: [
      { text: 'Çok sayfalı akış testi.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
    frames: slots,
  });

  const expectedAddedPaths = expectedNewSpreadIds.map((id) => `Spreads/Spread_${id}.xml`);
  assert.deepEqual(composed.addedSpreadPaths, expectedAddedPaths);

  // Verify exact designmap.xml <idPkg:Spread src="..."/> sequence and Styles.xml byte-identity
  const outZip = await JSZip.loadAsync(composed.buffer);
  const outStylesBytes = await outZip.file('Resources/Styles.xml')!.async('nodebuffer');
  assert.equal(Buffer.compare(sourceStylesBytes, outStylesBytes), 0, 'Resources/Styles.xml must remain byte-identical');

  const outDesignMap = await outZip.file('designmap.xml')!.async('string');
  const spreadRefs = [...outDesignMap.matchAll(/<idPkg:Spread\s+src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(spreadRefs.slice(-12), expectedAddedPaths);

  // Re-inspect composed archive and confirm sequential declaredOrder
  const outReport = await inspectIdmlBuffer(composed.buffer, {
    fileId: 'out-12',
    fileName: 'out-12.idml',
  });
  const orderedOutSpreads = orderDeclaredSpreads(outReport.spreads, 'document-spread');
  assert.deepEqual(
    orderedOutSpreads.slice(-12).map((s) => s.spreadId),
    expectedNewSpreadIds,
  );
  assert.deepEqual(
    orderedOutSpreads.map((s) => s.declaredOrder),
    orderedOutSpreads.map((_, idx) => idx),
  );

  // Even if a custom caller passes unpadded spread IDs, designmap.xml preserves slot order
  const customUnpaddedSlots = [
    slots[0]!,
    ...Array.from({ length: 11 }, (_, i) => ({
      ...slots[i + 1]!,
      spreadId: `custom_spread_${i + 1}`,
      pageId: `custom_page_${i + 1}`,
      frameId: `custom_frame_${i + 1}`,
    })),
  ];
  const customComposed = await composeMultiFrameIdmlPackage({
    source: sourceIdml,
    storyId: 'u201',
    paragraphs: [
      { text: 'Özel önek sırası testi.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
    frames: customUnpaddedSlots,
  });
  const expectedCustomPaths = Array.from({ length: 11 }, (_, i) => `Spreads/Spread_custom_spread_${i + 1}.xml`);
  assert.deepEqual(customComposed.addedSpreadPaths, expectedCustomPaths);
  const customZip = await JSZip.loadAsync(customComposed.buffer);
  const customDesignMap = await customZip.file('designmap.xml')!.async('string');
  const customRefs = [...customDesignMap.matchAll(/<idPkg:Spread\s+src="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(customRefs.slice(-11), expectedCustomPaths);
});

test('native-bridge page lookup and identity verification sort reversed ZIP spreads by declaredOrder and exclude undeclared spreads', () => {
  // Spreads intentionally in reversed ZIP order with Roman numerals + restarting section numbers
  const report: IdmlInspectionReport = {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'mag-roman',
    fileName: 'roman-sections.idml',
    sha256: 'a'.repeat(64),
    documentFingerprint: 'b'.repeat(64),
    inspectedAt: '2026-01-01T00:00:00.000Z',
    idmlVersion: '19.0',
    status: 'parsed',
    previewMode: 'approximate-structural-idml',
    isSampleData: true,
    swatches: [],
    fonts: [],
    zipManifest: [],
    counts: {
      zipEntries: 10,
      totalUncompressedBytes: 4096,
      spreads: 4,
      masterSpreads: 0,
      pages: 4,
      storiesTotal: 1,
      storiesActive: 1,
      storiesOrphan: 0,
      storiesMasterOnly: 0,
      textFrames: 3,
      imageFrames: 0,
      nestedGroupFrames: 0,
      paragraphStyles: 1,
      characterStyles: 0,
      objectStyles: 0,
      swatches: 0,
    },
    spreads: [
      {
        spreadId: 'sp_orphan',
        filePath: 'Spreads/Spread_00_orphan.xml',
        spreadType: 'document-spread',
        declaredOrder: null,
        declaredInDesignMap: false,
        pageCount: 1,
        pages: [{ pageId: 'pg_orphan', name: '99', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 }, worldBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
        textFrameIds: [],
        imageFrameIds: [],
      },
      {
        spreadId: 'sp_body_1',
        filePath: 'Spreads/Spread_01_body.xml',
        spreadType: 'document-spread',
        declaredOrder: 2,
        declaredInDesignMap: true,
        pageCount: 1,
        pages: [{ pageId: 'pg_body_1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 }, worldBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
        textFrameIds: ['tf_3'],
        imageFrameIds: [],
      },
      {
        spreadId: 'sp_front_ii',
        filePath: 'Spreads/Spread_02_front_ii.xml',
        spreadType: 'document-spread',
        declaredOrder: 1,
        declaredInDesignMap: true,
        pageCount: 1,
        pages: [{ pageId: 'pg_front_ii', name: 'ii', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 }, worldBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
        textFrameIds: ['tf_2'],
        imageFrameIds: [],
      },
      {
        spreadId: 'sp_front_i',
        filePath: 'Spreads/Spread_03_front_i.xml',
        spreadType: 'document-spread',
        declaredOrder: 0,
        declaredInDesignMap: true,
        pageCount: 1,
        pages: [{ pageId: 'pg_front_i', name: 'i', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 }, worldBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
        textFrameIds: ['tf_1'],
        imageFrameIds: [],
      },
    ],
    textFrames: [
      {
        frameId: 'tf_1',
        spreadId: 'sp_front_i',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'pg_front_i',
        pageName: 'i',
        parentStoryId: 'st_main',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: 'tf_2',
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        bounds: { top: 36, left: 36, bottom: 400, right: 300 },
        worldBounds: { top: 36, left: 36, bottom: 400, right: 300 },
      },
      {
        frameId: 'tf_2',
        spreadId: 'sp_front_ii',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'pg_front_ii',
        pageName: 'ii',
        parentStoryId: 'st_main',
        parentStoryResolved: true,
        previousFrameId: 'tf_1',
        nextFrameId: 'tf_3',
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        bounds: { top: 36, left: 36, bottom: 400, right: 300 },
        worldBounds: { top: 36, left: 36, bottom: 400, right: 300 },
      },
      {
        frameId: 'tf_3',
        spreadId: 'sp_body_1',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'pg_body_1',
        pageName: '1',
        parentStoryId: 'st_main',
        parentStoryResolved: true,
        previousFrameId: 'tf_2',
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        bounds: { top: 36, left: 36, bottom: 400, right: 300 },
        worldBounds: { top: 36, left: 36, bottom: 400, right: 300 },
      },
    ],
    imageFrames: [],
    stories: [
      {
        storyId: 'st_main',
        filePath: 'Stories/Story_st_main.xml',
        isActive: true,
        storyContext: 'document-active',
        editSafety: 'safe-editable',
        referencedByFrameIds: ['tf_1', 'tf_2', 'tf_3'],
        referencedByMasterFrameIds: [],
        referencedOnSpreadIds: ['sp_front_i', 'sp_front_ii', 'sp_body_1'],
        referencedOnMasterSpreadIds: [],
        characterCount: 20,
        wordCount: 3,
        paragraphCount: 1,
        appliedParagraphStyles: ['ParagraphStyle/Govde_Metin'],
        appliedCharacterStyles: [],
        sampleExcerpt: 'Romen rakamlı başlangıç',
        unsupportedConstructs: [],
      },
    ],
    styles: [],
    findings: [],
  };

  // Pre-dispatch lookup aligns to declaredOrder and excludes undeclared spread
  const lookup = buildComposedIdmlPageLookup(report);
  assert.equal(lookup.pageIndexById.has('pg_orphan'), false);
  assert.equal(lookup.pageIndexById.get('pg_front_i'), 0);
  assert.equal(lookup.pageIndexById.get('pg_front_ii'), 1);
  assert.equal(lookup.pageIndexById.get('pg_body_1'), 2);

  // Post-reopen native verification aligns IDML pageIndex to native doc.pages without NATIVE_STORY_IDENTITY_MISMATCH
  const nativeReport: NativeComposedInspectionReport = {
    ok: true,
    operation: 'inspect-composed-document',
    capturedAt: '2026-01-01T00:00:00.000Z',
    document: {
      id: 'doc_1',
      name: 'roman-sections.indd',
      fullName: '/tmp/roman-sections.indd',
      filePath: '/tmp/roman-sections.indd',
      saved: true,
      modified: false,
      pageCount: 3,
      spreadCount: 3,
      storyCount: 1,
      textFrameCount: 3,
      horizontalUnits: 'POINTS',
      verticalUnits: 'POINTS',
    },
    spreads: [
      { id: 'nsp_0', index: 0, pageIds: ['np_0'] },
      { id: 'nsp_1', index: 1, pageIds: ['np_1'] },
      { id: 'nsp_2', index: 2, pageIds: ['np_2'] },
    ],
    pages: [
      { id: 'np_0', name: 'i', index: 0, spreadId: 'nsp_0', bounds: [0, 0, 842, 595] },
      { id: 'np_1', name: 'ii', index: 1, spreadId: 'nsp_1', bounds: [0, 0, 842, 595] },
      { id: 'np_2', name: '1', index: 2, spreadId: 'nsp_2', bounds: [0, 0, 842, 595] },
    ],
    stories: [
      {
        id: 'ns_1',
        index: 0,
        name: null,
        context: 'document-active',
        overset: false,
        characterCount: 23,
        paragraphCount: 1,
        contents: 'Romen rakamlı başlangıç',
        frameIds: ['nf_1', 'nf_2', 'nf_3'],
        containerFrameIds: ['nf_1', 'nf_2', 'nf_3'],
        paragraphs: [{ index: 0, styleName: 'Govde_Metin', fontName: 'Georgia', pointSize: 10.5, leading: 13.5, textLength: 23 }],
      },
    ],
    textFrames: [
      { id: 'nf_1', name: null, storyId: 'ns_1', pageId: 'np_0', spreadId: 'nsp_0', previousFrameId: null, nextFrameId: 'nf_2', overset: false, visible: true, bounds: [36, 36, 400, 300], columnCount: 1, characterCount: 8, contentsPreview: 'Romen ' },
      { id: 'nf_2', name: null, storyId: 'ns_1', pageId: 'np_1', spreadId: 'nsp_1', previousFrameId: 'nf_1', nextFrameId: 'nf_3', overset: false, visible: true, bounds: [36, 36, 400, 300], columnCount: 1, characterCount: 8, contentsPreview: 'rakamlı ' },
      { id: 'nf_3', name: null, storyId: 'ns_1', pageId: 'np_2', spreadId: 'nsp_2', previousFrameId: 'nf_2', nextFrameId: null, overset: false, visible: true, bounds: [36, 36, 400, 300], columnCount: 1, characterCount: 7, contentsPreview: 'başlangıç' },
    ],
    fonts: [{ name: 'Georgia', fontFamily: 'Georgia', postScriptName: 'Georgia', status: 'installed', rawStatus: 'INSTALLED' }],
    preflightSummary: {
      hasOverset: false,
      oversetStoryIds: [],
      oversetFrameIds: [],
      hasMissingFonts: false,
      missingFonts: [],
    },
  };

  const mapping = buildAndVerifyIdmlToNativeIdentityMapping({
    idmlReport: report,
    nativeReport,
    expectedStoryId: 'st_main',
    expectedOrderedFrameIds: ['tf_1', 'tf_2', 'tf_3'],
    expectedBlocks: [{ text: 'Romen rakamlı başlangıç', styleName: 'Govde_Metin' }],
    stage: 'post-reopen',
  });

  assert.deepEqual(
    mapping.frameMappings.map((m) => m.idmlPageIndex),
    [0, 1, 2],
  );
  assert.deepEqual(
    mapping.frameMappings.map((m) => m.nativePageIndex),
    [0, 1, 2],
  );
});

test('design-dna extractPublicationLayoutFeatures sorts reversed spreads by declaredOrder and excludes undeclared spreads from primaryTypography', () => {
  const report: IdmlInspectionReport = {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'dna-order',
    fileName: 'dna-order.idml',
    sha256: 'c'.repeat(64),
    documentFingerprint: 'd'.repeat(64),
    inspectedAt: '2026-01-01T00:00:00.000Z',
    idmlVersion: '19.0',
    status: 'parsed',
    previewMode: 'approximate-structural-idml',
    isSampleData: true,
    swatches: [],
    fonts: [],
    zipManifest: [],
    counts: {
      zipEntries: 10,
      totalUncompressedBytes: 4096,
      spreads: 3,
      masterSpreads: 0,
      pages: 3,
      storiesTotal: 3,
      storiesActive: 3,
      storiesOrphan: 0,
      storiesMasterOnly: 0,
      textFrames: 3,
      imageFrames: 0,
      nestedGroupFrames: 0,
      paragraphStyles: 3,
      characterStyles: 0,
      objectStyles: 0,
      swatches: 0,
    },
    spreads: [
      {
        spreadId: 'sp_undeclared',
        filePath: 'Spreads/Spread_00_undeclared.xml',
        spreadType: 'document-spread',
        declaredOrder: null,
        declaredInDesignMap: false,
        pageCount: 1,
        pages: [{ pageId: 'p_un', name: '0', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 }, worldBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
        textFrameIds: ['tf_un'],
        imageFrameIds: [],
      },
      {
        spreadId: 'sp_second',
        filePath: 'Spreads/Spread_01_second.xml',
        spreadType: 'document-spread',
        declaredOrder: 1,
        declaredInDesignMap: true,
        pageCount: 1,
        pages: [{ pageId: 'p_2', name: '2', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 }, worldBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
        textFrameIds: ['tf_second'],
        imageFrameIds: [],
      },
      {
        spreadId: 'sp_first',
        filePath: 'Spreads/Spread_02_first.xml',
        spreadType: 'document-spread',
        declaredOrder: 0,
        declaredInDesignMap: true,
        pageCount: 1,
        pages: [{ pageId: 'p_1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 }, worldBounds: { top: 0, left: 0, bottom: 842, right: 595 } }],
        textFrameIds: ['tf_first'],
        imageFrameIds: [],
      },
    ],
    textFrames: [
      {
        frameId: 'tf_un',
        spreadId: 'sp_undeclared',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'p_un',
        pageName: '0',
        parentStoryId: 'st_un',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        bounds: { top: 36, left: 36, bottom: 400, right: 300 },
        worldBounds: { top: 36, left: 36, bottom: 400, right: 300 },
      },
      {
        frameId: 'tf_second',
        spreadId: 'sp_second',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'p_2',
        pageName: '2',
        parentStoryId: 'st_second',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        bounds: { top: 36, left: 36, bottom: 400, right: 300 },
        worldBounds: { top: 36, left: 36, bottom: 400, right: 300 },
      },
      {
        frameId: 'tf_first',
        spreadId: 'sp_first',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'p_1',
        pageName: '1',
        parentStoryId: 'st_first',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        bounds: { top: 36, left: 36, bottom: 400, right: 300 },
        worldBounds: { top: 36, left: 36, bottom: 400, right: 300 },
      },
    ],
    imageFrames: [],
    stories: [
      {
        storyId: 'st_un',
        filePath: 'Stories/Story_un.xml',
        isActive: true,
        storyContext: 'document-active',
        editSafety: 'safe-editable',
        referencedByFrameIds: ['tf_un'],
        referencedByMasterFrameIds: [],
        referencedOnSpreadIds: ['sp_undeclared'],
        referencedOnMasterSpreadIds: [],
        characterCount: 100,
        wordCount: 20,
        paragraphCount: 1,
        appliedParagraphStyles: ['ParagraphStyle/Undeclared_Body'],
        appliedCharacterStyles: [],
        sampleExcerpt: 'Undeclared spread text',
        unsupportedConstructs: [],
      },
      {
        storyId: 'st_second',
        filePath: 'Stories/Story_second.xml',
        isActive: true,
        storyContext: 'document-active',
        editSafety: 'safe-editable',
        referencedByFrameIds: ['tf_second'],
        referencedByMasterFrameIds: [],
        referencedOnSpreadIds: ['sp_second'],
        referencedOnMasterSpreadIds: [],
        characterCount: 100,
        wordCount: 20,
        paragraphCount: 1,
        appliedParagraphStyles: ['ParagraphStyle/Second_Body'],
        appliedCharacterStyles: [],
        sampleExcerpt: 'Second spread text',
        unsupportedConstructs: [],
      },
      {
        storyId: 'st_first',
        filePath: 'Stories/Story_first.xml',
        isActive: true,
        storyContext: 'document-active',
        editSafety: 'safe-editable',
        referencedByFrameIds: ['tf_first'],
        referencedByMasterFrameIds: [],
        referencedOnSpreadIds: ['sp_first'],
        referencedOnMasterSpreadIds: [],
        characterCount: 100,
        wordCount: 20,
        paragraphCount: 1,
        appliedParagraphStyles: ['ParagraphStyle/Opening_Body'],
        appliedCharacterStyles: [],
        sampleExcerpt: 'Opening spread text',
        unsupportedConstructs: [],
      },
    ],
    styles: [
      { styleId: 'ParagraphStyle/Undeclared_Body', name: 'Undeclared_Body', kind: 'paragraph', basedOn: null, fontFamily: 'Comic Sans MS', pointSize: 14, leading: '18' },
      { styleId: 'ParagraphStyle/Second_Body', name: 'Second_Body', kind: 'paragraph', basedOn: null, fontFamily: 'Helvetica', pointSize: 11, leading: '14' },
      { styleId: 'ParagraphStyle/Opening_Body', name: 'Opening_Body', kind: 'paragraph', basedOn: null, fontFamily: 'Minion Pro', pointSize: 10, leading: '13' },
    ],
    findings: [],
  };

  const features = extractPublicationLayoutFeatures(report);
  assert.deepEqual(
    features.spreads.map((s) => ({ spreadId: s.spreadId, spreadIndex: s.spreadIndex })),
    [
      { spreadId: 'sp_first', spreadIndex: 0 },
      { spreadId: 'sp_second', spreadIndex: 1 },
    ],
  );
  assert.equal(features.spreads[0]?.typography.primaryBodyFontFamily, 'Minion Pro');
  assert.equal(features.spreads[1]?.typography.primaryBodyFontFamily, 'Helvetica');
  assert.equal(
    features.spreads.some((s) => s.typography.primaryBodyFontFamily === 'Comic Sans MS'),
    false,
    'undeclared spread typography must be excluded from extracted features',
  );
});
