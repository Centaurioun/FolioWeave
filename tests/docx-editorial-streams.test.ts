import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { compileArticleForComposition } from '../src/server/compiled-manuscript-composition.ts';
import { projectNativeWordStructures } from '../src/server/production/native-word-structures.ts';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const p = (content: string) => '<w:p><w:r>' + content + '</w:r></w:p>';
const text = (value: string) => '<w:t xml:space="preserve">' + value + '</w:t>';
const box = (paragraphs: string) =>
  '<w:drawing><wp:inline><wp:extent cx="1270000" cy="381000"/><wps:wsp>' +
  '<wps:spPr><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>' +
  '<a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></wps:spPr>' +
  '<wps:txbx><w:txbxContent>' + paragraphs + '</w:txbxContent></wps:txbx>' +
  '<wps:bodyPr rot="0" lIns="91440" rIns="91440" tIns="45720" bIns="45720"/>' +
  '</wps:wsp></wp:inline></w:drawing>';

async function parse(body: string, extras: Record<string, string> = {}) {
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document xmlns:w="' + word + '"' +
    ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"' +
    ' xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"' +
    ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"' +
    ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body>' + body + '</w:body></w:document>');
  for (const [path, xml] of Object.entries(extras)) zip.file(path, xml);
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(bytes, { articleId: 'a', sourceFileId: 'f', fileName: 'source.docx' });
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  return { article, compiled, bytes };
}

test('Word title and main text exclude an anchored story but retain it once in native projection', async () => {
  const title = 'Kutu başlığı';
  const story = box(p('<w:rPr><w:i/></w:rPr>' + text('Kutu')));
  const { article, compiled, bytes } = await parse(p(text(title) + story) + p(text('Makale metni')));
  assert.equal(article.title, title);
  assert.deepEqual(article.segments.map(row => [row.sourceBlockId, row.text]), [
    ['block-1', title], ['block-2', 'Makale metni'],
  ]);
  assert.equal(article.segments[0]!.inlineFormatting.hasItalic, false);
  assert.equal(article.segments[0]!.preservationStatus, 'review-required');
  assert.ok(article.segments[0]!.unsupportedFormattingFlags.includes('textBox(w:txbxContent)'));
  assert.equal(article.lossAccounting.totalCharactersExtracted, title.length + 'Makale metni'.length);
  assert.equal(compiled.reconciliation.unexplainedBlockCount, 0);
  assert.ok(compiled.reconciliation.reviewCategories.includes('textBoxes'));
  assert.deepEqual(compiled.coverage.reviewFragments, [{ part: 'body', position: 1, kind: 'text_box', text: 'Kutu\n' }]);
  const [first] = await projectNativeWordStructures(bytes, compiled);
  assert.equal(first?.text, title);
  assert.equal(first?.textBoxes?.length, 1);
  assert.equal(first.textBoxes[0]!.anchorUtf16, title.length);
  assert.deepEqual(first.textBoxes[0]!.paragraphs, ['Kutu']);
  assert.deepEqual(first.textBoxes[0]!.emphasis, [{ startUtf16: 0, endUtf16: 4, italic: true }]);
});

test('a box-only paragraph keeps its empty body and cannot supply a placeholder headline', async () => {
  const { article, compiled, bytes } = await parse('<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r>' +
    box(p(text('Kenar'))) + '</w:r></w:p>' + p(text('Asıl başlık')));
  assert.equal(article.title, 'Asıl başlık');
  assert.deepEqual(article.segments.map(row => row.text), ['', 'Asıl başlık']);
  assert.equal(compiled.reconciliation.unexplainedBlockCount, 0);
  const [first] = await projectNativeWordStructures(bytes, compiled);
  assert.equal(first?.text, '');
  assert.deepEqual(first?.textBoxes?.[0]?.paragraphs, ['Kenar']);
});

test('alternate drawings cannot inject styles or text into the body and differing stories remain held', async () => {
  const legacy = '<w:pict><w:txbxContent><w:p><w:pPr><w:pStyle w:val="Author"/></w:pPr>' +
    '<w:ins w:id="1"><w:r>' + text('Başka') + '</w:r></w:ins></w:p></w:txbxContent></w:pict>';
  const alternate = '<mc:AlternateContent><mc:Choice Requires="wps">' + box(p(text('Kutu'))) +
    '</mc:Choice><mc:Fallback>' + legacy + '</mc:Fallback></mc:AlternateContent>';
  const { article, compiled, bytes } = await parse(p(text('  Ö🪶') + alternate + text('rnek  ')));
  assert.equal(article.title, 'Ö🪶rnek');
  assert.equal(article.segments[0]!.text, '  Ö🪶rnek  ');
  assert.equal(article.segments[0]!.styleName, null);
  assert.equal(article.bylineCandidate, null);
  assert.equal(article.lossAccounting.trackedInsertionsCount, 1);
  assert.deepEqual(compiled.coverage.reviewFragments.map(row => row.text), ['Kutu\n', 'Başka\n']);
  assert.equal(compiled.coverage.textBoxes.rows[0]?.bodyAnchorUtf16, 5);
  await assert.rejects(projectNativeWordStructures(bytes, compiled), /NATIVE_WORD_TEXT_BOX_ALTERNATIVES_DIFFER/);
});

test('Word note paragraphs preserve leading, internal and trailing blank lines for both note kinds', async () => {
  for (const kind of ['footnote', 'endnote']) {
    const note = '<w:' + kind + 's xmlns:w="' + word + '"><w:' + kind + ' w:id="1">' +
      p('<w:' + kind + 'Ref/>') + p(text('Bir')) + '<w:p/>' + p(text('İki')) + '<w:p/>' +
      '</w:' + kind + '></w:' + kind + 's>';
    const { article, compiled, bytes } = await parse(p(text('Ö🪶') + '<w:' + kind + 'Reference w:id="1"/>'),
      { ['word/' + kind + 's.xml']: note });
    const expected = '\nBir\n\nİki\n';
    assert.equal(article.segments[1]?.text, expected);
    assert.equal(compiled.compilation.ir.notes.definitions[0]?.text, expected);
    if (kind === 'footnote') {
      const [body] = await projectNativeWordStructures(bytes, compiled);
      assert.deepEqual(body?.footnotes, [{ text: expected, anchorUtf16: 3 }]);
    } else {
      const [body] = await projectNativeWordStructures(bytes, compiled);
      assert.deepEqual(body?.footnotes, [{ kind: 'endnote', text: expected, anchorUtf16: 3 }]);
    }
  }
});

test('an explicit Word headline is never cut through an astral character for the contents page', async () => {
  const title = 'İ'.repeat(179) + '🪶 son';
  const { article } = await parse('<w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr>' +
    '<w:r>' + text(title) + '</w:r></w:p>');
  assert.equal(article.segments[0]!.text, title);
  assert.equal(article.title, title);
});

test('box text controls in the review fragment match the anchored story and UTF-16 emphasis', async () => {
  const source = p('<w:rPr><w:b/></w:rPr>' + text('Ö') + '<w:softHyphen/>' + text('🪶') +
    '<w:noBreakHyphen/><w:tab/><w:br/>' + text('  '));
  const { bytes, compiled } = await parse(p(text('A') + box(source + '<w:p/>') + text('B')));
  const expected = 'Ö\u00ad🪶\u2011\t\n  ';
  assert.equal(compiled.coverage.reviewFragments[0]?.text, expected + '\n\n');
  const [block] = await projectNativeWordStructures(bytes, compiled);
  assert.equal(block?.text, 'AB');
  assert.deepEqual(block?.textBoxes?.[0]?.paragraphs, [expected, '']);
  assert.deepEqual(block?.textBoxes?.[0]?.emphasis, [{ startUtf16: 0, endUtf16: expected.length, bold: true }]);
});

test('incomplete or stale box coverage cannot authorize a partial Word projection', async () => {
  const { bytes, compiled } = await parse(p(text('A') + box(p(text('B'))) + box(p(text('C')))));
  const { coverage } = compiled;
  const [first, second] = coverage.reviewFragments;
  assert.equal((await projectNativeWordStructures(bytes, compiled))[0]?.textBoxes?.length, 2);
  for (const change of [
    { sourceSha256: '0'.repeat(64) },
    { reviewFragments: [first!] },
    { reviewFragments: [second!, first!] },
    { reviewFragments: [{ ...first!, position: 2 }, second!] },
    { omittedFragments: 1 },
    { textBoxes: { ...coverage.textBoxes, omitted: 1 } },
    { textBoxes: { ...coverage.textBoxes, rows: coverage.textBoxes.rows.slice(1) } },
    { findings: coverage.findings.filter(row => row.kind !== 'drawing') },
  ]) {
    const changed = { ...compiled, coverage: { ...coverage, ...change } };
    await assert.rejects(projectNativeWordStructures(bytes, changed), /NATIVE_.*REVIEW|NATIVE_WORD_TEXT_BOX_/);
  }
});

test('explicitly disabled Word toggles do not make body prose bold or italic', async () => {
  const { article, compiled, bytes } = await parse(p('<w:rPr><w:b w:val="off"/><w:i w:val="off"/></w:rPr>' + text('Düz')));
  assert.equal(article.segments[0]?.inlineFormatting.hasBold, false);
  assert.equal(article.segments[0]?.inlineFormatting.hasItalic, false);
  const first = compiled.compilation.ir.blocks[0];
  assert.ok(first && first.kind === 'paragraph');
  assert.equal(first.runs[0]?.formatting.bold, false);
  assert.equal(first.runs[0]?.formatting.italic, false);
  await assert.rejects(projectNativeWordStructures(bytes, compiled), /REQUIRES_REVIEW/);
});

test('a table in a note cannot be mistaken for a projected body table or disappear from review', async () => {
  const table = '<w:tbl><w:tr><w:tc>' + p(text('Hücre')) + '</w:tc></w:tr></w:tbl>';
  const note = '<w:footnotes xmlns:w="' + word + '"><w:footnote w:id="1">' +
    p('<w:footnoteRef/>' + text('Önce')) + table + p(text('Sonra')) + '</w:footnote></w:footnotes>';
  const { article, bytes, compiled } = await parse(p(text('Ana') + '<w:footnoteReference w:id="1"/>'),
    { 'word/footnotes.xml': note });
  await assert.rejects(projectNativeWordStructures(bytes, compiled), /REQUIRES_REVIEW/);
  assert.equal(article.segments[1]?.preservationStatus, 'unsupported');
  assert.ok(compiled.lossReport.findings.some(f => f.construct === 'unmapped-note-content' && f.disposition === 'unsupported'));
  assert.deepEqual(compiled.coverage.reviewFragments, [
    { part: 'footnotes', position: null, kind: 'unmapped_note_content', text: 'Önce\nHücre\nSonra\n' },
  ]);
});

test('native projection cannot drop an unbound note reference or invent the location of a note marker', async () => {
  const reference = '<w:footnoteReference w:id="1"/>';
  const marker = '<w:footnoteRef/>';
  const notes = (content: string) => ({
    'word/footnotes.xml': '<w:footnotes xmlns:w="' + word + '"><w:footnote w:id="1">' + p(content) +
      '</w:footnote></w:footnotes>',
  });
  for (const fixture of [
    parse(p(text('Ana') + '<w:footnoteReference/>')),
    parse(p(text('Ana') + marker)),
    parse(p(text('Ana') + reference), notes(text('Not'))),
    parse(p(text('Ana') + reference), notes(marker + marker + text('Not'))),
    parse(p(text('Ana') + reference), notes(text('Not') + marker)),
  ]) {
    const { bytes, compiled } = await fixture;
    await assert.rejects(projectNativeWordStructures(bytes, compiled), /REQUIRES_REVIEW/);
  }
});
