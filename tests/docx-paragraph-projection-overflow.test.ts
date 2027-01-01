import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import JSZip from 'jszip';
import {
  buildDocxContentLedger,
  compileDocxFidelity,
  parseDocxBuffer,
  projectDocxLedgerParagraphs,
} from '../packages/docx-core/src/index.ts';
import {
  computeDocxLossReportDigest,
  validateAndResolveCompiledArticle,
} from '../src/server/compiled-manuscript-composition.ts';
import {
  DEFAULT_COMPOSITION_CAPABILITY_FLAGS,
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  type IssueCompositionRequest,
  type StructuredArticle,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  composeMultiFrameIdmlFromOverflowLayout,
  extractStoryParagraphsFromXml,
} from '../packages/idml-core/src/composer/multi-frame.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { runComposedIdmlPreDispatchGate } from '../packages/native-bridge/src/composed-idml-pre-dispatch.ts';
import {
  buildPlacementGuardFields,
  DocxPlacementError,
} from '../packages/native-bridge/src/story-placement-service.ts';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
} from '../packages/story-flow/src/index.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import {
  assertCompiledBlocksMatchProjection,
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
  sourceDocxBytes: Buffer,
  targetStoryId = 'u201'
): Promise<IssueCompositionRequest> {
  const compiled = await compileDocxFidelity(sourceDocxBytes, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: 'composition-source.docx',
  });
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
        lossReportDigest: computeDocxLossReportDigest(compiled.lossReport),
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
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);
  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes: docxBytes,
  });

  assert.equal(result.structuralValidationReport.status, 'passed');
  assert.deepEqual(result.editorialReconciliation.articles[0].omittedSpacerPositions,[1,3,7]);
  assert.equal(result.editorialReconciliation.articles[0].requiresSpacingReview,true);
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
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);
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
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);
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
  const baseRequest = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);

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
  const mathRequest = await buildOverflowRequestForArticle(mathArticle, sourceIdmlBytes, mathDocx);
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
  const tableRequest = await buildOverflowRequestForArticle(tableArticle, sourceIdmlBytes, tableDocx);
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
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes, originalDocxBytes);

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
  const baseRequest = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);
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

  const baseRequest = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);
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

  const linkedRequest = await buildOverflowRequestForArticle(linkedArticle, sourceIdmlBytes, linkedEndnoteDocx);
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

  const unlinkedRequest = await buildOverflowRequestForArticle(unlinkedArticle, sourceIdmlBytes, unlinkedEndnoteDocx);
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

test('composeOverflowSafeV1 fails closed on missing/stale lossReportDigest and formatting or capability refusals', async () => {
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const emphasizedDocx = await buildWordDocxFromBodyXml([
    p('Vurgulu Başlık', 'Heading1'),
    '<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">Editöryal gövde paragrafı içinde açıkça işaretlenmiş </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">kalın vurgu</w:t></w:r><w:r><w:t xml:space="preserve"> eksiksiz olarak yer alır.</w:t></w:r></w:p>',
  ].join('\n'));

  const article = await parseDocxBuffer(emphasizedDocx, {
    articleId: 'art-overflow-digest-capability',
    sourceFileId: 'file-docx-digest-capability',
    fileName: 'digest-capability.docx',
  });
  const baseRequest = await buildOverflowRequestForArticle(article, sourceIdmlBytes, emphasizedDocx);

  // 1. Missing lossReportDigest
  const missingDigestRequest: IssueCompositionRequest = {
    ...baseRequest,
    articles: [{ ...baseRequest.articles[0]!, lossReportDigest: undefined }],
  };
  await assert.rejects(
    () => composeOverflowSafeV1({ request: missingDigestRequest, sourceIdmlBytes, article, sourceDocxBytes: emphasizedDocx }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === `COMPOSITION_LOSS_REPORT_DIGEST_REQUIRED:${article.articleId}`,
  );

  // 2. Stale/mismatched lossReportDigest
  const staleDigestRequest: IssueCompositionRequest = {
    ...baseRequest,
    articles: [{ ...baseRequest.articles[0]!, lossReportDigest: '0'.repeat(64) }],
  };
  await assert.rejects(
    () => composeOverflowSafeV1({ request: staleDigestRequest, sourceIdmlBytes, article, sourceDocxBytes: emphasizedDocx }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === `COMPOSITION_LOSS_REPORT_DIGEST_MISMATCH:${article.articleId}`,
  );

  // 3. Missing emphasis character style mapping on partial inline bold run
  await assert.rejects(
    () => composeOverflowSafeV1({ request: baseRequest, sourceIdmlBytes, article, sourceDocxBytes: emphasizedDocx }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === `COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED:${article.articleId}:body`,
  );

  // 4. Disabled inlineRuns capability on partial inline formatting
  const disabledInlineRunsRequest: IssueCompositionRequest = {
    ...baseRequest,
    capabilities: { ...DEFAULT_COMPOSITION_CAPABILITY_FLAGS, inlineRuns: false },
  };
  await assert.rejects(
    () => composeOverflowSafeV1({ request: disabledInlineRunsRequest, sourceIdmlBytes, article, sourceDocxBytes: emphasizedDocx }),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === `COMPOSITION_CAPABILITY_DISABLED:inlineRuns:${article.articleId}`,
  );

  // 5. Unimplemented staged capability flag requested
  for (const flag of ['tables', 'notes', 'media', 'hyperlinks'] as const) {
    const unsupportedCapabilityRequest: IssueCompositionRequest = {
      ...baseRequest,
      capabilities: { ...DEFAULT_COMPOSITION_CAPABILITY_FLAGS, [flag]: true },
    };
    await assert.rejects(
      () => composeOverflowSafeV1({ request: unsupportedCapabilityRequest, sourceIdmlBytes, article, sourceDocxBytes: emphasizedDocx }),
      (error: unknown) =>
        error instanceof CompositionRefusalError &&
        error.refusalCode === `COMPOSITION_CAPABILITY_NOT_IMPLEMENTED:${flag}`,
    );
  }
});

test('assertCompiledBlocksMatchProjection fails closed when compiled IR, contract, or paragraphs diverge from validated source ledger projection', async () => {
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const docxBytes = await buildWordDocxFromBodyXml([
    p('Başlık Satırı', 'Heading1'),
    '<w:p/>',
    p('Birinci gövde paragrafı.', 'Normal'),
    p('İkinci gövde paragrafı.', 'Normal'),
  ].join('\n'));

  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-compiled-projection-parity',
    sourceFileId: 'file-docx-compiled-projection',
    fileName: 'compiled-projection.docx',
  });
  const ledger = await buildDocxContentLedger(docxBytes, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: article.sourceFileName,
  });
  const projection = projectDocxLedgerParagraphs(ledger.blocks);
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);
  const compiled = await validateAndResolveCompiledArticle({
    article,
    sourceDocxBytes: docxBytes,
    requested: request.articles[0]!,
    capabilities: request.capabilities,
  });

  // Untampered compiled article matches validated projection cleanly
  assert.doesNotThrow(() => assertCompiledBlocksMatchProjection(compiled, projection));

  // Mutated compiled IR block text
  assert.throws(
    () =>
      assertCompiledBlocksMatchProjection(
        {
          ...compiled,
          compilation: {
            ...compiled.compilation,
            ir: {
              ...compiled.compilation.ir,
              blocks: compiled.compilation.ir.blocks.map((block, index) =>
                index === 0 ? { ...block, text: 'Değiştirilmiş başlık' } : block,
              ),
            },
          },
        },
        projection,
      ),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_COMPILED_PROJECTION_MISMATCH',
  );

  // Mutated compiled IR block id
  assert.throws(
    () =>
      assertCompiledBlocksMatchProjection(
        {
          ...compiled,
          compilation: {
            ...compiled.compilation,
            ir: {
              ...compiled.compilation.ir,
              blocks: compiled.compilation.ir.blocks.map((block, index) =>
                index === 0 ? { ...block, id: 'docx:block:tampered' } : block,
              ),
            },
          },
        },
        projection,
      ),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_COMPILED_PROJECTION_MISMATCH',
  );

  // Mutated contract block role
  assert.throws(
    () =>
      assertCompiledBlocksMatchProjection(
        {
          ...compiled,
          contract: {
            ...compiled.contract,
            blocks: compiled.contract.blocks.map((block, index) =>
              index === 1 ? { ...block, role: 'caption' } : block,
            ),
          },
        },
        projection,
      ),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_COMPILED_PROJECTION_MISMATCH',
  );

  // Mutated resolved paragraph text
  assert.throws(
    () =>
      assertCompiledBlocksMatchProjection(
        {
          ...compiled,
          paragraphs: compiled.paragraphs.map((paragraph, index) =>
            index === 2 ? { ...paragraph, text: 'Sessizce değiştirilmiş paragraf.' } : paragraph,
          ),
        },
        projection,
      ),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_COMPILED_PROJECTION_MISMATCH',
  );

  // Truncated resolved paragraphs
  assert.throws(
    () =>
      assertCompiledBlocksMatchProjection(
        {
          ...compiled,
          paragraphs: compiled.paragraphs.slice(0, 2),
        },
        projection,
      ),
    (error: unknown) =>
      error instanceof CompositionRefusalError &&
      error.refusalCode === 'OVERFLOW_COMPILED_PROJECTION_MISMATCH',
  );
});

test('composeOverflowSafeV1 preserves #153 Story metadata children and rejects Story metadata tampering under output QC', async () => {
  const baseIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const sourceZip = await JSZip.loadAsync(baseIdmlBytes);
  const storyPath = 'Stories/Story_u201.xml';
  const baseStoryXml = await sourceZip.file(storyPath)!.async('string');
  const storyWithMetadataXml = baseStoryXml.replace(
    /<Story([^>]*)>/,
    '<Story$1>\n    <StoryPreference OpticalMarginAlignment="false"/>\n    <InCopyExportOption IncludeGraphicProxies="true"/>',
  );
  assert.notEqual(storyWithMetadataXml, baseStoryXml);
  sourceZip.file(storyPath, storyWithMetadataXml);
  const sourceIdmlBytes = await sourceZip.generateAsync({ type: 'nodebuffer' });

  const docxBytes = await buildWordDocxFromBodyXml([
    p('Metadata Koruma Başlığı', 'Heading1'),
    p('Öykü üst verisi korunurken paragraf metni güvenle yerleşir.', 'Normal'),
  ].join('\n'));
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-story-metadata-qc',
    sourceFileId: 'file-docx-story-metadata-qc',
    fileName: 'story-metadata-qc.docx',
  });
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);
  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes: docxBytes,
  });
  assert.equal(result.structuralValidationReport.status, 'passed');

  const outZip = await JSZip.loadAsync(result.buffer);
  const originalStoryXml = await outZip.file(storyPath)!.async('string');
  assert.match(originalStoryXml, /<StoryPreference\b/);
  assert.match(originalStoryXml, /<InCopyExportOption\b/);

  // Tamper with StoryPreference metadata in the composed output and verify #153 QC fails closed
  const tamperedStoryXml = originalStoryXml.replace(/<StoryPreference\b[^>]*\/>/, '');
  assert.notEqual(tamperedStoryXml, originalStoryXml);
  outZip.file(storyPath, tamperedStoryXml);
  const tamperedIdml = await outZip.generateAsync({ type: 'nodebuffer' });

  const compiled = await validateAndResolveCompiledArticle({
    article,
    sourceDocxBytes: docxBytes,
    requested: request.articles[0]!,
    capabilities: request.capabilities,
  });
  await assert.rejects(
    () =>
      validateIssueCompositionOutput(
        sourceIdmlBytes,
        tamperedIdml,
        [{ storyId: 'u201', paragraphs: compiled.paragraphs }],
        { allowLayoutSpreadChanges: true },
      ),
    /QC_STORY_METADATA_CHANGED:u201/,
  );
});

test('composeOverflowSafeV1 converts centered PathGeometry frame coordinates to page-relative space and preserves original transform/path', async () => {
  const baseIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const sourceZip = await JSZip.loadAsync(baseIdmlBytes);
  const spreadPath = 'Spreads/Spread_u101.xml';
  const baseSpreadXml = await sourceZip.file(spreadPath)!.async('string');

  // Real InDesign-style spread-centered Page (595.28x841.89) with 36pt MarginPreference
  // and a centered PathGeometry TextFrame (523.28x769.89) whose ItemTransform centers it on the page.
  const centeredPathXml =
    '<Properties><PathGeometry><GeometryPathType PathOpen="false"><PathPointArray>' +
    '<PathPointType Anchor="-261.64 -384.945" LeftDirection="-261.64 -384.945" RightDirection="-261.64 -384.945"/>' +
    '<PathPointType Anchor="-261.64 384.945" LeftDirection="-261.64 384.945" RightDirection="-261.64 384.945"/>' +
    '<PathPointType Anchor="261.64 384.945" LeftDirection="261.64 384.945" RightDirection="261.64 384.945"/>' +
    '<PathPointType Anchor="261.64 -384.945" LeftDirection="261.64 -384.945" RightDirection="261.64 -384.945"/>' +
    '</PathPointArray></GeometryPathType></PathGeometry></Properties>';
  const updatedSpreadXml = baseSpreadXml
    .replace(
      '<Page Self="p1" Name="1" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>',
      '<Page Self="p1" Name="1" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 -297.64 -420.945"><MarginPreference Top="36" Right="36" Bottom="36" Left="36"/></Page>',
    )
    .replace(
      /<TextFrame Self="tf_article_1"[^>]*>[\s\S]*?<\/TextFrame>/,
      `<TextFrame Self="tf_article_1" Name="tf_article_1" ParentStory="u201" PreviousTextFrame="n" NextTextFrame="n" Visible="true" ItemLayer="u_layer_main" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" ItemTransform="1 0 0 1 0 0"><TextFramePreference TextColumnCount="1"/>${centeredPathXml}</TextFrame>`,
    );
  assert.notEqual(updatedSpreadXml, baseSpreadXml);
  sourceZip.file(spreadPath, updatedSpreadXml);
  const sourceIdmlBytes = await sourceZip.generateAsync({ type: 'nodebuffer' });

  // Build a long Turkish manuscript guaranteed to overflow onto continuation pages
  const longBody = Array.from(
    { length: 28 },
    (_, i) =>
      p(
        `Paragraf ${i + 1}: İstanbul’un tarihî matbaalarında sayfa kenar boşlukları ve çoklu çerçeve dizgisi özenle korunur; ` +
          'her satır, özgün karakter bütünlüğünü yitirmeden devam sayfalarına aktarılır. ' +
          'Şablonun gerçek koordinat uzayı ve çerçeve dönüşümü bozulmadan korunmalıdır.',
        'Normal',
      ),
  );
  const docxBytes = await buildWordDocxFromBodyXml([
    p('Gerçek InDesign Şablonunda Çerçeve Koruma Testi', 'Heading1'),
    ...longBody,
  ].join('\n'));
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-centered-frame-36pt',
    sourceFileId: 'file-docx-centered-36pt',
    fileName: 'centered-36pt.docx',
  });
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);

  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes: docxBytes,
  });

  assert.equal(result.structuralValidationReport.status, 'passed');
  assert.equal(result.structuralValidationReport.nativeLayoutVerified, false);
  assert.ok(result.totalPagesUsed >= 2, `expected multi-page continuation, got ${result.totalPagesUsed}`);
  assert.equal(result.totalFramesUsed, result.totalPagesUsed);

  const outZip = await JSZip.loadAsync(result.buffer);
  const outSpreadXml = await outZip.file(spreadPath)!.async('string');
  const existingFrameXml = outSpreadXml.match(/<TextFrame Self="tf_article_1"[\s\S]*?<\/TextFrame>/)?.[0];
  assert.ok(existingFrameXml, 'original TextFrame must exist in composed spread');
  assert.match(existingFrameXml, /ItemTransform="1 0 0 1 0 0"/);
  assert.ok(existingFrameXml.includes(centeredPathXml), 'original centered PathGeometry must remain untouched');
  assert.match(existingFrameXml, new RegExp(`NextTextFrame="${result.orderedFrameIds[1]}"`));
});

test('composeOverflowSafeV1 respects 48pt document MarginPreference from Resources/Preferences.xml without INVALID_FRAME_GEOMETRY', async () => {
  const baseIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const sourceZip = await JSZip.loadAsync(baseIdmlBytes);
  const prefsXml = await sourceZip.file('Resources/Preferences.xml')!.async('string');
  sourceZip.file(
    'Resources/Preferences.xml',
    prefsXml.replace(
      '</idPkg:Preferences>',
      '  <MarginPreference Top="48" Right="48" Bottom="48" Left="48"/>\n</idPkg:Preferences>',
    ),
  );
  // Resize initial frame to fit 48pt margins (499.28x745.89), which exceeds hardcoded 56pt safe box (483.28x729.89)
  const spreadPath = 'Spreads/Spread_u101.xml';
  const baseSpreadXml = await sourceZip.file(spreadPath)!.async('string');
  const updatedSpreadXml = baseSpreadXml.replace(
    'GeometricBounds="56 56 785.89 539.28"',
    'GeometricBounds="48 48 793.89 547.28"',
  );
  assert.notEqual(updatedSpreadXml, baseSpreadXml);
  sourceZip.file(spreadPath, updatedSpreadXml);
  const sourceIdmlBytes = await sourceZip.generateAsync({ type: 'nodebuffer' });

  const longBody = Array.from(
    { length: 28 },
    (_, i) =>
      p(
        `Paragraf ${i + 1}: 48 punto kenar boşluklu dergi şablonunda uzun makale devam sayfalarına güvenle taşmalıdır; ` +
          'şablonun gerçek kenar boşlukları Resources/Preferences.xml içinden okunur ve sabit 56 punto kısıtı yüzünden reddedilmez.',
        'Normal',
      ),
  );
  const docxBytes = await buildWordDocxFromBodyXml([
    p('48 Punto Kenar Boşluklu Şablon Testi', 'Heading1'),
    ...longBody,
  ].join('\n'));
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-48pt-doc-margins',
    sourceFileId: 'file-docx-48pt',
    fileName: 'margins-48pt.docx',
  });
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);

  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes: docxBytes,
  });

  assert.equal(result.structuralValidationReport.status, 'passed');
  assert.ok(result.totalPagesUsed >= 2, `expected multi-page continuation, got ${result.totalPagesUsed}`);
  const outReport = await inspectIdmlBuffer(result.buffer, { fileId: 'out-48pt', fileName: 'out-48pt.idml' });
  const contFrame = outReport.textFrames.find((f) => f.frameId === result.orderedFrameIds[1]);
  assert.ok(contFrame?.worldBounds, 'continuation frame must have resolved worldBounds');
  assert.equal(contFrame.worldBounds.top, 48);
  assert.equal(contFrame.worldBounds.left, 48);
});

test('composeOverflowSafeV1 falls back deterministically to 36pt margins when IDML omits MarginPreference', async () => {
  const baseIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const sourceZip = await JSZip.loadAsync(baseIdmlBytes);
  // Frame sized for 36pt margins (523.28x769.89) with no MarginPreference in Page or Preferences.xml
  const spreadPath = 'Spreads/Spread_u101.xml';
  const baseSpreadXml = await sourceZip.file(spreadPath)!.async('string');
  sourceZip.file(
    spreadPath,
    baseSpreadXml.replace('GeometricBounds="56 56 785.89 539.28"', 'GeometricBounds="36 36 805.89 559.28"'),
  );
  const sourceIdmlBytes = await sourceZip.generateAsync({ type: 'nodebuffer' });

  const longBody = Array.from(
    { length: 28 },
    (_, i) =>
      p(
        `Paragraf ${i + 1}: MarginPreference bulunmayan IDML paketinde deterministik 36 punto varsayılan kenar boşluğu devreye girer ` +
          've devam sayfaları güvenli editoryal alan içinde üretilir.',
        'Normal',
      ),
  );
  const docxBytes = await buildWordDocxFromBodyXml([
    p('Eksik MarginPreference 36 Punto Varsayılan Testi', 'Heading1'),
    ...longBody,
  ].join('\n'));
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-36pt-fallback',
    sourceFileId: 'file-docx-36pt-fallback',
    fileName: 'fallback-36pt.docx',
  });
  const request = await buildOverflowRequestForArticle(article, sourceIdmlBytes, docxBytes);

  const result = await composeOverflowSafeV1({
    request,
    sourceIdmlBytes,
    article,
    sourceDocxBytes: docxBytes,
  });

  assert.equal(result.structuralValidationReport.status, 'passed');
  assert.ok(result.totalPagesUsed >= 2, `expected multi-page continuation, got ${result.totalPagesUsed}`);
  const outReport = await inspectIdmlBuffer(result.buffer, { fileId: 'out-36pt-fb', fileName: 'out-36pt-fb.idml' });
  const contFrame = outReport.textFrames.find((f) => f.frameId === result.orderedFrameIds[1]);
  assert.ok(contFrame?.worldBounds, 'continuation frame must have resolved worldBounds');
  assert.equal(contFrame.worldBounds.top, 36);
  assert.equal(contFrame.worldBounds.left, 36);
});

test('runComposedIdmlPreDispatchGate succeeds on Turkish manuscript with leading, interleaved, and trailing empty spacer paragraphs (with and without overflowLayout) and fails closed on tampering or unsupported content', async () => {
  const baseIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const baseIdmlSha256 = sha256(baseIdmlBytes);
  const baseReport = await inspectIdmlBuffer(baseIdmlBytes, {
    fileId: 'base-spacer-test',
    fileName: 'turkish-multipage-base.idml',
  });
  const initialFrame = baseReport.textFrames.find((f) => f.frameId === 'tf_article_1' && f.parentStoryId === 'u201')!;
  const baseSpread = baseReport.spreads.find((s) => s.spreadId === initialFrame.spreadId)!;
  const basePage = baseSpread.pages.find((pg) => pg.pageId === initialFrame.pageId)!;
  const frameWidthPt = Number((initialFrame.bounds!.right - initialFrame.bounds!.left).toFixed(4));
  const frameHeightPt = Number((initialFrame.bounds!.bottom - initialFrame.bounds!.top).toFixed(4));
  const pageWidthPt = Number((basePage.rawBounds!.right - basePage.rawBounds!.left).toFixed(4));
  const pageHeightPt = Number((basePage.rawBounds!.bottom - basePage.rawBounds!.top).toFixed(4));

  const longParagraph = (index: number) =>
    `Bölüm ${index}: Çağdaş İstanbul yayıncılığında Türkçe karakterler (ç, ğ, ı, İ, ö, ş, ü) ile hazırlanan çok sayfalı dergi metinleri, boş paragraflar arasında bile birebir bütünlükle dizilmelidir. Öğleden sonra matbaaya gönderilen nüshalarda ölçüm doğruluğu ve taşma kontrolü zorunludur.`;

  const docxBytes = await buildWordDocxFromBodyXml([
    '<w:p/>',
    p('İstanbul Çağdaş Dergi Taslağı: Boş Paragraf Projeksiyonu', 'Heading1'),
    '<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:p>',
    p('Hazırlayan: Şebnem Öğütçü — Özel Dosya', 'Subtitle'),
    ...Array.from({ length: 16 }, (_, idx) =>
      idx % 4 === 2 ? `<w:p/>\n${p(longParagraph(idx + 1), 'Normal')}` : p(longParagraph(idx + 1), 'Normal'),
    ),
    '<w:p/>',
  ].join('\n'));
  const docxSha256 = sha256(docxBytes);

  const ledger = await buildDocxContentLedger(docxBytes, {
    articleId: 'art-u201',
    sourceFileId: `file-${docxSha256.slice(0, 12)}`,
    fileName: 'spacer-manuscript.docx',
  });
  const projection = projectDocxLedgerParagraphs(ledger.blocks);
  assert.equal(projection.omittedEmptyParagraphCount, 7);
  assert.equal(projection.blocks.length, 18);

  const overflowLayout = solveOverflowLayout({
    storyId: 'u201',
    blocks: projection.flowBlocks,
    initialFrames: [
      {
        frameId: initialFrame.frameId,
        pageIndex: 0,
        pageId: initialFrame.pageId!,
        spreadId: initialFrame.spreadId,
        widthPt: frameWidthPt,
        heightPt: frameHeightPt,
        columnCount: initialFrame.columnCount ?? 1,
        columnGutterPt: 0,
        topPt: initialFrame.bounds!.top,
        leftPt: initialFrame.bounds!.left,
        pageBoundsPt: basePage.rawBounds!,
      },
    ],
    typography: {
      ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      fontSizePt: 10,
      leadingPt: 14,
      marginsPt: { top: 56, right: 56, bottom: 56, left: 56 },
      paragraphSpaceAfterPt: 6,
      avgCharWidthRatio: 0.56,
    },
    existingTotalPageCount: baseReport.counts.pages,
    pageBoundsPt: basePage.rawBounds!,
    planRevision: 1,
    sourceDocumentSha256: baseIdmlSha256,
    policy: {
      allowFrameExpansion: false,
      allowPageExpansion: true,
      maxContinuationFrames: 0,
      maxContinuationPages: 5,
      targetPageBudget: 6,
      templatePageGeometry: {
        pageWidthPt,
        pageHeightPt,
        frameWidthPt,
        frameHeightPt,
        columnCount: initialFrame.columnCount ?? 1,
        columnGutterPt: 0,
      },
    },
  });
  assert.equal(overflowLayout.status, 'fit');
  assert.equal(overflowLayout.hasOverset, false);
  assert.ok(overflowLayout.totalPagesUsed >= 2);

  const composed = await composeMultiFrameIdmlFromOverflowLayout(baseIdmlBytes, overflowLayout, {
    expectedStoryId: 'u201',
    expectedSourceTextHash: overflowLayout.binding.sourceTextHash,
    expectedPlanRevision: 1,
    expectedSourceDocumentSha256: baseIdmlSha256,
    expectedFrameAssignmentsHash: overflowLayout.binding.frameAssignmentsHash,
    resolveBlockStyle: (block) => ({
      paragraphStyleId:
        block.role === 'headline' || block.role === 'heading'
          ? 'ParagraphStyle/Baslik_Ana'
          : block.role === 'subtitle'
            ? 'ParagraphStyle/Spot_Giris'
            : 'ParagraphStyle/Govde_Metin',
    }),
  });
  const composedReport = await inspectIdmlBuffer(composed.buffer, {
    fileId: 'composed-spacer',
    fileName: 'composed-spacer.idml',
  });

  const opId = 'op-pre-dispatch-spacer';
  const effectiveContext = {
    fingerprint: composedReport.documentFingerprint,
    sourceSha256: composed.outputSha256,
    activeStoryIds: new Set(composedReport.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(composedReport.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)),
    knownFrameIds: new Set(composedReport.textFrames.map((f) => f.frameId)),
    knownArchetypeIds: new Set<string>(),
    approvedOperationIds: new Set([opId]),
  };
  const docxStat = {
    canonicalPath: '/tmp/spacer-manuscript.docx',
    sha256: docxSha256,
    sizeBytes: docxBytes.byteLength,
    mtimeMs: 0,
    inode: 1,
    device: 1,
    links: 1,
  };
  const composedIdmlStat = {
    canonicalPath: '/tmp/composed-spacer.idml',
    sha256: composed.outputSha256,
    sizeBytes: composed.buffer.byteLength,
    mtimeMs: 0,
    inode: 2,
    device: 1,
    links: 1,
  };
  const baseGateRequest = {
    jobId: 'job-spacer-1',
    docxPath: docxStat.canonicalPath,
    composedIdmlPath: composedIdmlStat.canonicalPath,
    targetStoryId: 'u201',
    semanticContext: effectiveContext,
    expectedVersion: 1,
    currentPlanVersion: 1,
    approvedOperationId: opId,
  };

  // 1. Succeeds WITH overflowLayout
  const withOverflow = await runComposedIdmlPreDispatchGate({
    request: baseGateRequest,
    guards: buildPlacementGuardFields({
      expectedVersion: 1,
      currentPlanVersion: 1,
      expectedDocumentFingerprint: composedReport.documentFingerprint,
      overflowLayout,
      expectedOverflowPlanRevision: 1,
      expectedOverflowFrameAssignmentsHash: overflowLayout.binding.frameAssignmentsHash,
    }),
    docxBuffer: docxBytes,
    docxStat,
    composedIdmlBuffer: composed.buffer,
    composedIdmlStat,
    fingerprint: composedReport.documentFingerprint,
    effectiveContext,
  });
  assert.equal(withOverflow.expectedBlocks.length, projection.blocks.length);
  assert.deepEqual(
    withOverflow.expectedBlocks.map((b) => b.text),
    projection.blocks.map((b) => b.text),
  );

  // 2. Succeeds WITHOUT overflowLayout
  const withoutOverflow = await runComposedIdmlPreDispatchGate({
    request: baseGateRequest,
    guards: buildPlacementGuardFields({
      expectedVersion: 1,
      currentPlanVersion: 1,
      expectedDocumentFingerprint: composedReport.documentFingerprint,
    }),
    docxBuffer: docxBytes,
    docxStat,
    composedIdmlBuffer: composed.buffer,
    composedIdmlStat,
    fingerprint: composedReport.documentFingerprint,
    effectiveContext,
  });
  assert.equal(withoutOverflow.expectedBlocks.length, projection.blocks.length);
  assert.deepEqual(withoutOverflow.expectedBlocks, withOverflow.expectedBlocks);

  // 3. Real text tampering fails closed with METIN_UYUSMAZLIGI (without overflowLayout) and OVERFLOW_BINDING_MISMATCH (with overflowLayout)
  const tamperedDocx = await buildWordDocxFromBodyXml([
    '<w:p/>',
    p('İstanbul Çağdaş Dergi Taslağı: DEĞİŞTİRİLMİŞ BAŞLIK', 'Heading1'),
    '<w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:p>',
    p('Hazırlayan: Şebnem Öğütçü — Özel Dosya', 'Subtitle'),
    ...Array.from({ length: 16 }, (_, idx) =>
      idx % 4 === 2 ? `<w:p/>\n${p(longParagraph(idx + 1), 'Normal')}` : p(longParagraph(idx + 1), 'Normal'),
    ),
    '<w:p/>',
  ].join('\n'));
  const tamperedStat = { ...docxStat, sha256: sha256(tamperedDocx), sizeBytes: tamperedDocx.byteLength };
  await assert.rejects(
    () =>
      runComposedIdmlPreDispatchGate({
        request: baseGateRequest,
        guards: buildPlacementGuardFields({
          expectedVersion: 1,
          currentPlanVersion: 1,
          expectedDocumentFingerprint: composedReport.documentFingerprint,
        }),
        docxBuffer: tamperedDocx,
        docxStat: tamperedStat,
        composedIdmlBuffer: composed.buffer,
        composedIdmlStat,
        fingerprint: composedReport.documentFingerprint,
        effectiveContext,
      }),
    (err: unknown) => err instanceof DocxPlacementError && err.code === 'METIN_UYUSMAZLIGI',
  );
  await assert.rejects(
    () =>
      runComposedIdmlPreDispatchGate({
        request: baseGateRequest,
        guards: buildPlacementGuardFields({
          expectedVersion: 1,
          currentPlanVersion: 1,
          expectedDocumentFingerprint: composedReport.documentFingerprint,
          overflowLayout,
          expectedOverflowPlanRevision: 1,
        }),
        docxBuffer: tamperedDocx,
        docxStat: tamperedStat,
        composedIdmlBuffer: composed.buffer,
        composedIdmlStat,
        fingerprint: composedReport.documentFingerprint,
        effectiveContext,
      }),
    /OVERFLOW_BINDING_MISMATCH/,
  );

  // 4. Unsupported constructs (oMath) and non-paragraph blocks (table) still fail closed with DESTEKLENMEYEN_ICERIK
  const tableDocx = await buildWordDocxFromBodyXml([
    '<w:p/>',
    p('Başlık', 'Heading1'),
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Hücre</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
  ].join('\n'));
  await assert.rejects(
    () =>
      runComposedIdmlPreDispatchGate({
        request: baseGateRequest,
        guards: buildPlacementGuardFields({
          expectedVersion: 1,
          currentPlanVersion: 1,
          expectedDocumentFingerprint: composedReport.documentFingerprint,
        }),
        docxBuffer: tableDocx,
        docxStat: { ...docxStat, sha256: sha256(tableDocx), sizeBytes: tableDocx.byteLength },
        composedIdmlBuffer: composed.buffer,
        composedIdmlStat,
        fingerprint: composedReport.documentFingerprint,
        effectiveContext,
      }),
    (err: unknown) => err instanceof DocxPlacementError && err.code === 'DESTEKLENMEYEN_ICERIK',
  );

  const mathDocx = await buildWordDocxFromBodyXml([
    '<w:p/>',
    '<w:p><m:oMath><m:r><m:t>a+b=c</m:t></m:r></m:oMath></w:p>',
  ].join('\n'));
  await assert.rejects(
    () =>
      runComposedIdmlPreDispatchGate({
        request: baseGateRequest,
        guards: buildPlacementGuardFields({
          expectedVersion: 1,
          currentPlanVersion: 1,
          expectedDocumentFingerprint: composedReport.documentFingerprint,
        }),
        docxBuffer: mathDocx,
        docxStat: { ...docxStat, sha256: sha256(mathDocx), sizeBytes: mathDocx.byteLength },
        composedIdmlBuffer: composed.buffer,
        composedIdmlStat,
        fingerprint: composedReport.documentFingerprint,
        effectiveContext,
      }),
    (err: unknown) => err instanceof DocxPlacementError && err.code === 'DESTEKLENMEYEN_ICERIK',
  );

  // 5. Empty-only manuscript fails closed with BOS_METIN
  const emptyOnlyDocx = await buildWordDocxFromBodyXml('<w:p/><w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:p>');
  await assert.rejects(
    () =>
      runComposedIdmlPreDispatchGate({
        request: baseGateRequest,
        guards: buildPlacementGuardFields({
          expectedVersion: 1,
          currentPlanVersion: 1,
          expectedDocumentFingerprint: composedReport.documentFingerprint,
        }),
        docxBuffer: emptyOnlyDocx,
        docxStat: { ...docxStat, sha256: sha256(emptyOnlyDocx), sizeBytes: emptyOnlyDocx.byteLength },
        composedIdmlBuffer: composed.buffer,
        composedIdmlStat,
        fingerprint: composedReport.documentFingerprint,
        effectiveContext,
      }),
    (err: unknown) => err instanceof DocxPlacementError && err.code === 'BOS_METIN',
  );
});
