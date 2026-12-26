import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import {
  buildDocxContentLedger,
  compileDocxFidelity,
  decodeXmlEntities,
  evaluateLogicalManuscriptPreservation,
  parseDocxBuffer,
  prepareDocxTablePlacement,
} from '../packages/docx-core/src/index.ts';
import { inspectTrackedChangesAndConflicts } from '../packages/docx-core/src/revision-policy.ts';
import { buildAcademicRichObjectInventory } from '../packages/docx-core/src/rich-objects.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { composeIdmlStories, extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/index.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function buildCustomDocx(parts: {
  documentXml: string;
  footnotesXml?: string;
  endnotesXml?: string;
  commentsXml?: string;
  relsXml?: string;
  media?: Record<string, Buffer>;
}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file('word/document.xml', parts.documentXml);
  if (parts.footnotesXml) {
    zip.file('word/footnotes.xml', parts.footnotesXml);
  }
  if (parts.endnotesXml) {
    zip.file('word/endnotes.xml', parts.endnotesXml);
  }
  if (parts.commentsXml) {
    zip.file('word/comments.xml', parts.commentsXml);
  }
  if (parts.relsXml) {
    zip.file('word/_rels/document.xml.rels', parts.relsXml);
  }
  if (parts.media) {
    for (const [name, buf] of Object.entries(parts.media)) {
      zip.file(`word/media/${name}`, buf);
    }
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('Footnote #1 and Endnote #1 produce distinct note segments with exact prose and zero cross-wiring, plus unreferenced endnote preservation', async () => {
  const buffer = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Dipnot ve Sonnot Ayrımı</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Ana metin hem dipnot</w:t></w:r>
      <w:r><w:footnoteReference w:id="1"/></w:r>
      <w:r><w:t> hem de sonnot</w:t></w:r>
      <w:r><w:endnoteReference w:id="1"/></w:r>
      <w:r><w:t> içerir.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`,
    footnotesXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote>
  <w:footnote w:id="1"><w:p><w:r><w:t>Birinci dipnotun özgün metni.</w:t></w:r></w:p></w:footnote>
</w:footnotes>`,
    endnotesXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:endnote>
  <w:endnote w:id="1"><w:p><w:r><w:t>Birinci sonnotun özgün metni.</w:t></w:r></w:p></w:endnote>
  <w:endnote w:id="2"><w:p><w:r><w:t>Bağsız ikinci sonnot metni.</w:t></w:r></w:p></w:endnote>
</w:endnotes>`,
  });

  const article = await parseDocxBuffer(buffer, {
    articleId: 'art-notes-sep',
    sourceFileId: 'file-notes-sep',
    fileName: 'notes-sep.docx',
    isSampleData: true,
  });

  const bodySeg = article.segments.find((s) => s.text.includes('Ana metin'));
  assert.ok(bodySeg);
  assert.deepEqual(bodySeg.referencedFootnoteIds, ['1']);
  assert.deepEqual(bodySeg.referencedEndnoteIds, ['1']);
  assert.equal(bodySeg.inlineFormatting.hasFootnoteRefs, true);
  assert.equal(bodySeg.inlineFormatting.hasEndnoteRefs, true);

  const fnSegs = article.segments.filter((s) => s.role === 'footnote');
  const enSegs = article.segments.filter((s) => s.role === 'endnote');

  assert.equal(fnSegs.length, 1);
  assert.equal(fnSegs[0]!.footnoteId, '1');
  assert.equal(fnSegs[0]!.endnoteId, null);
  assert.equal(fnSegs[0]!.noteKind, 'footnote');
  assert.equal(fnSegs[0]!.parentBlockId, bodySeg.sourceBlockId);
  assert.equal(fnSegs[0]!.text, 'Birinci dipnotun özgün metni.');

  assert.equal(enSegs.length, 2);
  const linkedEn = enSegs.find((s) => s.endnoteId === '1');
  const unlinkedEn = enSegs.find((s) => s.endnoteId === '2');
  assert.ok(linkedEn);
  assert.equal(linkedEn.footnoteId, null);
  assert.equal(linkedEn.noteKind, 'endnote');
  assert.equal(linkedEn.parentBlockId, bodySeg.sourceBlockId);
  assert.equal(linkedEn.text, 'Birinci sonnotun özgün metni.');

  assert.ok(unlinkedEn);
  assert.equal(unlinkedEn.parentBlockId, null);
  assert.equal(unlinkedEn.text, 'Bağsız ikinci sonnot metni.');
  assert.ok(unlinkedEn.unsupportedFormattingFlags.includes('unlinkedEndnote'));

  assert.equal(article.lossAccounting.footnotesDetected, 1);
  assert.equal(article.lossAccounting.unlinkedFootnotesCount, 0);
  assert.equal(article.lossAccounting.endnotesDetected, 2);
  assert.equal(article.lossAccounting.unlinkedEndnotesCount, 1);

  const preservation = evaluateLogicalManuscriptPreservation({ article, sourceDocxBytes: buffer });
  assert.equal(preservation.valid, true, `Preservation violations: ${preservation.violations.join('; ')}`);
});

test('mc:AlternateContent selects a single deterministic branch (Fallback over Choice) without duplicating text or images and increments unsupportedBlocks', async () => {
  const buffer = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:r>
        <mc:AlternateContent>
          <mc:Choice Requires="wps">
            <w:drawing><a:blip r:embed="rIdChoiceImg"/></w:drawing>
            <w:t>Seçenek metni</w:t>
          </mc:Choice>
          <mc:Fallback>
            <w:drawing><a:blip r:embed="rIdFallbackImg"/></w:drawing>
            <w:t>Yedek metin</w:t>
          </mc:Fallback>
        </mc:AlternateContent>
      </w:r>
    </w:p>
    <w:p>
      <mc:AlternateContent>
        <mc:Choice Requires="wps">
          <w:r><w:t>Yalnızca Choice dalı</w:t></w:r>
        </mc:Choice>
      </mc:AlternateContent>
    </w:p>
  </w:body>
</w:document>`,
    relsXml: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdChoiceImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/choice.png"/>
  <Relationship Id="rIdFallbackImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fallback.png"/>
</Relationships>`,
    media: {
      'choice.png': Buffer.from('choice-img-bytes'),
      'fallback.png': Buffer.from('fallback-img-bytes'),
    },
  });

  const article = await parseDocxBuffer(buffer, {
    articleId: 'art-alt',
    sourceFileId: 'file-alt',
    fileName: 'alt-content.docx',
    isSampleData: true,
  });

  assert.equal(article.segments.length, 2);
  assert.equal(article.segments[0]!.text, 'Yedek metin');
  assert.equal(article.segments[0]!.preservationStatus, 'unsupported');
  assert.ok(article.segments[0]!.unsupportedFormattingFlags.includes('mc:AlternateContent'));

  assert.equal(article.segments[1]!.text, 'Yalnızca Choice dalı');
  assert.equal(article.segments[1]!.preservationStatus, 'unsupported');
  assert.ok(article.segments[1]!.unsupportedFormattingFlags.includes('mc:AlternateContent'));

  assert.equal(article.images.length, 1, 'Embedded image inside mc:AlternateContent must be emitted once');
  assert.equal(article.images[0]!.targetPath, 'media/fallback.png');
  assert.equal(article.lossAccounting.unsupportedBlocks, 2);
});

test('Special inline tokens (w:softHyphen, w:noBreakHyphen, w:sym, w:ptab) preserve exact characters and flags identically in parseDocxBuffer and buildDocxContentLedger', async () => {
  const buffer = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r>
        <w:t>Ba</w:t>
        <w:softHyphen/>
        <w:t>sım</w:t>
        <w:noBreakHyphen/>
        <w:sym w:font="Symbol" w:char="00A7"/>
        <w:ptab w:alignment="right" w:relativeTo="margin" w:leader="none"/>
        <w:t>Son</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>Geçersiz sembol:</w:t>
        <w:sym w:font="Symbol" w:char="D800"/>
      </w:r>
    </w:p>
  </w:body>
</w:document>`,
  });

  const article = await parseDocxBuffer(buffer, {
    articleId: 'art-inline',
    sourceFileId: 'file-inline',
    fileName: 'inline-tokens.docx',
    isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer, {
    articleId: 'art-inline',
    sourceFileId: 'file-inline',
    fileName: 'inline-tokens.docx',
  });

  const expectedText = 'Ba\u00adsım\u2011\u00a7\tSon';
  assert.equal(article.segments[0]!.text, expectedText);
  assert.equal(ledger.blocks[0]!.text, expectedText);
  assert.ok(article.segments[0]!.unsupportedFormattingFlags.includes('symbol-font-dependent-character'));
  assert.ok(article.segments[0]!.unsupportedFormattingFlags.includes('positional-tab-layout'));
  assert.ok(ledger.blocks[0]!.unsupportedConstructs.includes('symbol-font-dependent-character'));
  assert.ok(ledger.blocks[0]!.unsupportedConstructs.includes('positional-tab-layout'));
  assert.equal(article.segments[0]!.preservationStatus, 'review-required');

  // Invalid surrogate w:sym must be flagged unsupported in both parsers
  assert.equal(article.segments[1]!.text, 'Geçersiz sembol:');
  assert.equal(ledger.blocks[1]!.text, 'Geçersiz sembol:');
  assert.ok(article.segments[1]!.unsupportedFormattingFlags.includes('symbol-character-invalid'));
  assert.ok(ledger.blocks[1]!.unsupportedConstructs.includes('symbol-character-invalid'));
  assert.equal(article.segments[1]!.preservationStatus, 'unsupported');
  assert.equal(ledger.blocks[1]!.classification, 'unsupported');
  assert.equal(article.lossAccounting.unsupportedBlocks, 1);
});

test('Recursive table traversal preserves nested w:tbl prose, cell footnotes/endnotes, cell images, cell oMath, and unsupported flags', async () => {
  const buffer = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Tablo öncesi giriş</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc>
          <w:p>
            <w:r><w:t>Dış hücre</w:t><w:footnoteReference w:id="5"/><w:endnoteReference w:id="9"/></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tbl>
            <w:tr>
              <w:tc>
                <w:p>
                  <w:r><w:t>İç içe tablo metni</w:t><w:drawing><a:blip r:embed="rIdCellImg"/></w:drawing></w:r>
                  <m:oMath><m:r><m:t>x+y</m:t></m:r></m:oMath>
                </w:p>
              </w:tc>
            </w:tr>
          </w:tbl>
        </w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
    footnotesXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="5"><w:p><w:r><w:t>Hücre dipnotu #5.</w:t></w:r></w:p></w:footnote>
</w:footnotes>`,
    endnotesXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:id="9"><w:p><w:r><w:t>Hücre sonnotu #9.</w:t></w:r></w:p></w:endnote>
</w:endnotes>`,
    relsXml: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdCellImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/cell-fig.png"/>
</Relationships>`,
    media: {
      'cell-fig.png': Buffer.from('cell-image-bytes'),
    },
  });

  const article = await parseDocxBuffer(buffer, {
    articleId: 'art-nested-tbl',
    sourceFileId: 'file-nested-tbl',
    fileName: 'nested-table.docx',
    isSampleData: true,
  });

  const tableSeg = article.segments.find((s) => s.role === 'table');
  assert.ok(tableSeg);
  assert.match(tableSeg.text, /Dış hücre/);
  assert.match(tableSeg.text, /İç içe tablo metni/);
  assert.deepEqual(tableSeg.referencedFootnoteIds, ['5']);
  assert.deepEqual(tableSeg.referencedEndnoteIds, ['9']);
  assert.equal(tableSeg.preservationStatus, 'unsupported');
  assert.ok(tableSeg.unsupportedFormattingFlags.includes('oMath'));
  assert.equal(article.lossAccounting.unsupportedBlocks, 1);

  const cellFootnote = article.segments.find((s) => s.role === 'footnote' && s.footnoteId === '5');
  assert.ok(cellFootnote);
  assert.equal(cellFootnote.parentBlockId, tableSeg.sourceBlockId);
  assert.equal(cellFootnote.text, 'Hücre dipnotu #5.');

  const cellEndnote = article.segments.find((s) => s.role === 'endnote' && s.endnoteId === '9');
  assert.ok(cellEndnote);
  assert.equal(cellEndnote.parentBlockId, tableSeg.sourceBlockId);
  assert.equal(cellEndnote.text, 'Hücre sonnotu #9.');

  assert.equal(article.images.length, 1);
  assert.equal(article.images[0]!.targetPath, 'media/cell-fig.png');
});

test('Live upload via ProjectRepository.ingestBuffer marks unsupported DOCX constructs as partially-parsed and clean prose as parsed', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-docx-ooxml-live-upload-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const projectRepository = await createLeasedTestProjectRepository(root);
  t.after(async () => releaseLeasedTestProjectRepository(projectRepository));
  await projectRepository.ensureInitialized();
  const project = projectRepository.createProject({
    name: 'DOCX Parser Status Verification',
    publicationTitle: 'Test Dergisi',
    issnOrCode: 'ISSN 0000-0001',
  });

  const cleanDocx = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Temiz Başlık</w:t></w:r></w:p>
    <w:p><w:r><w:t>Temiz gövde paragrafı.</w:t></w:r></w:p>
  </w:body>
</w:document>`,
  });
  const cleanIngested = await projectRepository.ingestBuffer(
    project.projectId,
    'clean-prose.docx',
    cleanDocx,
    true
  );
  assert.equal(cleanIngested.file.status, 'parsed');
  assert.equal(cleanIngested.article?.lossAccounting.unsupportedBlocks, 0);

  const altDocx = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
  <w:body>
    <w:p>
      <mc:AlternateContent>
        <mc:Choice Requires="wps"><w:r><w:t>Choice</w:t></w:r></mc:Choice>
        <mc:Fallback><w:r><w:t>Fallback</w:t></w:r></mc:Fallback>
      </mc:AlternateContent>
    </w:p>
  </w:body>
</w:document>`,
  });
  const altIngested = await projectRepository.ingestBuffer(
    project.projectId,
    'alt-content.docx',
    altDocx,
    true
  );
  assert.equal(altIngested.file.status, 'partially-parsed');
  assert.equal(altIngested.article?.lossAccounting.unsupportedBlocks, 1);

  const unsupportedCellChildDocx = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:tbl>
      <w:tr>
        <w:tc>
          <w:sdt><w:sdtContent><w:p><w:r><w:t>SDT içi</w:t></w:r></w:p></w:sdtContent></w:sdt>
        </w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
  });
  const cellIngested = await projectRepository.ingestBuffer(
    project.projectId,
    'unsupported-table-cell.docx',
    unsupportedCellChildDocx,
    true
  );
  assert.equal(cellIngested.file.status, 'partially-parsed');
  assert.equal(cellIngested.article?.lossAccounting.unsupportedBlocks, 1);
});

test('XML security invariant: DOCTYPE/ENTITY in word/endnotes.xml is rejected by both parseDocxBuffer and buildDocxContentLedger', async () => {
  const malicious = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>Metin</w:t><w:endnoteReference w:id="1"/></w:r></w:p></w:body>
</w:document>`,
    endnotesXml: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:id="1"><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:endnote>
</w:endnotes>`,
  });

  await assert.rejects(
    () =>
      parseDocxBuffer(malicious, {
        articleId: 'art-xxe',
        sourceFileId: 'file-xxe',
        fileName: 'xxe-endnotes.docx',
        isSampleData: true,
      }),
    /DOCTYPE|ENTITY|XML/i
  );
  await assert.rejects(() => buildDocxContentLedger(malicious), /DOCTYPE|ENTITY|XML/i);
});

test('decodeXmlEntities: single-pass XML 1.0 predefined/numeric/supplementary decoding and invalid/malformed preservation', () => {
  // All five predefined XML 1.0 entities
  assert.equal(
    decodeXmlEntities('A &amp; B &lt; C &gt; D &quot;E&quot; &apos;F&apos;'),
    'A & B < C > D "E" \'F\''
  );

  // Decimal and lowercase-hex numeric character references (including Turkish diacritics & whitespace)
  assert.equal(
    decodeXmlEntities('&#38; &#x26; &#304;stanbul &#x011f; &#9;&#xA;&#13;'),
    '& & İstanbul ğ \t\n\r'
  );

  // Supplementary Unicode characters (both decimal and hex)
  assert.equal(decodeXmlEntities('&#x1F4D6; &#128214; &#x10400;'), '📖 📖 𐐀');

  // Escaped literal entity-looking text must decode exactly once (no double decoding)
  assert.equal(decodeXmlEntities('&amp;lt;'), '&lt;');
  assert.equal(decodeXmlEntities('&amp;gt;'), '&gt;');
  assert.equal(decodeXmlEntities('&amp;amp;'), '&amp;');
  assert.equal(decodeXmlEntities('&amp;quot;'), '&quot;');
  assert.equal(decodeXmlEntities('&amp;#38;'), '&#38;');
  assert.equal(decodeXmlEntities('&amp;#x1F4D6;'), '&#x1F4D6;');

  // Invalid XML 1.0 character references (NUL, disallowed C0 controls, surrogates, nonchars, out-of-range, overflow)
  assert.equal(
    decodeXmlEntities('&#0; &#x08; &#x0B; &#x0C; &#x1F; &#xD800; &#xDFFF; &#xFFFE; &#xFFFF; &#x110000; &#99999999; &#99999999999999999999999;'),
    '&#0; &#x08; &#x0B; &#x0C; &#x1F; &#xD800; &#xDFFF; &#xFFFE; &#xFFFF; &#x110000; &#99999999; &#99999999999999999999999;'
  );

  // Malformed entity syntax and undeclared HTML-only named entities preserved literally without silent loss
  assert.equal(
    decodeXmlEntities('&amp &#; &#x; &#xZZ; &#X26; &nbsp; &mdash; &unknown; A & B'),
    '&amp &#; &#x; &#xZZ; &#X26; &nbsp; &mdash; &unknown; A & B'
  );
});

test('Unified OOXML lexical and structural parity: entities, escaped markup, whitespace, hyphens, attributes, notes, nested tables, and unsupported accounting', async () => {
  const buffer = await buildCustomDocx({
    relsXml: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLink1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.test/search?a=1&amp;b=2&amp;amp;raw=1" TargetMode="External"/>
</Relationships>`,
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Beş Varlık: &amp; &lt; &gt; &quot; &apos; | Sayısal: &#38; &#x26; &#304; &#x1F4D6; &#128214;</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">  Çift-çözme yok: &amp;lt; &amp;#38; &amp;amp; | Kaçışlı XML: &lt;w:p&gt;&lt;w:r&gt;&lt;w:t&gt;sahte&lt;/w:t&gt;&lt;/w:r&gt;&lt;/w:p&gt; &lt;w:footnoteReference w:id=&quot;99&quot;/&gt;  </w:t></w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>Geçersiz/bozuk: &#0; &#x0B; &#xD800; &#x110000; &amp;nbsp; &nbsp; &amp &#xZZ; | Tireler: Ba</w:t>
        <w:softHyphen/>
        <w:t>sım</w:t>
        <w:noBreakHyphen/>
        <w:t>Yılı</w:t>
      </w:r>
      <w:r><w:footnoteReference w:id="1"/><w:endnoteReference w:id="1"/></w:r>
      <w:del w:id="1" w:author="Ali &amp; Veli &amp;amp; Co." w:date="2026-01-01T00:00:00Z">
        <w:r><w:delText>Silinen &lt;taslak&gt; &amp;lt;</w:delText></w:r>
      </w:del>
      <w:hyperlink r:id="rIdLink1"><w:r><w:t>Kaynak &amp; Bağ</w:t></w:r></w:hyperlink>
      <w:fldSimple w:instr="REF &quot;A &amp; B&quot; &#x26; &amp;quot;C&amp;quot;"><w:r><w:t>Alan &amp; 1</w:t></w:r></w:fldSimple>
    </w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Dış-1: A &amp; B</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Üst paragraf &lt;1&gt;</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>İç-1: &#x1F4D6; &amp;lt;</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>İç-2: &quot;Son&quot;</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl>
    <w:p>
      <mc:AlternateContent>
        <mc:Choice Requires="wps"><w:r><w:t>Choice &amp; Ignored</w:t></w:r></mc:Choice>
        <mc:Fallback><w:r><w:t>Fallback &amp; Selected</w:t></w:r></mc:Fallback>
      </mc:AlternateContent>
      <m:oMath><m:r><m:t>x &lt; y &amp; z &gt; 0</m:t></m:r></m:oMath>
    </w:p>
  </w:body>
</w:document>`,
    footnotesXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1"><w:p><w:r><w:t>Dipnot: &quot;A &amp; B&quot; &#x1F4D6; &amp;lt;</w:t></w:r></w:p></w:footnote>
</w:footnotes>`,
    endnotesXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:id="1"><w:p><w:r><w:t>Sonnot: &apos;C &lt; D&apos; &#128214; &amp;#38;</w:t></w:r></w:p></w:endnote>
</w:endnotes>`,
    commentsXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:comment w:id="1" w:author="Editör &amp; Redaktör" w:date="2026-01-01T00:00:00Z">
    <w:p><w:r><w:t>Yorum: &quot;X &amp; Y&quot; &lt; &#x1F4D6; &amp;lt;</w:t></w:r></w:p>
  </w:comment>
</w:comments>`,
  });

  const article = await parseDocxBuffer(buffer, {
    articleId: 'art-unified-lexical',
    sourceFileId: 'file-unified-lexical',
    fileName: 'unified-lexical.docx',
    isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer, {
    articleId: 'art-unified-lexical',
    sourceFileId: 'file-unified-lexical',
    fileName: 'unified-lexical.docx',
  });

  // Independent expected strings (not derived from implementation)
  const expectedP0 = 'Beş Varlık: & < > " \' | Sayısal: & & İ 📖 📖';
  const expectedP1 =
    '  Çift-çözme yok: &lt; &#38; &amp; | Kaçışlı XML: <w:p><w:r><w:t>sahte</w:t></w:r></w:p> <w:footnoteReference w:id="99"/>  ';
  const expectedP2 =
    'Geçersiz/bozuk: &#0; &#x0B; &#xD800; &#x110000; &nbsp; &nbsp; &amp &#xZZ; | Tireler: Ba\u00adsım\u2011YılıKaynak & BağAlan & 1';
  const expectedAuthor = 'Ali & Veli &amp; Co.';
  const expectedDeleted = 'Silinen <taslak> &lt;';
  const expectedFootnote = 'Dipnot: "A & B" 📖 &lt;';
  const expectedEndnote = "Sonnot: 'C < D' 📖 &#38;";
  const expectedLinkTarget = 'https://example.test/search?a=1&b=2&amp;raw=1';
  const expectedFieldInstr = 'REF "A & B" & &quot;C&quot;';

  // Paragraph 0: predefined, decimal, hex, supplementary Unicode
  assert.equal(article.segments[0]!.text, expectedP0);
  assert.equal(ledger.blocks[0]!.text, expectedP0);
  // Supplementary Unicode code-point count vs UTF-16 length in ledger run
  assert.equal(ledger.blocks[0]!.runs[0]!.endUtf16, expectedP0.length);
  assert.equal(ledger.blocks[0]!.runs[0]!.endCodePoint, Array.from(expectedP0).length);

  // Paragraph 1: significant whitespace, no double-decoding, escaped markup stays text (no extra blocks or fake footnote refs)
  assert.equal(article.segments[1]!.text, expectedP1);
  assert.equal(ledger.blocks[1]!.text, expectedP1);
  assert.deepEqual(article.segments[1]!.referencedFootnoteIds, []);
  assert.deepEqual(ledger.blocks[1]!.noteReferences, []);

  // Paragraph 2: invalid/malformed refs, soft/non-breaking hyphens, tracked revision, hyperlink, field instruction
  assert.equal(article.segments[2]!.text, expectedP2);
  assert.equal(ledger.blocks[2]!.text, expectedP2);
  assert.equal(article.segments[2]!.revisions[0]!.author, expectedAuthor);
  assert.equal(article.segments[2]!.revisions[0]!.text, expectedDeleted);
  assert.equal(ledger.blocks[2]!.revisions[0]!.author, expectedAuthor);
  assert.equal(ledger.blocks[2]!.revisions[0]!.text, expectedDeleted);
  assert.equal(ledger.blocks[2]!.hyperlinks[0]!.target, expectedLinkTarget);
  assert.equal(ledger.blocks[2]!.fieldReferences?.[0]!.instruction, expectedFieldInstr);

  // Footnote #1 emitted after Paragraph 2; Endnote #1 emitted at document end
  const fnSeg = article.segments.find((s) => s.role === 'footnote' && s.footnoteId === '1');
  const enSeg = article.segments.find((s) => s.role === 'endnote' && s.endnoteId === '1');
  assert.ok(fnSeg);
  assert.ok(enSeg);
  assert.equal(fnSeg.text, expectedFootnote);
  assert.equal(enSeg.text, expectedEndnote);
  assert.equal(ledger.notes.find((n) => n.kind === 'footnote' && n.id === '1')?.text, expectedFootnote);
  assert.equal(ledger.notes.find((n) => n.kind === 'endnote' && n.id === '1')?.text, expectedEndnote);

  // Nested table prose and exact ordering across article and ledger
  const tableSeg = article.segments.find((s) => s.role === 'table');
  const tableBlock = ledger.blocks.find((b) => b.kind === 'table');
  assert.ok(tableSeg);
  assert.ok(tableBlock?.table);
  assert.equal(tableSeg.text, 'Dış-1: A & B | Üst paragraf <1> / İç-1: 📖 &lt; | İç-2: "Son"');
  assert.equal(tableBlock.table.rows[0]!.cells[0]!.text, 'Dış-1: A & B');
  assert.equal(tableBlock.table.rows[0]!.cells[1]!.paragraphs[0]!.text, 'Üst paragraf <1>');
  assert.equal(tableBlock.table.rows[0]!.cells[1]!.nestedTables[0]!.rows[0]!.cells[0]!.text, 'İç-1: 📖 &lt;');
  assert.equal(tableBlock.table.rows[0]!.cells[1]!.nestedTables[0]!.rows[0]!.cells[1]!.text, 'İç-2: "Son"');

  // Unsupported-content accounting: mc:AlternateContent + m:oMath
  const altSeg = article.segments.find((s) => s.text === 'Fallback & Selected');
  assert.ok(altSeg);
  assert.equal(altSeg.preservationStatus, 'unsupported');
  assert.ok(altSeg.unsupportedFormattingFlags.includes('mc:AlternateContent'));
  assert.equal(article.lossAccounting.unsupportedBlocks, 1);

  const altLedgerBlock = ledger.blocks[4]!;
  assert.equal(altLedgerBlock.classification, 'unsupported');
  assert.ok(altLedgerBlock.unsupportedConstructs.includes('mc:AlternateContent'));
  assert.ok(altLedgerBlock.unsupportedConstructs.includes('m:oMath'));

  // Revision-policy comments & rich-objects OMML equation preview decoding
  const revisionReport = await inspectTrackedChangesAndConflicts({
    ledger,
    sourceDocxBytes: buffer,
  });
  assert.equal(revisionReport.comments.length, 1);
  assert.equal(revisionReport.comments[0]!.author, 'Editör & Redaktör');
  assert.equal(revisionReport.comments[0]!.text, 'Yorum: "X & Y" < 📖 &lt;');

  const richInventory = await buildAcademicRichObjectInventory({
    ledger,
    sourceDocxBytes: buffer,
  });
  const equation = richInventory.entries.find((e) => e.kind === 'equation');
  assert.ok(equation);
  assert.equal(equation.metadata.textPreview, 'x < y & z > 0');

  // Table preparation & fidelity compiler parity with decoded nested table
  const compiled = await compileDocxFidelity(buffer, {
    articleId: 'art-unified-lexical',
    sourceFileId: 'file-unified-lexical',
    fileName: 'unified-lexical.docx',
  });
  const compiledTable = compiled.ir.blocks.find((b) => b.kind === 'table');
  assert.ok(compiledTable);
  assert.equal(compiledTable.classification, 'review-required', JSON.stringify(compiledTable.unsupportedConstructs));
  assert.deepEqual(compiledTable.unsupportedConstructs, ['table-layout-requires-review']);
  assert.equal(compiledTable.table.rows[0]!.cells[0]!.text, 'Dış-1: A & B');
  assert.equal(compiledTable.table.rows[0]!.cells[1]!.nestedTables[0]!.rows[0]!.cells[0]!.text, 'İç-1: 📖 &lt;');

  // Standalone prepareDocxTablePlacement parity
  const tableXml =
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Dış-1: A &amp; B</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Üst paragraf &lt;1&gt;</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>İç-1: &#x1F4D6; &amp;lt;</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>İç-2: &quot;Son&quot;</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl>';
  const standalonePlan = prepareDocxTablePlacement(tableXml, tableBlock.table);
  assert.equal(standalonePlan.classification, 'review-required');
  assert.deepEqual(standalonePlan.unsupportedConstructs, []);
});

test('XML security invariant: DOCTYPE and ENTITY declarations are rejected in document.xml, .rels, and comments.xml', async () => {
  const xxeDoc = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE foo [<!ENTITY xxe "boom">]>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body>
</w:document>`,
  });
  await assert.rejects(
    () =>
      parseDocxBuffer(xxeDoc, {
        articleId: 'art-xxe-doc',
        sourceFileId: 'file-xxe-doc',
        fileName: 'xxe-doc.docx',
        isSampleData: true,
      }),
    /GUVENLIK_IHLALI_XXE|DOCTYPE|ENTITY/i
  );
  await assert.rejects(() => buildDocxContentLedger(xxeDoc), /GUVENLIK_IHLALI_XXE|DOCTYPE|ENTITY/i);

  const xxeRels = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>Temiz metin</w:t></w:r></w:p></w:body>
</w:document>`,
    relsXml: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE Relationships [<!ENTITY ext SYSTEM "file:///etc/passwd">]>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="&ext;" TargetMode="External"/>
</Relationships>`,
  });
  await assert.rejects(
    () =>
      parseDocxBuffer(xxeRels, {
        articleId: 'art-xxe-rels',
        sourceFileId: 'file-xxe-rels',
        fileName: 'xxe-rels.docx',
        isSampleData: true,
      }),
    /GUVENLIK_IHLALI_XXE|DOCTYPE|ENTITY/i
  );
  await assert.rejects(() => buildDocxContentLedger(xxeRels), /GUVENLIK_IHLALI_XXE|DOCTYPE|ENTITY/i);

  const xxeComments = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>Temiz metin</w:t></w:r></w:p></w:body>
</w:document>`,
    commentsXml: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE comments [<!ENTITY xxe "secret">]>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:comment w:id="1" w:author="A"><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:comment>
</w:comments>`,
  });
  await assert.rejects(
    () =>
      parseDocxBuffer(xxeComments, {
        articleId: 'art-xxe-comments',
        sourceFileId: 'file-xxe-comments',
        fileName: 'xxe-comments.docx',
        isSampleData: true,
      }),
    /GUVENLIK_IHLALI_XXE|DOCTYPE|ENTITY/i
  );
  await assert.rejects(() => buildDocxContentLedger(xxeComments), /GUVENLIK_IHLALI_XXE|DOCTYPE|ENTITY/i);
});

test('Downstream IDML composition compatibility: decoded DOCX entities round-trip through composeIdmlStories without double-escaping', async () => {
  // 1. Existing complex-article fixture ('Linotype &amp; Tipo', 'InDesign &amp; Ofset')
  const complexDocx = await buildSyntheticDocxBuffer('complex-article');
  const complexArticle = await parseDocxBuffer(complexDocx, {
    articleId: 'art-complex-rt',
    sourceFileId: 'file-complex-rt',
    fileName: 'complex.docx',
    isSampleData: true,
  });
  const complexLedger = await buildDocxContentLedger(complexDocx);
  const complexTableSeg = complexArticle.segments.find((s) => s.role === 'table')!;
  const complexRows = complexTableSeg.text.split('\n');
  const linotypeCell = complexRows[1]!.split(' | ')[1]!;
  const indesignCell = complexRows[2]!.split(' | ')[1]!;
  assert.equal(linotypeCell, 'Linotype & Tipo');
  assert.equal(indesignCell, 'InDesign & Ofset');
  assert.equal(complexLedger.blocks.find((b) => b.kind === 'table')!.table!.rows[1]!.cells[1]!.text, 'Linotype & Tipo');

  // 2. Custom DOCX with all 5 predefined entities, supplementary Unicode, escaped entity text, and escaped markup
  const customDocx = await buildCustomDocx({
    documentXml: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Başlık: A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos; &#x1F4D6;</w:t></w:r></w:p>
    <w:p><w:r><w:t>Literal &amp;lt;tag&amp;gt; ve &lt;w:t&gt;metin&lt;/w:t&gt;</w:t></w:r></w:p>
  </w:body>
</w:document>`,
  });
  const customArticle = await parseDocxBuffer(customDocx, {
    articleId: 'art-compose-rt',
    sourceFileId: 'file-compose-rt',
    fileName: 'compose-rt.docx',
    isSampleData: true,
  });
  const p0 = customArticle.segments[0]!.text;
  const p1 = customArticle.segments[1]!.text;
  assert.equal(p0, 'Başlık: A & B <C> "D" \'E\' 📖');
  assert.equal(p1, 'Literal &lt;tag&gt; ve <w:t>metin</w:t>');

  const idmlSource = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const composed = await composeIdmlStories({
    source: idmlSource,
    replacements: [
      {
        storyId: 'u310',
        paragraphs: [linotypeCell, p0],
        paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
      },
      {
        storyId: 'u320',
        paragraphs: [indesignCell, p1],
        paragraphStyleId: 'ParagraphStyle/Govde_Metin',
      },
    ],
  });

  const outZip = await JSZip.loadAsync(composed.buffer);
  const story310Xml = await outZip.file('Stories/Story_u310.xml')!.async('string');
  const story320Xml = await outZip.file('Stories/Story_u320.xml')!.async('string');

  assert.ok(story310Xml.includes('<Content>Linotype &amp; Tipo</Content>'));
  assert.ok(!story310Xml.includes('&amp;amp;'));
  assert.ok(story320Xml.includes('<Content>InDesign &amp; Ofset</Content>'));
  assert.ok(!story320Xml.includes('&amp;amp;'));
  assert.ok(story320Xml.includes('Literal &amp;lt;tag&amp;gt; ve &lt;w:t&gt;metin&lt;/w:t&gt;'));

  // Verify round-trip extraction from composed IDML Story XML matches decoded DOCX text
  assert.deepEqual(
    extractStoryParagraphsFromXml(story310Xml).map((p) => p.text),
    [linotypeCell, p0]
  );
  assert.deepEqual(
    extractStoryParagraphsFromXml(story320Xml).map((p) => p.text),
    [indesignCell, p1]
  );
});
