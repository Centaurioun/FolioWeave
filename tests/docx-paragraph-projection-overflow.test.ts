import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import JSZip from 'jszip';
import {
  buildDocxContentLedger,
  parseDocxBuffer,
  projectDocxLedgerParagraphs,
} from '../packages/docx-core/src/index.ts';
import {
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  type IssueCompositionRequest,
  type StructuredArticle,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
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

async function buildWordDocxFromBodyXml(bodyInnerXml: string): Promise<Buffer> {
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
