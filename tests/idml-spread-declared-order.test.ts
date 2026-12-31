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

const DEFAULT_PAGE_BOUNDS = { top: 0, left: 0, bottom: 842, right: 595 };
const DEFAULT_FRAME_BOUNDS = { top: 36, left: 36, bottom: 400, right: 300 };

function makeSpreadXml(input: {
  spreadId: string;
  pageId: string;
  pageName: string;
  frameId?: string;
  storyId?: string;
}): string {
  const frameXml = input.frameId && input.storyId
    ? `<TextFrame Self="${input.frameId}" ParentStory="${input.storyId}" PreviousTextFrame="n" NextTextFrame="n" ItemTransform="1 0 0 1 0 0" Visible="true"><Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray><PathPointType Anchor="36 36" LeftDirection="36 36" RightDirection="36 36"/><PathPointType Anchor="36 300" LeftDirection="36 300" RightDirection="36 300"/><PathPointType Anchor="300 300" LeftDirection="300 300" RightDirection="300 300"/><PathPointType Anchor="300 36" LeftDirection="300 36" RightDirection="300 36"/></PathPointArray></GeometryPathType></PathGeometry></Properties></TextFrame>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="${input.spreadId}" PageCount="1">
    <Page Self="${input.pageId}" Name="${input.pageName}" AppliedMaster="n" GeometricBounds="0 0 842 595" ItemTransform="1 0 0 1 0 0" />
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

async function buildForensicSpreadArchiveBuffer(): Promise<Buffer> {
  const baseBuf = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(baseBuf);

  // Add spreads whose alphabetical ZIP paths are reversed relative to designmap.xml declaration order
  zip.file('Spreads/Spread_uA_last.xml', makeSpreadXml({ spreadId: 'uA_last', pageId: 'page_a', pageName: '1' }));
  zip.file('Spreads/Spread_uM_middle.xml', makeSpreadXml({ spreadId: 'uM_middle', pageId: 'page_m', pageName: 'ii' }));
  zip.file('Spreads/Spread_uZ_first.xml', makeSpreadXml({ spreadId: 'uZ_first', pageId: 'page_z', pageName: 'i' }));
  zip.file('Spreads/Spread_uOrphan.xml', makeSpreadXml({ spreadId: 'uOrphan', pageId: 'page_orphan', pageName: '99' }));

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

  return zip.generateAsync({ type: 'nodebuffer' });
}

async function extractDesignMapSpreadRefs(archiveBuffer: Buffer): Promise<string[]> {
  const zip = await JSZip.loadAsync(archiveBuffer);
  const designMap = await zip.file('designmap.xml')!.async('string');
  return [...designMap.matchAll(/<idPkg:Spread\s+src="([^"]+)"/g)].map((m) => m[1]);
}

function makeSpreadRecord(input: {
  spreadId: string;
  filePath: string;
  declaredOrder: number | null;
  declaredInDesignMap: boolean;
  pageId: string;
  pageName: string;
  textFrameIds?: string[];
}): IdmlSpreadRecord {
  return {
    spreadId: input.spreadId,
    filePath: input.filePath,
    spreadType: 'document-spread',
    declaredOrder: input.declaredOrder,
    declaredInDesignMap: input.declaredInDesignMap,
    pageCount: 1,
    pages: [{
      pageId: input.pageId,
      name: input.pageName,
      appliedMaster: null,
      geometricBounds: DEFAULT_PAGE_BOUNDS,
      worldBounds: DEFAULT_PAGE_BOUNDS,
    }],
    textFrameIds: input.textFrameIds ?? [],
    imageFrameIds: [],
  };
}

function makeTextFrameRecord(input: {
  frameId: string;
  spreadId: string;
  pageId: string;
  pageName: string;
  parentStoryId: string;
  previousFrameId?: string | null;
  nextFrameId?: string | null;
}): IdmlInspectionReport['textFrames'][number] {
  return {
    frameId: input.frameId,
    spreadId: input.spreadId,
    spreadType: 'document-spread',
    isVisible: true,
    pageId: input.pageId,
    pageName: input.pageName,
    parentStoryId: input.parentStoryId,
    parentStoryResolved: true,
    previousFrameId: input.previousFrameId ?? null,
    nextFrameId: input.nextFrameId ?? null,
    nestingDepth: 0,
    resolutionConfidence: 'exact',
    bounds: DEFAULT_FRAME_BOUNDS,
    worldBounds: DEFAULT_FRAME_BOUNDS,
  };
}

function makeStoryRecord(input: {
  storyId: string;
  filePath: string;
  frameIds: string[];
  spreadIds: string[];
  paragraphStyle: string;
  sampleExcerpt: string;
  characterCount: number;
  wordCount: number;
}): IdmlInspectionReport['stories'][number] {
  return {
    storyId: input.storyId,
    filePath: input.filePath,
    isActive: true,
    storyContext: 'document-active',
    editSafety: 'safe-editable',
    referencedByFrameIds: input.frameIds,
    referencedByMasterFrameIds: [],
    referencedOnSpreadIds: input.spreadIds,
    referencedOnMasterSpreadIds: [],
    characterCount: input.characterCount,
    wordCount: input.wordCount,
    paragraphCount: 1,
    appliedParagraphStyles: [input.paragraphStyle],
    appliedCharacterStyles: [],
    sampleExcerpt: input.sampleExcerpt,
    unsupportedConstructs: [],
  };
}

function makeSyntheticReport(input: {
  fileId: string;
  fileName: string;
  shaChar: string;
  fpChar: string;
  spreads: IdmlSpreadRecord[];
  textFrames: IdmlInspectionReport['textFrames'];
  stories: IdmlInspectionReport['stories'];
  styles?: IdmlInspectionReport['styles'];
}): IdmlInspectionReport {
  const styles = input.styles ?? [];
  return {
    schemaVersion: SCHEMA_VERSION,
    fileId: input.fileId,
    fileName: input.fileName,
    sha256: input.shaChar.repeat(64),
    documentFingerprint: input.fpChar.repeat(64),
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
      spreads: input.spreads.length,
      masterSpreads: 0,
      pages: input.spreads.length,
      storiesTotal: input.stories.length,
      storiesActive: input.stories.length,
      storiesOrphan: 0,
      storiesMasterOnly: 0,
      textFrames: input.textFrames.length,
      imageFrames: 0,
      nestedGroupFrames: 0,
      paragraphStyles: Math.max(1, styles.length),
      characterStyles: 0,
      objectStyles: 0,
      swatches: 0,
    },
    spreads: input.spreads,
    textFrames: input.textFrames,
    imageFrames: [],
    stories: input.stories,
    styles,
    findings: [],
  };
}

function buildRomanSectionsNativeReport(): NativeComposedInspectionReport {
  return {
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
}

test('inspectIdmlArchiveSession populates declaredOrder from designmap.xml and reports undeclared spreads via zipManifest and findings', async () => {
  const modifiedBuf = await buildForensicSpreadArchiveBuffer();
  const session = await inspectIdmlArchiveSession(modifiedBuf, {
    fileId: 'forensic-idml',
    fileName: 'forensic.idml',
  });
  const report = session.report;

  // Report remains schema-valid
  assert.equal(IdmlInspectionReportSchema.safeParse(report).success, true);

  // Declared spreads carry explicit declaredOrder and declaredInDesignMap in canonical designmap.xml order
  const declarationStatus = Object.fromEntries(
    report.spreads.map((record) => [
      record.spreadId,
      { declaredInDesignMap: record.declaredInDesignMap, declaredOrder: record.declaredOrder },
    ]),
  );
  assert.deepEqual(declarationStatus, {
    uZ_first: { declaredInDesignMap: true, declaredOrder: 0 },
    uM_middle: { declaredInDesignMap: true, declaredOrder: 1 },
    uA_last: { declaredInDesignMap: true, declaredOrder: 2 },
    uM1: { declaredInDesignMap: true, declaredOrder: 0 },
  });

  // Undeclared spreads remain in zipManifest for forensics and emit UNDECLARED_SPREAD_ENTRY warnings
  const manifestPaths = new Set(report.zipManifest.map((entry) => entry.path));
  assert.ok(manifestPaths.has('Spreads/Spread_uOrphan.xml'), 'undeclared document spread must remain in zipManifest');
  assert.ok(manifestPaths.has('MasterSpreads/MasterSpread_uMOrphan.xml'), 'undeclared master spread must remain in zipManifest');
  const undeclaredPaths = new Set(
    report.findings
      .filter((finding) => finding.code === 'UNDECLARED_SPREAD_ENTRY')
      .map((finding) => finding.filePath),
  );
  assert.ok(undeclaredPaths.has('Spreads/Spread_uOrphan.xml'), 'undeclared document spread must emit UNDECLARED_SPREAD_ENTRY');
  assert.ok(undeclaredPaths.has('MasterSpreads/MasterSpread_uMOrphan.xml'), 'undeclared master spread must emit UNDECLARED_SPREAD_ENTRY');

  // Canonical ordering helper preserves designmap.xml sequence for document spreads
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
      pages: [{ pageId: 'p2', name: '2', appliedMaster: null, geometricBounds: DEFAULT_PAGE_BOUNDS }],
      textFrameIds: [],
      imageFrameIds: [],
    },
    {
      spreadId: 'legacy_1',
      filePath: 'Spreads/Spread_legacy_1.xml',
      spreadType: 'document-spread',
      pageCount: 1,
      pages: [{ pageId: 'p1', name: '1', appliedMaster: null, geometricBounds: DEFAULT_PAGE_BOUNDS }],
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
  const baseReport = await inspectIdmlBuffer(sourceIdml, { fileId: 'base-12', fileName: 'minimal.idml' });

  const slots = allocateMultiFrameSlots({
    report: baseReport,
    existingFrameIds: ['tf_headline_12'],
    newFrameCount: 12,
    templatePageBounds: [0, 0, 842, 595],
    templateFrameBounds: [36, 36, 400, 300],
    oneFramePerNewSpread: true,
  });

  const expectedNewSpreadIds = Array.from({ length: 12 }, (_, i) => `fw_spread_${String(i + 1).padStart(4, '0')}`);
  assert.deepEqual(slots.slice(1).map((s) => s.spreadId), expectedNewSpreadIds);

  const composed = await composeMultiFrameIdmlPackage({
    source: sourceIdml,
    storyId: 'u201',
    paragraphs: [{ text: 'Çok sayfalı akış testi.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
    frames: slots,
  });

  const expectedAddedPaths = expectedNewSpreadIds.map((id) => `Spreads/Spread_${id}.xml`);
  assert.deepEqual(composed.addedSpreadPaths, expectedAddedPaths);

  const outZip = await JSZip.loadAsync(composed.buffer);
  const outStylesBytes = await outZip.file('Resources/Styles.xml')!.async('nodebuffer');
  assert.equal(Buffer.compare(sourceStylesBytes, outStylesBytes), 0, 'Resources/Styles.xml must remain byte-identical');

  const spreadRefs = await extractDesignMapSpreadRefs(composed.buffer);
  assert.deepEqual(spreadRefs.slice(-12), expectedAddedPaths);

  const outReport = await inspectIdmlBuffer(composed.buffer, { fileId: 'out-12', fileName: 'out-12.idml' });
  const orderedOutSpreads = orderDeclaredSpreads(outReport.spreads, 'document-spread');
  assert.deepEqual(orderedOutSpreads.slice(-12).map((s) => s.spreadId), expectedNewSpreadIds);
  assert.deepEqual(orderedOutSpreads.map((s) => s.declaredOrder), orderedOutSpreads.map((_, idx) => idx));
});

test('composeMultiFrameIdmlPackage preserves exact slot order in designmap.xml for custom unpadded spread IDs', async () => {
  const sourceIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const baseReport = await inspectIdmlBuffer(sourceIdml, { fileId: 'base-custom', fileName: 'minimal.idml' });
  const slots = allocateMultiFrameSlots({
    report: baseReport,
    existingFrameIds: ['tf_headline_12'],
    newFrameCount: 11,
    templatePageBounds: [0, 0, 842, 595],
    templateFrameBounds: [36, 36, 400, 300],
    oneFramePerNewSpread: true,
  });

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
    paragraphs: [{ text: 'Özel önek sırası testi.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
    frames: customUnpaddedSlots,
  });

  const expectedCustomPaths = Array.from({ length: 11 }, (_, i) => `Spreads/Spread_custom_spread_${i + 1}.xml`);
  assert.deepEqual(customComposed.addedSpreadPaths, expectedCustomPaths);
  const customRefs = await extractDesignMapSpreadRefs(customComposed.buffer);
  assert.deepEqual(customRefs.slice(-11), expectedCustomPaths);
});

test('native-bridge page lookup and identity verification sort reversed ZIP spreads by declaredOrder and exclude undeclared spreads', () => {
  const report = makeSyntheticReport({
    fileId: 'mag-roman',
    fileName: 'roman-sections.idml',
    shaChar: 'a',
    fpChar: 'b',
    spreads: [
      makeSpreadRecord({ spreadId: 'sp_orphan', filePath: 'Spreads/Spread_00_orphan.xml', declaredOrder: null, declaredInDesignMap: false, pageId: 'pg_orphan', pageName: '99' }),
      makeSpreadRecord({ spreadId: 'sp_body_1', filePath: 'Spreads/Spread_01_body.xml', declaredOrder: 2, declaredInDesignMap: true, pageId: 'pg_body_1', pageName: '1', textFrameIds: ['tf_3'] }),
      makeSpreadRecord({ spreadId: 'sp_front_ii', filePath: 'Spreads/Spread_02_front_ii.xml', declaredOrder: 1, declaredInDesignMap: true, pageId: 'pg_front_ii', pageName: 'ii', textFrameIds: ['tf_2'] }),
      makeSpreadRecord({ spreadId: 'sp_front_i', filePath: 'Spreads/Spread_03_front_i.xml', declaredOrder: 0, declaredInDesignMap: true, pageId: 'pg_front_i', pageName: 'i', textFrameIds: ['tf_1'] }),
    ],
    textFrames: [
      makeTextFrameRecord({ frameId: 'tf_1', spreadId: 'sp_front_i', pageId: 'pg_front_i', pageName: 'i', parentStoryId: 'st_main', nextFrameId: 'tf_2' }),
      makeTextFrameRecord({ frameId: 'tf_2', spreadId: 'sp_front_ii', pageId: 'pg_front_ii', pageName: 'ii', parentStoryId: 'st_main', previousFrameId: 'tf_1', nextFrameId: 'tf_3' }),
      makeTextFrameRecord({ frameId: 'tf_3', spreadId: 'sp_body_1', pageId: 'pg_body_1', pageName: '1', parentStoryId: 'st_main', previousFrameId: 'tf_2' }),
    ],
    stories: [
      makeStoryRecord({
        storyId: 'st_main',
        filePath: 'Stories/Story_st_main.xml',
        frameIds: ['tf_1', 'tf_2', 'tf_3'],
        spreadIds: ['sp_front_i', 'sp_front_ii', 'sp_body_1'],
        paragraphStyle: 'ParagraphStyle/Govde_Metin',
        sampleExcerpt: 'Romen rakamlı başlangıç',
        characterCount: 20,
        wordCount: 3,
      }),
    ],
  });

  // Pre-dispatch lookup aligns to declaredOrder and excludes undeclared spread
  const lookup = buildComposedIdmlPageLookup(report);
  assert.equal(lookup.pageIndexById.has('pg_orphan'), false);
  assert.equal(lookup.pageIndexById.get('pg_front_i'), 0);
  assert.equal(lookup.pageIndexById.get('pg_front_ii'), 1);
  assert.equal(lookup.pageIndexById.get('pg_body_1'), 2);

  // Post-reopen native verification aligns IDML pageIndex to native doc.pages without NATIVE_STORY_IDENTITY_MISMATCH
  const mapping = buildAndVerifyIdmlToNativeIdentityMapping({
    idmlReport: report,
    nativeReport: buildRomanSectionsNativeReport(),
    expectedStoryId: 'st_main',
    expectedOrderedFrameIds: ['tf_1', 'tf_2', 'tf_3'],
    expectedBlocks: [{ text: 'Romen rakamlı başlangıç', styleName: 'Govde_Metin' }],
    stage: 'post-reopen',
  });

  assert.deepEqual(mapping.frameMappings.map((m) => m.idmlPageIndex), [0, 1, 2]);
  assert.deepEqual(mapping.frameMappings.map((m) => m.nativePageIndex), [0, 1, 2]);
});

test('design-dna extractPublicationLayoutFeatures sorts reversed spreads by declaredOrder and excludes undeclared spreads from primaryTypography', () => {
  const report = makeSyntheticReport({
    fileId: 'dna-order',
    fileName: 'dna-order.idml',
    shaChar: 'c',
    fpChar: 'd',
    spreads: [
      makeSpreadRecord({ spreadId: 'sp_undeclared', filePath: 'Spreads/Spread_00_undeclared.xml', declaredOrder: null, declaredInDesignMap: false, pageId: 'p_un', pageName: '0', textFrameIds: ['tf_un'] }),
      makeSpreadRecord({ spreadId: 'sp_second', filePath: 'Spreads/Spread_01_second.xml', declaredOrder: 1, declaredInDesignMap: true, pageId: 'p_2', pageName: '2', textFrameIds: ['tf_second'] }),
      makeSpreadRecord({ spreadId: 'sp_first', filePath: 'Spreads/Spread_02_first.xml', declaredOrder: 0, declaredInDesignMap: true, pageId: 'p_1', pageName: '1', textFrameIds: ['tf_first'] }),
    ],
    textFrames: [
      makeTextFrameRecord({ frameId: 'tf_un', spreadId: 'sp_undeclared', pageId: 'p_un', pageName: '0', parentStoryId: 'st_un' }),
      makeTextFrameRecord({ frameId: 'tf_second', spreadId: 'sp_second', pageId: 'p_2', pageName: '2', parentStoryId: 'st_second' }),
      makeTextFrameRecord({ frameId: 'tf_first', spreadId: 'sp_first', pageId: 'p_1', pageName: '1', parentStoryId: 'st_first' }),
    ],
    stories: [
      makeStoryRecord({ storyId: 'st_un', filePath: 'Stories/Story_un.xml', frameIds: ['tf_un'], spreadIds: ['sp_undeclared'], paragraphStyle: 'ParagraphStyle/Undeclared_Body', sampleExcerpt: 'Undeclared spread text', characterCount: 100, wordCount: 20 }),
      makeStoryRecord({ storyId: 'st_second', filePath: 'Stories/Story_second.xml', frameIds: ['tf_second'], spreadIds: ['sp_second'], paragraphStyle: 'ParagraphStyle/Second_Body', sampleExcerpt: 'Second spread text', characterCount: 100, wordCount: 20 }),
      makeStoryRecord({ storyId: 'st_first', filePath: 'Stories/Story_first.xml', frameIds: ['tf_first'], spreadIds: ['sp_first'], paragraphStyle: 'ParagraphStyle/Opening_Body', sampleExcerpt: 'Opening spread text', characterCount: 100, wordCount: 20 }),
    ],
    styles: [
      { styleId: 'ParagraphStyle/Undeclared_Body', name: 'Undeclared_Body', kind: 'paragraph', basedOn: null, fontFamily: 'Comic Sans MS', pointSize: 14, leading: '18' },
      { styleId: 'ParagraphStyle/Second_Body', name: 'Second_Body', kind: 'paragraph', basedOn: null, fontFamily: 'Helvetica', pointSize: 11, leading: '14' },
      { styleId: 'ParagraphStyle/Opening_Body', name: 'Opening_Body', kind: 'paragraph', basedOn: null, fontFamily: 'Minion Pro', pointSize: 10, leading: '13' },
    ],
  });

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
