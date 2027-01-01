import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { inventoryWordTextBoxes } from '../packages/docx-core/src/text-box-inventory.ts';
import { compileArticleForComposition } from '../src/server/compiled-manuscript-composition.ts';
import { projectNativeWordStructures } from '../src/server/production/native-word-structures.ts';
import { projectNativeWordTextBoxes } from '../src/server/production/native-word-text-boxes.ts';

const shapeUri = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
const dimensions = 'cx="1270000" cy="381000"';
const xmlDocument = (body: string) =>
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
  ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"' +
  ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"' +
  ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"' +
  ' xmlns:wps="' + shapeUri + '" xmlns:v="urn:schemas-microsoft-com:vml"><w:body>' + body + '</w:body></w:document>';

function contents(runs: string) {
  return '<w:txbxContent><w:p>' + runs + '</w:p></w:txbxContent>';
}

function drawing(content: string, floating = false) {
  const kind = floating ? 'wp:anchor' : 'wp:inline';
  const placement = floating
    ? '<wp:positionH relativeFrom="column"><wp:posOffset>-12700</wp:posOffset></wp:positionH>' +
      '<wp:positionV relativeFrom="paragraph"><wp:posOffset>25400</wp:posOffset></wp:positionV>'
    : '';
  return '<w:drawing><' + kind + '>' + placement + '<wp:extent ' + dimensions + '/>' +
    (floating ? '<wp:wrapNone/>' : '') + '<wp:docPr id="2" name="Box"/>' +
    '<a:graphic><a:graphicData uri="' + shapeUri + '"><wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr>' +
    '<a:xfrm><a:off x="0" y="0"/><a:ext ' + dimensions + '/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="fefdfc"/></a:solidFill>' +
    '<a:ln w="9525"><a:solidFill><a:srgbClr val="010203"/></a:solidFill></a:ln></wps:spPr>' +
    '<wps:txbx>' + content + '</wps:txbx><wps:bodyPr rot="0" tIns="12700" lIns="25400" bIns="38100" rIns="50800"/>' +
    '</wps:wsp></a:graphicData></a:graphic></' + kind + '></w:drawing>';
}

function alternatives(content: string, fallback = content) {
  return '<mc:AlternateContent><mc:Choice Requires="wps">' + drawing(content) + '</mc:Choice>' +
    '<mc:Fallback><w:pict><v:shape><v:textbox>' + fallback + '</v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent>';
}

async function fixture(xml: string, before = '') {
  const zip = new JSZip();
  zip.file('word/document.xml', xmlDocument('<w:p><w:r>' + before + xml + '<w:t>Son</w:t></w:r></w:p>'));
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function project(xml: string, before = '') {
  return projectNativeWordTextBoxes(await fixture(xml, before));
}

const formatted = contents(
  '<w:r><w:t xml:space="preserve"> 🐳</w:t></w:r>' +
  '<w:r><w:rPr><w:b/><w:i w:val="on"/><w:u w:val="single"/></w:rPr><w:t>İ</w:t><w:tab/><w:t>ç</w:t></w:r>' +
  '<w:r><w:br/></w:r></w:p><w:p/><w:p><w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>2</w:t></w:r>' +
  '<w:r><w:rPr><w:b w:val="1"/><w:vertAlign w:val="superscript"/></w:rPr><w:t>🧮</w:t></w:r>' +
  '<w:r><w:rPr><w:b w:val="off"/><w:i w:val="false"/><w:u w:val="none"/><w:vertAlign w:val="baseline"/></w:rPr>' +
  '<w:t xml:space="preserve"> . </w:t></w:r>',
);

const expectedBox = {
  anchorUtf16: 3, widthPt: 100, heightPt: 30,
  paragraphs: [' 🐳İ\tç\n', '', '2🧮 . '],
  emphasis: [
    { startUtf16: 3, endUtf16: 6, bold: true, italic: true, underline: true },
    { startUtf16: 9, endUtf16: 10, position: 'subscript' },
    { startUtf16: 10, endUtf16: 12, position: 'superscript', bold: true },
  ],
  decoration: { insetPt: [1, 2, 3, 4], fillRgb: 'FEFDFC', strokeRgb: '010203', strokeWidthPt: 0.75 },
};

test('Word box preserves UTF-16 emphasis through empty paragraphs, controls and astral characters', async () => {
  const xml = drawing(formatted);
  const { boxesByPosition, counts } = await project(xml, '<w:t>🌞İ</w:t>');
  assert.deepEqual(boxesByPosition.get(1), [expectedBox]);
  assert.equal(counts.get('superscript'), 1);
  assert.equal(counts.get('subscript'), 1);
  const inventory = inventoryWordTextBoxes(new Map([['word/document.xml', xmlDocument('<w:p><w:r>' + xml + '</w:r></w:p>')]]));
  assert.doesNotMatch(JSON.stringify(inventory), /🐳|🧮|paragraphs|emphasis/);
});

test('Word box counts both alternate source branches but composes their content only once', async () => {
  const bytes = await fixture(alternatives(formatted), '<w:t>🌞İ</w:t>');
  const { counts, boxesByPosition } = await projectNativeWordTextBoxes(bytes);
  assert.deepEqual(boxesByPosition.get(1), [expectedBox]);
  assert.deepEqual(Object.fromEntries(counts), {
    text_box: 2, drawing: 1, legacy_graphic: 1, alternate_content: 1, subscript: 2, superscript: 2,
  });
  const article = await parseDocxBuffer(bytes, { articleId: 'box', sourceFileId: 'word', fileName: 'box.docx' });
  const artifact = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  const [block] = await projectNativeWordStructures(bytes, artifact);
  assert.equal(block?.text, '🌞İSon');
  assert.deepEqual(block?.textBoxes, [expectedBox]);
});

test('Word box retains document order across inline, alternate and signed floating anchors', async () => {
  const plain = (text: string) => contents('<w:r><w:t>' + text + '</w:t></w:r>');
  const { boxesByPosition } = await project(drawing(plain('A'), true) + alternatives(plain('B')) + '<w:t>ç</w:t>' + drawing(plain('C')));
  const boxes = boxesByPosition.get(1)!;
  assert.deepEqual(boxes.map(box => [box.anchorUtf16, box.paragraphs]), [[0, ['A']], [0, ['B']], [1, ['C']]]);
  assert.deepEqual(boxes[0]?.placement, { kind: 'column-leading-offset', xPt: -1, yPt: 2 });
  assert.ok(boxes.every(box => !('emphasis' in box)));
});

test('Word boxes hold non-equivalent, missing or ambiguous alternate representations for review', async () => {
  const altered = formatted.replace('<w:b/>', '<w:b w:val="0"/>');
  await assert.rejects(project(alternatives(formatted, altered)), /NATIVE_WORD_TEXT_BOX_ALTERNATIVES_DIFFER/);
  await assert.rejects(project(alternatives(formatted, '')), /NATIVE_WORD_TEXT_BOX_ALTERNATIVES_DIFFER/);
  const extra = alternatives(formatted).replace('</v:textbox>', '</v:textbox><w:t>Başka metin</w:t>');
  await assert.rejects(project(extra), /NATIVE_WORD_TEXT_BOX_/);
  await assert.rejects(project(alternatives(formatted).replace(/<w:pict>[\s\S]*<\/w:pict>/, drawing(formatted))), /NATIVE_WORD_TEXT_BOX_/);
});

test('Word box rejects unsupported or ambiguous formatting instead of dropping it', async () => {
  for (const invalid of [
    '<w:u w:val="double"/>', '<w:u w:val="single" w:color="EE0000"/>', '<w:vertAlign w:val="raised"/>',
    '<w:b w:val="invalid"/>', '<w:b/><w:b/>', '<w:strike/>', '<w:rStyle w:val="Other"/>',
    '<w:vanish/>', '<w:vertAlign w:val="superscript"><w:t>lost</w:t></w:vertAlign>',
  ]) {
    const xml = drawing(contents('<w:r><w:rPr>' + invalid + '</w:rPr><w:t>Kalır</w:t></w:r>'));
    await assert.rejects(project(xml), /NATIVE_WORD_TEXT_BOX_CONTENT_UNSUPPORTED/, invalid);
  }
});

test('Word box requires a single visible rectangle with supported paint, transform and positioning', async () => {
  const base = drawing(formatted, true);
  for (const [from, to] of [
    ['txBox="1"', 'txBox="0"'], ['prst="rect"', 'prst="ellipse"'], ['<a:avLst/>', '<a:avLst><a:gd name="adj" fmla="val 100"/></a:avLst>'],
    ['<a:xfrm>', '<a:xfrm flipH="1">'], ['<a:off x="0"', '<a:off x="1"'], ['<a:ext cx="1270000"', '<a:ext cx="1270001"'],
    ['<a:ln w="9525"', '<a:ln w="-9525"'], ['<a:ln w="9525"', '<a:ln w="9525" cmpd="dbl"'],
    ['<a:solidFill>', '<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:solidFill>'],
    ['<wps:spPr>', '<wps:spPr><a:prstGeom prst="rect"/>'], ['<wps:bodyPr', '<wps:bodyPr anchor="ctr"'],
    ['<wp:wrapNone/>', '<wp:wrapNone/><wp:wrapSquare/>'], ['<wp:docPr ', '<wp:docPr hidden="1" '],
    ['<wp:posOffset>-12700', '<wp:posOffset>0</wp:posOffset><wp:posOffset>-12700'],
    ['<wp:posOffset>-12700', '<wp:align>center</wp:align><wp:posOffset>-12700'],
    ['relativeFrom="column"', 'relativeFrom="page"'], ['<wp:anchor>', '<wp:anchor simplePos="1">'],
    ['<wp:extent ', '<wp:extent cx="100" cy="200"/><wp:extent '], ['<a:graphicData uri="', '<a:graphicData uri="unknown:'],
    ['<wp:posOffset>-12700', '<wp:posOffset>-25400001'],
  ]) {
    const xml = base.replace(from!, to!);
    assert.notEqual(xml, base);
    await assert.rejects(project(xml), /NATIVE_WORD_TEXT_BOX_/, to);
  }
});

test('Word box distinguishes XML indentation from preserved runs and rejects lost text or page breaks', async () => {
  const xml = contents('<w:r>\n<w:rPr>\n<w:i/>\n</w:rPr>\n<w:t xml:space="preserve">  </w:t>' +
    '<w:br w:type="textWrapping"/><w:cr/><w:t>e&#x301;</w:t>\n</w:r>');
  const { boxesByPosition } = await project(drawing(xml));
  const [box] = boxesByPosition.get(1)!;
  assert.deepEqual(box?.paragraphs, ['  \n\ne\u0301']);
  assert.deepEqual(box?.emphasis, [{ startUtf16: 0, endUtf16: 6, italic: true }]);
  for (const bad of [
    '<w:r><w:br w:type="page"/></w:r>', '<w:r><w:t>Bir</w:t><w:fldChar/></w:r>', '<w:r><w:t>&#13;</w:t></w:r>',
    '<w:proofErr><w:t>İki</w:t></w:proofErr>', '<w:r><w:rPr><w:b/></w:rPr></w:r>',
    '<w:r><w:rPr/><w:rPr/><w:t>Üç</w:t></w:r>',
  ]) await assert.rejects(project(drawing(contents(bad))), /NATIVE_WORD_TEXT_BOX_CONTENT_UNSUPPORTED/);
});

async function mixedBoxSource(extraProperty = '') {
  const before = '<w:rPr><w:vertAlign w:val="superscript"/>' + extraProperty + '</w:rPr><w:t>123</w:t></w:r><w:r>';
  const bytes = await fixture(alternatives(formatted), before);
  const article = await parseDocxBuffer(bytes, { articleId: 'mixed', sourceFileId: 'word', fileName: 'mixed.docx' });
  const artifact = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  return { bytes, artifact };
}

test('Body and both alternate box copies contribute distinct vertical formatting evidence', async () => {
  const { bytes, artifact } = await mixedBoxSource();
  const finding = artifact.coverage.findings.find(item => item.kind === 'superscript');
  assert.equal(finding?.count, 3);
  const [block] = await projectNativeWordStructures(bytes, artifact);
  assert.deepEqual(block?.emphasis, [{ startUtf16: 0, endUtf16: 3, position: 'superscript' }]);
  assert.deepEqual(block?.textBoxes, [expectedBox]);
});

test('Word box counts a paragraph boundary and a leading soft break separately', async () => {
  const xml = contents('<w:r><w:t>A</w:t></w:r></w:p><w:p><w:r><w:br/></w:r>' +
    '<w:r><w:rPr><w:u/></w:rPr><w:t>B</w:t></w:r>');
  const { boxesByPosition } = await project(drawing(xml));
  const [box] = boxesByPosition.get(1)!;
  assert.deepEqual(box?.paragraphs, ['A', '\nB']);
  assert.deepEqual(box?.emphasis, [{ startUtf16: 3, endUtf16: 4, underline: true }]);
});

test('A matched Word box cannot cover unrelated formatting or missing vertical-run evidence', async () => {
  const unsupported = await mixedBoxSource('<w:strike/>');
  await assert.rejects(projectNativeWordStructures(unsupported.bytes, unsupported.artifact), /REQUIRES_REVIEW/);
  const { bytes, artifact } = await mixedBoxSource();
  const { findings } = artifact.lossReport;
  const vertical = findings.filter(finding => finding.construct === 'run-property:w:vertAlign');
  assert.deepEqual(vertical.map(row => [row.blockId === null, row.disposition]), [[true, 'review-required'], [false, 'unsupported']]);
  const [source, block] = vertical;
  for (const edited of [
    findings.filter(row => row !== source),
    findings.map(row => row === source ? { ...row, sourcePath: 'different-paragraph' } : row),
    findings.map(row => row === block ? { ...row, blockId: 'different-block' } : row),
    findings.map(row => row === source ? { ...row, disposition: 'unsupported' as const } : row),
  ]) {
    const changed = { ...artifact, lossReport: { ...artifact.lossReport, findings: edited } };
    await assert.rejects(projectNativeWordStructures(bytes, changed), /REQUIRES_REVIEW/);
  }
});
