import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import { prepareDocxTablePlacement } from '../packages/docx-core/src/table-preparation.ts';
import type { ContentLedgerCell, ContentLedgerTable } from '../packages/docx-core/src/content-ledger.ts';

function tableText(table: ContentLedgerTable): string {
  return table.rows.map((row) => row.cells.map((item) => item.text).join('\t')).join('\n');
}

function cell(text: string, sourceOrder = 0, nestedTables: ContentLedgerTable[] = []): ContentLedgerCell {
  return { sourceOrder, text: [text, ...nestedTables.map(tableText)].join('\n'), paragraphs: [], nestedTables,
    contents: [
      { kind: 'paragraph', sourceOrder: 0, paragraph: { sourceOrder: 0, sourcePath: `p-${sourceOrder}`, styleName: null, text, runs: [], hyperlinks: [], fieldReferences: [], noteReferences: [], media: [], revisions: [], unsupportedConstructs: [] } },
      ...nestedTables.map((table, index) => ({ kind: 'table' as const, sourceOrder: index + 1, table })),
    ] };
}

function ledgerTable(rows: ContentLedgerTable['rows'], unsupportedConstructs: string[] = []): ContentLedgerTable {
  return { rows, classification: unsupportedConstructs.length ? 'unsupported' : 'review-required', unsupportedConstructs };
}

test('prepares nested table order, grid spans and vertical merge relationships without altering source text', () => {
  const nested = ledgerTable([{ sourceOrder: 0, cells: [cell('İç 🌿', 0)] }]);
  const ledger = ledgerTable([
    { sourceOrder: 0, cells: [cell('Başlık', 0), cell('Birleşik', 1, [nested])] },
    { sourceOrder: 1, cells: [cell('Alt', 0), cell('Devam', 1)] },
  ], ['merged-or-spanned-table-cell:w:gridSpan', 'merged-or-spanned-table-cell:w:vMerge']);
  const xml = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Başlık</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Birleşik</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>İç 🌿</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>Alt</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr><w:p><w:r><w:t>Devam</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
  const original = xml;
  const plan = prepareDocxTablePlacement(xml, ledger);

  assert.equal(plan.classification, 'preparation-ready');
  assert.equal(plan.nativePlacement, 'blocked-goal-a');
  assert.equal(plan.rows[0].sourceOrder, 0);
  assert.equal(plan.rows[1].cells[1].sourceOrder, 1);
  assert.equal(plan.rows[0].cells[1].gridSpan, 2);
  assert.equal(plan.rows[0].cells[1].verticalMerge, 'restart');
  assert.equal(plan.rows[1].cells[1].verticalMerge, 'continue');
  assert.deepEqual(plan.rows[0].cells[1].contents.map((item) => item.kind), ['paragraph', 'table']);
  assert.equal(plan.rows[0].cells[1].nestedTables[0].rows[0].cells[0].text, 'İç 🌿');
  assert.equal(xml, original);
  assert.equal(JSON.stringify(plan), JSON.stringify(prepareDocxTablePlacement(xml, ledger)));
});

test('refuses orphan merge continuation and does not discard unsupported constructs', () => {
  const ledger = ledgerTable([{ sourceOrder: 0, cells: [cell('続')] }], ['table-property:unknown']);
  const plan = prepareDocxTablePlacement('<w:tbl><w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc></w:tr></w:tbl>', ledger);
  assert.equal(plan.classification, 'unsupported');
  assert.ok(plan.unsupportedConstructs.includes('invalid-vertical-merge-continuation:r0c0'));
  assert.ok(plan.unsupportedConstructs.includes('ledger:table-property:unknown'));
});

test('rejects unsafe XML declarations and ledger/XML shape mismatches', () => {
  const ledger = ledgerTable([{ sourceOrder: 0, cells: [cell('x')] }]);
  assert.ok(prepareDocxTablePlacement('<!DOCTYPE w:tbl><w:tbl/>', ledger).unsupportedConstructs.includes('unsafe-xml-declaration'));
  assert.equal(prepareDocxTablePlacement('<w:tbl><w:tr/></w:tbl>', ledger).classification, 'unsupported');
});

test('refuses same-shaped table XML whose accepted cell text differs from the ledger', () => {
  const ledger = ledgerTable([{ sourceOrder: 0, cells: [cell('different 🧵')] }]);
  const xml = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>actual 🧵</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';

  const plan = prepareDocxTablePlacement(xml, ledger);

  assert.equal(plan.classification, 'unsupported');
  assert.ok(plan.unsupportedConstructs.includes('table-cell-text-mismatch:table:r0c0'));
});

test('refuses a same-text cell whose paragraph and nested-table source order differs', () => {
  const nested = ledgerTable([{ sourceOrder: 0, cells: [cell('inner')] }]);
  const paragraph = { sourceOrder: 0, sourcePath: 'p-para', styleName: null, text: 'para', runs: [], hyperlinks: [], fieldReferences: [], noteReferences: [], media: [], revisions: [], unsupportedConstructs: [] };
  const staleCell: ContentLedgerCell = {
    sourceOrder: 0,
    text: 'inner\npara',
    paragraphs: [paragraph],
    nestedTables: [nested],
    contents: [
      { kind: 'paragraph', sourceOrder: 0, paragraph },
      { kind: 'table', sourceOrder: 1, table: nested },
    ],
  };
  const ledger = ledgerTable([{ sourceOrder: 0, cells: [staleCell] }]);
  const xml = '<w:tbl><w:tr><w:tc><w:tbl><w:tr><w:tc><w:p><w:r><w:t>inner</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>para</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';

  const plan = prepareDocxTablePlacement(xml, ledger);

  assert.equal(plan.classification, 'unsupported');
  assert.ok(plan.unsupportedConstructs.includes('table-cell-content-order-mismatch:table:r0c0'));
});

test('keeps unknown table cell child text as unsupported evidence and refuses preparation', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const documentXml = await zip.file('word/document.xml')!.async('string');
  const replaced = documentXml.replace(
    '<w:p><w:r><w:t>Hücre A</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>Hücre A</w:t></w:r></w:p><w:sdt><w:sdtContent><w:p><w:r><w:t>Gizli tablo metni</w:t></w:r></w:p></w:sdtContent></w:sdt>',
  );
  assert.notEqual(replaced, documentXml);
  zip.file('word/document.xml', replaced);
  const source = await zip.generateAsync({ type: 'nodebuffer' });
  const ledger = await buildDocxContentLedger(source);
  const tableBlock = ledger.blocks.find((block) => block.table)!;
  const finding = ledger.unsupportedConstructs.find((item) => item.construct === 'table-cell-child-unsupported:w:sdt');
  const tableXml = replaced.match(/<w:tbl>[\s\S]*?<\/w:tbl>/)?.[0];

  assert.equal(finding?.evidenceText, 'Gizli tablo metni');
  assert.ok(tableBlock.table?.unsupportedConstructs.includes('table-cell-child-unsupported:w:sdt'));
  assert.ok(tableXml);
  assert.equal(prepareDocxTablePlacement(tableXml!, tableBlock.table!).classification, 'unsupported');
});

test('refuses over-depth nested table text walks without overflowing', () => {
  let nestedXml = '<w:p/>';
  let nestedLedger = ledgerTable([{ sourceOrder: 0, cells: [cell('')] }]);
  for (let depth = 0; depth < 20; depth++) {
    nestedXml = `<w:tbl><w:tr><w:tc><w:p/>${nestedXml}</w:tc></w:tr></w:tbl>`;
    nestedLedger = ledgerTable([{ sourceOrder: 0, cells: [cell('', 0, [nestedLedger])] }]);
  }
  const xml = `<w:tbl><w:tr><w:tc><w:p/>${nestedXml}</w:tc></w:tr></w:tbl>`;
  const ledger = ledgerTable([{ sourceOrder: 0, cells: [cell('', 0, [nestedLedger])] }]);

  const plan = prepareDocxTablePlacement(xml, ledger);

  assert.equal(plan.classification, 'unsupported');
  assert.ok(plan.unsupportedConstructs.some((finding) => finding.startsWith('table-text-nesting-depth-exceeded:')));
});

test('returns structured refusal when XML parser rejects extreme table nesting', () => {
  let nested = '<w:p/>';
  for (let depth = 0; depth < 80; depth++) nested = `<w:tbl><w:tr><w:tc>${nested}</w:tc></w:tr></w:tbl>`;
  const xml = `<w:tbl><w:tr><w:tc>${nested}</w:tc></w:tr></w:tbl>`;
  const ledger = ledgerTable([{ sourceOrder: 0, cells: [cell('')] }]);

  const first = prepareDocxTablePlacement(xml, ledger);
  const second = prepareDocxTablePlacement(xml, ledger);

  assert.equal(first.classification, 'unsupported');
  assert.ok(first.unsupportedConstructs.includes('table-xml-parser-refused'));
  assert.deepEqual(second, first);
});

test('prepares valid horizontal merge spans and refuses an orphan continuation', () => {
  const ledger = ledgerTable([{ sourceOrder: 0, cells: [cell('Bir'), cell('leşik', 1)] }], [
    'merged-or-spanned-table-cell:w:hMerge',
  ]);
  const validXml = '<w:tbl><w:tr><w:tc><w:tcPr><w:hMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Bir</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:hMerge/></w:tcPr><w:p><w:r><w:t>leşik</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
  const valid = prepareDocxTablePlacement(validXml, ledger);
  assert.equal(valid.classification, 'preparation-ready', JSON.stringify(valid));
  assert.equal(valid.rows[0].cells[0].horizontalMerge, 'restart');
  assert.equal(valid.rows[0].cells[1].horizontalMerge, 'continue');

  const orphanLedger = ledgerTable([{ sourceOrder: 0, cells: [cell('leşik')] }]);
  const orphanXml = '<w:tbl><w:tr><w:tc><w:tcPr><w:hMerge/></w:tcPr><w:p><w:r><w:t>leşik</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
  const orphan = prepareDocxTablePlacement(orphanXml, orphanLedger);
  assert.equal(orphan.classification, 'unsupported');
  assert.ok(orphan.unsupportedConstructs.includes('invalid-horizontal-merge-continuation:r0c0'));
});

test('decodes predefined XML entities and numeric character references in table cells matching the content ledger', async () => {
  const source = await buildSyntheticDocxBuffer('complex-article');
  const ledger = await buildDocxContentLedger(source);
  const tableBlock = ledger.blocks.find((block) => block.table)!;
  const zip = await JSZip.loadAsync(source);
  const documentXml = await zip.file('word/document.xml')!.async('string');
  const tableXml = documentXml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/)?.[0];
  assert.ok(tableXml);

  const plan = prepareDocxTablePlacement(tableXml!, tableBlock.table!);
  assert.equal(plan.classification, 'review-required', JSON.stringify(plan));
  assert.deepEqual(plan.unsupportedConstructs, []);
  assert.equal(plan.rows[1].cells[1].text, 'Linotype & Tipo');
  assert.equal(plan.rows[2].cells[1].text, 'InDesign & Ofset');

  const customLedger = ledgerTable([
    { sourceOrder: 0, cells: [cell('A & B < C > "D" \'E\' & & A A 📖 &lt;')] },
  ]);
  const customXml = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A &amp; B &lt; C &gt; &quot;D&quot; &apos;E&apos; &#38; &#x26; &#000000065; &#x00000041; &#x1F4D6; &amp;lt;</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
  const customPlan = prepareDocxTablePlacement(customXml, customLedger);
  assert.equal(customPlan.classification, 'review-required', JSON.stringify(customPlan));
  assert.deepEqual(customPlan.unsupportedConstructs, []);
  assert.equal(customPlan.rows[0].cells[0].text, 'A & B < C > "D" \'E\' & & A A 📖 &lt;');

  const illegalNumericXml = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Bad &#x110000;</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
  const illegalNumericPlan = prepareDocxTablePlacement(
    illegalNumericXml,
    ledgerTable([{ sourceOrder: 0, cells: [cell('Bad &#x110000;')] }]),
  );
  assert.equal(illegalNumericPlan.classification, 'unsupported');
  assert.ok(illegalNumericPlan.unsupportedConstructs.includes('table-xml-parser-refused'));
});

function paragraphItem(
  text: string,
  sourceOrder: number,
  sourcePath: string,
  noteReferences: ContentLedgerCell['paragraphs'][number]['noteReferences'] = [],
): ContentLedgerCell['paragraphs'][number] {
  return {
    sourceOrder,
    sourcePath,
    styleName: null,
    text,
    runs: [],
    hyperlinks: [],
    fieldReferences: [],
    noteReferences,
    media: [],
    revisions: [],
    unsupportedConstructs: [],
  };
}

function richCell(
  sourceOrder: number,
  contents: ContentLedgerCell['contents'],
): ContentLedgerCell {
  const paragraphs = contents
    .filter((item): item is Extract<ContentLedgerCell['contents'][number], { kind: 'paragraph' }> => item.kind === 'paragraph')
    .map((item) => item.paragraph);
  const nestedTables = contents
    .filter((item): item is Extract<ContentLedgerCell['contents'][number], { kind: 'table' }> => item.kind === 'table')
    .map((item) => item.table);
  const text = contents
    .map((item) => (item.kind === 'paragraph' ? item.paragraph.text : tableText(item.table)))
    .join('\n');
  return { sourceOrder, text, paragraphs, nestedTables, contents };
}

test('produces deterministic cell-to-source map with tblGrid, rowSpan, merge origins and empty cells', () => {
  const emptyP = paragraphItem('', 0, 'word/document.xml/body/tbl[0]/tr[0]/tc[2]/p[0]');
  const spacesP = paragraphItem('   ', 0, 'word/document.xml/body/tbl[0]/tr[1]/tc[2]/p[0]');
  const ledger = ledgerTable([
    {
      sourceOrder: 0,
      cells: [
        cell('Sol', 0),
        cell('Dikey Başlangıç', 1),
        richCell(2, [{ kind: 'paragraph', sourceOrder: 0, paragraph: emptyP }]),
      ],
    },
    {
      sourceOrder: 1,
      cells: [
        cell('Alt Sol', 0),
        cell('Dikey Devam', 1),
        richCell(2, [{ kind: 'paragraph', sourceOrder: 0, paragraph: spacesP }]),
      ],
    },
  ], ['merged-or-spanned-table-cell:w:vMerge']);
  const xml = [
    '<w:tbl>',
    '<w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>',
    '<w:tr>',
    '<w:tc><w:p><w:r><w:t>Sol</w:t></w:r></w:p></w:tc>',
    '<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Dikey Başlangıç</w:t></w:r></w:p></w:tc>',
    '<w:tc><w:p/></w:tc>',
    '</w:tr>',
    '<w:tr>',
    '<w:tc><w:p><w:r><w:t>Alt Sol</w:t></w:r></w:p></w:tc>',
    '<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t>Dikey Devam</w:t></w:r></w:p></w:tc>',
    '<w:tc><w:p><w:r><w:t xml:space="preserve">   </w:t></w:r></w:p></w:tc>',
    '</w:tr>',
    '</w:tbl>',
  ].join('');

  const plan = prepareDocxTablePlacement(xml, ledger);

  assert.equal(plan.classification, 'preparation-ready');
  assert.equal(plan.nativePlacement, 'blocked-goal-a');
  assert.equal(plan.gridColumnCount, 3);
  assert.equal(plan.cellSourceMap?.length, 6);
  assert.deepEqual(
    plan.cellSourceMap?.map((entry) => [entry.cellPath, entry.gridStart, entry.gridEnd]),
    [
      ['table:r0c0', 0, 1],
      ['table:r0c1', 1, 2],
      ['table:r0c2', 2, 3],
      ['table:r1c0', 0, 1],
      ['table:r1c1', 1, 2],
      ['table:r1c2', 2, 3],
    ],
  );
  assert.equal(plan.rows[0].cells[1].rowSpan, 2);
  assert.equal(plan.cellSourceMap?.[1].rowSpan, 2);
  assert.equal(plan.rows[1].cells[1].mergeOriginCellPath, 'table:r0c1');
  assert.equal(plan.cellSourceMap?.[4].mergeOriginCellPath, 'table:r0c1');
  assert.equal(plan.rows[0].cells[2].isEmpty, true);
  assert.equal(plan.rows[1].cells[2].isEmpty, false);
  assert.equal(plan.rows[1].cells[2].text, '   ');
  assert.ok(plan.cellSourceMap?.every((entry) => entry.mappingStatus === 'mapped' && entry.ambiguousReasons.length === 0));
  assert.deepEqual(prepareDocxTablePlacement(xml, ledger), plan);
});

test('accounts for multiple paragraphs, interleaved nested tables with merges, and never flattens', () => {
  const nested = ledgerTable(
    [{ sourceOrder: 0, cells: [cell('İç Spanned', 0)] }],
    ['merged-or-spanned-table-cell:w:gridSpan'],
  );
  const p0 = paragraphItem('İlk paragraf', 0, 'tbl/r0c0/p[0]');
  const p1 = paragraphItem('İkinci paragraf', 1, 'tbl/r0c0/p[1]');
  const outerCell = richCell(0, [
    { kind: 'paragraph', sourceOrder: 0, paragraph: p0 },
    { kind: 'table', sourceOrder: 1, table: nested },
    { kind: 'paragraph', sourceOrder: 2, paragraph: p1 },
  ]);
  const ledger = ledgerTable(
    [{ sourceOrder: 0, cells: [outerCell] }],
    ['merged-or-spanned-table-cell:w:gridSpan'],
  );
  const xml = [
    '<w:tbl><w:tr><w:tc>',
    '<w:p><w:r><w:t>İlk paragraf</w:t></w:r></w:p>',
    '<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>İç Spanned</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    '<w:p><w:r><w:t>İkinci paragraf</w:t></w:r></w:p>',
    '</w:tc></w:tr></w:tbl>',
  ].join('');

  const plan = prepareDocxTablePlacement(xml, ledger);

  assert.equal(plan.classification, 'preparation-ready', JSON.stringify(plan));
  assert.equal(plan.rows.length, 1);
  assert.equal(plan.cellSourceMap?.length, 1);
  assert.deepEqual(plan.rows[0].cells[0].contents.map((item) => item.kind), ['paragraph', 'table', 'paragraph']);
  assert.deepEqual(plan.rows[0].cells[0].paragraphs?.map((p) => [p.sourceOrder, p.contentOrder, p.text]), [
    [0, 0, 'İlk paragraf'],
    [1, 2, 'İkinci paragraf'],
  ]);
  assert.deepEqual(plan.cellSourceMap?.[0].nestedTablePaths, ['table:r0c0:tbl0']);
  assert.equal(plan.rows[0].cells[0].nestedTables.length, 1);
  assert.equal(plan.rows[0].cells[0].nestedTables[0].classification, 'preparation-ready');
  assert.equal(plan.rows[0].cells[0].nestedTables[0].gridColumnCount, 2);
  assert.deepEqual(plan.rows[0].cells[0].nestedTables[0].cellSourceMap?.[0].sourceOrderPath, [0, 0, 0, 0, 0]);
});

test('accounts for verified footnote and endnote references inside multi-paragraph cells and ignores tab-stop metadata', () => {
  const p0 = paragraphItem('Notlu metin', 0, 'tbl/r0c0/p[0]', [
    { kind: 'footnote', noteId: '2', startUtf16: 5, endUtf16: 5, sourcePath: 'tbl/r0c0/p[0]' },
  ]);
  const p1 = paragraphItem('Sonnot\u00adlu', 1, 'tbl/r0c0/p[1]', [
    { kind: 'endnote', noteId: '7', startUtf16: 9, endUtf16: 9, sourcePath: 'tbl/r0c0/p[1]' },
  ]);
  const ledger: ContentLedgerTable = {
    rows: [{ sourceOrder: 0, cells: [richCell(0, [
      { kind: 'paragraph', sourceOrder: 0, paragraph: p0 },
      { kind: 'paragraph', sourceOrder: 1, paragraph: p1 },
    ])] }],
    classification: 'review-required',
    unsupportedConstructs: ['footnote-reference', 'endnote-reference'],
  };
  const xml = [
    '<w:tbl><w:tr><w:tc>',
    '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>Notlu</w:t><w:footnoteReference w:id="2"/></w:r><w:del><w:r><w:delText>silinen</w:delText></w:r></w:del><w:r><w:t xml:space="preserve"> metin</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>Sonnot</w:t><w:softHyphen/><w:t>lu</w:t><w:endnoteReference w:id="7"/></w:r></w:p>',
    '</w:tc></w:tr></w:tbl>',
  ].join('');

  const plan = prepareDocxTablePlacement(xml, ledger);

  assert.equal(plan.classification, 'review-required', JSON.stringify(plan));
  assert.deepEqual(plan.unsupportedConstructs, []);
  assert.equal(plan.rows[0].cells[0].noteReferences?.length, 2);
  assert.deepEqual(plan.rows[0].cells[0].noteReferences, [
    { kind: 'footnote', noteId: '2', anchorUtf16: 5, contentOrder: 0, paragraphIndex: 0, sourcePath: 'tbl/r0c0/p[0]', tableCoordinates: [0, 0] },
    { kind: 'endnote', noteId: '7', anchorUtf16: 9, contentOrder: 1, paragraphIndex: 1, sourcePath: 'tbl/r0c0/p[1]', tableCoordinates: [0, 0] },
  ]);
  assert.equal(plan.cellSourceMap?.[0].mappingStatus, 'mapped');
});

test('refuses ambiguous merge geometry, grid mismatches, row offsets, and invalid numeric attributes', () => {
  const oneCellLedger = ledgerTable([{ sourceOrder: 0, cells: [cell('A')] }]);

  const hMergeWithSpan = prepareDocxTablePlacement(
    '<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:hMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    oneCellLedger,
  );
  assert.equal(hMergeWithSpan.classification, 'unsupported');
  assert.ok(hMergeWithSpan.unsupportedConstructs.includes('ambiguous-horizontal-merge-with-grid-span:table:r0c0'));
  assert.equal(hMergeWithSpan.cellSourceMap?.[0].mappingStatus, 'ambiguous');

  const combinedMerge = prepareDocxTablePlacement(
    '<w:tbl><w:tr><w:tc><w:tcPr><w:hMerge w:val="restart"/><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    oneCellLedger,
  );
  assert.equal(combinedMerge.classification, 'unsupported');
  assert.ok(combinedMerge.unsupportedConstructs.includes('ambiguous-combined-merge:table:r0c0'));

  const gridMismatch = prepareDocxTablePlacement(
    '<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    oneCellLedger,
  );
  assert.equal(gridMismatch.classification, 'unsupported');
  assert.ok(gridMismatch.unsupportedConstructs.includes('table-grid-column-count-mismatch:table:r0'));

  const jaggedLedger = ledgerTable([
    { sourceOrder: 0, cells: [cell('A', 0), cell('B', 1)] },
    { sourceOrder: 1, cells: [cell('C', 0)] },
  ]);
  const jagged = prepareDocxTablePlacement(
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    jaggedLedger,
  );
  assert.equal(jagged.classification, 'unsupported');
  assert.ok(jagged.unsupportedConstructs.includes('inconsistent-row-grid-width:table:r1'));

  const rowOffset = prepareDocxTablePlacement(
    '<w:tbl><w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    oneCellLedger,
  );
  assert.equal(rowOffset.classification, 'unsupported');
  assert.ok(rowOffset.unsupportedConstructs.includes('row-grid-offset-unsupported:table:r0:gridBefore'));

  const emptyRowOffsetAttr = prepareDocxTablePlacement(
    '<w:tbl><w:tr><w:trPr><w:gridBefore w:val=""/></w:trPr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    oneCellLedger,
  );
  assert.equal(emptyRowOffsetAttr.classification, 'unsupported');
  assert.ok(emptyRowOffsetAttr.unsupportedConstructs.includes('invalid-row-gridBefore:table:r0'));

  const hexSpan = prepareDocxTablePlacement(
    '<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="0x2"/></w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    oneCellLedger,
  );
  assert.equal(hexSpan.classification, 'unsupported');
  assert.ok(hexSpan.unsupportedConstructs.includes('invalid-grid-span:table:r0c0'));

  const hugeSpan = prepareDocxTablePlacement(
    '<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="1001"/></w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    oneCellLedger,
  );
  assert.equal(hugeSpan.classification, 'unsupported');
  assert.ok(hugeSpan.unsupportedConstructs.includes('grid-span-limit-exceeded:table:r0c0'));
});

test('refuses notes or nested tables inside merged continuation cells and catches note mismatches or duplicates', () => {
  const noteContP = paragraphItem('Devam', 0, 'tbl/r1c0/p[0]', [
    { kind: 'footnote', noteId: '3', startUtf16: 5, endUtf16: 5, sourcePath: 'tbl/r1c0/p[0]' },
  ]);
  const contNoteLedger = ledgerTable([
    { sourceOrder: 0, cells: [cell('Baş', 0)] },
    { sourceOrder: 1, cells: [richCell(0, [{ kind: 'paragraph', sourceOrder: 0, paragraph: noteContP }])] },
  ], ['merged-or-spanned-table-cell:w:vMerge', 'footnote-reference']);
  const contNoteXml = '<w:tbl><w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Baş</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t>Devam</w:t><w:footnoteReference w:id="3"/></w:r></w:p></w:tc></w:tr></w:tbl>';
  const contNotePlan = prepareDocxTablePlacement(contNoteXml, contNoteLedger);
  assert.equal(contNotePlan.classification, 'unsupported');
  assert.ok(contNotePlan.unsupportedConstructs.includes('ambiguous-merged-continuation-note-reference:table:r1c0'));
  assert.equal(contNotePlan.cellSourceMap?.[1].mappingStatus, 'ambiguous');

  const nested = ledgerTable([{ sourceOrder: 0, cells: [cell('İç', 0)] }]);
  const contNestedLedger = ledgerTable([
    { sourceOrder: 0, cells: [cell('Baş', 0), cell('Devam', 1, [nested])] },
  ], ['merged-or-spanned-table-cell:w:hMerge']);
  const contNestedXml = '<w:tbl><w:tr><w:tc><w:tcPr><w:hMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Baş</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:hMerge/></w:tcPr><w:p><w:r><w:t>Devam</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>İç</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl>';
  const contNestedPlan = prepareDocxTablePlacement(contNestedXml, contNestedLedger);
  assert.equal(contNestedPlan.classification, 'unsupported');
  assert.ok(contNestedPlan.unsupportedConstructs.includes('ambiguous-merged-continuation-nested-table:table:r0c1'));

  const dupNoteLedger = ledgerTable([
    {
      sourceOrder: 0,
      cells: [
        richCell(0, [{ kind: 'paragraph', sourceOrder: 0, paragraph: paragraphItem('A', 0, 'p0', [{ kind: 'footnote', noteId: '4', startUtf16: 1, endUtf16: 1, sourcePath: 'p0' }]) }]),
        richCell(1, [{ kind: 'paragraph', sourceOrder: 0, paragraph: paragraphItem('B', 0, 'p1', [{ kind: 'footnote', noteId: '4', startUtf16: 1, endUtf16: 1, sourcePath: 'p1' }]) }]),
      ],
    },
  ], ['footnote-reference']);
  const dupNoteXml = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t><w:footnoteReference w:id="4"/></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t><w:footnoteReference w:id="4"/></w:r></w:p></w:tc></w:tr></w:tbl>';
  const dupNotePlan = prepareDocxTablePlacement(dupNoteXml, dupNoteLedger);
  assert.equal(dupNotePlan.classification, 'unsupported');
  assert.ok(dupNotePlan.unsupportedConstructs.includes('duplicate-table-note-reference:table:r0c1:footnote:4'));

  const ghostNoteLedger = ledgerTable([{ sourceOrder: 0, cells: [cell('A', 0)] }], ['footnote-reference']);
  const ghostNotePlan = prepareDocxTablePlacement('<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>', ghostNoteLedger);
  assert.equal(ghostNotePlan.classification, 'unsupported');
  assert.ok(ghostNotePlan.unsupportedConstructs.includes('unresolved-ledger-note-construct:footnote-reference'));
});

test('refuses tracked table changes, unknown table/row children, multiple root tables, and propagates nested table failures', () => {
  const oneCellLedger = ledgerTable([{ sourceOrder: 0, cells: [cell('A')] }]);

  const trackedGrid = prepareDocxTablePlacement(
    '<w:tbl><w:tblGrid><w:gridCol/><w:tblGridChange w:id="1"><w:tblGrid><w:gridCol/></w:tblGrid></w:tblGridChange></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    oneCellLedger,
  );
  assert.equal(trackedGrid.classification, 'unsupported');
  assert.ok(trackedGrid.unsupportedConstructs.includes('tracked-table-grid-change:table'));

  const trackedCell = prepareDocxTablePlacement(
    '<w:tbl><w:tr><w:tc><w:tcPr><w:cellMerge w:id="2"/></w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    oneCellLedger,
  );
  assert.equal(trackedCell.classification, 'unsupported');
  assert.ok(trackedCell.unsupportedConstructs.includes('tracked-table-cell-change:table:r0c0:w:cellMerge'));

  const unknownRowChild = prepareDocxTablePlacement(
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:sdt><w:sdtContent/></w:sdt></w:tr></w:tbl>',
    oneCellLedger,
  );
  assert.equal(unknownRowChild.classification, 'unsupported');
  assert.ok(unknownRowChild.unsupportedConstructs.includes('table-row-child-unsupported:w:sdt:table:r0'));

  const multiRoot = prepareDocxTablePlacement(
    '<w:body><w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:tbl><w:tr><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body>',
    oneCellLedger,
  );
  assert.equal(multiRoot.classification, 'unsupported');
  assert.ok(multiRoot.unsupportedConstructs.includes('multiple-root-tables-unsupported'));

  const brokenNested = ledgerTable([{ sourceOrder: 0, cells: [cell('İç', 0)] }], ['table-property:broken']);
  const outerWithBrokenNested = ledgerTable([{ sourceOrder: 0, cells: [cell('Dış', 0, [brokenNested])] }]);
  const nestedXml = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Dış</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>İç</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl>';
  const nestedPlan = prepareDocxTablePlacement(nestedXml, outerWithBrokenNested);
  assert.equal(nestedPlan.classification, 'unsupported');
  assert.equal(nestedPlan.rows[0].cells[0].nestedTables[0].classification, 'unsupported');
  assert.ok(nestedPlan.rows[0].cells[0].nestedTables[0].unsupportedConstructs.includes('ledger:table-property:broken'));
  assert.ok(nestedPlan.unsupportedConstructs.includes('ledger:table-property:broken'));
});

test('refuses AlternateContent, drawing, pict, and instrText inside cell paragraphs instead of silently skipping', () => {
  const oneCellLedger = ledgerTable([{ sourceOrder: 0, cells: [cell('Metin')] }]);

  const cases: Array<[string, string]> = [
    [
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Metin</w:t></w:r><mc:AlternateContent><mc:Choice><w:r><w:t>Gizli</w:t></w:r></mc:Choice></mc:AlternateContent></w:p></w:tc></w:tr></w:tbl>',
      'table-cell-paragraph-unsupported:mc:AlternateContent:table:r0c0:content0',
    ],
    [
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Metin</w:t></w:r><w:r><w:drawing><wp:inline/></w:drawing></w:r></w:p></w:tc></w:tr></w:tbl>',
      'table-cell-paragraph-unsupported:w:drawing:table:r0c0:content0',
    ],
    [
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Metin</w:t></w:r><w:r><w:pict/></w:r></w:p></w:tc></w:tr></w:tbl>',
      'table-cell-paragraph-unsupported:w:pict:table:r0c0:content0',
    ],
    [
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:instrText>PAGE</w:instrText><w:t>Metin</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
      'table-cell-paragraph-unsupported:w:instrText:table:r0c0:content0',
    ],
  ];

  for (const [xml, expectedCode] of cases) {
    const plan = prepareDocxTablePlacement(xml, oneCellLedger);
    assert.equal(plan.classification, 'unsupported');
    assert.ok(plan.unsupportedConstructs.includes(expectedCode), `Expected ${expectedCode} in ${JSON.stringify(plan.unsupportedConstructs)}`);
    assert.equal(plan.cellSourceMap?.[0].mappingStatus, 'ambiguous');
    assert.ok(plan.cellSourceMap?.[0].ambiguousReasons.includes(expectedCode));
  }
});

test('refuses reserved, whitespace-padded, separator, or missing note IDs inside table cells', () => {
  const cases: Array<[string, string]> = [
    ['0', '<w:footnoteReference w:id="0"/>'],
    ['-1', '<w:footnoteReference w:id="-1"/>'],
    [' 2 ', '<w:footnoteReference w:id=" 2 "/>'],
    ['9', '<w:footnoteReference w:id="9" w:type="separator"/>'],
    ['', '<w:endnoteReference/>'],
  ];

  for (const [noteId, refXml] of cases) {
    const p0 = paragraphItem('Not', 0, 'tbl/r0c0/p[0]', noteId
      ? [{ kind: 'footnote', noteId, startUtf16: 3, endUtf16: 3, sourcePath: 'tbl/r0c0/p[0]' }]
      : []);
    const ledger = ledgerTable([{ sourceOrder: 0, cells: [richCell(0, [{ kind: 'paragraph', sourceOrder: 0, paragraph: p0 }])] }]);
    const xml = `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Not</w:t>${refXml}</w:r></w:p></w:tc></w:tr></w:tbl>`;
    const plan = prepareDocxTablePlacement(xml, ledger);
    assert.equal(plan.classification, 'unsupported');
    assert.ok(plan.unsupportedConstructs.includes('table-cell-note-reference-invalid:table:r0c0:content0'));
    assert.equal(plan.cellSourceMap?.[0].mappingStatus, 'ambiguous');
  }
});

test('distinguishes paragraphless empty cells from note-only cells and rejects non-table root siblings', () => {
  const emptyNoParaCell: ContentLedgerCell = {
    sourceOrder: 0,
    text: '',
    paragraphs: [],
    nestedTables: [],
    contents: [],
  };
  const noteOnlyP = paragraphItem('', 0, 'tbl/r0c1/p[0]', [
    { kind: 'footnote', noteId: '5', startUtf16: 0, endUtf16: 0, sourcePath: 'tbl/r0c1/p[0]' },
  ]);
  const ledger: ContentLedgerTable = {
    rows: [{ sourceOrder: 0, cells: [emptyNoParaCell, richCell(1, [{ kind: 'paragraph', sourceOrder: 0, paragraph: noteOnlyP }])] }],
    classification: 'review-required',
    unsupportedConstructs: ['footnote-reference'],
  };
  const xml = '<w:tbl><w:tr><w:tc/><w:tc><w:p><w:r><w:footnoteReference w:id="5"/></w:r></w:p></w:tc></w:tr></w:tbl>';
  const plan = prepareDocxTablePlacement(xml, ledger);

  assert.equal(plan.classification, 'review-required', JSON.stringify(plan));
  assert.deepEqual(plan.unsupportedConstructs, []);
  assert.equal(plan.rows[0].cells[0].isEmpty, true);
  assert.equal(plan.rows[0].cells[1].isEmpty, false);
  assert.equal(plan.rows[0].cells[1].noteReferences?.[0].noteId, '5');

  const siblingPlan = prepareDocxTablePlacement(
    '<w:body><w:p><w:r><w:t>Sızan paragraf</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body>',
    ledgerTable([{ sourceOrder: 0, cells: [cell('A')] }]),
  );
  assert.equal(siblingPlan.classification, 'unsupported');
  assert.ok(siblingPlan.unsupportedConstructs.includes('unexpected-sibling-content-outside-table'));
});

test('compiler preserves cell source maps and paragraph boundaries through schema parsing',async()=>{
  const {compileDocxFidelity}=await import('../packages/docx-core/src/compiler/docx-fidelity-compiler.ts');
  const zip=await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl><w:tr><w:tc><w:p/><w:p><w:r><w:t>İçerik</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>');
  const result=await compileDocxFidelity(await zip.generateAsync({type:'nodebuffer'}));
  const block=result.ir.blocks[0];
  assert.ok(block.kind==='table');
  const map=block.table.cellSourceMap;
  assert.equal(map?.length,1);
  assert.deepEqual(map?.[0].paragraphs.map(p=>p.text),['','İçerik']);
  assert.equal(map?.[0].cellPath,block.table.rows[0].cells[0].cellPath);
});
