import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  buildDocxContentLedger,
  evaluateLogicalManuscriptPreservation,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import { projectRepository } from '../src/server/repository.ts';

async function buildCustomDocx(parts: {
  documentXml: string;
  footnotesXml?: string;
  endnotesXml?: string;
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

test('Live upload via projectRepository.ingestBuffer marks unsupported DOCX constructs as partially-parsed and clean prose as parsed', async () => {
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
