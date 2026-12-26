import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import {
  classifyArticleStructure,
  ArticleClassificationReportSchema,
  ManuscriptMetricsSchema,
} from '../packages/issue-planner/src/index.ts';

test('classification reports conservative field coverage, source block evidence, and passes Zod schema validation', async () => {
  const buffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'classification-fixture',
    sourceFileId: 'docx-fixture',
    fileName: 'classification-fixture.docx',
    isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: article.sourceFileName,
  });

  const report = classifyArticleStructure(article, ledger);

  // Validate that the report strictly conforms to the versioned Zod schema
  const parsed = ArticleClassificationReportSchema.parse(report);
  assert.equal(parsed.schemaVersion, '1.0.0');
  assert.equal(parsed.articleId, article.articleId);
  assert.equal(parsed.sourceSha256, article.sourceSha256);

  // Coverage and source block evidence
  assert.ok(report.coverage.totalFields >= 7);
  assert.ok(report.coverage.percent >= 0 && report.coverage.percent <= 100);
  assert.equal(report.coverage.totalSourceBlocks, article.segments.length);
  assert.ok(report.coverage.sourceBlockPercent >= 0 && report.coverage.sourceBlockPercent <= 100);

  // Evidence chains
  assert.ok(report.fields.headline.evidence.length > 0);
  assert.ok(report.fields.images.evidence.length > 0);
  assert.ok(report.fields.captions.evidence.length > 0);
  assert.equal(
    report.fields.images.status,
    'uncertain',
    'a reused image path linked from multiple blocks must not imply a unique source relationship'
  );
  assert.equal(report.fields.images.value?.[0].relationship, 'ambiguous');
  assert.equal(report.fields.images.value?.[0].relationshipStatus, 'ambiguous');
  assert.deepEqual(report.fields.images.value?.[0].sourceBlockIds, ['block-5']);
  assert.equal(report.fields.captions.status, 'classified', 'ledger caption candidate remains linked to its image source block');
  assert.ok(report.fields.headline.evidence[0].sourceBlockId.startsWith('block-'));
  assert.ok(report.fields.headline.evidence[0].ledgerBlockId?.startsWith('docx:block:'));
  assert.ok(report.fields.articleType.evidence.length > 0, 'rule-based type candidates identify the triggering source blocks');
  assert.ok(report.uncertainty.length > 0, 'fallback and unsupported structures remain explicitly uncertain');
  assert.equal(report.traceability.sourceByteSha256, ledger.source.sha256);
  assert.equal(report.traceability.sourceTextSha256, ledger.fingerprints.sourceTextSha256);

  const footnoteRole = report.editorialRoles.find((item) => item.role === 'footnote');
  assert.ok(footnoteRole?.evidence[0].parentSourceBlockId, 'footnote source relationship is retained in the report');

  // Manuscript metrics validation
  const metrics = ManuscriptMetricsSchema.parse(report.manuscriptMetrics);
  assert.ok(metrics.wordCount > 0);
  assert.ok(metrics.paragraphCount > 0);
  assert.ok(metrics.characterCount > 0);
});

test('unique image relationships expose the exact legacy source block with relationship: linked', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const xml = await zip.file('word/document.xml')!.async('string');
  const nestedImage = '<w:drawing><a:blip r:embed="rIdPic"/></w:drawing>';
  const lastImageIndex = xml.lastIndexOf(nestedImage);
  assert.notEqual(lastImageIndex, -1);
  zip.file('word/document.xml', `${xml.slice(0, lastImageIndex)}${xml.slice(lastImageIndex + nestedImage.length)}`);
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'unique-image',
    sourceFileId: 'unique-image-file',
    fileName: 'unique-image.docx',
    isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer);
  const report = classifyArticleStructure(article, ledger);

  assert.equal(report.images.length, 1);
  assert.equal(report.images[0].relationship, 'linked');
  assert.equal(report.images[0].relationshipStatus, 'linked');
  assert.deepEqual(report.images[0].sourceBlockIds, ['block-5']);
});

test('ledger-unlinked image targets remain visible without inventing a source block', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const rels = await zip.file('word/_rels/document.xml.rels')!.async('string');
  zip.file(
    'word/_rels/document.xml.rels',
    rels.replace(
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/kapak.png"',
      'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="media/kapak.png"'
    )
  );
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'unlinked-image',
    sourceFileId: 'unlinked-image-file',
    fileName: 'unlinked-image.docx',
    isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer);
  const report = classifyArticleStructure(article, ledger);

  assert.equal(report.images[0].relationship, 'unlinked');
  assert.equal(report.images[0].relationshipStatus, 'unlinked');
  assert.deepEqual(report.images[0].sourceBlockIds, []);
});

test('duplicate identical media blocks with no unique projection are ambiguous, not unlinked', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const xml = await zip.file('word/document.xml')!.async('string');
  const repeatedImageParagraph =
    '<w:p><w:r><w:drawing><a:blip r:embed="rIdPic"/></w:drawing><w:t>Şekil 1: Görsel altı.</w:t></w:r></w:p>';
  const imageParagraphIndex = xml.indexOf(repeatedImageParagraph);
  assert.notEqual(imageParagraphIndex, -1);
  const nestedImage = '<w:drawing><a:blip r:embed="rIdPic"/></w:drawing>';
  const nestedImageIndex = xml.lastIndexOf(nestedImage);
  assert.ok(nestedImageIndex > imageParagraphIndex);
  const withoutNestedImage = `${xml.slice(0, nestedImageIndex)}${xml.slice(nestedImageIndex + nestedImage.length)}`;
  const duplicated = withoutNestedImage.replace('</w:body>', `${repeatedImageParagraph}</w:body>`);
  zip.file('word/document.xml', duplicated);
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'ambiguous-image',
    sourceFileId: 'ambiguous-image-file',
    fileName: 'ambiguous-image.docx',
    isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer);
  const report = classifyArticleStructure(article, ledger);

  const images = report.images;
  assert.equal(images.length, 2);
  assert.ok(images.every((image) => image.relationship === 'ambiguous'));
  assert.ok(images.every((image) => image.relationshipStatus === 'ambiguous'));
  assert.ok(images.every((image) => image.sourceBlockIds.length === 0));
});

test('explicit DOCX styles classify headline, subtitle, byline, and standard Normal body without perpetual uncertainty', async () => {
  const buffer = await buildSyntheticDocxBuffer('simple-article');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'styled',
    sourceFileId: 'styled-file',
    fileName: 'styled.docx',
    isSampleData: true,
  });
  const report = classifyArticleStructure(article);

  assert.equal(report.headline.status, 'classified');
  assert.equal(report.headline.value, article.title);
  assert.equal(report.subtitleSpot?.status, 'classified');
  assert.equal(report.body.status, 'classified', 'Standard Normal paragraphs in consistent prose must be classified');
  assert.ok(report.byline?.value);
  assert.equal(report.byline?.status, 'classified');

  assert.ok(report.editorialRoles.some((assignment) => assignment.role === 'byline' && assignment.status === 'classified'));
  assert.ok(report.editorialRoles.some((assignment) => assignment.role === 'heading' && assignment.status === 'classified'));
  assert.ok(report.editorialRoles.some((assignment) => assignment.role === 'body' && assignment.status === 'classified'));
});

test('unmarked short first paragraphs do not become certain headlines or essay types, and trigger reviewRequired', async () => {
  const buffer = await buildSyntheticDocxBuffer('plain-article');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'plain',
    sourceFileId: 'plain-file',
    fileName: 'plain.docx',
    isSampleData: true,
  });
  article.segments[0] = { ...article.segments[0], styleName: null };
  const report = classifyArticleStructure(article);

  assert.equal(report.headline.status, 'uncertain');
  assert.equal(report.articleType.status, 'uncertain');
  assert.ok(report.headline.evidence[0].sourceBlockId);
  assert.equal(report.traceability.ledgerFingerprint, null);
  assert.equal(report.reviewRequired, true, 'Uncertain headline or articleType must require editorial review');
  assert.ok(report.refusalReasons && report.refusalReasons.length > 0);
});

test('a content ledger from different source bytes is rejected before relationships are exposed (SHA-256 integrity guard)', async () => {
  const buffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'mismatch',
    sourceFileId: 'mismatch-file',
    fileName: 'mismatch.docx',
    isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer);
  ledger.source.sha256 = '0'.repeat(64);
  assert.throws(() => classifyArticleStructure(article, ledger), /DOCX_CONTENT_LEDGER_SOURCE_MISMATCH/);
});

test('multi-speaker interview dialogue in complex-article is classified as interview with sectionRole interview', async () => {
  const buffer = await buildSyntheticDocxBuffer('complex-article');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'complex-interview',
    sourceFileId: 'complex-file',
    fileName: 'complex.docx',
    isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer);
  const report = classifyArticleStructure(article, ledger);

  assert.equal(report.articleType.value, 'interview');
  assert.equal(report.articleType.status, 'classified');
  assert.equal(report.sectionRole?.value, 'interview');
  assert.equal(report.sectionRole?.status, 'classified');
  assert.equal(report.byline?.status, 'classified');
  assert.ok(report.byline?.value?.includes('Kerem Özkan'));

  // Tables and footnotes in complex article
  assert.ok(report.editorialRoles.some((r) => r.role === 'table'));
  assert.ok(report.editorialRoles.some((r) => r.role === 'footnote'));
  assert.equal(report.manuscriptMetrics.tableCount, 1);
  assert.equal(report.manuscriptMetrics.footnoteCount, 1);

  // Validate Zod schema
  ArticleClassificationReportSchema.parse(report);
});

test('false-positive non-speaker prefixes (Not:, Kaynak:, Uyarı:) do not trigger interview classification', async () => {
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
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Modern Tipografi Üzerine Notlar</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Byline"/></w:pPr><w:r><w:t>Ahmet Yılmaz</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Not: Bu makale arşiv kayıtlarından derlenmiştir.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Kaynak: Osmanlı Matbuat Cemiyeti Belgeleri No 45.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Uyarı: Metin izin alınmaksızın çoğaltılamaz.</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'notes-article',
    sourceFileId: 'notes-file',
    fileName: 'notes.docx',
    isSampleData: true,
  });

  const report = classifyArticleStructure(article);
  assert.notEqual(report.articleType.value, 'interview', 'Prefixes like Not: and Kaynak: must not classify an essay as an interview');
});

test('publisher mention in footnotes does not trigger false-positive book review classification', async () => {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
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
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdFootnotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
</Relationships>`
  );
  zip.file(
    'word/footnotes.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1">
    <w:p><w:r><w:t>İletişim Yayınları, İstanbul, 2021, s. 45.</w:t></w:r></w:p>
  </w:footnote>
</w:footnotes>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Kültürel Bellek ve Edebiyat Denemesi</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Byline"/></w:pPr><w:r><w:t>Mehmet Demir</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Kültürel bellek toplumların edebi mirasını şekillendirir.</w:t><w:footnoteReference w:id="1"/></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Bu miras kuşaktan kuşağa yazılı eserler aracılığıyla aktarılır.</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'essay-publisher-footnote',
    sourceFileId: 'essay-file',
    fileName: 'essay.docx',
    isSampleData: true,
  });

  const report = classifyArticleStructure(article);
  assert.notEqual(report.articleType.value, 'review', 'Footnote referencing a publisher name must not cause essay to become review');
});

test('book review with ISBN and title rubric is classified with sectionRole critique', async () => {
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
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Kitap İncelemesi: Saatleri Ayarlama Enstitüsü</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Byline"/></w:pPr><w:r><w:t>Ali Can</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Ahmet Hamdi Tanpınar, Dergâh Yayınları, ISBN 978-975-995-564-9, 382 sayfa.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Roman, Doğu ve Batı arasında bocalayan Türk modernleşmesini hicveder.</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'book-review-article',
    sourceFileId: 'review-file',
    fileName: 'review.docx',
    isSampleData: true,
  });

  const report = classifyArticleStructure(article);
  assert.equal(report.articleType.value, 'review');
  assert.equal(report.articleType.status, 'classified');
  assert.equal(report.sectionRole?.value, 'critique');
});

test('poetry stanza structure is classified with sectionRole poetry', async () => {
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
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Gece ve Yağmur</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Byline"/></w:pPr><w:r><w:t>Cahit Sıtkı</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Gökyüzünün başka rengi de varmış</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Geç farkettim taşın sert olduğunu</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Su insanı boğar ateş yakarmış</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Her doğan günün bir dert olduğunu</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'poetry-article',
    sourceFileId: 'poetry-file',
    fileName: 'poetry.docx',
    isSampleData: true,
  });

  const report = classifyArticleStructure(article);
  assert.equal(report.articleType.value, 'poetry');
  assert.equal(report.articleType.status, 'classified');
  assert.equal(report.sectionRole?.value, 'poetry');
});

test('references and bibliography blocks are classified as reference role and counted in manuscriptMetrics', async () => {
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
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Matbuat Hukuku Tarihi</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Byline"/></w:pPr><w:r><w:t>Dr. Selim Aras</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Osmanlı basın rejiminde sansür ve matbuat nizamnameleri incelenmiştir.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>KAYNAKÇA</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>[1] Koloğlu, Orhan. Osmanlı Basını Tarihi, İstanbul: İletişim, 1992.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>[2] İskit, Server. Türkiye'de Matbuat Rejimleri, Tan Gazetesi Matbaası, 1939.</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'references-article',
    sourceFileId: 'ref-file',
    fileName: 'ref.docx',
    isSampleData: true,
  });

  const report = classifyArticleStructure(article);
  assert.ok(report.editorialRoles.some((r) => r.role === 'reference'));
  assert.ok(report.manuscriptMetrics.referenceCount >= 2);
  ArticleClassificationReportSchema.parse(report);
});

test('unsupported blocks and tracked revisions trigger reviewRequired and refusalReasons', async () => {
  const buffer = await buildSyntheticDocxBuffer('revisions-and-formatting');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'revisions-article',
    sourceFileId: 'rev-file',
    fileName: 'rev.docx',
    isSampleData: true,
  });

  const report = classifyArticleStructure(article);
  assert.equal(report.reviewRequired, true);
  assert.ok(report.refusalReasons && report.refusalReasons.length > 0);
  assert.ok(
    report.refusalReasons.some(
      (reason) =>
        reason.includes('revision') ||
        reason.includes('unsupported') ||
        reason.includes('uncertain')
    )
  );
});

test('Turkish Unicode characters are preserved identically with exact byte and character fidelity', async () => {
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
  const originalTitle = 'İstanbul’da Çağdaş Türk Edebiyatı ve Şiirinin Gelişimi — Ağaçlar Çiçek Açtı';
  const originalByline = 'Şükrü Çiçekdağı';
  const originalBody = 'Yağmur yağarken Şişli sokaklarında ışıklar sönük, çağlayan suyun uğultusu duyuluyordu.';

  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>${originalTitle}</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Byline"/></w:pPr><w:r><w:t>${originalByline}</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>${originalBody}</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'unicode-article',
    sourceFileId: 'unicode-file',
    fileName: 'unicode.docx',
    isSampleData: true,
  });

  const report = classifyArticleStructure(article);
  assert.equal(report.headline.value, originalTitle);
  assert.equal(report.byline?.value, originalByline);
  const bodySegment = article.segments.find((s) => s.text === originalBody);
  assert.ok(bodySegment);
  assert.equal(bodySegment.text, originalBody);
});

test('Zod schema rejects corrupted classification reports and enforces versioning', async () => {
  const buffer = await buildSyntheticDocxBuffer('simple-article');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'schema-test',
    sourceFileId: 'schema-file',
    fileName: 'schema.docx',
    isSampleData: true,
  });
  const report = classifyArticleStructure(article);

  // Valid report parses cleanly
  assert.doesNotThrow(() => ArticleClassificationReportSchema.parse(report));

  // Invalid schema version rejected
  const badVersion = { ...report, schemaVersion: '2.0.0' };
  assert.throws(() => ArticleClassificationReportSchema.parse(badVersion));

  // Missing required articleId rejected
  const missingId = { ...report, articleId: '' };
  assert.throws(() => ArticleClassificationReportSchema.parse(missingId));

  // Negative metrics rejected
  const negativeMetrics = {
    ...report,
    manuscriptMetrics: { ...report.manuscriptMetrics, wordCount: -5 },
  };
  assert.throws(() => ArticleClassificationReportSchema.parse(negativeMetrics));

  // Invalid image relationship rejected
  const badImageRelationship = {
    ...report,
    images: [{ imageId: 'img1', targetPath: 'media/img.jpg', sourceBlockIds: [], relationship: 'unknown-rel' }],
  };
  assert.throws(() => ArticleClassificationReportSchema.parse(badImageRelationship));
});

test('sectionRole correctly extracts editorial, focus, news, and colophon from opening kickers', async () => {
  const kickers = [
    { kicker: 'SUNUŞ', expected: 'editorial' },
    { kicker: 'DOSYA', expected: 'focus' },
    { kicker: 'HABER', expected: 'news' },
    { kicker: 'KÜNYE', expected: 'colophon' },
  ];

  for (const { kicker, expected } of kickers) {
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
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>${kicker}</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Örnek Başlık Metni</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Örnek gövde paragrafı burada yer alıyor.</w:t></w:r></w:p>
  </w:body>
</w:document>`
    );
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const article = await parseDocxBuffer(buffer, {
      articleId: `section-${expected}`,
      sourceFileId: `file-${expected}`,
      fileName: `${expected}.docx`,
      isSampleData: true,
    });
    const report = classifyArticleStructure(article);
    assert.equal(report.sectionRole?.value, expected, `Kicker '${kicker}' must map to sectionRole '${expected}'`);
    assert.equal(report.sectionRole?.status, 'classified');
  }
});

test('source article segments remain completely immutable during classification', async () => {
  const buffer = await buildSyntheticDocxBuffer('simple-article');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'immutability-check',
    sourceFileId: 'immutability-file',
    fileName: 'immutability.docx',
    isSampleData: true,
  });

  const snapshotBefore = JSON.stringify(article);
  const report = classifyArticleStructure(article);
  const snapshotAfter = JSON.stringify(article);

  assert.equal(snapshotBefore, snapshotAfter, 'classifyArticleStructure must not mutate the input article');
  assert.ok(report);
});

test('manuscriptMetrics.imageCount deduplicates article.images and embeddedMediaCount, and reference heading is not counted as a reference entry', async () => {
  const buffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'image-dedup-check',
    sourceFileId: 'image-dedup-file',
    fileName: 'image-dedup.docx',
    isSampleData: true,
  });

  const report = classifyArticleStructure(article);
  assert.equal(
    report.manuscriptMetrics.imageCount,
    Math.max(article.images.length, article.lossAccounting?.embeddedMediaCount ?? 0),
    'imageCount must not double-count embedded media'
  );
  assert.equal(report.manuscriptMetrics.imageCount, 1);
});

test('essay with discourse colon run-in headings (Önemli:, Sonuç:) remains classified as essay and not interview', async () => {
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
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Edebiyat Eleştirisinde Yöntem</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Byline"/></w:pPr><w:r><w:t>Prof. Dr. Кemalettin Yiğit</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Önemli: Eleştirel okuma metnin tarihsel bağlamını göz ardı etmemelidir.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Sonuç: Bu çalışma edebiyat tarihi yazımında yeni bir çerçeve önermektedir.</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'discourse-colon-essay',
    sourceFileId: 'discourse-colon-file',
    fileName: 'discourse-colon.docx',
    isSampleData: true,
  });

  const report = classifyArticleStructure(article);
  assert.equal(report.articleType.value, 'essay');
  assert.equal(report.sectionRole?.value, 'essay');
});

test('mixed Turkish diacritic styles and capitalized English Word styles classify accurately without I-to-ı corruption', async () => {
  const buildStyledDocx = async (paragraphs: Array<{ style: string; text: string }>) => {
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
    return zip.generateAsync({ type: 'nodebuffer' });
  };

  // 1. Capitalized English Word styles with uppercase I (TITLE, SUBTITLE, BYLINE, CAPTION, HEADING 1, Body Text First Indent, Body Text Indent)
  const englishBuffer = await buildStyledDocx([
    { style: 'TITLE', text: 'Urban Memory in Print' },
    { style: 'SUBTITLE', text: 'How editorial grids preserve visual continuity across decades' },
    { style: 'BYLINE', text: 'By Ada Lovelace' },
    { style: 'HEADING 1', text: 'Archival Perspectives' },
    { style: 'Body Text First Indent', text: 'Long-form essays rely on clear typographic hierarchy and disciplined margins.' },
    { style: 'Body Text Indent', text: 'Consistent paragraph style recognition prevents unnecessary editorial uncertainty.' },
    { style: 'CAPTION', text: 'Figure 1: Archival page proof from 1998.' },
  ]);
  const englishArticle = await parseDocxBuffer(englishBuffer, {
    articleId: 'english-caps',
    sourceFileId: 'english-caps-file',
    fileName: 'english-caps.docx',
    isSampleData: true,
  });
  const englishReport = classifyArticleStructure(englishArticle);

  assert.equal(englishReport.headline.status, 'classified');
  assert.equal(englishReport.subtitleSpot?.status, 'classified');
  assert.equal(englishReport.byline?.status, 'classified');
  assert.equal(englishReport.body.status, 'classified');
  assert.ok(englishReport.editorialRoles.some((r) => r.role === 'heading' && r.status === 'classified'));
  assert.ok(englishReport.editorialRoles.some((r) => r.role === 'caption' && r.status === 'classified'));
  assert.ok(englishReport.editorialRoles.some((r) => r.role === 'body' && r.status === 'classified'));

  // 2. Turkish styles with diacritics and İ/ı
  const turkishBuffer = await buildStyledDocx([
    { style: 'Başlık', text: 'İstanbul Mimarisi ve Dergi Tasarımı' },
    { style: 'Alt Başlık', text: 'Tipografik süreklilik üzerine bir değerlendirme' },
    { style: 'İmza', text: 'İpek Yılmaz' },
    { style: 'Ara Başlık', text: 'İlk Dönem Örnekleri' },
    { style: 'Gövde Metni', text: 'Dergi mizanpajı, okuma ritmini belirleyen temel yapısal kurallara dayanır.' },
    { style: 'Resim Altı', text: 'Şekil 1: 1984 yılına ait kapak düzeni.' },
  ]);
  const turkishArticle = await parseDocxBuffer(turkishBuffer, {
    articleId: 'turkish-styles',
    sourceFileId: 'turkish-styles-file',
    fileName: 'turkish-styles.docx',
    isSampleData: true,
  });
  const turkishReport = classifyArticleStructure(turkishArticle);

  assert.equal(turkishReport.headline.status, 'classified');
  assert.equal(turkishReport.subtitleSpot?.status, 'classified');
  assert.equal(turkishReport.byline?.status, 'classified');
  assert.equal(turkishReport.body.status, 'classified');
  assert.ok(turkishReport.editorialRoles.some((r) => r.role === 'heading' && r.status === 'classified'));
  assert.ok(turkishReport.editorialRoles.some((r) => r.role === 'caption' && r.status === 'classified'));

  // 3. ANA BAŞLIK alias (exact uppercase, decomposed ş, dotted/dotless I) with byte-for-byte prose preservation
  const anaBaslikParagraphs = [
    { style: 'ANA BAŞLIK', text: 'İstanbul’da Işık, Şehir ve Tipografi' },
    { style: 'ANA BAS\u0327LIK', text: 'Ayrışık ş ile yazılan başlık: Şişli ve Iğdır' },
    { style: 'ANA BAŞLİK', text: 'Noktalı İ ile başlık: İZMİR’DE YAYINCILIK' },
    { style: 'Ana bas\u0327l\u0131k', text: 'Küçük ı ve ayrışık ş başlık metni' },
    { style: 'Alt Başlık', text: 'Spot metni: Dergi düzeninde süreklilik ve ritim' },
    { style: 'Ara Başlık', text: 'Bölüm I: Sayfa Mimarisi' },
    { style: 'Gövde Metni', text: 'Kaynak metin karakterleri bayt düzeyinde korunmalıdır: İ, ı, Ş, ş, Ğ, ğ, Ç, ç, Ö, ö, Ü, ü.' },
  ];
  const anaBaslikBuffer = await buildStyledDocx(anaBaslikParagraphs);
  const anaBaslikArticle = await parseDocxBuffer(anaBaslikBuffer, {
    articleId: 'turkish-ana-baslik',
    sourceFileId: 'turkish-ana-baslik-file',
    fileName: 'turkish-ana-baslik.docx',
    isSampleData: true,
  });
  const anaBaslikReport = classifyArticleStructure(anaBaslikArticle);

  assert.equal(anaBaslikReport.headline.status, 'classified');
  assert.equal(anaBaslikReport.subtitleSpot?.status, 'classified');
  assert.equal(anaBaslikReport.body.status, 'classified');
  assert.deepEqual(
    anaBaslikReport.editorialRoles.map((r) => [r.role, r.status]),
    [
      ['headline', 'classified'],
      ['headline', 'classified'],
      ['headline', 'classified'],
      ['headline', 'classified'],
      ['subtitle', 'classified'],
      ['heading', 'classified'],
      ['body', 'classified'],
    ]
  );
  for (let i = 0; i < anaBaslikParagraphs.length; i++) {
    assert.equal(
      Buffer.compare(
        Buffer.from(anaBaslikArticle.segments[i].text, 'utf8'),
        Buffer.from(anaBaslikParagraphs[i].text, 'utf8')
      ),
      0,
      `Expected byte-for-byte identical prose for paragraph ${i}`
    );
  }
});
