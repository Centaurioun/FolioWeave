import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function buildCustomSyntheticDocx(files: Record<string, string | Buffer>): Promise<Buffer> {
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
  for (const [entryPath, content] of Object.entries(files)) {
    zip.file(entryPath, content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('parseDocxBuffer separates word/endnotes.xml from word/footnotes.xml without ID collision', async () => {
  const docx = await buildCustomSyntheticDocx({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>Başlık metni</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Ana paragraf dipnot ve sonnot içerir.</w:t></w:r>
      <w:r><w:footnoteReference w:id="1"/></w:r>
      <w:r><w:endnoteReference w:id="1"/></w:r>
      <w:r><w:endnoteReference w:id="404"/></w:r>
    </w:p>
  </w:body>
</w:document>`,
    'word/footnotes.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote>
  <w:footnote w:id="1"><w:p><w:r><w:t>Dipnot 1 özgün metni.</w:t></w:r></w:p></w:footnote>
</w:footnotes>`,
    'word/endnotes.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:type="separator" w:id="-1"><w:p><w:r><w:t>===</w:t></w:r></w:p></w:endnote>
  <w:endnote w:id="1"><w:p><w:r><w:t>Sonnot 1 özgün metni.</w:t></w:r></w:p></w:endnote>
  <w:endnote w:id="2"><w:p><w:r><w:t>Bağsız sonnot 2 metni.</w:t></w:r></w:p></w:endnote>
</w:endnotes>`,
  });

  const article = await parseDocxBuffer(docx, {
    articleId: 'art-notes',
    sourceFileId: 'file-notes',
    fileName: 'notes.docx',
  });

  const bodyPara = article.segments.find((s) => s.text.includes('Ana paragraf dipnot ve sonnot içerir.'));
  assert.ok(bodyPara, 'Body paragraph must be extracted');
  assert.deepEqual(bodyPara.referencedFootnoteIds, ['1']);
  assert.deepEqual(bodyPara.referencedEndnoteIds, ['1', '404']);
  assert.equal(bodyPara.inlineFormatting.hasFootnoteRefs, true);
  assert.equal(bodyPara.inlineFormatting.hasEndnoteRefs, true);

  const footnoteSeg = article.segments.find((s) => s.role === 'footnote' && s.footnoteId === '1');
  assert.ok(footnoteSeg, 'Footnote #1 must be extracted from word/footnotes.xml');
  assert.equal(footnoteSeg.styleName, 'Footnote #1');
  assert.equal(footnoteSeg.noteKind, 'footnote');
  assert.equal(footnoteSeg.text, 'Dipnot 1 özgün metni.');
  assert.equal(footnoteSeg.parentBlockId, bodyPara.sourceBlockId);

  const endnoteSeg = article.segments.find((s) => s.role === 'endnote' && s.endnoteId === '1');
  assert.ok(endnoteSeg, 'Endnote #1 must be extracted from word/endnotes.xml separately');
  assert.equal(endnoteSeg.styleName, 'Endnote #1');
  assert.equal(endnoteSeg.footnoteId, null);
  assert.equal(endnoteSeg.noteKind, 'endnote');
  assert.equal(endnoteSeg.text, 'Sonnot 1 özgün metni.');
  assert.equal(endnoteSeg.parentBlockId, bodyPara.sourceBlockId);
  assert.notEqual(endnoteSeg.text, footnoteSeg.text);

  const unlinkedEndnote = article.segments.find((s) => s.role === 'endnote' && s.endnoteId === '2');
  assert.ok(unlinkedEndnote, 'Unreferenced endnote #2 must be preserved');
  assert.equal(unlinkedEndnote.styleName, 'Unlinked Endnote #2');
  assert.equal(unlinkedEndnote.footnoteId, null);
  assert.equal(unlinkedEndnote.noteKind, 'endnote');
  assert.equal(unlinkedEndnote.text, 'Bağsız sonnot 2 metni.');
  assert.equal(unlinkedEndnote.parentBlockId, null);
  assert.ok(unlinkedEndnote.unsupportedFormattingFlags.includes('unlinkedEndnote'));

  assert.equal(article.lossAccounting.footnotesDetected, 1);
  assert.equal(article.lossAccounting.unlinkedFootnotesCount, 0);
  assert.equal(article.lossAccounting.endnotesDetected, 2);
  assert.equal(article.lossAccounting.unlinkedEndnotesCount, 1);
  assert.ok(
    article.lossAccounting.warnings.some((w) => w.includes('#404') && w.includes('word/endnotes.xml')),
    'Missing endnote reference must emit explicit word/endnotes.xml warning'
  );
});

test('parseDocxBuffer walks at most one mc:AlternateContent branch and marks blocks unsupported', async () => {
  const docx = await buildCustomSyntheticDocx({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>Paragraf düzeyi: </w:t></w:r>
      <mc:AlternateContent>
        <mc:Choice Requires="wps">
          <w:r><w:t>SECENEK_METNI</w:t></w:r>
        </mc:Choice>
        <mc:Fallback>
          <w:r><w:t>YEDEK_METIN</w:t></w:r>
        </mc:Fallback>
      </mc:AlternateContent>
    </w:p>
    <w:p>
      <w:r>
        <w:t>Run düzeyi: </w:t>
        <mc:AlternateContent>
          <mc:Choice Requires="wps">
            <w:t>RUN_CHOICE</w:t>
            <w:drawing><a:blip r:embed="rIdChoice"/></w:drawing>
          </mc:Choice>
          <mc:Fallback>
            <w:t>RUN_FALLBACK</w:t>
            <w:pict><a:blip r:embed="rIdFallback"/></w:pict>
          </mc:Fallback>
        </mc:AlternateContent>
      </w:r>
    </w:p>
    <w:p>
      <mc:AlternateContent>
        <mc:Choice Requires="wps">
          <w:r><w:t>SADECE_CHOICE</w:t></w:r>
        </mc:Choice>
      </mc:AlternateContent>
    </w:p>
  </w:body>
</w:document>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdChoice" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/choice.png"/>
  <Relationship Id="rIdFallback" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/fallback.png"/>
</Relationships>`,
  });

  const article = await parseDocxBuffer(docx, {
    articleId: 'art-alt',
    sourceFileId: 'file-alt',
    fileName: 'alternate-content.docx',
  });

  assert.equal(article.segments.length, 3);

  // Paragraph-level AlternateContent: Fallback wins over Choice, no duplication
  assert.equal(article.segments[0].text, 'Paragraf düzeyi: YEDEK_METIN');
  assert.ok(!article.segments[0].text.includes('SECENEK_METNI'));
  assert.equal(article.segments[0].preservationStatus, 'unsupported');
  assert.ok(article.segments[0].unsupportedFormattingFlags.includes('mc:AlternateContent'));

  // Run-level AlternateContent: Fallback wins over Choice, image not duplicated
  assert.equal(article.segments[1].text, 'Run düzeyi: RUN_FALLBACK');
  assert.ok(!article.segments[1].text.includes('RUN_CHOICE'));
  assert.equal(article.segments[1].preservationStatus, 'unsupported');
  assert.equal(article.images.length, 1);
  assert.equal(article.images[0].targetPath, 'media/fallback.png');

  // Choice-only AlternateContent: Choice extracted when Fallback absent
  assert.equal(article.segments[2].text, 'SADECE_CHOICE');
  assert.equal(article.segments[2].preservationStatus, 'unsupported');

  assert.equal(article.lossAccounting.unsupportedBlocks, 3);
});

test('parseDocxBuffer handles w:softHyphen, w:noBreakHyphen, w:sym, and w:ptab without silent drops', async () => {
  const docx = await buildCustomSyntheticDocx({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r>
        <w:t>hece</w:t><w:softHyphen/><w:t>leme</w:t>
        <w:t> non</w:t><w:noBreakHyphen/><w:t>breaking</w:t>
        <w:ptab w:relativeTo="margin" w:alignment="right" w:leader="none"/>
        <w:sym w:font="Symbol" w:char="03A9"/>
      </w:r>
    </w:p>
    <w:p>
      <w:r>
        <w:t>Bozuk sembol: </w:t>
        <w:sym w:font="Wingdings" w:char="ZZZZ"/>
      </w:r>
    </w:p>
  </w:body>
</w:document>`,
  });

  const article = await parseDocxBuffer(docx, {
    articleId: 'art-tokens',
    sourceFileId: 'file-tokens',
    fileName: 'special-tokens.docx',
  });

  assert.equal(article.segments.length, 2);
  assert.equal(article.segments[0].text, 'hece\u00adleme non\u2011breaking\t\u03a9');
  assert.ok(article.segments[0].unsupportedFormattingFlags.includes('positional-tab-layout'));
  assert.ok(article.segments[0].unsupportedFormattingFlags.includes('symbol-font-dependent-character'));
  assert.equal(article.segments[0].preservationStatus, 'review-required');

  assert.equal(article.segments[1].text, 'Bozuk sembol: ');
  assert.ok(article.segments[1].unsupportedFormattingFlags.includes('symbol-character-invalid'));
  assert.equal(article.segments[1].preservationStatus, 'unsupported');
  assert.equal(article.lossAccounting.unsupportedBlocks, 1);
});

test('extractTableSummary detects nested tables, cell footnotes/endnotes, cell images, cell math, and unsupported flags', async () => {
  const docx = await buildCustomSyntheticDocx({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p><w:r><w:t>Tablo Testi</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc>
          <w:p>
            <w:r><w:t>Hücre 1</w:t></w:r>
            <w:r><w:footnoteReference w:id="5"/></w:r>
            <w:r><w:endnoteReference w:id="6"/></w:r>
          </w:p>
        </w:tc>
        <w:tc>
          <w:tbl>
            <w:tr>
              <w:tc><w:p><w:r><w:t>İç içe tablo metni</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
          <w:p>
            <w:r><w:drawing><a:blip r:embed="rIdCellImg"/></w:drawing></w:r>
            <m:oMath><m:r><m:t>x^2</m:t></m:r></m:oMath>
          </w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdCellImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/cell.png"/>
</Relationships>`,
    'word/footnotes.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="5"><w:p><w:r><w:t>Hücre içi dipnot 5.</w:t></w:r></w:p></w:footnote>
</w:footnotes>`,
    'word/endnotes.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:id="6"><w:p><w:r><w:t>Hücre içi sonnot 6.</w:t></w:r></w:p></w:endnote>
</w:endnotes>`,
  });

  const article = await parseDocxBuffer(docx, {
    articleId: 'art-table',
    sourceFileId: 'file-table',
    fileName: 'nested-table.docx',
  });

  const tableSeg = article.segments.find((s) => s.role === 'table');
  assert.ok(tableSeg, 'Table segment must exist');
  assert.match(tableSeg.text, /İç içe tablo metni/, 'Nested table text must not be silently dropped');
  assert.equal(tableSeg.preservationStatus, 'unsupported');
  assert.ok(tableSeg.unsupportedFormattingFlags.includes('oMath'));
  assert.equal(tableSeg.inlineFormatting.hasFootnoteRefs, true);
  assert.equal(tableSeg.inlineFormatting.hasEndnoteRefs, true);
  assert.deepEqual(tableSeg.referencedFootnoteIds, ['5']);
  assert.deepEqual(tableSeg.referencedEndnoteIds, ['6']);

  assert.ok(article.images.some((img) => img.targetPath === 'media/cell.png'), 'Cell image must be recorded');

  const cellFootnote = article.segments.find((s) => s.role === 'footnote' && s.footnoteId === '5');
  assert.ok(cellFootnote, 'Table cell footnote #5 must be appended');
  assert.equal(cellFootnote.parentBlockId, tableSeg.sourceBlockId);
  assert.equal(cellFootnote.text, 'Hücre içi dipnot 5.');

  const cellEndnote = article.segments.find((s) => s.role === 'endnote' && s.endnoteId === '6');
  assert.ok(cellEndnote, 'Table cell endnote #6 must be appended');
  assert.equal(cellEndnote.parentBlockId, tableSeg.sourceBlockId);
  assert.equal(cellEndnote.text, 'Hücre içi sonnot 6.');

  assert.equal(article.lossAccounting.unsupportedBlocks, 1);
  assert.ok(article.lossAccounting.warnings.some((w) => w.includes('oMath')));
});

test('ProjectRepository marks live DOCX upload with unsupported constructs as partially-parsed', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-docx-upload-status-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const repo = await createLeasedTestProjectRepository(root);
  t.after(async () => releaseLeasedTestProjectRepository(repo));
  await repo.ensureInitialized();
  const project = await repo.createProject({ name: 'DOCX Upload Integrity', publicationTitle: 'Test Dergi' });

  const unsupportedDocx = await buildCustomSyntheticDocx({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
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

  const cleanDocx = await buildCustomSyntheticDocx({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Temiz paragraf.</w:t></w:r></w:p>
  </w:body>
</w:document>`,
  });

  const unsupportedResult = await repo.ingestBuffer(project.projectId, 'alt.docx', unsupportedDocx, false);
  assert.equal(unsupportedResult.file.status, 'partially-parsed');
  assert.ok((unsupportedResult.article?.lossAccounting.unsupportedBlocks ?? 0) > 0);

  const cleanResult = await repo.ingestBuffer(project.projectId, 'clean.docx', cleanDocx, false);
  assert.equal(cleanResult.file.status, 'parsed');
  assert.equal(cleanResult.article?.lossAccounting.unsupportedBlocks, 0);
});
