import test from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import { StructuredArticleSchema, type StructuredArticle, type ContentSegment } from '../packages/contracts/src/docx.ts';
import { ArticleClassificationReportSchema, ManuscriptMetricsSchema } from '../packages/contracts/src/issue-plan.ts';
import {
  classifyArticleStructure,
} from '../packages/issue-planner/src/article-classification.ts';
import type { DocxContentLedger } from '../packages/docx-core/src/content-ledger.ts';

function createMockSegment(
  sourceBlockId: string,
  orderIndex: number,
  text: string,
  overrides: Partial<ContentSegment> = {}
): ContentSegment {
  const words = text.trim() ? text.trim().split(/\s+/u).length : 0;
  return {
    sourceBlockId,
    orderIndex,
    role: 'body',
    styleName: 'Normal',
    headingLevel: null,
    text,
    charCount: text.length,
    wordCount: words,
    inlineFormatting: {
      hasBold: false,
      hasItalic: false,
      hasUnderline: false,
      hasLinks: false,
      hasFootnoteRefs: false,
      isPartialRunFormatting: false,
    },
    unsupportedFormattingFlags: [],
    revisions: [],
    referencedFootnoteIds: [],
    footnoteId: null,
    parentBlockId: null,
    tableMetadata: null,
    preservationStatus: 'preserved',
    notes: [],
    ...overrides,
  };
}

function createMockArticle(
  overrides: Partial<StructuredArticle> = {}
): StructuredArticle {
  const defaultSegments = [
    createMockSegment('block-1', 0, 'Makale Başlığı', { role: 'headline', styleName: 'Title' }),
    createMockSegment('block-2', 1, 'Yazar Adı', { role: 'byline', styleName: 'Byline' }),
    createMockSegment('block-3', 2, 'Bu standart bir gövde metni paragrafıdır.', { role: 'body', styleName: 'Normal' }),
  ];

  const rawArticle: StructuredArticle = {
    schemaVersion: SCHEMA_VERSION,
    articleId: 'test-article-1',
    sourceFileId: 'file-1',
    sourceFileName: 'test.docx',
    sourceSha256: 'a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4e5f67890',
    importedAt: new Date().toISOString(),
    editorialType: 'essay',
    title: 'Makale Başlığı',
    bylineCandidate: 'Yazar Adı',
    subtitleCandidate: null,
    segments: overrides.segments ?? defaultSegments,
    images: [],
    lossAccounting: {
      totalSourceBlocks: 3,
      preservedBlocks: 3,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: 100,
      totalWordsExtracted: 20,
      footnotesDetected: 0,
      unlinkedFootnotesCount: 0,
      trackedInsertionsCount: 0,
      trackedDeletionsCount: 0,
      tablesDetected: 0,
      embeddedMediaCount: 0,
      warnings: [],
    },
    classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: false,
    isSampleData: true,
    ...overrides,
  };

  return StructuredArticleSchema.parse(rawArticle);
}

// ---------------------------------------------------------------------------
// SUITE 1: Empty and Minimal Articles
// ---------------------------------------------------------------------------

test('empirical probe 1.1: empty article (0 segments) classifies safely and satisfies schema', () => {
  const article = createMockArticle({
    segments: [],
    lossAccounting: {
      totalSourceBlocks: 0,
      preservedBlocks: 0,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: 0,
      totalWordsExtracted: 0,
      footnotesDetected: 0,
      unlinkedFootnotesCount: 0,
      trackedInsertionsCount: 0,
      trackedDeletionsCount: 0,
      tablesDetected: 0,
      embeddedMediaCount: 0,
      warnings: [],
    },
  });

  const report = classifyArticleStructure(article);
  const validated = ArticleClassificationReportSchema.parse(report);

  assert.equal(validated.schemaVersion, '1.0.0');
  assert.equal(validated.manuscriptMetrics.wordCount, 0);
  assert.equal(validated.manuscriptMetrics.characterCount, 0);
  assert.equal(validated.manuscriptMetrics.paragraphCount, 0);
  assert.equal(validated.coverage.totalSourceBlocks, 0);
  assert.equal(validated.coverage.sourceBlockPercent, 0);
  assert.equal(report.headline.status, 'not-found');
  assert.equal(report.body.status, 'not-found');
  // Uncertain article type because there is no explicit headline/body
  assert.equal(report.reviewRequired, true);
  assert.ok(report.refusalReasons && report.refusalReasons.length > 0);
});

test('empirical probe 1.2: single-character segments and zero-word segments classify without NaN or division by zero', () => {
  const segments = [
    createMockSegment('block-1', 0, 'X', { role: 'headline', styleName: 'Title', wordCount: 1 }),
    createMockSegment('block-2', 1, '', { role: 'body', styleName: 'Normal', wordCount: 0 }),
    createMockSegment('block-3', 2, '   ', { role: 'body', styleName: 'Normal', wordCount: 0 }),
    createMockSegment('block-4', 3, '...', { role: 'body', styleName: 'Normal', wordCount: 0 }),
    createMockSegment('block-5', 4, '—', { role: 'body', styleName: 'Normal', wordCount: 0 }),
    createMockSegment('block-6', 5, '!', { role: 'body', styleName: 'Normal', wordCount: 0 }),
  ];

  const article = createMockArticle({ segments });
  const report = classifyArticleStructure(article);
  const validated = ArticleClassificationReportSchema.parse(report);

  assert.equal(validated.manuscriptMetrics.paragraphCount, 6);
  assert.equal(validated.manuscriptMetrics.wordCount, 1);
  assert.ok(!Number.isNaN(report.coverage.percent));
  assert.ok(!Number.isNaN(report.coverage.sourceBlockPercent));
  assert.ok(report.coverage.sourceBlockPercent >= 0 && report.coverage.sourceBlockPercent <= 100);
});

// ---------------------------------------------------------------------------
// SUITE 2: Massive Articles (Stress & Performance Harness)
// ---------------------------------------------------------------------------

test('empirical probe 2.1: massive article (500 paragraphs, 50,000 words) executes within performance budget', () => {
  const paragraphWords = 100;
  const paragraphText = Array.from({ length: paragraphWords }, (_, i) => `kelime${i}`).join(' ');
  const paragraphCount = 500;

  const segments: ContentSegment[] = [
    createMockSegment('block-title', 0, 'Devasa Boyutlu Makale', { role: 'headline', styleName: 'Title' }),
    createMockSegment('block-byline', 1, 'Araştırmacı Yazar', { role: 'byline', styleName: 'Byline' }),
  ];

  for (let i = 0; i < paragraphCount; i++) {
    segments.push(
      createMockSegment(`block-body-${i}`, i + 2, paragraphText, {
        role: 'body',
        styleName: 'Normal',
        wordCount: paragraphWords,
      })
    );
  }

  const expectedWords = paragraphCount * paragraphWords + 5; // + title (2) + byline (2) + 1 approx
  const article = createMockArticle({ segments });

  const start = performance.now();
  const report = classifyArticleStructure(article);
  const durationMs = performance.now() - start;

  assert.ok(durationMs < 1000, `Execution took ${durationMs.toFixed(1)}ms, expected < 1000ms`);

  const validated = ArticleClassificationReportSchema.parse(report);
  assert.equal(validated.manuscriptMetrics.paragraphCount, paragraphCount + 2);
  assert.ok(validated.manuscriptMetrics.wordCount >= 50000);
  assert.equal(report.body.status, 'classified');
  assert.equal(report.editorialRoles.length, segments.length);
});

// ---------------------------------------------------------------------------
// SUITE 3: Unusual Unicode, Combining Diacritics, RTL & Special Characters
// ---------------------------------------------------------------------------

test('empirical probe 3.1: Turkish diacritics, circumflex, RTL Arabic, Hebrew, and combining characters', () => {
  const segments = [
    createMockSegment('block-1', 0, 'Hâlid Ziya ve Nâzım Hikmet: Âlimler ve Şâirler', {
      role: 'headline',
      styleName: 'Title',
    }),
    createMockSegment('block-2', 1, 'Prof. Dr. Nâzım Hâmid', {
      role: 'byline',
      styleName: 'Byline',
    }),
    createMockSegment('block-3', 2, 'افتتاحية المجلة: مقال عن الخط العربي والتراث الإسلامي.', {
      role: 'body',
      styleName: 'Normal',
    }),
    createMockSegment('block-4', 3, 'מאמר על טיפוגרפיה עברית בימי הביניים.', {
      role: 'body',
      styleName: 'Normal',
    }),
    createMockSegment('block-5', 4, 'Combining characters: e\u0301 (é), c\u0327 (ç), g\u0306 (ğ), i\u0307 (i̇).', {
      role: 'body',
      styleName: 'Normal',
    }),
    createMockSegment('block-6', 5, 'Zero-width characters: \u200C(ZWNJ) \u200D(ZWJ) \u200B(ZWSP) \uFEFF(BOM).', {
      role: 'body',
      styleName: 'Normal',
    }),
    createMockSegment('block-7', 6, 'Emojis: 📚 🇹🇷 ✍️ 🎨 ✨ and symbols: § ¶ † ‡ © ® ™.', {
      role: 'body',
      styleName: 'Normal',
    }),
    createMockSegment('block-8', 7, 'XML special characters: <tag> & "quotes" and \'single\'.', {
      role: 'body',
      styleName: 'Normal',
    }),
  ];

  const article = createMockArticle({ segments, title: 'Hâlid Ziya ve Nâzım Hikmet' });
  const report = classifyArticleStructure(article);
  const validated = ArticleClassificationReportSchema.parse(report);

  assert.equal(validated.headline.status, 'classified');
  assert.equal(validated.headline.value, 'Hâlid Ziya ve Nâzım Hikmet: Âlimler ve Şâirler');
  assert.equal(validated.byline?.status, 'classified');
  assert.equal(validated.byline?.value, 'Prof. Dr. Nâzım Hâmid');
  assert.equal(validated.body.status, 'classified');
  assert.ok(validated.manuscriptMetrics.characterCount > 0);
  assert.ok(validated.manuscriptMetrics.wordCount > 0);
});

// ---------------------------------------------------------------------------
// SUITE 4: Complex Interview Dialogue & Ambiguous Kickers
// ---------------------------------------------------------------------------

test('empirical probe 4.1: interview dialogue with Turkish/Ottoman circumflex speaker names is detected or flagged', () => {
  // Testing speaker lines with circumflex: "Nâzım:" and "Hâlid Ziya:"
  const segmentsWithCircumflex = [
    createMockSegment('block-1', 0, 'Edebiyat ve Sanat Üzerine Konuşmalar', { role: 'headline', styleName: 'Title' }),
    createMockSegment('block-2', 1, 'Hâlid Ziya: Roman sanatının incelikleri hakkında ne düşünüyorsunuz?', {
      role: 'body',
      styleName: 'Normal',
    }),
    createMockSegment('block-3', 2, 'Nâzım: Şiir ve roman halkın vicdanını aksettirmelidir.', {
      role: 'body',
      styleName: 'Normal',
    }),
  ];

  const articleCircumflex = createMockArticle({ segments: segmentsWithCircumflex });
  const reportCircumflex = classifyArticleStructure(articleCircumflex);
  ArticleClassificationReportSchema.parse(reportCircumflex);

  // Testing standard speaker lines: "Ahmet:" and "Mehmet:"
  const segmentsStandard = [
    createMockSegment('block-1', 0, 'Edebiyat ve Sanat Üzerine Konuşmalar', { role: 'headline', styleName: 'Title' }),
    createMockSegment('block-2', 1, 'Ahmet: Roman sanatının incelikleri hakkında ne düşünüyorsunuz?', {
      role: 'body',
      styleName: 'Normal',
    }),
    createMockSegment('block-3', 2, 'Mehmet: Şiir ve roman halkın vicdanını aksettirmelidir.', {
      role: 'body',
      styleName: 'Normal',
    }),
  ];

  const articleStandard = createMockArticle({ segments: segmentsStandard });
  const reportStandard = classifyArticleStructure(articleStandard);
  ArticleClassificationReportSchema.parse(reportStandard);

  assert.equal(reportStandard.articleType.value, 'interview');
  assert.equal(reportStandard.articleType.status, 'classified');
  assert.equal(reportStandard.sectionRole?.value, 'interview');
});

test('empirical probe 4.2: single speaker line does not falsely classify as interview', () => {
  const segments = [
    createMockSegment('block-1', 0, 'Deneme Başlığı', { role: 'headline', styleName: 'Title' }),
    createMockSegment('block-2', 1, 'Yazar: Bu makale bir denemedir.', { role: 'body', styleName: 'Normal' }),
    createMockSegment('block-3', 2, 'Burada ikinci bir konuşmacı bulunmamaktadır.', { role: 'body', styleName: 'Normal' }),
  ];

  const article = createMockArticle({ segments });
  const report = classifyArticleStructure(article);
  ArticleClassificationReportSchema.parse(report);

  assert.notEqual(report.articleType.value, 'interview');
  assert.equal(report.articleType.value, 'essay');
});

test('empirical probe 4.3: section kickers in first 3 segments map accurately to section roles', () => {
  const testCases: Array<{ kicker: string; expectedSection: string }> = [
    { kicker: 'SUNUŞ', expectedSection: 'editorial' },
    { kicker: 'Editörden', expectedSection: 'editorial' },
    { kicker: 'Başyazı', expectedSection: 'editorial' },
    { kicker: 'DOSYA', expectedSection: 'focus' },
    { kicker: 'Özel Dosya', expectedSection: 'focus' },
    { kicker: 'Odak', expectedSection: 'focus' },
    { kicker: 'Söyleşi', expectedSection: 'interview' },
    { kicker: 'Röportaj', expectedSection: 'interview' },
    { kicker: 'Şiir', expectedSection: 'poetry' },
    { kicker: 'Kitaplık', expectedSection: 'critique' },
    { kicker: 'Kitap Eleştirisi', expectedSection: 'critique' },
    { kicker: 'Haberler', expectedSection: 'news' },
    { kicker: 'Kültür Sanat', expectedSection: 'arts' },
    { kicker: 'Künye', expectedSection: 'colophon' },
    { kicker: 'içindekiler', expectedSection: 'contents' },
    { kicker: 'Deneme', expectedSection: 'essay' },
  ];

  for (const { kicker, expectedSection } of testCases) {
    const segments = [
      createMockSegment('block-kicker', 0, kicker, { role: 'lead', styleName: 'Kicker' }),
      createMockSegment('block-title', 1, 'Ana Başlık', { role: 'headline', styleName: 'Title' }),
      createMockSegment('block-body', 2, 'Gövde metni buradadır.', { role: 'body', styleName: 'Normal' }),
    ];
    const article = createMockArticle({ segments });
    const report = classifyArticleStructure(article);
    ArticleClassificationReportSchema.parse(report);

    assert.equal(
      report.sectionRole?.value,
      expectedSection,
      `Kicker '${kicker}' should map to section '${expectedSection}', got '${report.sectionRole?.value}'`
    );
    assert.equal(report.sectionRole?.status, 'classified');
  }
});

// ---------------------------------------------------------------------------
// SUITE 5: Mismatched SHA-256 Hashes and Immutability
// ---------------------------------------------------------------------------

test('empirical probe 5.1: mismatched SHA-256 between article and ledger throws DOCX_CONTENT_LEDGER_SOURCE_MISMATCH', () => {
  const article = createMockArticle();
  const mockLedger: DocxContentLedger = {
    format: 'folioweave-docx-content-ledger',
    version: 1,
    source: {
      articleId: 'test-article-1',
      fileId: 'file-1',
      fileName: 'test.docx',
      sha256: 'deadbeef'.repeat(8), // Deliberate mismatch
      byteLength: 1024,
    },
    normalization: {
      unicode: 'none',
      lineEndings: 'w:br-and-w:cr-map-to-lf',
      paragraphSeparators: 'represented-by-block-boundaries',
      tabs: 'w:tab-maps-to-tab',
      offsetUnit: 'utf16-code-units-and-unicode-code-points',
      revisionView: 'accepted-insertions-included-deletions-excluded',
    },
    fingerprints: {
      sourceBytesSha256: 'deadbeef'.repeat(8),
      sourceTextSha256: 'deadbeef'.repeat(8),
      representationSha256: 'deadbeef'.repeat(8),
    },
    accounting: {
      blockCount: 0,
      runCount: 0,
      topLevelRunCount: 0,
      tableRunCount: 0,
      noteRunCount: 0,
      hyperlinkCount: 0,
      noteReferenceCount: 0,
      mediaReferenceCount: 0,
      revisionCount: 0,
      unsupportedConstructCount: 0,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
    },
    blocks: [],
    notes: [],
    unsupportedConstructs: [],
  };

  assert.throws(
    () => classifyArticleStructure(article, mockLedger),
    /DOCX_CONTENT_LEDGER_SOURCE_MISMATCH/
  );
});

test('empirical probe 5.2: classification does not mutate source article (immutability oracle)', () => {
  const article = createMockArticle();
  const serializedBefore = JSON.stringify(article);

  const report = classifyArticleStructure(article);
  const serializedAfter = JSON.stringify(article);

  assert.equal(
    serializedBefore,
    serializedAfter,
    'Source StructuredArticle must remain strictly immutable across classification'
  );
  ArticleClassificationReportSchema.parse(report);
});

// ---------------------------------------------------------------------------
// SUITE 6: Empirical Findings (Verified Remediated Behaviors)
// ---------------------------------------------------------------------------

test('empirical finding 1 (REMEDIATED): Turkish uppercase dotted İ in kickers maps to contents', () => {
  const segments = [
    createMockSegment('block-kicker', 0, 'İçindekiler', { role: 'lead', styleName: 'Kicker' }),
    createMockSegment('block-title', 1, 'Dergide Bu Ay', { role: 'headline', styleName: 'Title' }),
    createMockSegment('block-body', 2, 'Gövde metni buradadır.', { role: 'body', styleName: 'Normal' }),
  ];
  const article = createMockArticle({ segments });
  const report = classifyArticleStructure(article);

  assert.equal(report.sectionRole?.value, 'contents');
  assert.equal(report.sectionRole?.status, 'classified');
});

test('empirical finding 2 (REMEDIATED): Turkish circumflex in speaker names (Nâzım:, Hâlid Ziya:) classifies as interview', () => {
  const segments = [
    createMockSegment('block-1', 0, 'Edebiyat Konuşmaları', { role: 'headline', styleName: 'Title' }),
    createMockSegment('block-2', 1, 'Hâlid Ziya: Roman sanatı hakkında ne düşünüyorsunuz?', {
      role: 'body',
      styleName: 'Normal',
    }),
    createMockSegment('block-3', 2, 'Nâzım: Sanat halkın davasına hizmet etmelidir.', {
      role: 'body',
      styleName: 'Normal',
    }),
  ];
  const article = createMockArticle({ segments });
  const report = classifyArticleStructure(article);

  assert.equal(report.articleType.value, 'interview');
  assert.equal(report.articleType.status, 'classified');
  assert.equal(report.sectionRole?.value, 'interview');
});

test('empirical finding 3 (REMEDIATED): Missing headline or missing body (status not-found) triggers reviewRequired', () => {
  // Case A: Headline-only article (no body paragraphs)
  const articleNoBody = createMockArticle({
    segments: [
      createMockSegment('block-1', 0, 'Yalnızca Başlık', { role: 'headline', styleName: 'Title' }),
    ],
  });
  const reportNoBody = classifyArticleStructure(articleNoBody);

  // Case B: Body-only article (no headline) with interview dialogue
  const articleNoHeadline = createMockArticle({
    editorialType: 'interview',
    segments: [
      createMockSegment('block-1', 0, 'Ahmet: İlk soru cevabı.', { role: 'body', styleName: 'Normal' }),
      createMockSegment('block-2', 1, 'Mehmet: İkinci soru cevabı.', { role: 'body', styleName: 'Normal' }),
    ],
  });
  const reportNoHeadline = classifyArticleStructure(articleNoHeadline);

  assert.equal(reportNoBody.body.status, 'not-found');
  assert.equal(reportNoBody.reviewRequired, true);
  assert.ok(reportNoBody.refusalReasons?.some((r) => r.includes('Body prose is missing')));

  assert.equal(reportNoHeadline.headline.status, 'not-found');
  assert.equal(reportNoHeadline.reviewRequired, true);
  assert.ok(reportNoHeadline.refusalReasons?.some((r) => r.includes('Headline is missing')));
});
