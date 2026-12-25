import test from 'node:test';
import assert from 'node:assert/strict';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import type { ContentSegment, StructuredArticle } from '../packages/contracts/src/docx.ts';
import { PageFitMeasurementRecordSchema } from '../packages/contracts/src/issue-plan.ts';
import {
  assertOfflinePageFitHonesty,
  computeHeuristicPageRangeFromMetrics,
  extractManuscriptMetrics,
  OfflineHeuristicPageFitAdapter,
  type DocxFidelityIRLike,
} from '../packages/issue-planner/src/index.ts';

function buildSegment(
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

function buildArticle(id: string, wordTarget: number, editorialType: StructuredArticle['editorialType'] = 'essay'): StructuredArticle {
  const sentence = 'Edebiyat dergiciliğinde sayfa mizanpajı ve tipografik denge okuma deneyimini belirler.';
  const segCount = Math.max(2, Math.ceil(wordTarget / 10));
  const segments: ContentSegment[] = [
    buildSegment('block-0', 0, `Makale Başlığı ${id}`, { role: 'headline', styleName: 'Title', headingLevel: 1 }),
    buildSegment('block-1', 1, 'Ayşe Yılmaz', { role: 'byline', styleName: 'Byline' }),
  ];
  for (let i = 0; i < segCount; i++) {
    segments.push(buildSegment(`block-${i + 2}`, i + 2, sentence, { wordCount: 10 }));
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    articleId: id,
    sourceFileId: `file-${id}`,
    sourceFileName: `${id}.docx`,
    sourceSha256: 'a'.repeat(64),
    importedAt: '2026-10-27T00:00:00.000Z',
    editorialType,
    title: `Makale Başlığı ${id}`,
    subtitleCandidate: null,
    bylineCandidate: 'Ayşe Yılmaz',
    segments,
    images: [],
    lossAccounting: {
      totalSourceBlocks: segments.length,
      preservedBlocks: segments.length,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: segments.reduce((s, seg) => s + seg.charCount, 0),
      totalWordsExtracted: segments.reduce((s, seg) => s + seg.wordCount, 0),
      footnotesDetected: 0,
      unlinkedFootnotesCount: 0,
      trackedInsertionsCount: 0,
      trackedDeletionsCount: 0,
      tablesDetected: 0,
      embeddedMediaCount: 0,
      warnings: [],
    },
    classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: true,
    isSampleData: false,
  };
}

test('#33 Offline Page-Fit: OfflineHeuristicPageFitAdapter labels all estimates as heuristic-unmeasured and nativeLayoutVerified=false', () => {
  const adapter = new OfflineHeuristicPageFitAdapter();
  assert.equal(adapter.mode, 'offline-heuristic');

  const article = buildArticle('essay-900w', 900, 'essay');
  const record = adapter.estimateFromStructuredArticle(article);

  PageFitMeasurementRecordSchema.parse(record);
  assert.equal(record.articleId, 'essay-900w');
  assert.equal(record.estimatedPages.source, 'heuristic-unmeasured');
  assert.equal(record.evidenceClassification, 'heuristic-unmeasured');
  assert.equal(record.nativeLayoutVerified, false);
  assert.ok(record.estimatedPages.min >= 2);
  assert.ok(record.estimatedPages.max >= record.estimatedPages.min);
});

test('#33 Offline Page-Fit: Design DNA recommendations produce approximate-structural-idml evidence while keeping PageRangeEstimate.source as heuristic-unmeasured', () => {
  const adapter = new OfflineHeuristicPageFitAdapter();
  const article = buildArticle('essay-1100w', 1100, 'essay');

  const record = adapter.estimateFromStructuredArticle(article, {
    designDnaRecommendation: {
      archetypeId: 'karabatak-essay-2p',
      label: 'Karabatak 2 Sayfa Deneme',
      pageCount: 2,
      heuristicAffinityScore: 0.88,
      sourceIssueId: 'karabatak-87',
      sourceSha256: 'b'.repeat(64),
      designEraId: 'era-2024',
      reviewLifecycleStatus: 'approved',
      supportCount: 8,
      factorRationales: ['Rol ve kelime uyumu'],
    },
  });

  PageFitMeasurementRecordSchema.parse(record);
  assert.equal(record.estimatedPages.source, 'heuristic-unmeasured');
  assert.equal(record.evidenceClassification, 'approximate-structural-idml');
  assert.equal(record.uncalibratedDesignDnaAffinity, 0.88);
  assert.equal(record.nativeLayoutVerified, false);
});

test('#33 Offline Page-Fit: High-word-count article mapped to a 1-page archetype flags high-heuristic oversetRisk and emits warning', () => {
  const { estimatedPages, oversetRisk, warnings } = computeHeuristicPageRangeFromMetrics(
    {
      wordCount: 2400,
      characterCount: 15000,
      paragraphCount: 30,
      imageCount: 2,
      tableCount: 1,
      footnoteCount: 4,
      hasSubtitle: true,
      hasByline: true,
      pullquoteCount: 1,
      referenceCount: 2,
    },
    'essay',
    undefined,
    {
      archetypeId: 'brief-1p',
      label: 'Tek Sayfa Kısa Yazı',
      pageCount: 1,
      heuristicAffinityScore: 0.52,
      sourceIssueId: 'issue-1',
      designEraId: 'era-2024',
      reviewLifecycleStatus: 'inferred',
      factorRationales: [],
    }
  );

  assert.equal(estimatedPages.source, 'heuristic-unmeasured');
  assert.equal(oversetRisk, 'high-heuristic');
  assert.ok(warnings.length > 0);
  assert.ok(estimatedPages.min > 1);
});

test('#33 Offline Page-Fit: assertOfflinePageFitHonesty rejects fabricated native-app-verified claims and uncalibrated Design DNA confidence claims', () => {
  assert.throws(
    () =>
      assertOfflinePageFitHonesty({
        claimedEvidenceClassification: 'native-app-verified',
      }),
    /FABRICATED_NATIVE_FIT_REJECTED/
  );

  assert.throws(
    () =>
      assertOfflinePageFitHonesty({
        nativeLayoutVerified: true,
      }),
    /FABRICATED_NATIVE_FIT_REJECTED/
  );

  assert.throws(
    () =>
      assertOfflinePageFitHonesty({
        claimCalibratedFromDesignDna: true,
      }),
    /UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED/
  );

  assert.throws(
    () =>
      assertOfflinePageFitHonesty({
        estimatedPages: { min: 4, max: 2, source: 'heuristic-unmeasured' },
      }),
    /GECERSIZ_SAYFA_ARALIGI/
  );
});

test('#31/#33 Forward Compatibility: extractManuscriptMetrics supports PR #45 DocxFidelityIRLike input', () => {
  const irInput: DocxFidelityIRLike = {
    format: 'folioweave-docx-fidelity-ir',
    blocks: [
      {
        kind: 'paragraph',
        id: 'block-0',
        sourceOrder: 0,
        role: 'headline',
        styleName: 'Title',
        runs: [{ text: 'Mimari ve Edebiyat İlişkisi' }],
      },
      {
        kind: 'paragraph',
        id: 'block-1',
        sourceOrder: 1,
        role: 'subtitle',
        styleName: 'Subtitle',
        runs: [{ text: 'Mekânın anlatıdaki izdüşümleri' }],
      },
      {
        kind: 'paragraph',
        id: 'block-2',
        sourceOrder: 2,
        role: 'byline',
        styleName: 'Byline',
        runs: [{ text: 'Doç. Dr. Elif Kaya' }],
      },
      {
        kind: 'paragraph',
        id: 'block-3',
        sourceOrder: 3,
        role: 'body',
        styleName: 'Normal',
        runs: [{ text: 'Şehir ve edebiyat birbirini besleyen iki temel disiplindir.' }],
      },
      {
        kind: 'table',
        id: 'block-4',
        sourceOrder: 4,
      },
      {
        kind: 'paragraph',
        id: 'block-5',
        sourceOrder: 5,
        role: 'heading',
        styleName: 'Heading1',
        runs: [{ text: 'KAYNAKÇA' }],
      },
      {
        kind: 'paragraph',
        id: 'block-6',
        sourceOrder: 6,
        role: 'body',
        styleName: 'Normal',
        runs: [{ text: '[1] Tanpınar, A. H. Beş Şehir, 1946.' }],
      },
    ],
    notes: {
      references: [{ id: 'fn-1' }, { id: 'fn-2' }],
    },
    mediaLibrary: {
      assets: [{ id: 'img-1' }],
    },
  };

  const metrics = extractManuscriptMetrics(irInput);
  assert.equal(metrics.hasSubtitle, true);
  assert.equal(metrics.hasByline, true);
  assert.equal(metrics.imageCount, 1);
  assert.equal(metrics.tableCount, 1);
  assert.equal(metrics.footnoteCount, 2);
  assert.equal(metrics.referenceCount, 1, 'KAYNAKÇA heading itself is not counted as a reference entry');
  assert.ok(metrics.wordCount > 10);
});
