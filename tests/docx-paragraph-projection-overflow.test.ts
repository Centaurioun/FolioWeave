import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import JSZip from 'jszip';
import {
  buildDocxContentLedger,
  parseDocxBuffer,
  projectDocxLedgerParagraphs,
} from '../packages/docx-core/src/index.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import {
  digestIssueCompositionProposal,
  type IssueCompositionRequest,
} from '../packages/contracts/src/composition.ts';
import type { StructuredArticle } from '../packages/contracts/src/docx.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/multi-frame.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  composeOverflowSafeV1,
  CompositionRefusalError,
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

async function buildWordDocxFromBodyXml(
  bodyInnerXml: string,
  extraEntries: Record<string, string> = {}
): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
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
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    ${bodyInnerXml}
    <w:sectPr/>
  </w:body>
</w:document>`
  );
  for (const [entryPath, content] of Object.entries(extraEntries)) {
    zip.file(entryPath, content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

function p(text: string, style?: string): string {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${escapeXml(style)}"/></w:pPr>` : '';
  return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

function styleForRole(role: string): string {
  if (role === 'headline' || role === 'heading') {
    return 'ParagraphStyle/Baslik_Ana';
  }
  if (role === 'subtitle' || role === 'byline' || role === 'lead' || role === 'pullQuote') {
    return 'ParagraphStyle/Spot_Giris';
  }
  return 'ParagraphStyle/Govde_Metin';
}

async function buildOverflowRequestForArticle(
  article: StructuredArticle,
  sourceIdmlBytes: Buffer,
  targetStoryId = 'u201'
): Promise<IssueCompositionRequest> {
  const roles = [...new Set(article.segments.map((segment) => segment.role))];
  const unsigned = {
    schemaVersion: SCHEMA_VERSION,
    projectId: 'proj-projection-test',
    idmlSourceFileId: 'file-idml-base',
    idmlSourceSha256: sha256(sourceIdmlBytes),
    planId: 'plan-projection-test',
    planVersion: 1,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    articles: [
      {
        articleId: article.articleId,
        docxFileId: article.sourceFileId,
        docxSha256: article.sourceSha256,
        targetStoryId,
        roleStyleMappings: roles.map((role) => ({
          role,
          paragraphStyleId: styleForRole(role),
        })),
        blocks: article.segments.map((segment, orderIndex) => ({
          sourceBlockId: segment.sourceBlockId,
          orderIndex,
          role: segment.role,
          preservationStatus: segment.preservationStatus,
        })),
      },
    ],
    idempotencyKey: `projection-test-${article.articleId}`,
  };
  return {
    ...unsigned,
    proposalDigest: await digestIssueCompositionProposal(unsigned),
  };
}

test('paired ingest and overflow-safe-v1 succeed on Word draft with blank spacer paragraphs, opening Heading 1, short byline, and Caption', async () => {
  const docxBytes = await buildWordDocxFromBodyXml([
    '<w:p/>',
    p('Kent Arşivinde Yeni Baskı Disiplini', 'Heading1'),
    '<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:p>',
    p('Hazırlayan: Deniz Kaya', 'Normal'),
    p('1. Bölüm Başlığı', 'Heading2'),
    p('İlk gövde paragrafı Türkçe karakterlerle birlikte akış testi için hazırlanmıştır.', 'Normal'),
    '<w:p/>',
    p('Şekil 1: Arşivden örnek sayfa görüntüsü.', 'Caption'),
  ].join('\n'));

  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-word-draft-1',
    sourceFileId: 'file-docx-1',
    fileName: 'normal-word-draft.docx',
  });
  const ledger = await buildDocxContentLedger(docxBytes, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: article.sourceFileName,
  });
  const projection = projectDocxLedgerParagraphs(ledger.blocks);

  // Raw ledger preserves every w:p block and records omitted empty paragraph count
  assert.equal(ledger.blocks.length, 8);
  assert.equal(ledger.accounting.blockCount, 8);
  assert.equal(ledger.accounting.emptyParagraphCount, 3);
  assert.equal(projection.omittedEmptyParagraphCount, 3);

  // Exact agreement between ingest segments and projected ledger blocks
  assert.equal(projection.blocks.length, article.segments.length);
  assert.deepEqual(
    article.segments.map((s) => [s.sourceBlockId, s.orderIndex, s.role, s.headingLevel]),
    [
      ['block-1', 0, 'headline', 1],
      ['block-2', 1, 'byline', null],
      ['block-3', 2, 'heading', 2],
      ['block-4', 3, 'body', null],
      ['block-5', 4, 'caption', null],
    ]
  );
  assert.deepEqual(
    projection.blocks.map((b) => [b.segmentBlockId, b.orderIndex, b.role, b.headingLevel]),
    article.segments.map((s) => [s.sourceBlockId, s.orderIndex, s.role, s.headingLevel])
  );

  // Paired overflow-safe-v1 composition succeeds end-to-end
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes);
  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes: docxBytes,
  });

  assert.equal(result.structuralValidationReport.status, 'passed');
  assert.equal(result.paragraphCount, article.segments.length);
  assert.ok(result.buffer.byteLength > 0);

  const outputReport = await inspectIdmlBuffer(result.buffer, {
    fileId: 'composed-out-1',
    fileName: 'composed-out-1.idml',
  });
  const composedStory = outputReport.stories.find((story) => story.storyId === request.articles[0]!.targetStoryId);
  assert.ok(composedStory, 'Expected composed target story in output IDML');
  const composedZip = await JSZip.loadAsync(result.buffer);
  const composedStoryXml = await composedZip.file(composedStory.filePath)!.async('string');
  const composedParagraphs = extractStoryParagraphsFromXml(composedStoryXml);
  assert.deepEqual(
    composedParagraphs.map((paragraph) => paragraph.text),
    article.segments.map((segment) => segment.text)
  );
});

test('paired ingest and overflow-safe-v1 succeed on unstyled opening title, short second-paragraph byline, and later Heading 1', async () => {
  const docxBytes = await buildWordDocxFromBodyXml([
    p('Mizanpajda Sessiz Dönüşüm'),
    '<w:p/>',
    p('Ayşe Yılmaz'),
    '<w:p/>',
    p('Bölüm Bir: Tarihsel Arka Plan', 'Heading1'),
    p('İkinci paragraftan sonra gelen gövde metni normal olarak işlenmelidir.'),
  ].join('\n'));

  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-unstyled-title',
    sourceFileId: 'file-docx-2',
    fileName: 'unstyled-draft.docx',
  });
  const ledger = await buildDocxContentLedger(docxBytes, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: article.sourceFileName,
  });
  const projection = projectDocxLedgerParagraphs(ledger.blocks);

  assert.equal(ledger.accounting.emptyParagraphCount, 2);
  assert.deepEqual(
    article.segments.map((s) => [s.sourceBlockId, s.orderIndex, s.role, s.headingLevel]),
    [
      ['block-1', 0, 'headline', 1],
      ['block-2', 1, 'byline', null],
      ['block-3', 2, 'heading', 1],
      ['block-4', 3, 'body', null],
    ]
  );
  assert.deepEqual(
    projection.blocks.map((b) => [b.segmentBlockId, b.orderIndex, b.role, b.headingLevel]),
    article.segments.map((s) => [s.sourceBlockId, s.orderIndex, s.role, s.headingLevel])
  );

  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes);
  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes: docxBytes,
  });

  assert.equal(result.structuralValidationReport.status, 'passed');
  assert.equal(result.paragraphCount, 4);
});

test('paired ingest and overflow-safe-v1 agree across all supported paragraph roles with interspersed blank paragraphs', async () => {
  const docxBytes = await buildWordDocxFromBodyXml([
    '<w:p/>',
    p('Ana Başlık', 'Title'),
    p('Alt Başlık Metni', 'Subtitle'),
    '<w:p/>',
    p('Yazar Adı', 'Byline'),
    p('Giriş spot paragrafı okuru metne hazırlar.', 'Lead'),
    p('Ara Başlık', 'Heading2'),
    p('Gövde metni burada başlar ve devam eder.', 'Normal'),
    '<w:p/>',
    p('“Öne çıkarılmış alıntı cümlesi.”', 'Quote'),
    p('Resim altı açıklaması.', 'Caption'),
  ].join('\n'));

  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-all-roles',
    sourceFileId: 'file-docx-3',
    fileName: 'all-roles.docx',
  });
  const ledger = await buildDocxContentLedger(docxBytes, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: article.sourceFileName,
  });
  const projection = projectDocxLedgerParagraphs(ledger.blocks);

  assert.equal(ledger.blocks.length, 11);
  assert.equal(ledger.accounting.emptyParagraphCount, 3);
  assert.deepEqual(
    projection.blocks.map((b) => [b.segmentBlockId, b.orderIndex, b.role, b.headingLevel, b.text]),
    article.segments.map((s) => [s.sourceBlockId, s.orderIndex, s.role, s.headingLevel, s.text])
  );
  assert.deepEqual(
    article.segments.map((s) => s.role),
    ['headline', 'subtitle', 'byline', 'lead', 'heading', 'body', 'pullQuote', 'caption']
  );

  // Verify representationSha256 depends only on representation (version, normalization, blocks, notes, unsupportedConstructs)
  const expectedRepresentationSha256 = sha256(
    JSON.stringify({
      version: ledger.version,
      normalization: ledger.normalization,
      blocks: ledger.blocks,
      notes: ledger.notes,
      unsupportedConstructs: ledger.unsupportedConstructs,
    })
  );
  assert.equal(ledger.fingerprints.representationSha256, expectedRepresentationSha256);

  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes);
  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes: docxBytes,
  });

  assert.equal(result.structuralValidationReport.status, 'passed');
  assert.equal(result.paragraphCount, 8);
});

test('composeOverflowSafeV1 still refuses tampered block count, sourceBlockId, orderIndex, or role with OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH', async () => {
  const docxBytes = await buildWordDocxFromBodyXml([
    p('Başlık', 'Heading1'),
    '<w:p/>',
    p('Gövde metni paragrafı.', 'Normal'),
  ].join('\n'));
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-tamper-check',
    sourceFileId: 'file-docx-4',
    fileName: 'tamper.docx',
  });
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const baseRequest = await buildOverflowRequestForArticle(article, sourceIdmlBytes);

  const cases: Array<{ label: string; mutate: (req: IssueCompositionRequest) => IssueCompositionRequest }> = [
    {
      label: 'mismatched block count',
      mutate: (req) => ({
        ...req,
        articles: [{ ...req.articles[0]!, blocks: req.articles[0]!.blocks.slice(0, 1) }],
      }),
    },
    {
      label: 'mismatched sourceBlockId',
      mutate: (req) => ({
        ...req,
        articles: [
          {
            ...req.articles[0]!,
            blocks: req.articles[0]!.blocks.map((b, i) =>
              i === 1 ? { ...b, sourceBlockId: 'block-99' } : b
            ),
          },
        ],
      }),
    },
    {
      label: 'mismatched orderIndex',
      mutate: (req) => ({
        ...req,
        articles: [
          {
            ...req.articles[0]!,
            blocks: req.articles[0]!.blocks.map((b, i) =>
              i === 1 ? { ...b, orderIndex: 5 } : b
            ),
          },
        ],
      }),
    },
    {
      label: 'mismatched role',
      mutate: (req) => ({
        ...req,
        articles: [
          {
            ...req.articles[0]!,
            blocks: req.articles[0]!.blocks.map((b, i) =>
              i === 1 ? { ...b, role: 'caption' } : b
            ),
          },
        ],
      }),
    },
  ];

  for (const testCase of cases) {
    const tampered = testCase.mutate(baseRequest);
    await assert.rejects(
      () =>
        composeOverflowSafeV1({
          request: tampered,
          sourceIdmlBytes,
          article,
          sourceDocxBytes: docxBytes,
        }),
      (error: unknown) =>
        error instanceof CompositionRefusalError &&
        error.refusalCode === 'OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH',
      `Expected OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH for ${testCase.label}`
    );
  }
});

test('composeOverflowSafeV1 still refuses DOCX containing oMath or table with OVERFLOW_UNSUPPORTED_DOCX_CONTENT', async () => {
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');

  const mathDocx = await buildWordDocxFromBodyXml([
    p('Denklem İçeren Taslak', 'Title'),
    '<w:p><m:oMath><m:r><m:t>x+y=z</m:t></m:r></m:oMath></w:p>',
  ].join('\n'));
  const mathArticle = await parseDocxBuffer(mathDocx, {
    articleId: 'art-math',
    sourceFileId: 'file-docx-math',
    fileName: 'math.docx',
  });
  const mathRequest = await buildOverflowRequestForArticle(mathArticle, sourceIdmlBytes);
  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request: mathRequest,
        sourceIdmlBytes,
        article: mathArticle,
        sourceDocxBytes: mathDocx,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_UNSUPPORTED_DOCX_CONTENT'
  );

  const tableDocx = await buildWordDocxFromBodyXml([
    p('Tablo İçeren Taslak', 'Title'),
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Hücre 1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
  ].join('\n'));
  const tableArticle = await parseDocxBuffer(tableDocx, {
    articleId: 'art-table',
    sourceFileId: 'file-docx-table',
    fileName: 'table.docx',
  });
  const tableRequest = await buildOverflowRequestForArticle(tableArticle, sourceIdmlBytes);
  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request: tableRequest,
        sourceIdmlBytes,
        article: tableArticle,
        sourceDocxBytes: tableDocx,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_UNSUPPORTED_DOCX_CONTENT'
  );
});

test('composeOverflowSafeV1 refuses altered sourceDocxBytes or mismatched request docxSha256 with OVERFLOW_SOURCE_ARTICLE_IDENTITY_MISMATCH', async () => {
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const originalDocxBytes = await buildWordDocxFromBodyXml([
    p('Özgün Başlık', 'Heading1'),
    '<w:p/>',
    p('Özgün gövde metni burada yer alır.', 'Normal'),
  ].join('\n'));
  const alteredDocxBytes = await buildWordDocxFromBodyXml([
    p('Özgün Başlık', 'Heading1'),
    '<w:p/>',
    p('Değiştirilmiş gövde metni burada yer alır.', 'Normal'),
  ].join('\n'));

  const article = await parseDocxBuffer(originalDocxBytes, {
    articleId: 'art-altered-bytes',
    sourceFileId: 'file-docx-altered',
    fileName: 'altered-bytes.docx',
  });
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes);

  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request,
        sourceIdmlBytes,
        article,
        sourceDocxBytes: alteredDocxBytes,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_SOURCE_ARTICLE_IDENTITY_MISMATCH'
  );

  const requestWithMismatchedDigest: IssueCompositionRequest = {
    ...request,
    articles: [
      {
        ...request.articles[0]!,
        docxSha256: sha256(alteredDocxBytes),
      },
    ],
  };

  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request: requestWithMismatchedDigest,
        sourceIdmlBytes,
        article,
        sourceDocxBytes: originalDocxBytes,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_SOURCE_ARTICLE_IDENTITY_MISMATCH'
  );
});

test('composeOverflowSafeV1 refuses mismatched persisted article.segments text, order, block ID, or role with OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH', async () => {
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const docxBytes = await buildWordDocxFromBodyXml([
    p('Başlık Satırı', 'Heading1'),
    '<w:p/>',
    p('Birinci gövde paragrafı.', 'Normal'),
    p('İkinci gövde paragrafı.', 'Normal'),
  ].join('\n'));

  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-persisted-segment-mismatch',
    sourceFileId: 'file-docx-persisted-mismatch',
    fileName: 'persisted-mismatch.docx',
  });
  const baseRequest = await buildOverflowRequestForArticle(article, sourceIdmlBytes);

  const cases: Array<{ label: string; mutateArticle: (art: StructuredArticle) => StructuredArticle }> = [
    {
      label: 'altered persisted segment text',
      mutateArticle: (art) => ({
        ...art,
        segments: art.segments.map((segment, index) =>
          index === 1 ? { ...segment, text: 'Sessizce değiştirilmiş metin.' } : segment
        ),
      }),
    },
    {
      label: 'reordered persisted segments with original ids',
      mutateArticle: (art) => ({
        ...art,
        segments: [art.segments[0]!, art.segments[2]!, art.segments[1]!],
      }),
    },
    {
      label: 'reordered persisted segments with renumbered ids and orderIndex',
      mutateArticle: (art) => ({
        ...art,
        segments: [
          art.segments[0]!,
          { ...art.segments[2]!, sourceBlockId: 'block-2', orderIndex: 1 },
          { ...art.segments[1]!, sourceBlockId: 'block-3', orderIndex: 2 },
        ],
      }),
    },
    {
      label: 'altered persisted segment role',
      mutateArticle: (art) => ({
        ...art,
        segments: art.segments.map((segment, index) =>
          index === 2 ? { ...segment, role: 'caption' } : segment
        ),
      }),
    },
    {
      label: 'altered persisted segment sourceBlockId',
      mutateArticle: (art) => ({
        ...art,
        segments: art.segments.map((segment, index) =>
          index === 1 ? { ...segment, sourceBlockId: 'block-99' } : segment
        ),
      }),
    },
    {
      label: 'truncated persisted segments',
      mutateArticle: (art) => ({
        ...art,
        segments: art.segments.slice(0, 2),
      }),
    },
  ];

  for (const testCase of cases) {
    const mutatedArticle = testCase.mutateArticle(article);
    await assert.rejects(
      () =>
        composeOverflowSafeV1({
          request: baseRequest,
          sourceIdmlBytes,
          article: mutatedArticle,
          sourceDocxBytes: docxBytes,
        }),
      (error: unknown) =>
        error instanceof CompositionRefusalError &&
        error.refusalCode === 'OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH',
      `Expected OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH for ${testCase.label}`
    );
  }
});

test('composeOverflowSafeV1 preserves distinct source identities for repeated identical paragraph text', async () => {
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const repeatedText = 'Bu iki paragraf aynı metne sahiptir.';
  const docxBytes = await buildWordDocxFromBodyXml([
    p('Tekrarlı Paragraf Kimlik Testi', 'Heading1'),
    p(repeatedText, 'Normal'),
    p(repeatedText, 'Normal'),
  ].join('\n'));

  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-repeated-paragraph-identity',
    sourceFileId: 'file-repeated-paragraph-identity',
    fileName: 'repeated-paragraph-identity.docx',
  });
  assert.deepEqual(
    article.segments.map((segment) => [segment.sourceBlockId, segment.text]),
    [
      ['block-1', 'Tekrarlı Paragraf Kimlik Testi'],
      ['block-2', repeatedText],
      ['block-3', repeatedText],
    ]
  );

  const baseRequest = await buildOverflowRequestForArticle(article, sourceIdmlBytes);
  const validResult = await composeOverflowSafeV1({
    request: baseRequest,
    sourceIdmlBytes,
    article,
    sourceDocxBytes: docxBytes,
  });
  assert.equal(validResult.structuralValidationReport.status, 'passed');
  assert.equal(validResult.paragraphCount, 3);

  // Change both persisted identities and the request consistently. Text, role and
  // order remain identical, so only source-derived projection parity can reject it.
  const swappedArticle: StructuredArticle = {
    ...article,
    segments: article.segments.map((segment, index) =>
      index === 1
        ? { ...segment, sourceBlockId: 'block-3' }
        : index === 2
          ? { ...segment, sourceBlockId: 'block-2' }
          : segment
    ),
  };
  const { proposalDigest: _originalDigest, ...unsignedRequest } = baseRequest;
  const swappedUnsignedRequest: Omit<IssueCompositionRequest, 'proposalDigest'> = {
    ...unsignedRequest,
    articles: unsignedRequest.articles.map((item) => ({
      ...item,
      blocks: item.blocks.map((block, index) =>
        index === 1
          ? { ...block, sourceBlockId: 'block-3' }
          : index === 2
            ? { ...block, sourceBlockId: 'block-2' }
            : block
      ),
    })),
  };
  const swappedRequest: IssueCompositionRequest = {
    ...swappedUnsignedRequest,
    proposalDigest: await digestIssueCompositionProposal(swappedUnsignedRequest),
  };

  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request: swappedRequest,
        sourceIdmlBytes,
        article: swappedArticle,
        sourceDocxBytes: docxBytes,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_SOURCE_BLOCK_BINDING_MISMATCH'
  );
});

test('composeOverflowSafeV1 fails closed with OVERFLOW_UNSUPPORTED_DOCX_CONTENT:endnote on linked and unlinked endnotes while preserving ingest loss accounting', async () => {
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');

  const endnotesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:endnote>
  <w:endnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:endnote>
  <w:endnote w:id="1">
    <w:p><w:r><w:t xml:space="preserve">Arşiv kaynakçası ve sonnot açıklaması.</w:t></w:r></w:p>
  </w:endnote>
</w:endnotes>`;

  // 1. Linked endnote referenced from body paragraph
  const linkedEndnoteDocx = await buildWordDocxFromBodyXml(
    [
      p('Sonnot İçeren Makale', 'Title'),
      '<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">Ana metin cümlesi.</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>',
    ].join('\n'),
    { 'word/endnotes.xml': endnotesXml }
  );

  const linkedArticle = await parseDocxBuffer(linkedEndnoteDocx, {
    articleId: 'art-linked-endnote',
    sourceFileId: 'file-docx-linked-endnote',
    fileName: 'linked-endnote.docx',
  });
  const linkedLedger = await buildDocxContentLedger(linkedEndnoteDocx, {
    articleId: linkedArticle.articleId,
    sourceFileId: linkedArticle.sourceFileId,
    fileName: linkedArticle.sourceFileName,
  });

  // Ingest and ledger both preserve endnote content and accounting without silent omission
  assert.equal(linkedArticle.lossAccounting.endnotesDetected, 1);
  assert.equal(linkedArticle.lossAccounting.unlinkedEndnotesCount, 0);
  assert.ok(
    linkedArticle.segments.some(
      (segment) => segment.role === 'endnote' && segment.text === 'Arşiv kaynakçası ve sonnot açıklaması.'
    )
  );
  assert.ok(
    linkedLedger.notes.some(
      (note) => note.kind === 'endnote' && note.id === '1' && note.text === 'Arşiv kaynakçası ve sonnot açıklaması.'
    )
  );

  const linkedRequest = await buildOverflowRequestForArticle(linkedArticle, sourceIdmlBytes);
  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request: linkedRequest,
        sourceIdmlBytes,
        article: linkedArticle,
        sourceDocxBytes: linkedEndnoteDocx,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_UNSUPPORTED_DOCX_CONTENT:endnote'
  );

  // 2. Unlinked endnote present in word/endnotes.xml without a body reference
  const unlinkedEndnoteDocx = await buildWordDocxFromBodyXml(
    [
      p('Bağsız Sonnot İçeren Makale', 'Title'),
      p('Ana gövde metni burada yer alır.', 'Normal'),
    ].join('\n'),
    { 'word/endnotes.xml': endnotesXml }
  );

  const unlinkedArticle = await parseDocxBuffer(unlinkedEndnoteDocx, {
    articleId: 'art-unlinked-endnote',
    sourceFileId: 'file-docx-unlinked-endnote',
    fileName: 'unlinked-endnote.docx',
  });
  assert.equal(unlinkedArticle.lossAccounting.endnotesDetected, 1);
  assert.equal(unlinkedArticle.lossAccounting.unlinkedEndnotesCount, 1);

  const unlinkedRequest = await buildOverflowRequestForArticle(unlinkedArticle, sourceIdmlBytes);
  await assert.rejects(
    () =>
      composeOverflowSafeV1({
        request: unlinkedRequest,
        sourceIdmlBytes,
        article: unlinkedArticle,
        sourceDocxBytes: unlinkedEndnoteDocx,
      }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_UNSUPPORTED_DOCX_CONTENT:endnote'
  );
});
