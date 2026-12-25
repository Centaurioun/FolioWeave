import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import JSZip from 'jszip';
import {
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  type IssueCompositionRequest,
  type StructuredArticle,
} from '../packages/contracts/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildTurkishMultiPageSyntheticPair,
} from '../packages/fixtures/src/index.ts';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/multi-frame.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  CompositionRefusalError,
  composeOverflowSafeV1,
  OVERFLOW_SAFE_V1_PROFILE_REF,
} from '../src/server/overflow-composition-profile.ts';

function sha256(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function buildCustomDocx(bodyInnerXml: string): Promise<Buffer> {
  const base = await buildSyntheticDocxBuffer('plain-article');
  const zip = await JSZip.loadAsync(base);
  const xml = await zip.file('word/document.xml')!.async('string');
  const replaced = xml.replace(/<w:body>[\s\S]*?<\/w:body>/, `<w:body>${bodyInnerXml}</w:body>`);
  assert.notEqual(replaced, xml, 'Expected word/document.xml to contain <w:body>...</w:body>');
  zip.file('word/document.xml', replaced);
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildBaseIdmlBytes(): Promise<Buffer> {
  const pair = await buildTurkishMultiPageSyntheticPair({ planRevision: 1 });
  return pair.baseIdmlBuffer;
}

function pXml(text: string, styleVal?: string): string {
  const pPr = styleVal ? `<w:pPr><w:pStyle w:val="${escapeXml(styleVal)}"/></w:pPr>` : '';
  const run = text.length > 0 ? `<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>` : '';
  return `<w:p>${pPr}${run}</w:p>`;
}

function styleForRole(role: string): string {
  if (role === 'headline' || role === 'heading') return 'ParagraphStyle/Baslik_Ana';
  if (role === 'subtitle' || role === 'byline' || role === 'lead' || role === 'pullQuote' || role === 'caption') {
    return 'ParagraphStyle/Spot_Giris';
  }
  return 'ParagraphStyle/Govde_Metin';
}

async function buildOverflowRequest(input: {
  sourceIdmlBytes: Buffer;
  article: StructuredArticle;
  docxSha256?: string;
  blocksOverride?: IssueCompositionRequest['articles'][number]['blocks'];
}): Promise<IssueCompositionRequest> {
  const idmlSha256 = sha256(input.sourceIdmlBytes);
  const report = await inspectIdmlBuffer(input.sourceIdmlBytes, {
    fileId: 'idml-source-1',
    fileName: 'minimal-valid.idml',
  });
  const activeStory = report.stories.find(
    (story) => story.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable',
  );
  assert.ok(activeStory, 'Expected an active safe-editable story in synthetic IDML');

  const roles = [...new Set(input.article.segments.map((segment) => segment.role))];
  const roleStyleMappings = roles.map((role) => ({
    role,
    paragraphStyleId: styleForRole(role),
  }));

  const blocks = input.blocksOverride ?? input.article.segments.map((segment, orderIndex) => ({
    sourceBlockId: segment.sourceBlockId,
    orderIndex,
    role: segment.role,
    preservationStatus: segment.preservationStatus,
  }));

  const unsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: 'proj-overflow-binding-test',
    idmlSourceFileId: 'idml-source-1',
    idmlSourceSha256: idmlSha256,
    planId: 'plan-overflow-binding-test',
    planVersion: 1,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    articles: [
      {
        articleId: input.article.articleId,
        docxFileId: input.article.sourceFileId,
        docxSha256: input.docxSha256 ?? input.article.sourceSha256,
        targetStoryId: activeStory.storyId,
        roleStyleMappings,
        blocks,
      },
    ],
    idempotencyKey: `overflow-binding-${input.article.articleId}`,
  };

  return {
    ...unsigned,
    proposalDigest: await digestIssueCompositionProposal(unsigned),
  };
}

async function verifyComposedParagraphs(
  composedBuffer: Buffer,
  targetStoryId: string,
  article: StructuredArticle,
): Promise<void> {
  const outputReport = await inspectIdmlBuffer(composedBuffer, {
    fileId: 'composed-out',
    fileName: 'composed-out.idml',
  });
  const story = outputReport.stories.find((candidate) => candidate.storyId === targetStoryId);
  assert.ok(story, `Expected story ${targetStoryId} in composed IDML`);
  const zip = await JSZip.loadAsync(composedBuffer);
  const storyXml = await zip.file(story.filePath)!.async('string');
  const paragraphs = extractStoryParagraphsFromXml(storyXml);
  assert.equal(paragraphs.length, article.segments.length);
  assert.deepEqual(
    paragraphs.map((paragraph) => paragraph.text),
    article.segments.map((segment) => segment.text),
  );
  assert.deepEqual(
    paragraphs.map((paragraph) => paragraph.paragraphStyleId),
    article.segments.map((segment) => styleForRole(segment.role)),
  );
}

test('composeOverflowSafeV1 accepts normal Word drafts with blank spacer paragraphs and Caption styles', async () => {
  const sourceIdmlBytes = await buildBaseIdmlBytes();
  const sourceDocxBytes = await buildCustomDocx([
    '<w:p/>',
    pXml('Boğaziçi Kıyılarında Yeni Mimari İzler', 'Title'),
    pXml('', 'Normal'),
    pXml('Hazırlayan: Deniz Karaca', 'Byline'),
    '<w:p/>',
    pXml('İstanbul silueti boyunca uzanan yapılar, doğal ışık ve taş dokusuyla dengeli bir ritim kurar.', 'Normal'),
    pXml('', 'Normal'),
    pXml('Şekil 1: Kuzguncuk iskelesinden gün batımı görünümü.', 'Caption'),
    '<w:p/>',
  ].join(''));

  const article = await parseDocxBuffer(sourceDocxBytes, {
    articleId: 'art-blank-and-caption',
    sourceFileId: 'docx-blank-and-caption',
    fileName: 'blank-and-caption.docx',
  });

  assert.equal(article.segments.length, 4);
  assert.deepEqual(
    article.segments.map((segment) => segment.role),
    ['headline', 'byline', 'body', 'caption'],
  );

  const request = await buildOverflowRequest({ sourceIdmlBytes, article });
  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes,
  });

  assert.equal(result.paragraphCount, 4);
  assert.equal(result.structuralValidationReport.status, 'passed');
  await verifyComposedParagraphs(result.buffer, request.articles[0]!.targetStoryId, article);
});

test('composeOverflowSafeV1 accepts Word drafts with opening Heading 1 title and short second-paragraph byline', async () => {
  const sourceIdmlBytes = await buildBaseIdmlBytes();
  const sourceDocxBytes = await buildCustomDocx([
    pXml('Anadolu Basınında Tipografi Geleneği', 'Heading1'),
    pXml('Ayşe Yılmaz', 'Normal'),
    pXml('Erken dönem dergilerinde sütun dengesi ve harf aralığı, okuma hızını belirleyen temel ölçütlerdi.', 'Normal'),
    pXml('Arşiv Notları', 'Heading2'),
    pXml('Kurşun dizgiden sayısal mizanpaja geçerken temel oranlar korunmaya devam etti.', 'Normal'),
  ].join(''));

  const article = await parseDocxBuffer(sourceDocxBytes, {
    articleId: 'art-heading1-byline',
    sourceFileId: 'docx-heading1-byline',
    fileName: 'heading1-byline.docx',
  });

  assert.deepEqual(
    article.segments.map((segment) => segment.role),
    ['headline', 'byline', 'body', 'heading', 'body'],
  );

  const request = await buildOverflowRequest({ sourceIdmlBytes, article });
  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes,
  });

  assert.equal(result.paragraphCount, 5);
  assert.equal(result.structuralValidationReport.status, 'passed');
  await verifyComposedParagraphs(result.buffer, request.articles[0]!.targetStoryId, article);
});

test('composeOverflowSafeV1 accepts Word drafts with unstyled opening title, blank spacers, and short second-paragraph byline', async () => {
  const sourceIdmlBytes = await buildBaseIdmlBytes();
  const sourceDocxBytes = await buildCustomDocx([
    '<w:p/>',
    pXml('Kış Sayısı Editör Mektubu'),
    '<w:p/>',
    pXml('Hazırlayan: Kerem Arslan'),
    pXml('Bu sayıda kent belleği, matbaa kültürü ve çağdaş görsel anlatım üzerine uzun soluklu dosyalar yer alıyor.'),
  ].join(''));

  const article = await parseDocxBuffer(sourceDocxBytes, {
    articleId: 'art-unstyled-opener',
    sourceFileId: 'docx-unstyled-opener',
    fileName: 'unstyled-opener.docx',
  });

  assert.deepEqual(
    article.segments.map((segment) => segment.role),
    ['headline', 'byline', 'body'],
  );

  const request = await buildOverflowRequest({ sourceIdmlBytes, article });
  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes,
  });

  assert.equal(result.paragraphCount, 3);
  assert.equal(result.structuralValidationReport.status, 'passed');
  await verifyComposedParagraphs(result.buffer, request.articles[0]!.targetStoryId, article);
});

test('composeOverflowSafeV1 refuses when persisted article.segments text diverges from sourceDocxBytes', async () => {
  const sourceIdmlBytes = await buildBaseIdmlBytes();
  const sourceDocxBytes = await buildCustomDocx([
    pXml('Özgün Başlık', 'Heading1'),
    pXml('Özgün gövde metni burada yer alır.', 'Normal'),
  ].join(''));

  const article = await parseDocxBuffer(sourceDocxBytes, {
    articleId: 'art-tampered-segment',
    sourceFileId: 'docx-tampered-segment',
    fileName: 'tampered-segment.docx',
  });

  const tamperedArticle: StructuredArticle = {
    ...article,
    segments: article.segments.map((segment, index) =>
      index === 1 ? { ...segment, text: 'Değiştirilmiş sahte gövde metni.' } : segment,
    ),
  };

  const request = await buildOverflowRequest({ sourceIdmlBytes, article: tamperedArticle });

  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request,
        sourceIdmlBytes,
        article: tamperedArticle,
        sourceDocxBytes,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH',
  );
});

test('composeOverflowSafeV1 refuses when sourceDocxBytes SHA-256 diverges from article.sourceSha256 and item.docxSha256', async () => {
  const sourceIdmlBytes = await buildBaseIdmlBytes();
  const originalDocxBytes = await buildCustomDocx([
    pXml('İlk Taslak Başlığı', 'Heading1'),
    pXml('İlk taslak gövde metni.', 'Normal'),
  ].join(''));
  const differentDocxBytes = await buildCustomDocx([
    pXml('Farklı Taslak Başlığı', 'Heading1'),
    pXml('Farklı taslak gövde metni.', 'Normal'),
  ].join(''));

  const article = await parseDocxBuffer(originalDocxBytes, {
    articleId: 'art-sha-mismatch',
    sourceFileId: 'docx-sha-mismatch',
    fileName: 'sha-mismatch.docx',
  });
  const request = await buildOverflowRequest({ sourceIdmlBytes, article });

  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request,
        sourceIdmlBytes,
        article,
        sourceDocxBytes: differentDocxBytes,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_SOURCE_ARTICLE_IDENTITY_MISMATCH',
  );
});

test('composeOverflowSafeV1 refuses when item.blocks diverges from article.segments', async () => {
  const sourceIdmlBytes = await buildBaseIdmlBytes();
  const sourceDocxBytes = await buildCustomDocx([
    pXml('Başlık Satırı', 'Heading1'),
    pXml('Gövde paragrafı.', 'Normal'),
  ].join(''));

  const article = await parseDocxBuffer(sourceDocxBytes, {
    articleId: 'art-item-blocks-mismatch',
    sourceFileId: 'docx-item-blocks-mismatch',
    fileName: 'item-blocks-mismatch.docx',
  });

  const mismatchedBlocks = article.segments.map((segment, orderIndex) => ({
    sourceBlockId: segment.sourceBlockId,
    orderIndex,
    role: orderIndex === 0 ? ('body' as const) : segment.role,
    preservationStatus: segment.preservationStatus,
  }));

  const request = await buildOverflowRequest({
    sourceIdmlBytes,
    article,
    blocksOverride: mismatchedBlocks,
  });

  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request,
        sourceIdmlBytes,
        article,
        sourceDocxBytes,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH',
  );
});

test('composeOverflowSafeV1 still refuses DOCX containing unsupported constructs', async () => {
  const sourceIdmlBytes = await buildBaseIdmlBytes();
  const sourceDocxBytes = await buildCustomDocx([
    pXml('Denklem İçeren Taslak', 'Heading1'),
    '<w:sdt><w:sdtContent><w:p><w:r><w:t>Korumalı içerik</w:t></w:r></w:p></w:sdtContent></w:sdt>',
  ].join(''));

  const article = await parseDocxBuffer(sourceDocxBytes, {
    articleId: 'art-unsupported-construct',
    sourceFileId: 'docx-unsupported-construct',
    fileName: 'unsupported-construct.docx',
  });
  const request = await buildOverflowRequest({ sourceIdmlBytes, article });

  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request,
        sourceIdmlBytes,
        article,
        sourceDocxBytes,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_UNSUPPORTED_DOCX_CONTENT',
  );
});
