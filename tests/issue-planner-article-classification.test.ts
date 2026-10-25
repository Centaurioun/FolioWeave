import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { classifyArticleStructure } from '../packages/issue-planner/src/article-classification.ts';

test('classification reports conservative field coverage and source block evidence', async () => {
  const buffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'classification-fixture', sourceFileId: 'docx-fixture',
    fileName: 'classification-fixture.docx', isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer, {
    articleId: article.articleId, sourceFileId: article.sourceFileId,
    fileName: article.sourceFileName,
  });

  const report = classifyArticleStructure(article, ledger);

  assert.equal(report.articleId, article.articleId);
  assert.equal(report.source.sha256, article.sourceSha256);
  assert.equal(report.coverage.totalFields, 7);
  assert.ok(report.coverage.percent >= 0 && report.coverage.percent <= 100);
  assert.equal(report.coverage.totalSourceBlocks, article.segments.length);
  assert.ok(report.coverage.sourceBlockPercent >= 0 && report.coverage.sourceBlockPercent <= 100);
  assert.ok(report.fields.headline.evidence.length > 0);
  assert.ok(report.fields.images.evidence.length > 0);
  assert.ok(report.fields.captions.evidence.length > 0);
  assert.equal(report.fields.images.status, 'uncertain', 'a reused image path linked from multiple blocks must not imply a unique source relationship');
  assert.equal(report.fields.images.value?.[0].relationshipStatus, 'ambiguous');
  assert.deepEqual(report.fields.images.value?.[0].sourceBlockIds, ['block-5']);
  assert.equal(report.fields.captions.status, 'classified', 'ledger caption candidate remains linked to its image source block');
  assert.ok(report.fields.headline.evidence[0].sourceBlockId.startsWith('block-'));
  assert.ok(report.fields.headline.evidence[0].ledgerBlockId?.startsWith('docx:block:'));
  assert.ok(report.fields.articleType.evidence.length > 0, 'rule-based type candidates identify the triggering source blocks');
  assert.ok(report.uncertainty.length > 0, 'fallback and unsupported structures remain explicitly uncertain');
  assert.equal(report.traceability.sourceByteSha256, ledger.source.sha256);
  assert.equal(report.traceability.sourceTextSha256, ledger.fingerprints.sourceTextSha256);
  const footnoteRole = report.fields.editorialRoles.value?.find((item) => item.role === 'footnote');
  assert.ok(footnoteRole?.evidence[0].parentSourceBlockId, 'footnote source relationship is retained in the report');
});

test('unique image relationships expose the exact legacy source block', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const xml = await zip.file('word/document.xml')!.async('string');
  const nestedImage = '<w:drawing><a:blip r:embed="rIdPic"/></w:drawing>';
  const lastImageIndex = xml.lastIndexOf(nestedImage);
  assert.notEqual(lastImageIndex, -1);
  zip.file('word/document.xml', `${xml.slice(0, lastImageIndex)}${xml.slice(lastImageIndex + nestedImage.length)}`);
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'unique-image', sourceFileId: 'unique-image-file', fileName: 'unique-image.docx', isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer);
  const report = classifyArticleStructure(article, ledger);

  assert.equal(report.fields.images.value?.length, 1);
  assert.equal(report.fields.images.value?.[0].relationshipStatus, 'linked');
  assert.deepEqual(report.fields.images.value?.[0].sourceBlockIds, ['block-5']);
});

test('ledger-unlinked image targets remain visible without inventing a source block', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const rels = await zip.file('word/_rels/document.xml.rels')!.async('string');
  zip.file('word/_rels/document.xml.rels', rels.replace(
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/kapak.png"',
    'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="media/kapak.png"'
  ));
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(buffer, {
    articleId: 'unlinked-image', sourceFileId: 'unlinked-image-file', fileName: 'unlinked-image.docx', isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer);
  const report = classifyArticleStructure(article, ledger);

  assert.equal(report.fields.images.value?.[0].relationshipStatus, 'unlinked');
  assert.deepEqual(report.fields.images.value?.[0].sourceBlockIds, []);
});

test('duplicate identical media blocks with no unique projection are ambiguous, not unlinked', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('fidelity-ledger'));
  const xml = await zip.file('word/document.xml')!.async('string');
  const repeatedImageParagraph = '<w:p><w:r><w:drawing><a:blip r:embed="rIdPic"/></w:drawing><w:t>Şekil 1: Görsel altı.</w:t></w:r></w:p>';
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
    articleId: 'ambiguous-image', sourceFileId: 'ambiguous-image-file', fileName: 'ambiguous-image.docx', isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer);
  const report = classifyArticleStructure(article, ledger);

  const images = report.fields.images.value ?? [];
  assert.equal(images.length, 2);
  assert.ok(images.every((image) => image.relationshipStatus === 'ambiguous'));
  assert.ok(images.every((image) => image.sourceBlockIds.length === 0));
});

test('explicit DOCX styles classify headline and subtitle while generic Normal paragraphs remain uncertain', async () => {
  const buffer = await buildSyntheticDocxBuffer('simple-article');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'styled', sourceFileId: 'styled-file', fileName: 'styled.docx', isSampleData: true,
  });
  const report = classifyArticleStructure(article);

  assert.equal(report.fields.headline.status, 'classified');
  assert.equal(report.fields.subtitleSpot.status, 'classified');
  assert.equal(report.fields.body.status, 'uncertain');
  assert.equal(report.fields.headline.value, article.title);
  assert.ok(report.fields.editorialRoles.value?.some((assignment) => assignment.role === 'byline' && assignment.status === 'classified'));
  assert.ok(report.fields.editorialRoles.value?.some((assignment) => assignment.role === 'heading' && assignment.status === 'classified'));
});

test('unmarked short first paragraphs do not become certain headlines or essay types', async () => {
  const buffer = await buildSyntheticDocxBuffer('plain-article');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'plain', sourceFileId: 'plain-file', fileName: 'plain.docx', isSampleData: true,
  });
  article.segments[0] = { ...article.segments[0], styleName: null };
  // The existing parser assigns an order/length fallback headline and essay default.
  // This report must surface them as uncertain candidates instead of promoting them.
  const report = classifyArticleStructure(article);

  assert.equal(report.fields.headline.status, 'uncertain');
  assert.equal(report.fields.articleType.status, 'uncertain');
  assert.ok(report.fields.headline.evidence[0].sourceBlockId);
  assert.equal(report.traceability.ledgerFingerprint, null);
  assert.equal(report.coverage.uncertainFields + report.coverage.notFoundFields, 7 - report.coverage.classifiedFields);
});

test('a content ledger from different source bytes is rejected before relationships are exposed', async () => {
  const buffer = await buildSyntheticDocxBuffer('fidelity-ledger');
  const article = await parseDocxBuffer(buffer, {
    articleId: 'mismatch', sourceFileId: 'mismatch-file', fileName: 'mismatch.docx', isSampleData: true,
  });
  const ledger = await buildDocxContentLedger(buffer);
  ledger.source.sha256 = '0'.repeat(64);
  assert.throws(() => classifyArticleStructure(article, ledger), /DOCX_CONTENT_LEDGER_SOURCE_MISMATCH/);
});
