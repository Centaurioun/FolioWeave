import { normalizeRenderedFootnoteLabels, verifyOrderedPdfTextCoverage } from '../packages/native-bridge/src/r05/pdf-text-coverage.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { compileArticleForComposition } from '../src/server/compiled-manuscript-composition.ts';
import { projectNativeWordStructures } from '../src/server/production/native-word-structures.ts';

const namespace = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const paragraph = (text: string) => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>';

async function fixture(noteContent: string) {
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document xmlns:w="' + namespace + '"><w:body>' +
    '<w:p><w:r><w:t>Önce</w:t><w:footnoteReference w:id="2"/><w:t>sonra</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc>' + paragraph('A') + '</w:tc><w:tc>' + paragraph('B') +
    '</w:tc></w:tr></w:tbl></w:body></w:document>');
  zip.file('word/footnotes.xml', '<w:footnotes xmlns:w="' + namespace + '"><w:footnote w:id="2">' +
    '<w:p><w:r><w:footnoteRef/>' + noteContent + '</w:r></w:p></w:footnote></w:footnotes>');
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(bytes, { articleId: 'a', sourceFileId: 'f', fileName: 'fixture.docx' });
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  return { bytes, compiled };
}

test('native Word structures retain cell order and exact footnote anchors', async () => {
  const { bytes, compiled } = await fixture('<w:t>Not</w:t>');
  assert.deepEqual(await projectNativeWordStructures(bytes, compiled), [
    { kind: 'paragraph', text: 'Öncesonra', footnotes: [{ text: 'Not', anchorUtf16: 4 }] },
    { kind: 'table', rows: [['A', 'B']] },
  ]);
});

test('native Word structures hold an unsupported note construction', async () => {
  const { bytes, compiled } = await fixture('<w:instrText>REF target</w:instrText><w:t>Not</w:t>');
  await assert.rejects(projectNativeWordStructures(bytes, compiled), /NATIVE_ARTICLE_CONTENT_REQUIRES_REVIEW/);
});

test('PDF comparison recognizes a rendered footnote label at the source anchor', () => {
  const source = [{ text: 'Öncesonra (parantez).', anchorsUtf16: [4] }];
  const expectedTextParagraphs = [source[0]!.text];
  const pagesText = normalizeRenderedFootnoteLabels(['Önce1sonra (parantez).'], source);
  assert.equal(verifyOrderedPdfTextCoverage({ pagesText, expectedTextParagraphs }).matchedParagraphCount, 1);
  assert.throws(() => verifyOrderedPdfTextCoverage({
    pagesText: normalizeRenderedFootnoteLabels(['Öncesonra 1(parantez).'], source),
    expectedTextParagraphs,
  }), /PDF_TEXT_COVERAGE_FAILED/);
});

test('Word text boxes retain source anchors and distinct drawing alternatives', async () => {
  const { inventoryWordTextBoxes } = await import('../packages/docx-core/src/text-box-inventory.ts');
  const box = '<w:txbxContent>' + paragraph('Kutu metni') + '</w:txbxContent>';
  const source = '<w:document xmlns:w="' + namespace + '" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"' +
    ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>' +
    paragraph('Birinci') + '<w:p><w:r><w:t>Önce</w:t><mc:AlternateContent><mc:Choice><w:drawing><wp:anchor>' +
    '<wp:positionH relativeFrom="column"><wp:posOffset>-12700</wp:posOffset></wp:positionH>' +
    '<wp:extent cx="127000" cy="254000"/>' + box + '</wp:anchor></w:drawing></mc:Choice>' +
    '<mc:Fallback><w:pict>' + box + '</w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p></w:body></w:document>';
  const { rows, omitted } = inventoryWordTextBoxes(new Map([['word/document.xml', source]]));
  assert.equal(omitted, 0);
  assert.deepEqual(rows.map(({ variant, bodyPosition, alternativeGroup }) => [variant, bodyPosition, alternativeGroup]), [
    ['choice', 2, 1], ['fallback', 2, 1],
  ]);
  assert.equal(rows[0]?.anchor?.horizontal?.offsetEmu, -12700);
  assert.equal(rows[0]?.anchor?.widthEmu, 127000);
  assert.equal(rows[0]?.bodyAnchorUtf16, 4);
  assert.equal(rows[1]?.bodyAnchorUtf16, 4);
  assert.equal(rows[0]?.contentSha256, rows[1]?.contentSha256);
  assert.equal(rows[1]?.anchor, null);
  assert.ok(!JSON.stringify(rows).includes('Kutu metni'));
});
