import assert from 'node:assert/strict';
import test from 'node:test';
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
