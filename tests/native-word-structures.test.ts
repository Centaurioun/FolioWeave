import { proofParagraphs } from '../src/server/production/word-proof.ts';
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

test('a plain Word inline box reaches native projection with its exact text and source offset', async () => {
  const zip = new JSZip();
  const wp = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
  const wps = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
  const box = '<w:drawing><wp:inline><wp:extent cx="1270000" cy="381000"/>' +
    '<wps:wsp><wps:spPr><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>' +
    '<a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></wps:spPr>' +
    '<wps:txbx><w:txbxContent>' + paragraph('Kutu') + '</w:txbxContent></wps:txbx>' +
    '<wps:bodyPr rot="0" lIns="91440" rIns="91440" tIns="45720" bIns="45720"/></wps:wsp></wp:inline></w:drawing>';
  const document = '<w:document xmlns:w="' + namespace + '" xmlns:wp="' + wp + '" xmlns:wps="' + wps +
    '" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
    '<w:body><w:p><w:r><w:t>Önce</w:t>' + box + '<w:t>sonra</w:t></w:r></w:p></w:body></w:document>';
  zip.file('word/document.xml', document);
  async function project() {
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    const article = await parseDocxBuffer(bytes, { articleId: 'a', sourceFileId: 'f', fileName: 'source.docx' });
    return projectNativeWordStructures(bytes, await compileArticleForComposition({ article, sourceDocxBytes: bytes }));
  }
  const [block] = await project();
  assert.equal(block?.text, 'Öncesonra');
  assert.deepEqual(block?.textBoxes, [{
    anchorUtf16: 4, widthPt: 100, heightPt: 30, paragraphs: ['Kutu'],
    decoration: { insetPt: [3.6, 7.2, 3.6, 7.2], fillRgb: 'FFFFFF', strokeRgb: '000000', strokeWidthPt: 0.75 },
  }]);

  zip.file('word/document.xml', document.replace('<w:t>Kutu</w:t>', '<w:rPr><w:b/></w:rPr><w:t>Kutu</w:t>'));
  assert.deepEqual((await project())[0]?.textBoxes?.[0]?.emphasis, [{ startUtf16: 0, endUtf16: 4, bold: true }]);
  zip.file('word/document.xml', document.replace('<w:t>Kutu</w:t>', '<w:rPr><w:vanish/></w:rPr><w:t>Kutu</w:t>'));
  await assert.rejects(project, /NATIVE_WORD_TEXT_BOX_CONTENT_UNSUPPORTED/);
});

test('PDF assigns separate spans to body and supplemental Word text', () => {
  const expectedTextParagraphs = ['Kutu başlığı', 'Makale metni'];
  const streams = [['Kutu']];
  const verify = (text: string) => verifyOrderedPdfTextCoverage({ pagesText: [text], expectedTextParagraphs }, streams);
  assert.equal(verify('Kutu başlığı\nKutu\nMakale metni').matchedParagraphCount, 2);
  assert.throws(() => verify('Kutu başlığı\nMakale metni'), /PDF_TEXT_COVERAGE_FAILED/);
  assert.throws(() => verify('Kutu başlığı\nKutu\nKutu\nMakale metni'), /PDF_TEXT_COVERAGE_FAILED/);
});

async function projectSource(body: string, extras: Record<string, string> = {}, templateTypography = true) {
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document xmlns:w="' + namespace +
    '" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>' + body +
    '</w:body></w:document>');
  for (const [part, xml] of Object.entries(extras)) zip.file(part, xml);
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(bytes, { articleId: 'a', sourceFileId: 'f', fileName: 'source.docx' });
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  return projectNativeWordStructures(bytes, compiled, { templateTypography });
}

test('native template applies editorial emphasis independently of source font metadata and paragraph spacing', async () => {
  const body = '<w:p><w:pPr><w:rPr><w:sz w:val="20"/></w:rPr></w:pPr>' +
    '<w:r><w:rPr><w:b/><w:bCs/><w:sz w:val="22"/></w:rPr><w:t>İ🪶T</w:t><w:footnoteReference w:id="1"/></w:r>' +
    '<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc>' + paragraph('A') + '<w:p><w:r><w:rPr><w:i/></w:rPr><w:t>İt</w:t></w:r></w:p>' +
    '</w:tc></w:tr></w:tbl><w:p/>';
  const notes = '<w:footnotes xmlns:w="' + namespace + '"><w:footnote w:id="1">' +
    '<w:p><w:r><w:footnoteRef/><w:t>Not</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>İki</w:t><w:br/><w:t>Üç</w:t></w:r></w:p>' +
    '</w:footnote></w:footnotes>';
  const extras = { 'word/footnotes.xml': notes };
  const [main, table, blank] = await projectSource(body, extras);
  assert.deepEqual(main?.emphasis, [
    { startUtf16: 0, endUtf16: 4, bold: true }, { startUtf16: 4, endUtf16: 5, position: 'superscript' },
  ]);
  assert.deepEqual(main?.footnotes, [{
    text: 'Not\nİki\u2028Üç', anchorUtf16: 4, emphasis: [{ startUtf16: 4, endUtf16: 10, underline: true }],
  }]);
  assert.deepEqual(table?.rows, [['A\nİt']]);
  assert.deepEqual(table?.cellEmphasis, [{ row: 0, column: 0, emphasis: [{ startUtf16: 2, endUtf16: 4, italic: true }] }]);
  assert.equal(blank?.text, '');
  await assert.rejects(projectSource(body, extras, false), /REQUIRES_REVIEW/);
  await assert.rejects(projectSource(body.replace('<w:b/>', ''), extras), /REQUIRES_REVIEW/);
  await assert.rejects(projectSource(body, { 'word/footnotes.xml': notes.replace('single', 'double') }), /REQUIRES_REVIEW/);
});

test('native template excludes only verified Word PAGE caches and holds authored footer prose', async () => {
  const body = paragraph('Asıl metin') + '<w:sectPr><w:footerReference w:type="default" r:id="f1"/></w:sectPr>';
  const footer = '<w:ftr xmlns:w="' + namespace + '"><w:p><w:fldSimple w:instr=" PAGE ">' +
    '<w:r><w:t>5</w:t></w:r></w:fldSimple></w:p></w:ftr>';
  const extras = {
    'word/footer1.xml': footer,
    'word/_rels/document.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="f1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>',
  };
  assert.deepEqual((await projectSource(body, extras)).map(block => block.text), ['Asıl metin']);
  await assert.rejects(projectSource(body, extras, false), /REQUIRES_REVIEW/);
  await assert.rejects(projectSource(body, { ...extras, 'word/footer1.xml': footer.replace('5', 'Künye') }), /REQUIRES_REVIEW/);
});

test('Word repeating header rows retain their cell order and require a body',async()=>{
  const head='<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>'+paragraph('Başlık')+'</w:tc></w:tr>';
  const row='<w:tr><w:tc>'+paragraph('Metin')+'</w:tc></w:tr>';
  const [table]=await projectSource('<w:tbl>'+head+row+'</w:tbl>');
  assert.equal(table.headerRows,1);
  assert.deepEqual(table.rows,[['Başlık'],['Metin']]);
  await assert.rejects(projectSource('<w:tbl>'+row+head+'</w:tbl>'),/REQUIRES_REVIEW/);
});

test('endnote identity includes its kind and preserves paragraph breaks at a UTF-16 anchor', async () => {
  const body = paragraph('Ö🙂</w:t><w:endnoteReference w:id="2"/><w:t>sonra');
  const notes = '<w:endnotes xmlns:w="' + namespace + '"><w:endnote w:id="2">' +
    '<w:p><w:r><w:endnoteRef/><w:t>Veri</w:t></w:r></w:p>' + paragraph('Devam') + '</w:endnote></w:endnotes>';
  const [block] = await projectSource(body, { 'word/endnotes.xml': notes });
  const displaced = notes.replace('<w:endnoteRef/><w:t>Veri</w:t>', '<w:t>Veri</w:t><w:endnoteRef/>');
  await assert.rejects(projectSource(body, { 'word/endnotes.xml': displaced }), /REQUIRES_REVIEW/);
  const custom = body.replace('w:id="2"', 'w:id="2" w:customMarkFollows="1"');
  await assert.rejects(projectSource(custom, { 'word/endnotes.xml': notes }), /REQUIRES_REVIEW/);
  assert.deepEqual(block.footnotes, [{ kind: 'endnote', text: 'Veri\nDevam', anchorUtf16: 3 }]);
  await assert.rejects(projectSource(body, { 'word/endnotes.xml': notes.replace('w:id="2"', 'w:id="9"') }), /REQUIRES_REVIEW/);
});

test('nested tables preserve interleaved text and siblings in the PDF expectation', async () => {
  const table = (inner: string) => '<w:tbl><w:tr><w:tc>' + inner + '</w:tc></w:tr></w:tbl>';
  const [block] = await projectSource(table(paragraph('A') + table(paragraph('B')) +
    paragraph('C') + table(paragraph('D') + table(paragraph('E')) + paragraph('F')) + paragraph('G')));
  assert.deepEqual(block.nested?.map(child => child.anchorUtf16), [2, 5]);
  assert.deepEqual(proofParagraphs(block), ['A\nB\nC\nD\nE\nF\nG']);
});

test('spans preserve physical grid coordinates and reject text in a continuation', async () => {
  const span = (property: string, text: string) =>
    '<w:tc><w:tcPr>' + property + '</w:tcPr>' + paragraph(text) + '</w:tc>';
  const row = (cells: string) => '<w:tr>' + cells + '</w:tr>';
  const table = (tail: string) => '<w:tbl>' + row(span('<w:gridSpan w:val="2"/>','Başlık')) +
    row(span('<w:vMerge w:val="restart"/>','A') + span('','B')) +
    row(span('<w:vMerge/>',tail) + span('','C')) + '</w:tbl>';
  const [block] = await projectSource(table(''));
  assert.deepEqual(block.rows, [['Başlık',''],['A','B'],['','C']]);
  assert.deepEqual(block.merges, [{row:0,column:0,width:2,height:1},{row:1,column:0,width:1,height:2}]);
  await assert.rejects(projectSource(table('Sakla')), /REQUIRES_REVIEW/);
});

test('web references preserve the original target and displayed text without fetching the URL', async () => {
  const body = '<w:p><w:hyperlink r:id="rId1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr>' +
    '<w:t>İstanbul</w:t></w:r></w:hyperlink></w:p>';
  const rels = (target:string) => ({'word/_rels/document.xml.rels':
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" ' +
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="' +
    target + '" TargetMode="External"/></Relationships>'});
  const url = 'https://example.org/issue';
  const [block] = await projectSource(body,rels(url));
  assert.equal(block.text,'İstanbul');
  assert.deepEqual(block.emphasis,[{startUtf16:0,endUtf16:8,underline:true,hyperlink:url}]);
  await assert.rejects(projectSource(body,rels('file:///local')), /REQUIRES_REVIEW/);
  await assert.rejects(projectSource(body), /REQUIRES_REVIEW/);
});

test('literal inline math remains in order and structured math stays under review', async () => {
  const math = (value:string) => '<w:p xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:r><w:t>A</w:t></w:r><m:oMath>' +
    value + '</m:oMath><w:r><w:t>B</w:t></w:r></w:p>';
  const run = '<m:r><m:t>x+y</m:t></m:r>';
  assert.equal((await projectSource(math(run)))[0].text,'Ax+yB');
  await assert.rejects(projectSource(math('<m:f><m:num>'+run+'</m:num><m:den>'+run+'</m:den></m:f>')),/REQUIRES_REVIEW/);
});

test('static note fields retain their destination without evaluating dynamic instructions', async () => {
  const note = async (instr:string) => {
    const {bytes,compiled} = await fixture('<w:t>A</w:t></w:r><w:fldSimple w:instr="'+instr+'"><w:r><w:t>Web</w:t></w:r></w:fldSimple><w:r><w:t>B</w:t>');
    return (await projectNativeWordStructures(bytes,compiled))[0].footnotes?.[0];
  };
  const value = await note(' HYPERLINK &quot;https://example.org/&quot; ');
  assert.equal(value?.text,'AWebB');
  assert.deepEqual(value?.emphasis,[{startUtf16:1,endUtf16:4,hyperlink:'https://example.org/'}]);
  await assert.rejects(note('DATE'),/REQUIRES_REVIEW/);
});

test('source note numbering cannot be silently replaced by template defaults', async () => {
  const body = '<w:p><w:r><w:t>A</w:t><w:endnoteReference w:id="1"/></w:r></w:p>';
  const part = '<w:endnotes xmlns:w="'+namespace+'"><w:endnote w:id="1"><w:p><w:r><w:endnoteRef/><w:t>A</w:t></w:r></w:p></w:endnote></w:endnotes>';
  const settings = '<w:settings xmlns:w="'+namespace+'"><w:endnotePr><w:numStart w:val="9"/></w:endnotePr></w:settings>';
  const parts = {'word/endnotes.xml':part};
  assert.equal((await projectSource(body,parts))[0].footnotes?.[0].text,'A');
  assert.equal((await projectSource(body,{...parts,'word/settings.xml':settings}))[0].footnotes?.[0].startAt,9);
  await assert.rejects(projectSource(body,{...parts,'word/settings.xml':settings.replace('9','0')}),/REQUIRES_REVIEW/);
});

test('native equation ranges preserve UTF-16 source positions and both script directions', async () => {
  const run = (v:string)=>'<m:r><m:t>'+v+'</m:t></m:r>';
  const power = '<m:sSup><m:e>'+run('x')+'</m:e><m:sup>'+run('2')+'</m:sup></m:sSup>';
  const lower = '<m:sSub><m:e>'+run('y')+'</m:e><m:sub>'+run('12')+'</m:sub></m:sSub>';
  const body = '<w:p xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:r><w:t>🪶</w:t></w:r><m:oMath>'+
    power+run('+')+lower+'</m:oMath></w:p>';
  const [block] = await projectSource(body);
  assert.equal(block.text,'🪶x2+y12');
  assert.deepEqual(block.emphasis,[
    {startUtf16:3,endUtf16:4,position:'superscript'},
    {startUtf16:6,endUtf16:8,position:'subscript'},
  ]);
});

test('multi-run field links preserve formatting and stop at the exact cached boundary', async () => {
  const url='https://example.org/';
  const body='<w:p><w:fldSimple w:instr="HYPERLINK &quot;'+url+'&quot;"><w:r><w:t>İ</w:t></w:r>'+
    '<w:r><w:rPr><w:i/></w:rPr><w:t>ki</w:t></w:r></w:fldSimple><w:r><w:t>!</w:t></w:r></w:p>';
  const [block]=await projectSource(body);
  assert.equal(block.text,'İki!');
  assert.deepEqual(block.emphasis,[
    {startUtf16:0,endUtf16:1,hyperlink:url},
    {startUtf16:1,endUtf16:3,hyperlink:url,italic:true},
  ]);
});

test('only author-locked metadata is materialized from its exact cache', async () => {
  const body='<w:p><w:fldSimple w:instr="DATE" w:fldLock="true"><w:r><w:t>Ocak</w:t></w:r></w:fldSimple></w:p>';
  assert.equal((await projectSource(body))[0].text,'Ocak');
  for (const invalid of [body.replace('true','false'),body.replace('DATE','PAGE'),body.replace('DATE','INCLUDETEXT'),body.replace('Ocak','')]) {
    await assert.rejects(projectSource(invalid),/REQUIRES_REVIEW/);
  }
});
