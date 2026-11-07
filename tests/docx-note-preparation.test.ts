import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { buildDocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import { prepareDocxNotePlacement } from '../packages/docx-core/src/note-preparation.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';

test('note preparation preserves note anchors, source order, Unicode offsets and source bytes', async () => {
  const bytes = await buildSyntheticDocxBuffer('fidelity-ledger');
  const bytesBefore = crypto.createHash('sha256').update(bytes).digest('hex');
  const ledger = await buildDocxContentLedger(bytes);

  const prepared = prepareDocxNotePlacement(ledger);
  const primary = prepared.references.filter((reference) => reference.source.blockOrder === 0);
  assert.deepEqual(primary.map(({ kind, noteId }) => [kind, noteId]), [
    ['footnote', '7'], ['endnote', '3'],
  ]);
  assert.equal(primary[0].resolution, 'resolved');
  assert.equal(primary[0].source.anchorUtf16, ledger.blocks[0].text.length);
  assert.equal(primary[0].source.anchorCodePoint, Array.from(ledger.blocks[0].text).length);
  assert.match(primary[0].noteText ?? '', /İstanbul dipnotu/u);
  assert.match(ledger.blocks[0].text, /👋/u);

  const tableReference = prepared.references.find((reference) => reference.noteId === '7' && reference.source.blockOrder === 4);
  assert.ok(tableReference);
  assert.match(tableReference.source.sourcePath, /tr\[1\]\/tc\[1\]\/p\[0\]/u);
  assert.deepEqual(tableReference.source.tableCoordinates, [1, 1, 1]);
  assert.equal(tableReference.source.anchorCodePoint, Array.from('tablo eki').length);

  assert.equal(prepared.execution, 'preparation-only');
  assert.equal(prepared.nativeExecution, 'not-performed');
  assert.ok(prepared.unlinkedNotes.some((note) => note.kind === 'footnote' && note.id === '88'));
  assert.deepEqual(prepareDocxNotePlacement(ledger), prepared);
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), bytesBefore);
  assert.equal(ledger.fingerprints.sourceBytesSha256, bytesBefore);
});

test('note preparation exposes missing and ambiguous definitions instead of guessing', async () => {
  const ledger = await buildDocxContentLedger(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const altered = structuredClone(ledger);
  const firstBlock = altered.blocks[0];
  firstBlock.noteReferences.push({
    kind: 'footnote', noteId: '404', startUtf16: 0, endUtf16: 0, sourcePath: firstBlock.sourcePath,
  });
  firstBlock.noteReferences.push({
    kind: 'footnote', noteId: '7', startUtf16: firstBlock.text.length + 1, endUtf16: firstBlock.text.length + 1,
    sourcePath: `${firstBlock.sourcePath}/invalid-anchor`,
  });
  const splitEmoji = firstBlock.text.indexOf('👋') + 1;
  firstBlock.noteReferences.push({
    kind: 'footnote', noteId: '7', startUtf16: splitEmoji, endUtf16: splitEmoji,
    sourcePath: `${firstBlock.sourcePath}/split-surrogate`,
  });
  altered.notes.find((note) => note.kind === 'footnote' && note.id === '7')!.unsupportedConstructs.push('unsupported-style');
  altered.notes.push({ ...structuredClone(altered.notes.find((note) => note.kind === 'footnote' && note.id === '7')!), text: 'duplicate definition' });

  const prepared = prepareDocxNotePlacement(altered);
  assert.equal(prepared.references.find((reference) => reference.noteId === '404')?.resolution, 'missing-note');
  assert.equal(prepared.references.find((reference) => reference.noteId === '7')?.resolution, 'ambiguous-note');
  assert.ok(prepared.issues.some((issue) => issue.code === 'missing-note-definition'));
  assert.ok(prepared.issues.some((issue) => issue.code === 'ambiguous-note-definition'));
  assert.ok(prepared.issues.some((issue) => issue.code === 'invalid-note-anchor'));
  assert.equal(prepared.references.find((reference) => reference.source.sourcePath.endsWith('invalid-anchor'))?.source.anchorCodePoint, null);
  assert.equal(prepared.references.find((reference) => reference.source.sourcePath.endsWith('split-surrogate'))?.source.anchorValid, false);
  assert.ok(prepared.issues.some((issue) => issue.code === 'unsupported-note-content'));
  assert.equal(prepared.execution, 'preparation-only');
});

test('note references in table rows sort numerically rather than by row path text', async () => {
  const ledger = structuredClone(await buildDocxContentLedger(await buildSyntheticDocxBuffer('fidelity-ledger')));
  const tableBlock = ledger.blocks.find((block) => block.table);
  assert.ok(tableBlock?.table);
  const template = structuredClone(tableBlock.table.rows[0]);
  const makeRow = (rowOrder: number) => {
    const row = structuredClone(template);
    row.sourceOrder = rowOrder;
    const item = row.cells[0].contents[0];
    assert.equal(item.kind, 'paragraph');
    if (item.kind !== 'paragraph') throw new Error('Synthetic table row must contain a paragraph');
    item.paragraph.noteReferences = [{
      kind: 'footnote', noteId: '7', startUtf16: 0, endUtf16: 0,
      sourcePath: `${tableBlock.sourcePath}/tr[${rowOrder}]/tc[0]/p[0]`,
    }];
    return row;
  };
  tableBlock.table.rows = [makeRow(2), makeRow(10)];

  const tableReferences = prepareDocxNotePlacement(ledger).references
    .filter((reference) => reference.source.blockId === tableBlock.id);
  assert.deepEqual(tableReferences.map((reference) => reference.source.tableCoordinates?.[0]), [2, 10]);
});
