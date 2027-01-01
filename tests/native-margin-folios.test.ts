import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import JSZip from 'jszip';
import { editorialCoverage } from '../packages/docx-core/src/editorial-coverage.ts';
import { resolveNativeMarginFolios } from '../packages/docx-core/src/native-margin-folios.ts';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
const simple = '<w:fldSimple w:instr=" PAGE "><w:r><w:t>12</w:t></w:r></w:fldSimple>';
const complex = '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
  '<w:r><w:instrText xml:space="preserve"> PA</w:instrText></w:r>' +
  '<w:r><w:instrText>GE \\* MERGEFORMAT </w:instrText></w:r>' +
  '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
  '<w:r><w:rPr><w:b/></w:rPr><w:t>4</w:t></w:r>' +
  '<w:r><w:fldChar w:fldCharType="end"/></w:r>';
const header = (field: string) => '<w:hdr xmlns:w="' + word + '"><w:p>' + field + '</w:p></w:hdr>';
const footer = (field: string) => '<w:ftr xmlns:w="' + word + '"><w:p>' + field + '</w:p></w:ftr>';
const ref = '<w:headerReference w:type="default" r:id="r1"/>';
const link = '<Relationship Id="r1" Type="' + rel + '/header" Target="header1.xml"/>';

interface FixtureOptions {
  references?: string; links?: string; extras?: Record<string, string>; body?: string;
}

async function inspect(field: string, options: FixtureOptions = {}) {
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document xmlns:w="' + word + '" xmlns:r="' + rel + '"><w:body>' +
    (options.body ?? '') + '<w:sectPr>' + (options.references ?? ref) + '</w:sectPr></w:body></w:document>');
  zip.file('word/_rels/document.xml.rels', '<Relationships xmlns="' + pkg + '">' +
    (options.links ?? link) + '</Relationships>');
  zip.file('word/header1.xml', header(field));
  for (const [name, text] of Object.entries(options.extras ?? {})) zip.file(name, text);
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const coverage = await editorialCoverage(bytes, []);
  const before = structuredClone(coverage);
  const resolved = await resolveNativeMarginFolios(bytes, coverage);
  assert.deepEqual(coverage, before);
  return { ...resolved, original: coverage, bytes };
}

test('native template accounts for a simple PAGE and a split complex PAGE by exact part and section references', async () => {
  const ftr = footer('<w:pPr><w:pStyle w:val="Footer"/><w:jc w:val="center"/></w:pPr>' + complex);
  const result = await inspect(simple, {
    links: link + '<Relationship Id="r2" Type="' + rel + '/footer" Target="footer2.xml"/>',
    references: ref + '<w:footerReference w:type="first" r:id="r2"/>',
    body: '<w:p><w:pPr><w:sectPr>' + ref + '</w:sectPr></w:pPr></w:p>',
    extras: { 'word/footer2.xml': ftr },
  });
  assert.equal(result.original.requiresReview, true);
  assert.deepEqual(result.original.reviewFragments.map(fragment => fragment.text), ['12\n', '4\n']);
  assert.deepEqual(result.replacements, [
    { kind: 'header', part: 'word/header1.xml', relationshipId: 'r1', referenceCount: 2, fieldType: 'simple',
      sourcePartSha256: createHash('sha256').update(header(simple)).digest('hex'), replacement: 'template-folio' },
    { kind: 'footer', part: 'word/footer2.xml', relationshipId: 'r2', referenceCount: 1, fieldType: 'complex',
      sourcePartSha256: createHash('sha256').update(ftr).digest('hex'), replacement: 'template-folio' },
  ]);
  assert.deepEqual(result.findings.map(row => row.kind), ['source_text_mismatch', 'source_block_count']);
});

test('verified empty margins stay distinct and unrelated body fields remain held', async () => {
  const empty = await inspect('<w:pPr><w:pStyle w:val="Header"/></w:pPr>');
  assert.deepEqual(empty.replacements, []);
  assert.deepEqual(empty.original.findings, []);
  const mixed = await inspect(simple, { body: '<w:p>' + simple + '</w:p>' });
  assert.equal(mixed.replacements.length, 1);
  assert.ok(mixed.findings.some(row => row.part === 'body' && row.kind === 'field'));
  await assert.rejects(resolveNativeMarginFolios(empty.bytes, mixed.original), /SOURCE_BYTES_CHANGED/);
});

test('literal numbers, authored material, other fields and malformed or hidden PAGE fragments stay held', async () => {
  for (const invalid of [
    '<w:r><w:t>12</w:t></w:r>', simple + '<w:r><w:t>Künye</w:t></w:r>', simple + simple, simple + '<!--not a folio-->',
    simple.replace('12', 'Sayı 12'), simple.replace('12', '12 '), simple.replace(' PAGE ', ' NUMPAGES '),
    simple.replace(' PAGE ', ' PAGEREF name '), simple.replace(' PAGE ', ' PAGE \\* MERGEFORMAT extra '),
    simple.replace('w:instr=', 'w:fldLock="1" w:instr='), simple.replace('<w:r>', '<w:r xmlns:w="foreign">'),
    simple.replace('<w:r>', '<w:r><w:rPr><w:vanish/></w:rPr>'), simple + '<w:r><w:drawing/></w:r>',
    simple + '<w:del><w:r><w:delText>Silinmiş</w:delText></w:r></w:del>', '<w:r>' + simple + '</w:r>',
    simple + '<w:r><w:tab/></w:r>', '<w:pPr><w:jc><w:t>Ek</w:t></w:jc></w:pPr>' + simple,
    complex.replace('begin', 'end'), complex.replace('separate', 'begin'), complex.replace('end', 'separate'),
    complex.replace('>4<', '>A<'), complex.replace('> PA<', '> DA<'), complex + '<w:r><w:t>2</w:t></w:r>',
  ]) {
    const result = await inspect(invalid);
    assert.deepEqual(result.replacements, [], invalid);
    assert.deepEqual(result.findings, result.original.findings);
    assert.equal(result.original.requiresReview, true);
  }
});

test('unbound, ambiguous, external, nested and unrelated margin relationships cannot authorize replacements', async () => {
  const invalid: FixtureOptions[] = [
    { references: '' }, { references: ref.replace('r1', 'r2') }, { references: ref + ref },
    { references: ref.replace('r:id', 'xmlns:r="not-relationships" r:id') },
    { references: '<w:sectPrChange><w:sectPr>' + ref + '</w:sectPr></w:sectPrChange>' },
    { links: link + link }, { links: link.replace('Id=', 'TargetMode="External" Id=') },
    { links: link.replace('header1.xml', '../word/header1.xml') },
    { links: link.replace('/header"', '/footer"') },
    { extras: { 'word/_rels/header1.xml.rels': '<Relationships xmlns="' + pkg + '"/>' } },
    { extras: { 'word/header2.xml': header('<w:r><w:t>Yazar</w:t></w:r>') } },
  ];
  for (const options of invalid) {
    const result = await inspect(simple, options);
    assert.deepEqual(result.replacements, [], JSON.stringify(options));
    assert.deepEqual(result.findings, result.original.findings);
  }
});

test('a style hiding the inherited field is not a template folio', async () => {
  const field = '<w:pPr><w:pStyle w:val="Header"/></w:pPr>' + simple;
  const styles = '<w:styles xmlns:w="' + word + '"><w:style w:styleId="Header"><w:basedOn w:val="Base"/></w:style>' +
    '<w:style w:styleId="Base"><w:rPr><w:webHidden/></w:rPr></w:style></w:styles>';
  const result = await inspect(field, { extras: { 'word/styles.xml': styles } });
  assert.deepEqual(result.replacements, []);
  assert.deepEqual(result.findings, result.original.findings);
});

test('only the PAGE part is accounted when another referenced header is verified empty', async () => {
  const result = await inspect(simple, {
    references: ref + '<w:headerReference w:type="first" r:id="r2"/>',
    links: link + '<Relationship Id="r2" Type="' + rel + '/header" Target="header2.xml"/>',
    extras: { 'word/header2.xml': header('') },
  });
  assert.deepEqual(result.replacements.map(row => row.part), ['word/header1.xml']);
  assert.deepEqual(result.findings, []);
});

test('an authored footer stays held when the independent header is a genuine PAGE', async () => {
  const result = await inspect(simple, {
    references: ref + '<w:footerReference w:type="first" r:id="r2"/>',
    links: link + '<Relationship Id="r2" Type="' + rel + '/footer" Target="footer2.xml"/>',
    extras: { 'word/footer2.xml': footer('<w:r><w:t>Kalır</w:t></w:r>') },
  });
  assert.deepEqual(result.replacements.map(row => row.part), ['word/header1.xml']);
  assert.deepEqual(result.findings.map(row => row.kind), ['footer_reference', 'separate_story']);
  assert.ok(result.original.reviewFragments.some(row => row.text === 'Kalır\n'));
});

test('cached results and the exact coverage signature must match the original source', async () => {
  const source = await inspect(complex);
  const changed = await inspect(complex.replace('>4<', '>5<'));
  assert.notEqual(source.replacements[0]?.sourcePartSha256, changed.replacements[0]?.sourcePartSha256);
  await assert.rejects(resolveNativeMarginFolios(changed.bytes, source.original), /SOURCE_BYTES_CHANGED/);
  const { findings } = source.original;
  for (const altered of [
    { ...source.original, findings: findings.filter(row => row.kind !== 'field_instruction') },
    { ...source.original, findings: findings.map(row => row.kind === 'field_boundary' ? { ...row, count: 4 } : row) },
    { ...source.original, findings: [...findings, findings[0]] },
    { ...source.original, reviewFragments: changed.original.reviewFragments },
    { ...source.original, reviewFragments: [] },
  ]) {
    const checked = await resolveNativeMarginFolios(source.bytes, altered);
    assert.deepEqual(checked.replacements, []);
    assert.deepEqual(checked.findings, altered.findings);
  }
});
