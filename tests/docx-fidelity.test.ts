import test from 'node:test';
import assert from 'node:assert/strict';
import type { StructuredArticle } from '../packages/contracts/src/index.ts';
import { buildDocxFidelityLedger } from '../packages/docx-core/src/fidelity.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import { decodeXmlEntities, parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { prepareDocxTablePlacement } from '../packages/docx-core/src/table-preparation.ts';
import { compileDocxFidelity } from '../packages/docx-core/src/compiler/docx-fidelity-compiler.ts';
import { inspectTrackedChangesAndConflicts } from '../packages/docx-core/src/revision-policy.ts';
import { buildAcademicRichObjectInventory } from '../packages/docx-core/src/rich-objects.ts';
import { XMLValidator } from 'fast-xml-parser';
import JSZip from 'jszip';
import crypto from 'node:crypto';

function articleWith(segments: StructuredArticle['segments']): StructuredArticle {
  return {
    schemaVersion: '1.0.0', articleId: 'synthetic', sourceFileId: 'synthetic-file',
    sourceFileName: 'synthetic.docx', sourceSha256: 'synthetic-sha256', importedAt: '2026-01-01T00:00:00Z',
    editorialType: 'essay', title: 'Synthetic', bylineCandidate: null, subtitleCandidate: null,
    segments, images: [], classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: false, isSampleData: true,
    lossAccounting: { totalSourceBlocks: segments.length, preservedBlocks: 0, reviewRequiredBlocks: 0,
      unsupportedBlocks: 0, totalCharactersExtracted: 0, totalWordsExtracted: 0, footnotesDetected: 0,
      unlinkedFootnotesCount: 0, trackedInsertionsCount: 0, trackedDeletionsCount: 0,
      tablesDetected: 0, embeddedMediaCount: 0, warnings: [] },
  } as StructuredArticle;
}

function paragraph(text: string, overrides: Partial<StructuredArticle['segments'][number]> = {}): StructuredArticle['segments'][number] {
  return {
    sourceBlockId: 'block-1', orderIndex: 0, role: 'body', styleName: null, headingLevel: null,
    text, charCount: text.length, wordCount: 0,
    inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false,
      hasFootnoteRefs: false, isPartialRunFormatting: false },
    unsupportedFormattingFlags: [], revisions: [], referencedFootnoteIds: [], footnoteId: null,
    parentBlockId: null, tableMetadata: null, preservationStatus: 'preserved', notes: [], ...overrides,
  };
}

test('fidelity ledger counts Turkish and supplementary Unicode without losing source whitespace', () => {
  const text = '  İyi günler, dünya 👋🏻\tsonra\n  ';
  const ledger = buildDocxFidelityLedger(articleWith([paragraph(text)]));
  assert.equal(ledger.entries[0].text, text);
  assert.equal(ledger.entries[0].codePointCount, Array.from(text).length);
  assert.equal(ledger.entries[0].classification, 'preserved-text');
  assert.equal(ledger.entries[0].runEvidence, 'unavailable');
  assert.equal(ledger.accounting.runBoundariesAvailable, false);
});

test('aggregate flags never invent run boundaries and unsupported constructs require review', () => {
  const ledger = buildDocxFidelityLedger(articleWith([
    paragraph('mixed biçim', { inlineFormatting: { hasBold: true, hasItalic: false, hasUnderline: false,
      hasLinks: true, hasFootnoteRefs: false, isPartialRunFormatting: true } }),
    paragraph('denklem', { preservationStatus: 'unsupported', unsupportedFormattingFlags: ['oMath'] }),
  ]));
  assert.equal(ledger.entries[0].classification, 'review-required');
  assert.ok(ledger.entries[0].unsupportedConstructs.includes('hyperlink-boundaries-unavailable'));
  assert.equal(ledger.entries[0].runEvidence, 'unavailable');
  assert.equal(ledger.entries[1].classification, 'unsupported');
  assert.deepEqual(ledger.accounting, { sourceBlocks: 2, preservedTextBlocks: 0,
    reviewRequiredBlocks: 1, unsupportedBlocks: 1, runBoundariesAvailable: false });
});

test('raw DOCX content ledger preserves source order, whitespace, runs and dual Unicode offsets', async () => {
  const buffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const originalBytesSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const ledger = await buildDocxContentLedger(buffer, { articleId: 'article-1', sourceFileId: 'docx-1', fileName: 'fidelity.docx' });
  const first = ledger.blocks[0];
  assert.equal(first.kind, 'paragraph');
  assert.equal(first.text, '  ŞİİR: Iğdır’da İstanbul 👋\t\n  son');
  assert.equal(first.runs[0].text, '  ŞİİR: Iğdır’da ');
  assert.equal(first.runs[1].formatting.italic, true);
  assert.equal(first.runs.length, 3, 'each source w:r remains one span even when it contains tabs, breaks and multiple text tokens');
  assert.equal(first.runs[2].text, '\t\n  son');
  assert.equal(first.runs[1].startUtf16, first.text.indexOf('İstanbul'));
  assert.equal(first.runs[1].startCodePoint, Array.from(first.text.slice(0, first.runs[1].startUtf16)).length);
  assert.deepEqual(ledger.blocks.map((block) => block.sourceOrder), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(ledger.normalization.unicode, 'none');
  assert.equal(ledger.normalization.offsetUnit, 'utf16-code-units-and-unicode-code-points');
  assert.equal(ledger.fingerprints.sourceBytesSha256, ledger.source.sha256);
  assert.deepEqual([ledger.source.articleId, ledger.source.fileId, ledger.source.fileName], ['article-1', 'docx-1', 'fidelity.docx']);
  assert.equal(crypto.createHash('sha256').update(buffer).digest('hex'), originalBytesSha256);
  assert.match(ledger.fingerprints.sourceTextSha256, /^[0-9a-f]{64}$/);
  assert.match(ledger.fingerprints.representationSha256, /^[0-9a-f]{64}$/);
});

test('ledger records hyperlink targets, table cells, note links, revisions, image provenance and unsupported content', async () => {
  const ledger = await buildDocxContentLedger(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const linkBlock = ledger.blocks[1];
  assert.equal(linkBlock.text, 'Bağlantı metni');
  assert.deepEqual(linkBlock.hyperlinks.map((link) => [link.displayText, link.target]), [['Bağlantı metni', 'https://example.test/kent']]);
  const revisedBlock = ledger.blocks[2];
  assert.deepEqual(revisedBlock.revisions.map((revision) => [revision.kind, revision.text]), [['insertion', 'eklendi'], ['deletion', 'silindi']]);
  const mediaBlock = ledger.blocks[3];
  assert.equal(mediaBlock.media[0].relationshipId, 'rIdPic');
  assert.equal(mediaBlock.media[0].target, 'word/media/kapak.png');
  assert.ok(mediaBlock.media[0].sha256 && /^[0-9a-f]{64}$/.test(mediaBlock.media[0].sha256));
  assert.equal(mediaBlock.media[0].captionText, 'Şekil 1: Görsel altı.');
  assert.equal(ledger.blocks[4].table?.rows[0].cells[1].text, 'Hücre B');
  assert.equal(ledger.blocks[4].table?.rows[1].cells[1].nestedTables[0].rows[0].cells[0].text, 'İç içe');
  assert.match(ledger.blocks[4].text, /İç içe/);
  assert.match(ledger.blocks[4].text, /tablo eki/);
  assert.equal(ledger.blocks[4].classification, 'review-required');
  assert.ok(ledger.blocks[4].revisions.some((revision) => revision.text === 'tablo eki'));
  assert.ok(ledger.blocks[4].media.some((media) => media.relationshipId === 'rIdPic'));
  assert.ok(ledger.blocks[4].noteReferences.some((reference) => reference.noteId === '7'));
  assert.ok(ledger.accounting.tableRunCount > 0);
  assert.equal(ledger.accounting.runCount, ledger.accounting.topLevelRunCount + ledger.accounting.tableRunCount + ledger.accounting.noteRunCount);
  assert.deepEqual(ledger.blocks[0].noteReferences.map((note) => [note.kind, note.noteId]), [['footnote', '7'], ['endnote', '3']]);
  assert.equal(ledger.notes.find((note) => note.id === '7')?.referencedBy[0], ledger.blocks[0].id);
  assert.equal(ledger.notes.find((note) => note.id === '3')?.referencedBy[0], ledger.blocks[0].id);
  assert.deepEqual(ledger.notes.find((note) => note.id === '88')?.referencedBy, []);
  assert.ok(ledger.notes.find((note) => note.id === '88')?.unsupportedConstructs.includes('unlinked-note'));
  assert.ok(ledger.unsupportedConstructs.some((item) => item.construct === 'w:object'));
  assert.equal(ledger.blocks[5].text, '');
  assert.equal(ledger.blocks[6].classification, 'unsupported');
  assert.equal(ledger.blocks[6].text, 'Nesne içindeki kaynak metni');
  assert.equal(ledger.blocks[7].text, 'A\u00ad\u2011\t');
  assert.equal(ledger.blocks[7].classification, 'review-required');
  assert.ok(ledger.blocks[7].unsupportedConstructs.includes('symbol-font-dependent-character'));
  assert.equal(ledger.blocks[8].sourcePart, 'word/header1.xml');
  assert.equal(ledger.blocks[8].text, 'Üstbilgi metnisilinen üstbilgi');
  assert.equal(ledger.blocks[8].classification, 'unsupported');
});

test('ledger applies the shared ZIP and XML entity defenses to DOCX input', async () => {
  const buffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const zip = await JSZip.loadAsync(buffer);
  const xml = await zip.file('word/document.xml')!.async('string');
  zip.file('word/document.xml', `<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>${xml}`);
  const maliciousBuffer = await zip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(() => buildDocxContentLedger(maliciousBuffer), /DOCTYPE|ENTITY|XML/i);
});

test('ambiguous relationships and escaping media targets are declared unresolved', async () => {
  const buffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const zip = await JSZip.loadAsync(buffer);
  const rels = await zip.file('word/_rels/document.xml.rels')!.async('string');
  zip.file('word/_rels/document.xml.rels', rels.replace('</Relationships>', '<Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://other.example/path" TargetMode="External"/></Relationships>'));
  zip.file('word/_rels/document.xml.rels', (await zip.file('word/_rels/document.xml.rels')!.async('string')).replace('Target="media/kapak.png"', 'Target="../../../../outside.png"'));
  const ledger = await buildDocxContentLedger(await zip.generateAsync({ type: 'nodebuffer' }));
  assert.equal(ledger.blocks[1].hyperlinks[0].target, null);
  assert.ok(ledger.blocks[1].unsupportedConstructs.includes('hyperlink-relationship-ambiguous'));
  assert.ok(ledger.blocks[3].media[0].target === null);
  assert.ok(ledger.blocks[3].unsupportedConstructs.some((construct) => construct.startsWith('media-target-unresolved:')));
});

test('relationship target kind must match the declared hyperlink or image relationship type', async () => {
  const buffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const zip = await JSZip.loadAsync(buffer);
  const relPath = 'word/_rels/document.xml.rels';
  const rels = await zip.file(relPath)!.async('string');
  zip.file(relPath, rels.replace('relationships/hyperlink"', 'relationships/image"').replace('relationships/image" Target="media/kapak.png"', 'relationships/hyperlink" Target="media/kapak.png"'));
  const ledger = await buildDocxContentLedger(await zip.generateAsync({ type: 'nodebuffer' }));
  assert.equal(ledger.blocks[1].hyperlinks[0].target, null);
  assert.ok(ledger.blocks[1].unsupportedConstructs.includes('hyperlink-relationship-type-mismatch'));
  assert.equal(ledger.blocks[3].media[0].target, null);
  assert.ok(ledger.blocks[3].unsupportedConstructs.some((construct) => construct.startsWith('media-target-unresolved:')));
});

test('repeated parsing is deterministic and formatting-only changes keep source-text identity distinct from byte identity', async () => {
  const firstBuffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const first = await buildDocxContentLedger(firstBuffer);
  const repeated = await buildDocxContentLedger(firstBuffer);
  assert.deepEqual(repeated, first);

  const zip = await JSZip.loadAsync(firstBuffer);
  const xml = await zip.file('word/document.xml')!.async('string');
  zip.file('word/document.xml', xml.replace('<w:i/>', '<w:b/>'));
  const reformattedBuffer = await zip.generateAsync({ type: 'nodebuffer' });
  const reformatted = await buildDocxContentLedger(reformattedBuffer);
  assert.notEqual(reformatted.fingerprints.sourceBytesSha256, first.fingerprints.sourceBytesSha256);
  assert.equal(reformatted.fingerprints.sourceTextSha256, first.fingerprints.sourceTextSha256);
  assert.notEqual(reformatted.fingerprints.representationSha256, first.fingerprints.representationSha256);
  assert.deepEqual(reformatted.blocks.map((block) => block.id), first.blocks.map((block) => block.id));
  assert.deepEqual(reformatted.blocks[0].runs.map((run) => run.id), first.blocks[0].runs.map((run) => run.id));

  const revisionZip = await JSZip.loadAsync(firstBuffer);
  const header = await revisionZip.file('word/header1.xml')!.async('string');
  revisionZip.file('word/header1.xml', header.replace('silinen üstbilgi', 'başka silinmiş üstbilgi'));
  const changedDeletion = await buildDocxContentLedger(await revisionZip.generateAsync({ type: 'nodebuffer' }));
  assert.match(changedDeletion.blocks[8].text, /başka silinmiş üstbilgi/);
  assert.equal(changedDeletion.fingerprints.sourceTextSha256, first.fingerprints.sourceTextSha256);
  assert.notEqual(changedDeletion.fingerprints.representationSha256, first.fingerprints.representationSha256);
});

test('gated fast-xml-parser decodes XML entities and numeric references across all docx-core parsers without enabling HTML entities', async () => {
  // 1. Synthetic complex-article fixture with Linotype &amp; Tipo and InDesign &amp; Ofset
  const complexBuffer = await buildSyntheticDocxBuffer('complex-article');
  const article = await parseDocxBuffer(complexBuffer, {
    articleId: 'article-complex-entity-test',
    sourceFileId: 'complex-entity-test',
    fileName: 'complex.docx',
  });
  const tableSegment = article.segments.find((segment) => segment.role === 'table');
  assert.ok(tableSegment, 'expected table segment in complex-article fixture');
  assert.match(tableSegment.text, /Linotype & Tipo/);
  assert.match(tableSegment.text, /InDesign & Ofset/);
  assert.ok(!tableSegment.text.includes('&amp;'), 'parseDocxBuffer must not leave raw &amp; in extracted prose');

  const complexLedger = await buildDocxContentLedger(complexBuffer);
  const tableBlock = complexLedger.blocks.find((block) => block.kind === 'table');
  assert.ok(tableBlock?.table, 'expected table block in content ledger');
  assert.equal(tableBlock.table.rows[1].cells[1].text, 'Linotype & Tipo');
  assert.equal(tableBlock.table.rows[2].cells[1].text, 'InDesign & Ofset');

  // Verify compileDocxFidelity keeps <w:tbl> XML well-formed and prepareDocxTablePlacement decodes consistently
  const compiled = await compileDocxFidelity(complexBuffer);
  const compiledTableBlock = compiled.ir.blocks.find((block) => block.kind === 'table');
  assert.ok(compiledTableBlock && compiledTableBlock.kind === 'table', 'expected compiled table block in IR');
  assert.equal(compiledTableBlock.table.rows[1].cells[1].text, 'Linotype & Tipo');
  assert.equal(compiledTableBlock.table.rows[2].cells[1].text, 'InDesign & Ofset');
  assert.ok(
    !compiledTableBlock.table.unsupportedConstructs.some((c) => c.startsWith('table-cell-paragraph-text-mismatch')),
    'table preparation must match decoded ledger text',
  );

  // Direct prepareDocxTablePlacement check with XML entities and numeric character references
  const rawTableXml = `<w:tbl xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:tr>
      <w:tc><w:p><w:r><w:t>Dönem</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>Ana Dizgi Tekniği</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>Gövde Puntosu</w:t></w:r></w:p></w:tc>
    </w:tr>
    <w:tr>
      <w:tc><w:p><w:r><w:t>1975–1992</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>Linotype &amp; Tipo</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>10 pt / 12 pt</w:t></w:r></w:p></w:tc>
    </w:tr>
    <w:tr>
      <w:tc><w:p><w:r><w:t>1993–2026</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>InDesign &amp; Ofset</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>9.5 pt / 13.5 pt</w:t></w:r></w:p></w:tc>
    </w:tr>
  </w:tbl>`;
  const directPrepared = prepareDocxTablePlacement(rawTableXml, tableBlock.table);
  assert.equal(directPrepared.rows[1].cells[1].text, 'Linotype & Tipo');
  assert.equal(directPrepared.rows[2].cells[1].text, 'InDesign & Ofset');
  assert.equal(directPrepared.unsupportedConstructs.length, 0);

  // 2. Comprehensive entity decoding check: predefined XML entities, decimal/hex numeric refs,
  //    single-pass non-double-decoding, HTML named entities untouched, attributes, comments, equations, and compiler <w:tbl>
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    'word/_rels/document.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/search?a=1&amp;b=2" TargetMode="External"/></Relationships>',
  );
  zip.file(
    'word/comments.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:comment w:id="1" w:author="Editör &amp; Redaktör" w:date="2026-01-01T00:00:00Z">
    <w:p><w:r><w:t>Not: &lt;kontrol&gt; &quot;A &amp; B&quot; &#8212; &#x2014;</w:t></w:r></w:p>
  </w:comment>
</w:comments>`,
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p>
      <w:r><w:t>A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos; &#8212; &#x2014; &amp;#8212; &nbsp;</w:t></w:r>
    </w:p>
    <w:p>
      <w:hyperlink r:id="rIdLink1"><w:r><w:t>Sorgu &amp; Link</w:t></w:r></w:hyperlink>
    </w:p>
    <w:p>
      <w:fldSimple w:instr=" REF &quot;Fig &amp; 1&quot; \\h "><w:r><w:t>Fig &amp; 1</w:t></w:r></w:fldSimple>
    </w:p>
    <w:p>
      <m:oMath><m:r><m:t>x &lt; y &amp; z &gt; 0</m:t></m:r></m:oMath>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Sol &amp; Sağ &lt;1&gt;</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
  );
  const customBuffer = await zip.generateAsync({ type: 'nodebuffer' });

  const customArticle = await parseDocxBuffer(customBuffer, {
    articleId: 'article-custom-ent',
    sourceFileId: 'custom-ent',
    fileName: 'custom.docx',
  });
  assert.equal(customArticle.segments[0].text, 'A & B <C> "D" \'E\' — — &#8212; &nbsp;');
  assert.equal(customArticle.segments[1].text, 'Sorgu & Link');

  const customLedger = await buildDocxContentLedger(customBuffer);
  assert.equal(customLedger.blocks[0].text, 'A & B <C> "D" \'E\' — — &#8212; &nbsp;');
  assert.equal(customLedger.blocks[1].hyperlinks[0].target, 'https://example.test/search?a=1&b=2');
  assert.equal(customLedger.blocks[2].fieldReferences?.[0]?.instruction, ' REF "Fig & 1" \\h ');
  assert.equal(customLedger.blocks[2].fieldReferences?.[0]?.cachedResult, 'Fig & 1');

  const revisionReport = await inspectTrackedChangesAndConflicts({
    ledger: customLedger,
    sourceDocxBytes: customBuffer,
  });
  assert.equal(revisionReport.comments.length, 1);
  assert.equal(revisionReport.comments[0].author, 'Editör & Redaktör');
  assert.equal(revisionReport.comments[0].text, 'Not: <kontrol> "A & B" — —');

  const richInventory = await buildAcademicRichObjectInventory({
    ledger: customLedger,
    sourceDocxBytes: customBuffer,
  });
  const equation = richInventory.entries.find((entry) => entry.kind === 'equation');
  assert.ok(equation, 'expected equation entry in rich inventory');
  assert.equal(equation.metadata.textPreview, 'x < y & z > 0');

  // Verify compiler <w:tbl> XML snippet stays well-formed when cells contain &, <, >
  const customCompiled = await compileDocxFidelity(customBuffer);
  const customCompiledTable = customCompiled.ir.blocks.find((block) => block.kind === 'table');
  assert.ok(customCompiledTable && customCompiledTable.kind === 'table', 'expected compiled table block');
  assert.equal(customCompiledTable.table.rows[0].cells[0].text, 'Sol & Sağ <1>');
  assert.equal(customCompiledTable.table.unsupportedConstructs.length, 0);
  assert.equal(
    XMLValidator.validate('<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Sol &amp; Sağ &lt;1&gt;</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'),
    true,
  );
});

test('decodeXmlEntities decodes XML 1.0 entities and numeric references in a single pass without throwing on invalid code points', () => {
  assert.equal(
    decodeXmlEntities('A &amp; B &lt; C &gt; D &quot;E&quot; &apos;F&apos;'),
    'A & B < C > D "E" \'F\'',
  );
  assert.equal(decodeXmlEntities('&#38; &#x26; &#x1F4D6; &#9;&#xA;&#13;'), '& & 📖 \t\n\r');
  assert.equal(decodeXmlEntities('&amp;lt;'), '&lt;');
  assert.equal(decodeXmlEntities('&amp;#38; &amp;amp;'), '&#38; &amp;');
  // Out-of-range, surrogate, disallowed XML 1.0 control chars, overflow, and HTML-only named entities stay unchanged
  assert.equal(decodeXmlEntities('&#x110000;'), '&#x110000;');
  assert.equal(decodeXmlEntities('&#xD800; &#xDFFF;'), '&#xD800; &#xDFFF;');
  assert.equal(decodeXmlEntities('&#0; &#x0B; &#xFFFE; &#99999999;'), '&#0; &#x0B; &#xFFFE; &#99999999;');
  assert.equal(decodeXmlEntities('&#99999999999999999999999;'), '&#99999999999999999999999;');
  assert.equal(decodeXmlEntities('&nbsp; &mdash;'), '&nbsp; &mdash;');
});

test('parseDocxBuffer, buildDocxContentLedger, revision-policy, and rich-objects decode XML entities across prose, attributes, comments, and equations', async () => {
  const complexBuffer = await buildSyntheticDocxBuffer('complex-article');
  const parsed = await parseDocxBuffer(complexBuffer, {
    articleId: 'article-complex',
    sourceFileId: 'docx-complex',
    fileName: 'complex.docx',
  });
  const tableSeg = parsed.segments.find((segment) => segment.role === 'table')!;
  assert.ok(tableSeg.text.includes('Linotype & Tipo'));
  assert.ok(tableSeg.text.includes('InDesign & Ofset'));
  assert.ok(!tableSeg.text.includes('&amp;'));

  const complexLedger = await buildDocxContentLedger(complexBuffer);
  const tableBlock = complexLedger.blocks.find((block) => block.kind === 'table')!;
  assert.equal(tableBlock.table?.rows[1].cells[1].text, 'Linotype & Tipo');
  assert.equal(tableBlock.table?.rows[2].cells[1].text, 'InDesign & Ofset');

  // Construct synthetic DOCX with entities across <w:t>, <w:delText>, w:instr, Target, w:author, comments, and OMML equations
  const zip = new JSZip();
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/search?a=1&amp;b=2" TargetMode="External"/>
</Relationships>`,
  );
  zip.file(
    'word/comments.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:comment w:id="1" w:author="Editör &amp; Redaktör" w:date="2026-01-01T00:00:00Z">
    <w:p><w:r><w:t>Kontrol: &quot;A &amp; B&quot; &lt; &#x1F4D6; &amp;lt;</w:t></w:r></w:p>
  </w:comment>
</w:comments>`,
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p>
      <w:r><w:t>Metin: &amp; &lt; &gt; &quot; &apos; &#38; &#x26; &#000000065; &#x00000041; &#x1F4D6; &amp;lt; &amp;#000000065;</w:t></w:r>
      <w:del w:id="1" w:author="Ali &amp; Veli" w:date="2026-01-01T00:00:00Z"><w:r><w:delText>Eski &amp; silinen</w:delText></w:r></w:del>
      <w:hyperlink r:id="rIdLink1"><w:r><w:t>Kaynak &amp; Bağ</w:t></w:r></w:hyperlink>
      <w:fldSimple w:instr="REF &quot;A &amp; B&quot; &#x26;"><w:r><w:t>Alan &amp; 1</w:t></w:r></w:fldSimple>
    </w:p>
    <w:p>
      <m:oMath><m:r><m:t>x &lt; y &amp; z &gt; 0</m:t></m:r></m:oMath>
    </w:p>
  </w:body>
</w:document>`,
  );
  const entityDocx = await zip.generateAsync({ type: 'nodebuffer' });

  const entityArticle = await parseDocxBuffer(entityDocx, {
    articleId: 'article-entities',
    sourceFileId: 'docx-entities',
    fileName: 'entities.docx',
  });
  assert.equal(
    entityArticle.segments[0].text,
    'Metin: & < > " \' & & A A 📖 &lt; &#000000065;Kaynak & BağAlan & 1',
  );
  assert.equal(entityArticle.segments[0].revisions[0].author, 'Ali & Veli');
  assert.equal(entityArticle.segments[0].revisions[0].text, 'Eski & silinen');

  const entityLedger = await buildDocxContentLedger(entityDocx);
  assert.equal(
    entityLedger.blocks[0].text,
    'Metin: & < > " \' & & A A 📖 &lt; &#000000065;Kaynak & BağAlan & 1',
  );
  assert.equal(entityLedger.blocks[0].revisions[0].author, 'Ali & Veli');
  assert.equal(entityLedger.blocks[0].revisions[0].text, 'Eski & silinen');
  assert.equal(entityLedger.blocks[0].hyperlinks[0].target, 'https://example.test/search?a=1&b=2');
  assert.equal(entityLedger.blocks[0].fieldReferences?.[0].instruction, 'REF "A & B" &');

  const revisionReport = await inspectTrackedChangesAndConflicts({
    ledger: entityLedger,
    sourceDocxBytes: entityDocx,
  });
  assert.equal(revisionReport.comments.length, 1);
  assert.equal(revisionReport.comments[0].author, 'Editör & Redaktör');
  assert.equal(revisionReport.comments[0].text, 'Kontrol: "A & B" < 📖 &lt;');

  const richInventory = await buildAcademicRichObjectInventory({
    ledger: entityLedger,
    sourceDocxBytes: entityDocx,
  });
  const equationEntry = richInventory.entries.find((entry) => entry.kind === 'equation');
  assert.ok(equationEntry);
  assert.equal(equationEntry.metadata.textPreview, 'x < y & z > 0');

  // Invalid, surrogate, malformed, and oversized numeric references fail closed in DOCX parsing
  for (const invalidRef of ['&#x110000;', '&#xD800;', '&#0;', '&#xZZ;', '&#99999999999999999999999;']) {
    const badZip = new JSZip();
    badZip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>Metin ${invalidRef}</w:t></w:r></w:p></w:body>
</w:document>`,
    );
    const badDocx = await badZip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(
      () =>
        parseDocxBuffer(badDocx, {
          articleId: 'article-bad-numeric',
          sourceFileId: 'docx-bad-numeric',
          fileName: 'bad-numeric.docx',
        }),
      /GUVENLIK_IHLALI_XML_NUMERIC_ENTITY/,
    );
    await assert.rejects(
      () => buildDocxContentLedger(badDocx),
      /GUVENLIK_IHLALI_XML_NUMERIC_ENTITY/,
    );
  }
});

test('parseDocxBuffer infers roles accurately for accented Turkish styles and uppercase English styles', async () => {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Başlık"/></w:pPr><w:r><w:t>Türkçe Ana Başlık</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Alt Başlık"/></w:pPr><w:r><w:t>Kısa spot açıklaması</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="İmza"/></w:pPr><w:r><w:t>İrem Kaya</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Ara Başlık"/></w:pPr><w:r><w:t>Bölüm Başlığı</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Alıntı"/></w:pPr><w:r><w:t>Öne çıkan alıntı cümlesi.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Resim Altı"/></w:pPr><w:r><w:t>Şekil 1: Görsel açıklaması.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Gövde Metni"/></w:pPr><w:r><w:t>Normal gövde paragrafı metni burada yer alır.</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'tr-docx-roles',
    sourceFileId: 'tr-docx-file',
    fileName: 'tr-docx-roles.docx',
    isSampleData: true,
  });

  const roleByStyle = new Map(article.segments.map((seg) => [seg.styleName, seg.role]));
  assert.equal(roleByStyle.get('Başlık'), 'headline');
  assert.equal(roleByStyle.get('Alt Başlık'), 'subtitle');
  assert.equal(roleByStyle.get('İmza'), 'byline');
  assert.equal(roleByStyle.get('Ara Başlık'), 'heading');
  assert.equal(roleByStyle.get('Alıntı'), 'pullQuote');
  assert.equal(roleByStyle.get('Resim Altı'), 'caption');
  assert.equal(roleByStyle.get('Gövde Metni'), 'body');
});

test('parseDocxBuffer classifies ANA BAŞLIK variants (precomposed/decomposed ş and dotted/dotless I) as headline while preserving source prose byte-for-byte', async () => {
  const paragraphs = [
    {
      style: 'Gövde Metni',
      text: 'Giriş paragrafı: İstanbul ve Iğdır arasında şeffaf tipografi kuralları incelenirken, dergi mizanpajında tüm Türkçe harflerin (İ, ı, Ş, ş, Ğ, ğ, Ç, ç, Ö, ö, Ü, ü) bayt düzeyinde eksiksiz korunması temel ilkedir.',
    },
    { style: 'ANA BAŞLIK', text: 'BÜYÜK HARFLİ ANA BAŞLIK: Şehir ve Işık' },
    { style: 'ANA BAS\u0327LIK', text: 'Ayrışık ş karakterli başlık metni: Şişli’de Ilık Akşam' },
    { style: 'Ana bas\u0327l\u0131k', text: 'Küçük ı ve ayrışık ş ile yazılan başlık metni.' },
    { style: 'ANA BAŞLİK', text: 'Noktalı İ ile yazılan başlık: İSTANBUL DERGİSİ' },
    { style: 'ANA BAŞLI\u0307K', text: 'Ayrışık İ ile yazılan başlık: I\u0307STANBUL' },
  ];

  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  const bodyXml = paragraphs
    .map(({ style, text }) => `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`)
    .join('\n    ');
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyXml}
  </w:body>
</w:document>`
  );

  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'tr-ana-baslik-docx',
    sourceFileId: 'tr-ana-baslik-file',
    fileName: 'tr-ana-baslik.docx',
    isSampleData: true,
  });

  assert.equal(article.segments.length, paragraphs.length);
  for (let i = 0; i < paragraphs.length; i++) {
    const seg = article.segments[i];
    const expected = paragraphs[i];
    // Source prose must remain byte-for-byte unchanged
    assert.equal(
      Buffer.compare(Buffer.from(seg.text, 'utf8'), Buffer.from(expected.text, 'utf8')),
      0,
      `Expected byte-for-byte identical prose for segment ${i} (${expected.style})`
    );
    if (i === 0) {
      assert.equal(seg.role, 'body');
    } else {
      assert.equal(seg.role, 'headline', `Expected headline role for style "${expected.style}"`);
      assert.equal(seg.headingLevel, 1, `Expected headingLevel 1 for style "${expected.style}"`);
    }
  }
});
