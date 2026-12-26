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
