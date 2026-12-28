import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  allocateMultiFrameSlots,
  composeMultiFrameIdmlPackage,
} from '../packages/idml-core/src/composer/multi-frame.ts';
import { inspectIdmlArchiveSession, inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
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
