import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import {
  buildDocxContentLedger,
  compileDocxFidelity,
  parseDocxBuffer,
  prepareCharacterRunMapping,
} from '../packages/docx-core/src/index.ts';

async function buildDocxFromBody(bodyXml: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
  <w:body>
    ${bodyXml}
  </w:body>
</w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

test('benign Word, Google Docs, and LibreOffice OOXML presentation properties agree as supported in parseDocxBuffer, ledger, and compiler', async () => {
  const docx = await buildDocxFromBody(`
    <w:p>
      <w:pPr>
        <w:pStyle w:val="Title"/>
        <w:jc w:val="center"/>
        <w:spacing w:before="240" w:after="120" w:line="276" w:lineRule="auto"/>
        <w:ind w:left="0" w:firstLine="420"/>
        <w:keepNext/>
        <w:keepLines/>
        <w:widowControl/>
        <w:pageBreakBefore w:val="0"/>
        <w:contextualSpacing/>
        <w:bidi w:val="0"/>
        <w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs>
        <w:suppressAutoHyphens/>
        <w:snapToGrid w:val="0"/>
        <w:outlineLvl w:val="0"/>
        <w:rPr>
          <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>
          <w:sz w:val="28"/>
          <w:szCs w:val="28"/>
          <w:lang w:val="tr-TR" w:eastAsia="en-US" w:bidi="ar-SA"/>
          <w:color w:val="1A1A1A"/>
          <w:kern w:val="2"/>
          <w:noProof/>
          <w:rtl w:val="0"/>
          <w:cs/>
          <w:spacing w:val="10"/>
          <w:w w:val="100"/>
          <w:position w:val="0"/>
          <w:snapToGrid w:val="0"/>
          <w:vertAlign w:val="baseline"/>
        </w:rPr>
      </w:pPr>
      <w:r>
        <w:rPr>
          <w:rFonts w:ascii="Georgia" w:hAnsi="Georgia"/>
          <w:bCs/>
          <w:iCs/>
          <w:sz w:val="24"/>
          <w:szCs w:val="24"/>
          <w:color w:val="000000"/>
          <w:lang w:val="tr-TR"/>
          <w:kern w:val="0"/>
          <w:noProof/>
          <w:rtl w:val="0"/>
          <w:cs/>
          <w:spacing w:val="0"/>
          <w:w w:val="100"/>
          <w:position w:val="0"/>
          <w:snapToGrid/>
          <w:vertAlign w:val="baseline"/>
        </w:rPr>
        <w:t>İstanbul ve Iğdır: Şehir Kültürünün İnce Çizgisi</w:t>
      </w:r>
    </w:p>
  `);

  const article = await parseDocxBuffer(docx, {
    articleId: 'art-benign',
    sourceFileId: 'file-benign',
    fileName: 'word-export.docx',
  });
  const ledger = await buildDocxContentLedger(docx, {
    articleId: 'art-benign',
    sourceFileId: 'file-benign',
    fileName: 'word-export.docx',
  });
  const compiled = await compileDocxFidelity(docx, {
    articleId: 'art-benign',
    sourceFileId: 'file-benign',
    fileName: 'word-export.docx',
  });

  assert.equal(article.segments.length, 1);
  assert.equal(article.segments[0]!.preservationStatus, 'preserved');
  assert.deepEqual(article.segments[0]!.unsupportedFormattingFlags, []);
  assert.equal(article.segments[0]!.text, 'İstanbul ve Iğdır: Şehir Kültürünün İnce Çizgisi');

  assert.equal(ledger.blocks.length, 1);
  assert.equal(ledger.blocks[0]!.classification, 'supported-text');
  assert.deepEqual(ledger.blocks[0]!.unsupportedConstructs, []);
  assert.deepEqual(ledger.unsupportedConstructs, []);

  assert.equal(compiled.lossReport.overallDisposition, 'supported');
  assert.deepEqual(compiled.lossReport.findings, []);
});

test('w:pPr/w:rPr paragraph marks stay separate from authored run emphasis while authored mixed runs preserve exact formatting and explicit off-toggles fail closed', async () => {
  const docx = await buildDocxFromBody(`
    <w:p>
      <w:pPr>
        <w:pStyle w:val="Normal"/>
        <w:rPr>
          <w:i/>
          <w:lang w:val="tr-TR"/>
        </w:rPr>
      </w:pPr>
      <w:r><w:t xml:space="preserve">Düz metin, </w:t></w:r>
      <w:r><w:rPr><w:b/><w:lang w:val="tr-TR"/></w:rPr><w:t xml:space="preserve">yalnızca kalın, </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">italik, </w:t></w:r>
      <w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>kalın ve italik.</w:t></w:r>
    </w:p>
  `);

  const ledger = await buildDocxContentLedger(docx, {
    articleId: 'art-ppr-rpr-separate',
    sourceFileId: 'file-ppr-rpr-separate',
    fileName: 'ppr-rpr-separate.docx',
  });
  const compiled = await compileDocxFidelity(docx, {
    articleId: 'art-ppr-rpr-separate',
    sourceFileId: 'file-ppr-rpr-separate',
    fileName: 'ppr-rpr-separate.docx',
  });

  assert.equal(compiled.lossReport.overallDisposition, 'supported');
  assert.deepEqual(compiled.lossReport.findings, []);
  assert.equal(ledger.blocks.length, 1);

  const mixedBlock = ledger.blocks[0]!;
  assert.equal(mixedBlock.runs.length, 4);
  assert.deepEqual(mixedBlock.runs[0]!.formatting, {
    bold: false,
    italic: false,
    underline: false,
    characterStyle: null,
  });
  assert.deepEqual(mixedBlock.runs[1]!.formatting, {
    bold: true,
    italic: false,
    underline: false,
    characterStyle: null,
  });
  assert.deepEqual(mixedBlock.runs[2]!.formatting, {
    bold: false,
    italic: true,
    underline: false,
    characterStyle: null,
  });
  assert.deepEqual(mixedBlock.runs[3]!.formatting, {
    bold: true,
    italic: true,
    underline: false,
    characterStyle: null,
  });

  // Verify contiguous UTF-16 & Unicode code-point coverage
  const mapping = prepareCharacterRunMapping(mixedBlock);
  assert.equal(mapping.runs.length, 4);
  assert.equal(mapping.text, 'Düz metin, yalnızca kalın, italik, kalın ve italik.');

  // Explicit off-toggles on authored runs fail closed as review-required
  const offToggleDocx = await buildDocxFromBody(`
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/><w:rPr><w:b/></w:rPr></w:pPr>
      <w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t>Açıkça kapatılan kalın.</w:t></w:r>
    </w:p>
  `);
  const offToggleCompiled = await compileDocxFidelity(offToggleDocx, {
    articleId: 'art-off-toggle',
    sourceFileId: 'file-off-toggle',
    fileName: 'off-toggle.docx',
  });
  assert.equal(offToggleCompiled.lossReport.overallDisposition, 'review-required');
  assert.ok(
    offToggleCompiled.lossReport.findings.some((f) =>
      f.construct.includes('run-formatting-explicit-off-toggle:bold'),
    ),
  );
});

test('blocking paragraph/run properties and unknown tags fail closed identically in parseDocxBuffer and buildDocxContentLedger', async () => {
  const blockingCases: Array<{
    name: string;
    bodyXml: string;
    expectedLedgerConstruct: string;
  }> = [
    {
      name: 'w:numPr',
      bodyXml: `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Liste öğesi</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'paragraph-property:w:numPr',
    },
    {
      name: 'w:framePr',
      bodyXml: `<w:p><w:pPr><w:framePr w:w="2880"/></w:pPr><w:r><w:t>Çerçeveli metin</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'paragraph-property:w:framePr',
    },
    {
      name: 'w:pPrChange',
      bodyXml: `<w:p><w:pPr><w:pPrChange w:id="1" w:author="Editör"><w:pPr/></w:pPrChange></w:pPr><w:r><w:t>Değişen paragraf</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'paragraph-property:w:pPrChange',
    },
    {
      name: 'w:sectPr inside w:pPr',
      bodyXml: `<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:t>Bölüm sonu</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'paragraph-property:w:sectPr',
    },
    {
      name: 'unknown w:pPr child tag',
      bodyXml: `<w:p><w:pPr><w:unknownParaProp w:val="1"/></w:pPr><w:r><w:t>Bilinmeyen paragraf özelliği</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'paragraph-property:w:unknownParaProp',
    },
    {
      name: 'non-w namespace tag in w:pPr',
      bodyXml: `<w:p><w:pPr><w14:spacing w:val="1"/></w:pPr><w:r><w:t>Farklı ad alanı</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'paragraph-property:w14:spacing',
    },
    {
      name: 'w:strike',
      bodyXml: `<w:p><w:r><w:rPr><w:strike/></w:rPr><w:t>Üstü çizili</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:strike',
    },
    {
      name: 'w:dstrike',
      bodyXml: `<w:p><w:r><w:rPr><w:dstrike/></w:rPr><w:t>Çift üstü çizili</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:dstrike',
    },
    {
      name: 'w:vertAlign superscript',
      bodyXml: `<w:p><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>Üst simge</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:vertAlign',
    },
    {
      name: 'w:vertAlign missing val',
      bodyXml: `<w:p><w:r><w:rPr><w:vertAlign/></w:rPr><w:t>Belirsiz dikey hizalama</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:vertAlign',
    },
    {
      name: 'w:highlight',
      bodyXml: `<w:p><w:r><w:rPr><w:highlight w:val="yellow"/></w:rPr><w:t>Vurgulu metin</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:highlight',
    },
    {
      name: 'w:shd',
      bodyXml: `<w:p><w:r><w:rPr><w:shd w:val="clear" w:fill="FFFF00"/></w:rPr><w:t>Gölgeli metin</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:shd',
    },
    {
      name: 'w:rPrChange',
      bodyXml: `<w:p><w:r><w:rPr><w:rPrChange w:id="2" w:author="Editör"><w:rPr/></w:rPrChange></w:rPr><w:t>Değişen run</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:rPrChange',
    },
    {
      name: 'w:vanish',
      bodyXml: `<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Gizli metin</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:vanish',
    },
    {
      name: 'w:webHidden',
      bodyXml: `<w:p><w:r><w:rPr><w:webHidden/></w:rPr><w:t>Web gizli</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:webHidden',
    },
    {
      name: 'w:caps',
      bodyXml: `<w:p><w:r><w:rPr><w:caps/></w:rPr><w:t>Büyük harf</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:caps',
    },
    {
      name: 'w:smallCaps',
      bodyXml: `<w:p><w:r><w:rPr><w:smallCaps/></w:rPr><w:t>Küçük büyük harf</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:smallCaps',
    },
    {
      name: 'unknown w:rPr child tag',
      bodyXml: `<w:p><w:r><w:rPr><w:unknownRunProp w:val="1"/></w:rPr><w:t>Bilinmeyen run özelliği</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:unknownRunProp',
    },
    {
      name: 'blocking w:strike inside w:pPr/w:rPr',
      bodyXml: `<w:p><w:pPr><w:rPr><w:strike/></w:rPr></w:pPr><w:r><w:t>Paragraf varsayılanı üstü çizili</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:strike',
    },
    {
      name: 'blocking w:rPrChange inside w:pPr/w:rPr',
      bodyXml: `<w:p><w:pPr><w:rPr><w:rPrChange w:id="3" w:author="Editör"><w:rPr/></w:rPrChange></w:rPr></w:pPr><w:r><w:t>Paragraf varsayılanı revizyonu</w:t></w:r></w:p>`,
      expectedLedgerConstruct: 'run-property:w:rPrChange',
    },
  ];

  for (const tc of blockingCases) {
    const docx = await buildDocxFromBody(tc.bodyXml);
    const article = await parseDocxBuffer(docx, {
      articleId: `art-${tc.name}`,
      sourceFileId: `file-${tc.name}`,
      fileName: 'blocking.docx',
    });
    const ledger = await buildDocxContentLedger(docx, {
      articleId: `art-${tc.name}`,
      sourceFileId: `file-${tc.name}`,
      fileName: 'blocking.docx',
    });
    const compiled = await compileDocxFidelity(docx, {
      articleId: `art-${tc.name}`,
      sourceFileId: `file-${tc.name}`,
      fileName: 'blocking.docx',
    });

    assert.equal(
      article.segments[0]!.preservationStatus,
      'review-required',
      `parseDocxBuffer must mark ${tc.name} as review-required`,
    );
    assert.ok(
      article.segments[0]!.unsupportedFormattingFlags.length > 0,
      `parseDocxBuffer must record flag for ${tc.name}`,
    );
    assert.equal(
      ledger.blocks[0]!.classification,
      'review-required',
      `content ledger must mark ${tc.name} as review-required`,
    );
    assert.ok(
      ledger.blocks[0]!.unsupportedConstructs.includes(tc.expectedLedgerConstruct),
      `content ledger must include ${tc.expectedLedgerConstruct} for ${tc.name}, got ${JSON.stringify(ledger.blocks[0]!.unsupportedConstructs)}`,
    );
    assert.equal(
      compiled.lossReport.overallDisposition,
      'review-required',
      `lossReport must mark ${tc.name} as review-required`,
    );
  }
});
