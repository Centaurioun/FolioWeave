import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import JSZip from 'jszip';
import {
  compileDocxFidelity,
  generateDocxLossReport,
  generateDocxNativePlacementPlan,
  DocxFidelityIRSchema,
  DocxLossAccountingReportSchema,
  DocxNativePlacementPlanSchema,
  DocxFidelityCompilationResultSchema,
} from '../packages/docx-core/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';

function digest(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Helper to build custom synthetic DOCX archives with full control over XML parts.
 */
async function buildCustomDocx(parts: {
  documentXml: string;
  footnotesXml?: string;
  endnotesXml?: string;
  relsXml?: string;
  mediaFiles?: Record<string, Buffer>;
  extraXmlParts?: Record<string, string>;
}): Promise<Buffer> {
  const zip = new JSZip();

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  ${parts.footnotesXml ? '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' : ''}
  ${parts.endnotesXml ? '<Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>' : ''}
</Types>`,
  );

  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  );

  zip.file('word/document.xml', parts.documentXml);

  if (parts.footnotesXml) {
    zip.file('word/footnotes.xml', parts.footnotesXml);
  }

  if (parts.endnotesXml) {
    zip.file('word/endnotes.xml', parts.endnotesXml);
  }

  const defaultRels = parts.relsXml ?? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${parts.footnotesXml ? '<Relationship Id="rIdFootnotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>' : ''}
  ${parts.endnotesXml ? '<Relationship Id="rIdEndnotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/>' : ''}
</Relationships>`;

  zip.file('word/_rels/document.xml.rels', defaultRels);

  if (parts.mediaFiles) {
    for (const [name, buf] of Object.entries(parts.mediaFiles)) {
      zip.file(`word/media/${name}`, buf);
    }
  }

  if (parts.extraXmlParts) {
    for (const [name, content] of Object.entries(parts.extraXmlParts)) {
      zip.file(name, content);
    }
  }

  return zip.generateAsync({ type: 'nodebuffer' });
}

// ===========================================================================
// Test Suite: DOCX Fidelity Compiler
// ===========================================================================

test('compiler: compiles paragraphs, character runs, exact Unicode offsets and formatting', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Türkçe Başlık 🌿</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Kalın metin </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>İtalik metin 🪶 </w:t></w:r>
      <w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>Altı çizili.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`;

  const buffer = await buildCustomDocx({ documentXml: docXml });
  const result = await compileDocxFidelity(buffer, { fileName: 'test-unicode.docx' });

  // 1. Schema compliance
  DocxFidelityCompilationResultSchema.parse(result);
  DocxFidelityIRSchema.parse(result.ir);
  DocxLossAccountingReportSchema.parse(result.lossReport);
  DocxNativePlacementPlanSchema.parse(result.placementPlan);

  // 2. IR block checks
  assert.equal(result.ir.blocks.length, 2);
  const p0 = result.ir.blocks[0];
  assert.equal(p0.kind, 'paragraph');
  if (p0.kind === 'paragraph') {
    assert.equal(p0.text, 'Türkçe Başlık 🌿');
    assert.equal(p0.styleName, 'Title');
    assert.equal(p0.runs.length, 1);
    assert.equal(p0.runs[0].text, 'Türkçe Başlık 🌿');
    assert.equal(p0.runs[0].startUtf16, 0);
    assert.equal(p0.runs[0].endUtf16, 'Türkçe Başlık 🌿'.length);
    assert.equal(p0.runs[0].startCodePoint, 0);
    assert.equal(p0.runs[0].endCodePoint, Array.from('Türkçe Başlık 🌿').length);
    assert.equal(p0.codePointCount, Array.from('Türkçe Başlık 🌿').length);
  }

  const p1 = result.ir.blocks[1];
  assert.equal(p1.kind, 'paragraph');
  if (p1.kind === 'paragraph') {
    assert.equal(p1.runs.length, 3);
    assert.equal(p1.runs[0].formatting.bold, true);
    assert.equal(p1.runs[0].formatting.italic, false);
    assert.equal(p1.runs[1].formatting.bold, false);
    assert.equal(p1.runs[1].formatting.italic, true);
    assert.equal(p1.runs[2].formatting.underline, true);

    // Contiguity of UTF-16 and code-point offsets across runs
    assert.equal(p1.runs[0].startUtf16, 0);
    assert.equal(p1.runs[0].endUtf16, p1.runs[1].startUtf16);
    assert.equal(p1.runs[1].endUtf16, p1.runs[2].startUtf16);
    assert.equal(p1.runs[2].endUtf16, p1.text.length);

    assert.equal(p1.runs[0].startCodePoint, 0);
    assert.equal(p1.runs[0].endCodePoint, p1.runs[1].startCodePoint);
    assert.equal(p1.runs[1].endCodePoint, p1.runs[2].startCodePoint);
    assert.equal(p1.runs[2].endCodePoint, Array.from(p1.text).length);
  }

  // 3. Loss report disposition
  assert.equal(result.lossReport.overallDisposition, 'supported');
  assert.equal(result.lossReport.summary.totalSourceBlocks, 2);
  assert.equal(result.lossReport.summary.supportedBlocks, 2);
  assert.equal(result.lossReport.summary.unsupportedBlocks, 0);

  // 4. PR #40 placement plan eligibility
  assert.equal(result.placementPlan.placementEligibility, 'eligible');
  assert.equal(result.placementPlan.placementBlocks.length, 2);
  assert.equal(result.placementPlan.expectedCanonicalText, 'Türkçe Başlık 🌿\rKalın metin İtalik metin 🪶 Altı çizili.');
  assert.equal(result.placementPlan.expectedTextSha256, digest(result.placementPlan.expectedCanonicalText));
});

test('compiler: compiles complex tables with merges, grid spans, and nested cells', async () => {
  const docXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body>' +
    '<w:p><w:r><w:t>Giriş paragrafı</w:t></w:r></w:p>' +
    '<w:tbl>' +
    '<w:tr>' +
    '<w:tc><w:p><w:r><w:t>Hücre 1</w:t></w:r></w:p></w:tc>' +
    '<w:tc>' +
    '<w:tcPr><w:gridSpan w:val="2"/><w:vMerge w:val="restart"/></w:tcPr>' +
    '<w:p><w:r><w:t>Birleşik Hücre</w:t></w:r></w:p>' +
    '<w:tbl>' +
    '<w:tr><w:tc><w:p><w:r><w:t>İç Tablo Metni 🌿</w:t></w:r></w:p></w:tc></w:tr>' +
    '</w:tbl>' +
    '</w:tc>' +
    '</w:tr>' +
    '<w:tr>' +
    '<w:tc><w:p><w:r><w:t>Hücre 2</w:t></w:r></w:p></w:tc>' +
    '<w:tc>' +
    '<w:tcPr><w:gridSpan w:val="2"/><w:vMerge/></w:tcPr>' +
    '<w:p><w:r><w:t>Devam</w:t></w:r></w:p>' +
    '</w:tc>' +
    '</w:tr>' +
    '</w:tbl>' +
    '<w:p><w:r><w:t>Sonuç paragrafı</w:t></w:r></w:p>' +
    '</w:body>' +
    '</w:document>';

  const buffer = await buildCustomDocx({ documentXml: docXml });
  const result = await compileDocxFidelity(buffer);

  assert.equal(result.ir.blocks.length, 3);
  const tableBlock = result.ir.blocks[1];
  assert.equal(tableBlock.kind, 'table');
  if (tableBlock.kind === 'table') {
    assert.equal(tableBlock.table.rows.length, 2);
    // Row 0, Cell 1 has gridSpan 2 and verticalMerge restart
    assert.equal(tableBlock.table.rows[0].cells[1].gridSpan, 2);
    assert.equal(tableBlock.table.rows[0].cells[1].verticalMerge, 'restart');
    // Nested table is preserved
    assert.equal(tableBlock.table.rows[0].cells[1].nestedTables.length, 1);
    assert.equal(tableBlock.table.rows[0].cells[1].nestedTables[0].rows[0].cells[0].text, 'İç Tablo Metni 🌿');
    // Row 1, Cell 1 continues vertical merge
    assert.equal(tableBlock.table.rows[1].cells[1].verticalMerge, 'continue');
  }

  // Loss report classifies table as review-required for publishing
  assert.equal(result.lossReport.overallDisposition, 'review-required');
  assert.equal(result.lossReport.summary.tableCount, 1);

  // Placement plan flags tables requiring native table engine
  assert.equal(result.placementPlan.placementEligibility, 'requires-review');
  assert.ok(result.placementPlan.blockReasons.includes('contains-tables-requiring-native-table-engine'));
  assert.equal(result.placementPlan.tablePlans.length, 1);
  assert.equal(result.placementPlan.tablePlans[0].blockId, tableBlock.id);
});

test('compiler: preserves footnotes and endnotes with bidirectional linking and anchor coordinates', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>Metin içi dipnot</w:t></w:r>
      <w:r><w:footnoteReference w:id="2"/></w:r>
      <w:r><w:t> ve sonnot</w:t></w:r>
      <w:r><w:endnoteReference w:id="3"/></w:r>
      <w:r><w:t> referansı.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`;

  const footnotesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="0" w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>
  <w:footnote w:id="2">
    <w:p><w:r><w:t>Dipnot 2 açıklaması.</w:t></w:r></w:p>
  </w:footnote>
</w:footnotes>`;

  const endnotesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:id="0" w:type="separator"><w:p><w:r><w:separator/></w:r></w:p></w:endnote>
  <w:endnote w:id="3">
    <w:p><w:r><w:t>Sonnot 3 açıklaması.</w:t></w:r></w:p>
  </w:endnote>
</w:endnotes>`;

  const buffer = await buildCustomDocx({
    documentXml: docXml,
    footnotesXml,
    endnotesXml,
  });

  const result = await compileDocxFidelity(buffer);

  // Check notes registry in IR
  assert.equal(result.ir.notes.references.length, 2);
  const fnRef = result.ir.notes.references.find((r) => r.kind === 'footnote');
  const enRef = result.ir.notes.references.find((r) => r.kind === 'endnote');

  assert.ok(fnRef);
  assert.equal(fnRef.noteId, '2');
  assert.equal(fnRef.resolution, 'resolved');
  assert.equal(fnRef.noteText, 'Dipnot 2 açıklaması.');
  assert.equal(fnRef.source.anchorValid, true);

  assert.ok(enRef);
  assert.equal(enRef.noteId, '3');
  assert.equal(enRef.resolution, 'resolved');
  assert.equal(enRef.noteText, 'Sonnot 3 açıklaması.');

  // Check definitions
  assert.equal(result.ir.notes.definitions.length, 2);
  const fnDef = result.ir.notes.definitions.find((d) => d.kind === 'footnote');
  assert.equal(fnDef?.resolution, 'linked');
  assert.ok(fnDef?.referencedByBlockIds.includes(result.ir.blocks[0].id));

  // Placement plan notes manifest
  assert.equal(result.placementPlan.notePlans.length, 1);
  assert.ok(result.placementPlan.blockReasons.includes('contains-notes-requiring-native-note-engine'));
});

test('compiler: detects unlinked note definitions and missing note definitions', async () => {
  // Document references footnote 99 which is NOT in footnotes.xml (missing note),
  // and footnotes.xml contains footnote 5 which is NEVER referenced (unlinked note).
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>Eksik dipnot referansı</w:t></w:r>
      <w:r><w:footnoteReference w:id="99"/></w:r>
    </w:p>
  </w:body>
</w:document>`;

  const footnotesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="5">
    <w:p><w:r><w:t>Sahipsiz dipnot.</w:t></w:r></w:p>
  </w:footnote>
</w:footnotes>`;

  const buffer = await buildCustomDocx({
    documentXml: docXml,
    footnotesXml,
  });

  const result = await compileDocxFidelity(buffer);

  // Missing note reference
  const missingRef = result.ir.notes.references.find((r) => r.noteId === '99');
  assert.equal(missingRef?.resolution, 'missing-note');

  // Unlinked note definition
  const unlinkedDef = result.ir.notes.unlinkedNotes.find((d) => d.id === '5');
  assert.equal(unlinkedDef?.resolution, 'unlinked');

  // Missing note causes fail-closed placement eligibility: ineligible
  assert.equal(result.placementPlan.placementEligibility, 'ineligible');
  assert.ok(result.placementPlan.blockReasons.includes('contains-note-preparation-issues'));
});

test('compiler: compiles hyperlinks, bookmark REF fields, and flags unsupported PAGEREF fields', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:fldSimple w:instr="HYPERLINK &quot;https://folioweave.example.com/editorial&quot;">
        <w:r><w:t>FolioWeave Editörlüğü</w:t></w:r>
      </w:fldSimple>
    </w:p>
    <w:p>
      <w:fldSimple w:instr="REF _RefBolum1 \\h">
        <w:r><w:t>Bölüm 1'e Git</w:t></w:r>
      </w:fldSimple>
    </w:p>
    <w:p>
      <w:fldSimple w:instr="PAGEREF _RefBolum1">
        <w:r><w:t>14</w:t></w:r>
      </w:fldSimple>
    </w:p>
  </w:body>
</w:document>`;

  const buffer = await buildCustomDocx({ documentXml: docXml });
  const result = await compileDocxFidelity(buffer);

  assert.equal(result.ir.blocks.length, 3);

  // Block 0: Supported HTTPS HYPERLINK
  const b0 = result.ir.blocks[0];
  assert.equal(b0.kind, 'paragraph');
  if (b0.kind === 'paragraph') {
    assert.equal(b0.fieldReferences.length, 1);
    assert.equal(b0.fieldReferences[0].classification, 'supported-text');
    assert.equal(b0.fieldReferences[0].target?.value, 'https://folioweave.example.com/editorial');
  }

  // Block 1: Review-Required REF bookmark field
  const b1 = result.ir.blocks[1];
  assert.equal(b1.kind, 'paragraph');
  if (b1.kind === 'paragraph') {
    assert.equal(b1.fieldReferences.length, 1);
    assert.equal(b1.fieldReferences[0].classification, 'review-required');
    assert.equal(b1.fieldReferences[0].reason, 'bookmark-resolution-required');
  }

  // Block 2: Unsupported PAGEREF field
  const b2 = result.ir.blocks[2];
  assert.equal(b2.kind, 'paragraph');
  if (b2.kind === 'paragraph') {
    assert.equal(b2.fieldReferences.length, 1);
    assert.equal(b2.fieldReferences[0].classification, 'unsupported');
    assert.equal(b2.fieldReferences[0].reason, 'pagination-dependent-field');
  }

  // Loss report disposition is fail-closed 'unsupported' due to PAGEREF
  assert.equal(result.lossReport.overallDisposition, 'unsupported');
  assert.ok(
    result.lossReport.findings.some(
      (f) => f.construct === 'field:page-reference' && f.disposition === 'unsupported',
    ),
  );
  assert.equal(result.placementPlan.placementEligibility, 'ineligible');
  assert.ok(result.placementPlan.blockReasons.includes('unsupported-content-present'));
});

test('compiler: requires review for character styles and hyperlink data omitted by native placement', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p><w:r><w:rPr><w:rStyle w:val="Emphasis"/></w:rPr><w:t>Styled text</w:t></w:r></w:p>
    <w:p><w:hyperlink r:id="rIdLink"><w:r><w:t>Editorial link</w:t></w:r></w:hyperlink></w:p>
    <w:p><w:fldSimple w:instr="HYPERLINK &quot;https://folioweave.example.com/&quot;"><w:r><w:t>Field link</w:t></w:r></w:fldSimple></w:p>
  </w:body>
</w:document>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://folioweave.example.com/editorial" TargetMode="External"/>
</Relationships>`;
  const result = await compileDocxFidelity(await buildCustomDocx({ documentXml: docXml, relsXml }));

  const styled = result.ir.blocks[0];
  assert.equal(styled.kind, 'paragraph');
  if (styled.kind === 'paragraph') {
    assert.equal(styled.runs[0].formatting.characterStyle, 'Emphasis');
    assert.equal(styled.classification, 'review-required');
    assert.ok(result.lossReport.findings.some((finding) => finding.construct === 'character-style:Emphasis' && finding.disposition === 'review-required'));
  }

  const directLink = result.ir.blocks[1];
  assert.equal(directLink.kind, 'paragraph');
  if (directLink.kind === 'paragraph') {
    assert.equal(directLink.hyperlinks[0].target, 'https://folioweave.example.com/editorial');
    assert.equal(directLink.classification, 'review-required');
  }
  assert.ok(result.lossReport.findings.some((finding) => finding.construct === 'hyperlink' && finding.disposition === 'review-required'));

  const fieldLink = result.ir.blocks[2];
  assert.equal(fieldLink.kind, 'paragraph');
  if (fieldLink.kind === 'paragraph') {
    assert.equal(fieldLink.fieldReferences[0].classification, 'supported-text');
  }
  assert.ok(result.lossReport.findings.some((finding) => finding.construct === 'field:hyperlink' && finding.disposition === 'review-required'));

  assert.equal(result.lossReport.overallDisposition, 'review-required');
  assert.equal(result.placementPlan.placementEligibility, 'requires-review');
  assert.ok(result.placementPlan.blockReasons.includes('contains-character-styles-not-representable-in-native-placement'));
  assert.ok(result.placementPlan.blockReasons.includes('contains-hyperlinks-not-representable-in-native-placement'));
  assert.ok(result.placementPlan.blockReasons.includes('contains-fields-requiring-review'));
  assert.equal('characterStyle' in result.placementPlan.placementBlocks[0].runs![0], false);
});

test('compiler: media library deduplicates by SHA-256 and enforces rights declarations', async () => {
  const imagePngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const imageSha256 = digest(imagePngBytes);

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p>
      <w:r><w:t>Görsel 1 öncesi metin.</w:t></w:r>
      <w:r><w:drawing><w:blip r:embed="rIdImg1"/></w:drawing></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Aynı görselin ikinci kullanımı.</w:t></w:r>
      <w:r><w:drawing><w:blip r:embed="rIdImg2"/></w:drawing></w:r>
    </w:p>
  </w:body>
</w:document>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/test-image.png"/>
  <Relationship Id="rIdImg2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/test-image.png"/>
</Relationships>`;

  const buffer = await buildCustomDocx({
    documentXml: docXml,
    relsXml,
    mediaFiles: {
      'test-image.png': imagePngBytes,
    },
  });

  // First run: Without rights declaration -> blocked with 'rights-unverified'
  const unverifiedResult = await compileDocxFidelity(buffer);
  assert.equal(unverifiedResult.ir.mediaLibrary.assets.length, 1);
  const unverifiedAsset = unverifiedResult.ir.mediaLibrary.assets[0];
  assert.equal(unverifiedAsset.sha256, imageSha256);
  assert.equal(unverifiedAsset.occurrences.length, 2, 'Deduplicated 2 occurrences into 1 asset');
  assert.equal(unverifiedAsset.rights.status, 'unknown');
  assert.equal(unverifiedAsset.preparationStatus, 'blocked');
  assert.ok(unverifiedAsset.blockedReasons.includes('rights-unverified'));

  // Second run: With cleared rights declaration -> ready
  const verifiedResult = await compileDocxFidelity(buffer, {
    rightsBySha256: {
      [imageSha256]: {
        status: 'cleared',
        rightsHolder: 'Arşiv Koleksiyonu Vakfı',
        evidence: '2026-10-26 Tarihli Yayın İzni',
      },
    },
  });

  const verifiedAsset = verifiedResult.ir.mediaLibrary.assets[0];
  assert.equal(verifiedAsset.rights.status, 'cleared');
  assert.equal(verifiedAsset.rights.rightsHolder, 'Arşiv Koleksiyonu Vakfı');
  assert.equal(verifiedAsset.preparationStatus, 'ready');
  assert.equal(verifiedAsset.blockedReasons.length, 0);
});

test('compiler: fail-closed loss accounting flags unsupported math equations (oMath) without silent prose modification', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p><w:r><w:t>Giriş metni.</w:t></w:r></w:p>
    <w:p>
      <w:r><w:t>Formül: </w:t></w:r>
      <m:oMath><m:r><w:rPr/><m:t>E=mc²</m:t></m:r></m:oMath>
    </w:p>
  </w:body>
</w:document>`;

  const buffer = await buildCustomDocx({ documentXml: docXml });
  const result = await compileDocxFidelity(buffer);

  // Math paragraph is flagged as unsupported
  const mathBlock = result.ir.blocks[1];
  assert.equal(mathBlock.classification, 'unsupported');
  assert.ok(mathBlock.unsupportedConstructs.some((c) => c.includes('oMath')));

  // Loss report refuses silent loss: overallDisposition is unsupported
  assert.equal(result.lossReport.overallDisposition, 'unsupported');
  assert.equal(result.lossReport.summary.unsupportedBlocks, 1);
  assert.ok(result.lossReport.findings.some((f) => f.construct.includes('oMath') && f.disposition === 'unsupported'));

  // Placement plan marks document as ineligible
  assert.equal(result.placementPlan.placementEligibility, 'ineligible');
  assert.ok(result.placementPlan.blockReasons.includes('unsupported-content-present'));
});

test('compiler: PR #40 placement compatibility satisfies story-placement-service contracts', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Baslik_1"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Dergimiz Hakkında</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Govde_Metni"/></w:pPr>
      <w:r><w:t>İlk paragraf içeriği burada yer alıyor.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Govde_Metni"/></w:pPr>
      <w:r><w:t>İkinci paragraf içeriği ve detaylar.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`;

  const buffer = await buildCustomDocx({ documentXml: docXml });
  const result = await compileDocxFidelity(buffer);

  // 1. Placement blocks adhere to PR #40 DocxPlacementBlock schema
  const { placementBlocks, expectedCanonicalText, expectedTextSha256 } = result.placementPlan;
  assert.equal(placementBlocks.length, 3);

  assert.deepEqual(placementBlocks[0], {
    sourceOrder: 0,
    sourceBlockId: result.ir.blocks[0].id,
    text: 'Dergimiz Hakkında',
    styleName: 'Baslik_1',
    runs: [{ text: 'Dergimiz Hakkında', bold: true, italic: false, underline: false }],
  });

  assert.deepEqual(placementBlocks[1], {
    sourceOrder: 1,
    sourceBlockId: result.ir.blocks[1].id,
    text: 'İlk paragraf içeriği burada yer alıyor.',
    styleName: 'Govde_Metni',
    runs: [{ text: 'İlk paragraf içeriği burada yer alıyor.', bold: false, italic: false, underline: false }],
  });

  // 2. Canonical text is \r-joined
  const expectedJoined = 'Dergimiz Hakkında\rİlk paragraf içeriği burada yer alıyor.\rİkinci paragraf içeriği ve detaylar.';
  assert.equal(expectedCanonicalText, expectedJoined);
  assert.equal(expectedTextSha256, digest(expectedJoined));

  // 3. Simulating PR #40 post-placement DOM equality verification:
  // InDesign story.contents returns the text separated by \r
  const simulatedNativeStoryContents = expectedJoined;
  assert.equal(
    simulatedNativeStoryContents.replace(/\r\n/g, '\r'),
    expectedCanonicalText.replace(/\r\n/g, '\r'),
    'Passes PR #40 story-placement-service equality assertion without METIN_UYUSMAZLIGI',
  );
});

test('compiler: source byte immutability invariant is guaranteed', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Değişmezlik testi.</w:t></w:r></w:p>
  </w:body>
</w:document>`;

  const originalBuffer = await buildCustomDocx({ documentXml: docXml });
  const snapshotBefore = Buffer.from(originalBuffer);
  const hashBefore = digest(originalBuffer);

  const result = await compileDocxFidelity(originalBuffer);

  const hashAfter = digest(originalBuffer);
  assert.equal(hashAfter, hashBefore, 'Source buffer SHA-256 hash must be identical after compilation');
  assert.ok(originalBuffer.equals(snapshotBefore), 'Source buffer bytes must be unmodified');
  assert.equal(result.ir.fingerprints.sourceBytesSha256, hashBefore);
});

test('compiler: compilation is deterministic across multiple independent runs', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Lead"/></w:pPr><w:r><w:t>Determinizm testi paragraf 1.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Determinizm testi paragraf 2.</w:t></w:r></w:p>
  </w:body>
</w:document>`;

  const buffer = await buildCustomDocx({ documentXml: docXml });

  const run1 = await compileDocxFidelity(buffer, { fileName: 'det.docx' });
  const run2 = await compileDocxFidelity(buffer, { fileName: 'det.docx' });

  // Disregard non-deterministic compilationTimestamp
  const sanitize = (r: any) => ({
    ...r,
    compilationTimestamp: 'IGNORED',
    ir: {
      ...r.ir,
      source: {
        ...r.ir.source,
        importedAt: 'IGNORED',
      },
    },
  });

  assert.deepEqual(sanitize(run1), sanitize(run2), 'Compiler outputs must be completely deterministic');
});
