import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import { prepareDocxFieldReference } from '../packages/docx-core/src/reference-preparation.ts';

test('content ledger retains simple field instructions and maps cached text for traceable preparation', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const documentXml = await zip.file('word/document.xml')!.async('string');
  const additions = '<w:p><w:ins w:id="17" w:author="Editor"><w:fldSimple w:instr="HYPERLINK &quot;https://example.test/story&quot;"><w:r><w:t>İlgili 🪶 yazı</w:t></w:r></w:fldSimple></w:ins></w:p><w:p><w:fldSimple w:instr="PAGEREF Figure_1 \\h"><w:r><w:t>12</w:t></w:r></w:fldSimple></w:p>';
  zip.file('word/document.xml', documentXml.replace('</w:body>', `${additions}</w:body>`));

  const ledger = await buildDocxContentLedger(await zip.generateAsync({ type: 'nodebuffer' }));
  const hyperlinkBlock = ledger.blocks.find((block) => block.fieldReferences.length === 1 && block.fieldReferences[0].instruction.startsWith('HYPERLINK'))!;
  const field = hyperlinkBlock.fieldReferences[0];
  const prepared = prepareDocxFieldReference(field);

  assert.equal(field.cachedResult, 'İlgili 🪶 yazı');
  assert.equal(field.startUtf16, 0);
  assert.equal(field.startCodePoint, 0);
  assert.equal(field.endUtf16, field.cachedResult.length);
  assert.equal(field.endCodePoint, Array.from(field.cachedResult).length);
  assert.equal(field.revision, 'accepted-insertion');
  assert.match(field.sourcePath, /fldSimple\[0\]$/);
  assert.deepEqual(prepared.target, { type: 'uri', value: 'https://example.test/story', anchor: null });
  assert.equal(prepared.displayText, field.cachedResult);
  assert.equal(hyperlinkBlock.classification, 'review-required');

  const pageBlock = ledger.blocks.find((block) => block.fieldReferences.some((item) => item.instruction.startsWith('PAGEREF')))!;
  assert.equal(prepareDocxFieldReference(pageBlock.fieldReferences[0]).reason, 'pagination-dependent-field');
  assert.equal(pageBlock.classification, 'review-required');
  assert.equal(ledger.accounting.fieldReferenceCount, 2);
});

test('complex field instructions are explicitly unsupported rather than silently interpreted', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const documentXml = await zip.file('word/document.xml')!.async('string');
  const complexField = '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> REF _Ref123 \\h </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Section 2</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>';
  zip.file('word/document.xml', documentXml.replace('</w:body>', `${complexField}</w:body>`));

  const ledger = await buildDocxContentLedger(await zip.generateAsync({ type: 'nodebuffer' }));
  const block = ledger.blocks.find((item) => item.unsupportedConstructs.includes('complex-field-instruction'))!;
  assert.equal(block.classification, 'unsupported');
  assert.deepEqual(block.fieldReferences, []);
  assert.ok(ledger.unsupportedConstructs.some((item) => item.construct === 'complex-field-instruction' && item.disposition === 'unsupported'));
});
