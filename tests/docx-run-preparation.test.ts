import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import { prepareCharacterRunMapping } from '../packages/docx-core/src/run-fidelity.ts';

test('character run mapping preserves ordered styles and dual Unicode ranges without mutating source bytes', async () => {
  const base = await buildSyntheticDocxBuffer('fidelity-ledger');
  const zip = await JSZip.loadAsync(base);
  const documentXml = await zip.file('word/document.xml')!.async('string');
  zip.file('word/document.xml', documentXml.replace(
    '<w:rPr><w:i/></w:rPr>',
    '<w:rPr><w:b/><w:i/><w:u w:val="single"/><w:rStyle w:val="Karakterstil"/></w:rPr>',
  ));
  const source = await zip.generateAsync({ type: 'nodebuffer' });
  const before = crypto.createHash('sha256').update(source).digest('hex');
  const ledger = await buildDocxContentLedger(source);
  const prepared = prepareCharacterRunMapping(ledger.blocks[0]);
  const repeat = prepareCharacterRunMapping(ledger.blocks[0]);

  assert.equal(prepared.text, ledger.blocks[0].text);
  assert.deepEqual(prepared.runs.map((run) => run.text).join(''), prepared.text);
  assert.deepEqual(prepared.runs.map((run) => run.sourceOrder), [0, 1, 2]);
  assert.equal(prepared.runs[1].text, 'İstanbul 👋');
  assert.deepEqual(prepared.runs[1].formatting, {
    bold: true, italic: true, underline: true, characterStyle: 'Karakterstil',
  });
  assert.equal(prepared.runs[1].formatting.italic, true);
  assert.equal(prepared.runs[1].startUtf16, prepared.text.indexOf('İstanbul'));
  assert.equal(prepared.runs[1].startCodePoint, Array.from(prepared.text.slice(0, prepared.runs[1].startUtf16)).length);
  assert.deepEqual(repeat, prepared);
  assert.equal(crypto.createHash('sha256').update(source).digest('hex'), before);
  assert.equal(prepared.nativeRoundTrip, 'not-verified');
});

test('character run mapping rejects gaps, overlap and mismatched Unicode offsets', () => {
  const paragraph = {
    text: 'a👋b',
    runs: [
      { id: 'r0', sourceOrder: 0, text: 'a', startUtf16: 0, endUtf16: 1, startCodePoint: 0, endCodePoint: 1, formatting: { bold: false, italic: false, underline: false, characterStyle: null }, revision: null, hyperlinkTarget: null },
      { id: 'r1', sourceOrder: 1, text: '👋', startUtf16: 1, endUtf16: 3, startCodePoint: 1, endCodePoint: 2, formatting: { bold: true, italic: false, underline: false, characterStyle: 'Strong' }, revision: null, hyperlinkTarget: null },
      { id: 'r2', sourceOrder: 2, text: 'b', startUtf16: 3, endUtf16: 4, startCodePoint: 2, endCodePoint: 3, formatting: { bold: false, italic: false, underline: true, characterStyle: null }, revision: null, hyperlinkTarget: null },
    ],
  };

  assert.throws(() => prepareCharacterRunMapping({ ...paragraph, runs: [paragraph.runs[0], { ...paragraph.runs[1], startUtf16: 2 }, paragraph.runs[2]] } as never), /contiguous|offset/i);
  assert.throws(() => prepareCharacterRunMapping({ ...paragraph, runs: [paragraph.runs[0], { ...paragraph.runs[1], startCodePoint: 2 }, paragraph.runs[2]] } as never), /code.point|offset/i);
  assert.throws(() => prepareCharacterRunMapping({ ...paragraph, runs: [paragraph.runs[0], { ...paragraph.runs[1], endUtf16: 2 }, paragraph.runs[2]] } as never), /contiguous|offset/i);
});
