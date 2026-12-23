import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import {
  buildDocxContentLedger,
  canonicalizeLogicalManuscriptText,
  compileDocxFidelity,
  evaluateLogicalManuscriptPreservation,
  parseDocxBuffer,
  verifyLogicalManuscriptPreservation,
} from '../packages/docx-core/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';

function sha256(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function buildCustomDocx(parts: {
  documentXml: string;
  footnotesXml?: string;
}): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  ${parts.footnotesXml ? '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' : ''}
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
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${parts.footnotesXml ? '<Relationship Id="rIdFootnotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>' : ''}
</Relationships>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

test('FW-2.1.1: verifies 100% block order, character fidelity, source SHA-256, and loss accounting end-to-end', async () => {
  const docxBytes = await buildSyntheticDocxBuffer('revisions-and-formatting');
  const expectedBytesHash = sha256(docxBytes);

  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-fw-211',
    sourceFileId: 'file-fw-211',
    fileName: 'revisions.docx',
    isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(docxBytes, {
    articleId: 'art-fw-211',
    sourceFileId: 'file-fw-211',
    fileName: 'revisions.docx',
  });
  const compiled = await compileDocxFidelity(docxBytes, {
    articleId: 'art-fw-211',
    sourceFileId: 'file-fw-211',
    fileName: 'revisions.docx',
  });

  const report = verifyLogicalManuscriptPreservation({
    article,
    sourceDocxBytes: docxBytes,
    ledger,
    compiled,
    candidateParagraphs: compiled.placementPlan.placementBlocks.map((b) => b.text),
  });

  assert.equal(report.valid, true);
  assert.equal(report.contractId, 'C:FW-0.4.2>FW-2.1.1');
  assert.equal(report.sourceSha256, expectedBytesHash);
  assert.equal(report.matchKind, 'exact');
  assert.equal(report.lossAccountingComplete, true);
  assert.deepEqual(
    report.sourceBlockIds,
    article.segments.map((_, i) => `block-${i + 1}`),
  );
  assert.equal(sha256(docxBytes), expectedBytesHash);
});

test('FW-2.1.1: canonical comparison distinguishes presentation hyphenation/wrapping/ligatures from prose corruption', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Anayasasında yirmi-bir farklı fiil ve flama bulunur.</w:t></w:r></w:p>
    <w:p><w:r><w:t>Şehirdeki ağaçlar Iğdır’dan Çanakkale’ye uzanır.</w:t></w:r></w:p>
  </w:body>
</w:document>`;
  const docxBytes = await buildCustomDocx({ documentXml: docXml });
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-canon',
    sourceFileId: 'file-canon',
    fileName: 'canon.docx',
  });
  const compiled = await compileDocxFidelity(docxBytes, {
    articleId: 'art-canon',
    sourceFileId: 'file-canon',
    fileName: 'canon.docx',
  });

  // Presentation-only rendering differences: typographic ligatures (ﬁ, ﬂ),
  // soft hyphen (U+00AD), discretionary line-wrap hyphenation, NBSP, and wrapping newlines.
  const typesetProofParagraphs = [
    'Ana\u00adyasa-\nsında yirmi-bir farklı \uFB01il ve\u00A0\uFB02ama\r\nbulunur.',
    'Şehirdeki\u2028ağaç-\nlar Iğdır’dan Çanakkale’ye uzanır.',
  ];

  const presentationReport = verifyLogicalManuscriptPreservation({
    article,
    sourceDocxBytes: docxBytes,
    compiled,
    candidateParagraphs: typesetProofParagraphs,
  });
  assert.equal(presentationReport.valid, true);
  assert.equal(presentationReport.matchKind, 'presentation-equivalent');

  // Strict exact-mode rejects presentation drift when allowPresentationDifferences is false
  assert.throws(
    () =>
      verifyLogicalManuscriptPreservation({
        article,
        sourceDocxBytes: docxBytes,
        compiled,
        candidateParagraphs: typesetProofParagraphs,
        allowPresentationDifferences: false,
      }),
    /EXACT_TEXT_MISMATCH/,
  );

  // Turkish diacritic corruption MUST fail closed (ş->s, ğ->g, ı->i, Ç->C)
  const diacriticCorrupted = [
    'Anayasasinda yirmi-bir farkli fiil ve flama bulunur.',
    'Şehirdeki ağaçlar Iğdır’dan Çanakkale’ye uzanır.',
  ];
  const diacriticEval = evaluateLogicalManuscriptPreservation({
    article,
    compiled,
    candidateParagraphs: diacriticCorrupted,
  });
  assert.equal(diacriticEval.valid, false);
  assert.equal(diacriticEval.matchKind, 'corrupted');
  assert.ok(diacriticEval.violations.some((v) => v.includes('PROSE_CORRUPTION_DETECTED')));

  // Intra-line hard hyphen removal ("yirmi-bir" -> "yirmibir") MUST fail as prose corruption
  const hardHyphenCorrupted = [
    'Anayasasında yirmibir farklı fiil ve flama bulunur.',
    'Şehirdeki ağaçlar Iğdır’dan Çanakkale’ye uzanır.',
  ];
  assert.throws(
    () =>
      verifyLogicalManuscriptPreservation({
        article,
        compiled,
        candidateParagraphs: hardHyphenCorrupted,
      }),
    /PROSE_CORRUPTION_DETECTED/,
  );

  // Paragraph reordering or omission MUST fail closed
  assert.throws(
    () =>
      verifyLogicalManuscriptPreservation({
        article,
        compiled,
        candidateParagraphs: [typesetProofParagraphs[1]!, typesetProofParagraphs[0]!],
      }),
    /PROSE_CORRUPTION_DETECTED/,
  );
  assert.throws(
    () =>
      verifyLogicalManuscriptPreservation({
        article,
        compiled,
        candidateParagraphs: [typesetProofParagraphs[0]!],
      }),
    /PARAGRAPH_COUNT_MISMATCH/,
  );
});

test('FW-2.1.1: verifies tracked deletions stay isolated and fail-closed loss accounting covers unsupported oMath & unlinked notes', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    <w:p>
      <w:r><w:t>Kabul edilen metin</w:t></w:r>
      <w:del w:id="1" w:author="Editör" w:date="2026-10-23T10:00:00Z">
        <w:r><w:delText> SİLİNEN METİN</w:delText></w:r>
      </w:del>
      <w:ins w:id="2" w:author="Editör" w:date="2026-10-23T10:01:00Z">
        <w:r><w:t> ve eklenen bölüm.</w:t></w:r>
      </w:ins>
    </w:p>
    <w:p>
      <w:r><w:t>Denklem: </w:t></w:r>
      <m:oMath><m:r><m:t>E=mc²</m:t></m:r></m:oMath>
    </w:p>
  </w:body>
</w:document>`;
  const footnotesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="5"><w:p><w:r><w:t>Bağsız dipnot.</w:t></w:r></w:p></w:footnote>
</w:footnotes>`;

  const docxBytes = await buildCustomDocx({ documentXml: docXml, footnotesXml });
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-loss',
    sourceFileId: 'file-loss',
    fileName: 'loss.docx',
  });
  const ledger = await buildDocxContentLedger(docxBytes, {
    articleId: 'art-loss',
    sourceFileId: 'file-loss',
    fileName: 'loss.docx',
  });
  const compiled = await compileDocxFidelity(docxBytes, {
    articleId: 'art-loss',
    sourceFileId: 'file-loss',
    fileName: 'loss.docx',
  });

  // Tracked deletion must NOT appear in accepted prose
  assert.equal(article.segments[0]!.text, 'Kabul edilen metin ve eklenen bölüm.');
  assert.equal(article.segments[0]!.text.includes('SİLİNEN METİN'), false);
  assert.equal(compiled.lossReport.overallDisposition, 'unsupported');
  assert.equal(compiled.placementPlan.placementEligibility, 'ineligible');

  const validReport = verifyLogicalManuscriptPreservation({
    article,
    sourceDocxBytes: docxBytes,
    ledger,
    compiled,
    candidateText: compiled.placementPlan.expectedCanonicalText,
  });
  assert.equal(validReport.valid, true);
  assert.equal(validReport.lossAccountingComplete, true);

  // Injecting deleted text into candidateText MUST fail as prose corruption
  assert.throws(
    () =>
      verifyLogicalManuscriptPreservation({
        article,
        compiled,
        candidateText: 'Kabul edilen metin SİLİNEN METİN ve eklenen bölüm.\rDenklem: E=mc²',
      }),
    /PROSE_CORRUPTION_DETECTED/,
  );

  // Verify canonicalizeLogicalManuscriptText exact mode preserves leading/trailing whitespace
  assert.equal(
    canonicalizeLogicalManuscriptText('  Türkçe  \t', { mode: 'exact' }),
    '  Türkçe  \t',
  );
});

test('FW-2.1.1: fails closed on SHA-256 mismatch, broken block sequence, incomplete loss accounting, and tampered disposition', async () => {
  const docxBytes = await buildSyntheticDocxBuffer('plain-article');
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-neg',
    sourceFileId: 'file-neg',
    fileName: 'plain.docx',
  });
  const compiled = await compileDocxFidelity(docxBytes, {
    articleId: 'art-neg',
    sourceFileId: 'file-neg',
    fileName: 'plain.docx',
  });

  // 1. Source bytes mismatch
  assert.throws(
    () =>
      verifyLogicalManuscriptPreservation({
        article,
        sourceDocxBytes: Buffer.from('tampered-bytes'),
      }),
    /SOURCE_SHA256_MISMATCH/,
  );

  // 2. Non-contiguous sourceBlockId sequence
  const skippedIdArticle = {
    ...article,
    segments: article.segments.map((seg, idx) =>
      idx === 1 ? { ...seg, sourceBlockId: 'block-99' } : seg,
    ),
  };
  assert.throws(
    () => verifyLogicalManuscriptPreservation({ article: skippedIdArticle }),
    /SOURCE_BLOCK_ID_SEQUENCE_INVALID/,
  );

  // 3. Incomplete lossAccounting totals
  const badLossArticle = {
    ...article,
    lossAccounting: {
      ...article.lossAccounting,
      preservedBlocks: article.lossAccounting.preservedBlocks + 1,
    },
  };
  assert.throws(
    () => verifyLogicalManuscriptPreservation({ article: badLossArticle }),
    /LOSS_ACCOUNTING_MISMATCH/,
  );

  // 4. Tampered compiled loss summary / fail-closed disposition
  const tamperedCompiled = structuredClone(compiled);
  tamperedCompiled.lossReport.summary.supportedBlocks = 999;
  assert.throws(
    () =>
      verifyLogicalManuscriptPreservation({
        article,
        compiled: tamperedCompiled,
      }),
    /COMPILED_LOSS_SUMMARY_BLOCK_MISMATCH/,
  );
});
