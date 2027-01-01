import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  allocateMultiFrameSlots,
  composeMultiFrameIdmlPackage,
} from '../packages/idml-core/src/composer/multi-frame.ts';
import {
  inspectIdmlArchiveSession,
  inspectIdmlBuffer,
  resolveCanonicalSpreadEntries,
} from '../packages/idml-core/src/index.ts';
import { buildComposedIdmlPageLookup } from '../packages/native-bridge/src/composed-idml-pre-dispatch.ts';
import { buildIdmlPageIndexAndOriginLookup } from '../packages/native-bridge/src/composed-idml-verification.ts';

interface SyntheticSpreadSpec {
  readonly filePath: string;
  readonly spreadId: string;
  readonly isMaster?: boolean;
  readonly pages: ReadonlyArray<{
    readonly pageId: string;
    readonly name: string;
    readonly left?: number;
  }>;
}

function buildSpreadXml(spec: SyntheticSpreadSpec): string {
  const pkgTag = spec.isMaster ? 'idPkg:MasterSpread' : 'idPkg:Spread';
  const nodeTag = spec.isMaster ? 'MasterSpread' : 'Spread';
  const pagesXml = spec.pages
    .map((p, idx) => {
      const left = p.left ?? idx * 595;
      return `<Page Self="${p.pageId}" Name="${p.name}" AppliedMaster="n" GeometricBounds="0 0 842 595" ItemTransform="1 0 0 1 ${left} 0"/>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<${pkgTag} xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <${nodeTag} Self="${spec.spreadId}" PageCount="${spec.pages.length}">
    ${pagesXml}
  </${nodeTag}>
</${pkgTag}>`;
}

async function buildCustomSpreadOrderIdml(options: {
  readonly zipSpreads: readonly SyntheticSpreadSpec[];
  readonly declaredSpreadRefs: readonly string[];
  readonly declaredMasterRefs?: readonly string[];
}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.adobe.indesign-idml-package', { compression: 'STORE' });
  const spreadRefNodes = options.declaredSpreadRefs
    .map((ref) => `  <idPkg:Spread src="${ref}"/>`)
    .join('\n');
  const masterRefNodes = (options.declaredMasterRefs ?? [])
    .map((ref) => `  <idPkg:MasterSpread src="${ref}"/>`)
    .join('\n');
  const designMapXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
${masterRefNodes}
${spreadRefNodes}
</Document>`;
  zip.file('designmap.xml', designMapXml);
  for (const spread of options.zipSpreads) {
    zip.file(spread.filePath, buildSpreadXml(spread));
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

test('inspectIdmlArchiveSession orders spreads strictly by designmap.xml, deduplicates refs, excludes orphan spreads, and emits a warning finding', async () => {
  const buffer = await buildCustomSpreadOrderIdml({
    // ZIP entry order intentionally puts Spread_a_second before Spread_z_first and includes an undeclared orphan spread.
    zipSpreads: [
      {
        filePath: 'MasterSpreads/MasterSpread_m1.xml',
        spreadId: 'ms_m1',
        isMaster: true,
        pages: [{ pageId: 'mp_1', name: 'A' }],
      },
      {
        filePath: 'Spreads/Spread_a_second.xml',
        spreadId: 'sp_second',
        pages: [{ pageId: 'p_2', name: '2' }],
      },
      {
        filePath: 'Spreads/Spread_orphan.xml',
        spreadId: 'sp_orphan',
        pages: [{ pageId: 'p_orphan', name: '99' }],
      },
      {
        filePath: 'Spreads/Spread_z_first.xml',
        spreadId: 'sp_first',
        pages: [{ pageId: 'p_1', name: '1' }],
      },
    ],
    // designmap.xml declares z_first before a_second and repeats z_first to test deduplication.
    declaredSpreadRefs: [
      'Spreads/Spread_z_first.xml',
      'Spreads/Spread_a_second.xml',
      'Spreads/Spread_z_first.xml',
    ],
    declaredMasterRefs: ['MasterSpreads/MasterSpread_m1.xml'],
  });

  const session = await inspectIdmlArchiveSession(buffer, {
    fileId: 'canonical-order-test',
    fileName: 'canonical-order.idml',
  });

  assert.deepEqual(
    session.report.spreads.map((s) => ({
      spreadId: s.spreadId,
      filePath: s.filePath,
      spreadType: s.spreadType,
    })),
    [
      { spreadId: 'sp_first', filePath: 'Spreads/Spread_z_first.xml', spreadType: 'document-spread' },
      { spreadId: 'sp_second', filePath: 'Spreads/Spread_a_second.xml', spreadType: 'document-spread' },
      { spreadId: 'ms_m1', filePath: 'MasterSpreads/MasterSpread_m1.xml', spreadType: 'master-spread' },
    ],
  );
  assert.equal(
    session.report.spreads.some((s) => s.filePath === 'Spreads/Spread_orphan.xml' || s.spreadId === 'sp_orphan'),
    false,
  );
  assert.equal(session.report.counts.spreads, 2);
  assert.equal(session.report.counts.masterSpreads, 1);

  const orphanFinding = session.report.findings.find(
    (f) => f.code === 'UNDECLARED_SPREAD_ENTRY' && f.filePath === 'Spreads/Spread_orphan.xml',
  );
  assert.ok(orphanFinding, 'Expected UNDECLARED_SPREAD_ENTRY warning finding for Spreads/Spread_orphan.xml');
  assert.equal(orphanFinding.severity, 'warning');
});

test('composeMultiFrameIdmlPackage registers 12 continuation spreads in exact allocation order in designmap.xml', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const sourceZip = await JSZip.loadAsync(source);
  const sourceStylesBytes = await sourceZip.file('Resources/Styles.xml')!.async('nodebuffer');
  const sourceReport = await inspectIdmlBuffer(source, {
    fileId: 'source-minimal',
    fileName: 'minimal-valid.idml',
  });

  const existingFrame = sourceReport.textFrames.find((f) => f.parentStoryId === 'u201');
  assert.ok(existingFrame, 'Expected existing active frame for story u201');

  const slots = allocateMultiFrameSlots({
    report: sourceReport,
    existingFrameIds: [existingFrame.frameId],
    newFrameCount: 12,
    templateFrameBounds: [72, 72, 770, 523],
    templatePageBounds: [0, 0, 842, 595],
    oneFramePerNewSpread: true,
  });

  const composed = await composeMultiFrameIdmlPackage({
    source,
    storyId: 'u201',
    paragraphs: Array.from({ length: 13 }, (_, i) => `Devam paragrafı ${i + 1}`),
    paragraphStyleId: 'ParagraphStyle/Govde_Metin',
    frames: slots,
  });

  const outZip = await JSZip.loadAsync(composed.buffer);
  const outStylesBytes = await outZip.file('Resources/Styles.xml')!.async('nodebuffer');
  assert.equal(Buffer.compare(sourceStylesBytes, outStylesBytes), 0, 'Resources/Styles.xml must stay byte-identical');

  const designMapXml = await outZip.file('designmap.xml')!.async('string');
  const declaredSpreads = [...designMapXml.matchAll(/<idPkg:Spread\s+src="([^"]+)"/g)].map((m) => m[1]!);

  const expectedNewPaths = Array.from({ length: 12 }, (_, i) => `Spreads/Spread_fw_spread_${i + 1}.xml`);
  assert.deepEqual(composed.addedSpreadPaths, expectedNewPaths);

  const idxSpread2 = declaredSpreads.indexOf('Spreads/Spread_fw_spread_2.xml');
  const idxSpread10 = declaredSpreads.indexOf('Spreads/Spread_fw_spread_10.xml');
  assert.ok(idxSpread2 >= 0 && idxSpread10 >= 0, 'Expected fw_spread_2 and fw_spread_10 in designmap.xml');
  assert.ok(idxSpread2 < idxSpread10, `Expected fw_spread_2 (${idxSpread2}) to precede fw_spread_10 (${idxSpread10})`);
  assert.deepEqual(declaredSpreads.slice(-12), expectedNewPaths);

  const reinspected = await inspectIdmlBuffer(composed.buffer, {
    fileId: 'composed-12-spreads',
    fileName: 'composed-12-spreads.idml',
  });
  const docSpreadPaths = reinspected.spreads
    .filter((s) => s.spreadType === 'document-spread')
    .map((s) => s.filePath);
  assert.deepEqual(docSpreadPaths.slice(-12), expectedNewPaths);
});

test('buildIdmlPageIndexAndOriginLookup and buildComposedIdmlPageLookup map Roman-numeral pages in canonical designmap.xml order', async () => {
  const buffer = await buildCustomSpreadOrderIdml({
    // ZIP order puts numeric body pages before Roman front-matter pages.
    zipSpreads: [
      {
        filePath: 'Spreads/Spread_a_body.xml',
        spreadId: 'sp_body',
        pages: [
          { pageId: 'p_1', name: '1', left: 0 },
          { pageId: 'p_2', name: '2', left: 595 },
        ],
      },
      {
        filePath: 'Spreads/Spread_z_front.xml',
        spreadId: 'sp_front',
        pages: [
          { pageId: 'p_i', name: 'i', left: 0 },
          { pageId: 'p_ii', name: 'ii', left: 595 },
        ],
      },
    ],
    declaredSpreadRefs: [
      'Spreads/Spread_z_front.xml',
      'Spreads/Spread_a_body.xml',
    ],
  });

  const report = await inspectIdmlBuffer(buffer, {
    fileId: 'roman-numeral-test',
    fileName: 'roman-numeral.idml',
  });

  const verifyLookup = buildIdmlPageIndexAndOriginLookup(report);
  const preDispatchLookup = buildComposedIdmlPageLookup(report);

  for (const lookup of [verifyLookup, preDispatchLookup]) {
    assert.equal(lookup.pageIndexById.get('p_i'), 0);
    assert.equal(lookup.pageIndexById.get('p_ii'), 1);
    assert.equal(lookup.pageIndexById.get('p_1'), 2);
    assert.equal(lookup.pageIndexById.get('p_2'), 3);
  }
});

test('buildIdmlPageIndexAndOriginLookup and buildComposedIdmlPageLookup map restarting section pages (1, 2, 1, 2) in canonical designmap.xml order', async () => {
  const buffer = await buildCustomSpreadOrderIdml({
    // ZIP order reverses Section B before Section A.
    zipSpreads: [
      {
        filePath: 'Spreads/Spread_a_secB.xml',
        spreadId: 'sp_secB',
        pages: [
          { pageId: 'secB_p1', name: '1', left: 0 },
          { pageId: 'secB_p2', name: '2', left: 595 },
        ],
      },
      {
        filePath: 'Spreads/Spread_z_secA.xml',
        spreadId: 'sp_secA',
        pages: [
          { pageId: 'secA_p1', name: '1', left: 0 },
          { pageId: 'secA_p2', name: '2', left: 595 },
        ],
      },
    ],
    declaredSpreadRefs: [
      'Spreads/Spread_z_secA.xml',
      'Spreads/Spread_a_secB.xml',
    ],
  });

  const report = await inspectIdmlBuffer(buffer, {
    fileId: 'restarting-sections-test',
    fileName: 'restarting-sections.idml',
  });

  const verifyLookup = buildIdmlPageIndexAndOriginLookup(report);
  const preDispatchLookup = buildComposedIdmlPageLookup(report);

  for (const lookup of [verifyLookup, preDispatchLookup]) {
    assert.equal(lookup.pageIndexById.get('secA_p1'), 0);
    assert.equal(lookup.pageIndexById.get('secA_p2'), 1);
    assert.equal(lookup.pageIndexById.get('secB_p1'), 2);
    assert.equal(lookup.pageIndexById.get('secB_p2'), 3);
  }
});

function buildMinimalSpreadXml(spreadId: string, pageId: string, pageName: string, storyId: string, frameId: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Spread xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Spread Self="${spreadId}" PageCount="1" FlattenerOverride="Default">
    <Page Self="${pageId}" Name="${pageName}" GeometricBounds="0 0 842 595" ItemTransform="1 0 0 1 0 0"/>
    <TextFrame Self="${frameId}" ParentStory="${storyId}" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemTransform="1 0 0 1 0 0">
      <Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray>
        <PathPointType Anchor="40 40"/><PathPointType Anchor="500 40"/><PathPointType Anchor="500 700"/><PathPointType Anchor="40 700"/>
      </PathPointArray></GeometryPathType></PathGeometry></Properties>
    </TextFrame>
  </Spread>
</idPkg:Spread>`;
}

function buildStoryXml(storyId: string, text: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="${storyId}" StoryTitle="${storyId}">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde_Metin">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
        <Content>${text}</Content>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`;
}

async function buildOutOfOrderSpreadsIdml(options: { includeUndeclaredSpread?: boolean; duplicateSpreadRef?: boolean } = {}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.adobe.indesign-idml-package', { compression: 'STORE' });

  // Deliberately add Spread_10 before Spread_2 in ZIP order
  zip.file('Spreads/Spread_10.xml', buildMinimalSpreadXml('u10', 'p10', '2', 'story_2', 'tf_2'));
  zip.file('Spreads/Spread_2.xml', buildMinimalSpreadXml('u2', 'p2', '1', 'story_1', 'tf_1'));
  if (options.includeUndeclaredSpread) {
    zip.file('Spreads/Spread_undeclared.xml', buildMinimalSpreadXml('u_undeclared', 'p_undeclared', '99', 'story_undeclared', 'tf_undeclared'));
  }

  zip.file('Stories/Story_story_1.xml', buildStoryXml('story_1', 'Birinci sayfa öyküsü'));
  zip.file('Stories/Story_story_2.xml', buildStoryXml('story_2', 'İkinci sayfa öyküsü'));
  if (options.includeUndeclaredSpread) {
    zip.file('Stories/Story_story_undeclared.xml', buildStoryXml('story_undeclared', 'Bildirilmemiş spread öyküsü'));
  }

  zip.file('Resources/Styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Styles xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <RootParagraphStyleGroup Self="di">
    <ParagraphStyle Self="ParagraphStyle/Govde_Metin" Name="Govde_Metin"/>
  </RootParagraphStyleGroup>
  <RootCharacterStyleGroup Self="dc">
    <CharacterStyle Self="CharacterStyle/$ID/[No character style]" Name="[No character style]"/>
  </RootCharacterStyleGroup>
</idPkg:Styles>`);

  const duplicateRef = options.duplicateSpreadRef ? '<idPkg:Spread src="Spreads/Spread_2.xml"/>' : '';
  zip.file('designmap.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Document xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0" Self="d">
  <Layer Self="layer1" Name="Layer 1" Visible="true"/>
  <idPkg:Styles src="Resources/Styles.xml"/>
  <idPkg:Spread src="Spreads/Spread_2.xml"/>
  <idPkg:Spread src="Spreads/Spread_10.xml"/>
  ${duplicateRef}
  <idPkg:Story src="Stories/Story_story_1.xml"/>
  <idPkg:Story src="Stories/Story_story_2.xml"/>
</Document>`);

  return zip.generateAsync({ type: 'nodebuffer' });
}

test('resolveCanonicalSpreadEntries orders spreads by designmap.xml declaration, deduplicates, and separates undeclared spreads', () => {
  const result = resolveCanonicalSpreadEntries(
    ['Spreads/Spread_2.xml', 'Spreads/Spread_10.xml', 'Spreads/Spread_2.xml'],
    ['MasterSpreads/Master_A.xml'],
    [
      { path: 'Spreads/Spread_10.xml', compressedBytes: 10, uncompressedBytes: 20, compressionRatio: 2, category: 'spread' },
      { path: 'Spreads/Spread_2.xml', compressedBytes: 10, uncompressedBytes: 20, compressionRatio: 2, category: 'spread' },
      { path: 'Spreads/Spread_ghost.xml', compressedBytes: 10, uncompressedBytes: 20, compressionRatio: 2, category: 'spread' },
      { path: 'MasterSpreads/Master_A.xml', compressedBytes: 10, uncompressedBytes: 20, compressionRatio: 2, category: 'master-spread' },
    ],
  );

  assert.deepEqual(
    result.spreadEntries.map((e) => e.path),
    ['Spreads/Spread_2.xml', 'Spreads/Spread_10.xml', 'MasterSpreads/Master_A.xml'],
  );
  assert.deepEqual(
    result.undeclaredSpreadEntries.map((e) => e.path),
    ['Spreads/Spread_ghost.xml'],
  );
});

test('inspectIdmlBuffer preserves canonical designmap.xml spread order (Spread_2 before Spread_10) and emits UNDECLARED_SPREAD_ENTRY warning', async () => {
  const idmlWithUndeclared = await buildOutOfOrderSpreadsIdml({
    includeUndeclaredSpread: true,
    duplicateSpreadRef: true,
  });
  const report = await inspectIdmlBuffer(idmlWithUndeclared, {
    fileId: 'canonical-order-test',
    fileName: 'canonical-order.idml',
    isSampleData: true,
  });

  assert.deepEqual(
    report.spreads.map((s) => s.filePath),
    ['Spreads/Spread_2.xml', 'Spreads/Spread_10.xml'],
  );
  assert.deepEqual(
    report.spreads.flatMap((s) => s.pages.map((p) => p.name)),
    ['1', '2'],
  );
  const undeclaredWarning = report.findings.find((f) => f.code === 'UNDECLARED_SPREAD_ENTRY');
  assert.ok(undeclaredWarning, 'Expected UNDECLARED_SPREAD_ENTRY warning');
  assert.equal(undeclaredWarning.severity, 'warning');
  assert.equal(undeclaredWarning.filePath, 'Spreads/Spread_undeclared.xml');

  const ghostStory = report.stories.find((s) => s.storyId === 'story_undeclared');
  assert.ok(ghostStory);
  assert.equal(ghostStory.isActive, false);
});

test('composeMultiFrameIdmlPackage refuses targeting a spread omitted from designmap.xml', async () => {
  const idmlWithUndeclared = await buildOutOfOrderSpreadsIdml({ includeUndeclaredSpread: true });
  await assert.rejects(
    () =>
      composeMultiFrameIdmlPackage({
        source: idmlWithUndeclared,
        storyId: 'story_1',
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
        paragraphs: ['Güncellenmiş paragraf'],
        frames: [
          {
            frameId: 'tf_1',
            spreadId: 'u2',
            pageId: 'p2',
            geometricBounds: [40, 40, 700, 500],
          },
          {
            frameId: 'tf_undeclared_target',
            spreadId: 'undeclared',
            pageId: 'p_undeclared',
            geometricBounds: [40, 40, 700, 500],
          },
        ],
      }),
    /not registered via <idPkg:Spread src="\.\.\."\/> in designmap\.xml/,
  );
});
