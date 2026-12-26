import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CanonicalProofKindSchema,
  SCHEMA_VERSION,
  UploadedFileRecordSchema,
  normalizeProofKind,
  normalizeUploadedFileProofKind,
} from '../packages/contracts/src/common.ts';
import type { DocxLossAccounting, StructuredArticle } from '../packages/contracts/src/docx.ts';
import { PageFitEvidenceClassificationSchema } from '../packages/contracts/src/issue-plan.ts';
import {
  OfflineProofKindSchema,
  ProofClassificationSchema,
  buildOfflineProofBundle,
  evaluatePrintVisualPreflight,
  fromCanonicalProofKind,
  toCanonicalProofKind,
} from '../packages/renderer-contracts/src/index.ts';
import {
  QualityControlView,
  getRenderStatusPresentation,
  summarizeDocxAccountability,
} from '../src/components/DesignDnaAndQualityViews.tsx';
import { JobProgressPanel } from '../src/components/JobProgressPanel.tsx';

function makeArticle(
  id: string,
  lossOverrides: Partial<DocxLossAccounting> = {},
): StructuredArticle {
  return {
    schemaVersion: SCHEMA_VERSION,
    articleId: id,
    sourceFileId: `file-${id}`,
    sourceFileName: `${id}.docx`,
    sourceSha256: 'a'.repeat(64),
    importedAt: '2026-12-25T00:00:00.000Z',
    editorialType: 'essay',
    title: `Makale ${id}`,
    bylineCandidate: null,
    subtitleCandidate: null,
    segments: [],
    images: [],
    lossAccounting: {
      totalSourceBlocks: 10,
      preservedBlocks: 10,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: 500,
      totalWordsExtracted: 80,
      footnotesDetected: 0,
      unlinkedFootnotesCount: 0,
      trackedInsertionsCount: 0,
      trackedDeletionsCount: 0,
      tablesDetected: 0,
      embeddedMediaCount: 0,
      warnings: [],
      ...lossOverrides,
    },
    classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: false,
    isSampleData: true,
  };
}

test('canonical proof taxonomy aligns OfflineProofKindSchema, PageFitEvidenceClassificationSchema, and ProofClassificationSchema', () => {
  assert.deepEqual(OfflineProofKindSchema.options, CanonicalProofKindSchema.options);
  assert.equal(OfflineProofKindSchema.safeParse('native-produced-unreviewed').success, true);
  assert.equal(PageFitEvidenceClassificationSchema.safeParse('native-produced-unreviewed').success, true);

  for (const classification of ProofClassificationSchema.options) {
    const canonical = toCanonicalProofKind(classification);
    assert.equal(CanonicalProofKindSchema.safeParse(canonical).success, true);
    assert.equal(fromCanonicalProofKind(canonical), classification);
  }
});

test('UploadedFileRecordSchema enforces kind/proofKind consistency while preserving legacy normalization and none', () => {
  const baseRecord = {
    fileId: 'file-1',
    projectId: 'proj-1',
    originalName: 'sample.idml',
    sanitizedName: 'sample.idml',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    sizeBytes: 128,
    sha256: 'b'.repeat(64),
    uploadedAt: '2026-01-01T00:00:00.000Z',
    status: 'parsed' as const,
    isSampleData: false,
  };

  assert.equal(normalizeProofKind('approximate-idml-preview'), 'approximate-structural-idml');
  assert.equal(normalizeUploadedFileProofKind('approximate-idml-preview'), 'approximate-structural-idml');
  assert.equal(normalizeUploadedFileProofKind('none'), 'none');

  // Positive IDML cases: canonical, legacy normalization, and none
  assert.equal(
    UploadedFileRecordSchema.parse({ ...baseRecord, kind: 'idml', proofKind: 'approximate-structural-idml' }).proofKind,
    'approximate-structural-idml',
  );
  assert.equal(
    UploadedFileRecordSchema.parse({ ...baseRecord, kind: 'idml', proofKind: 'approximate-idml-preview' }).proofKind,
    'approximate-structural-idml',
  );
  assert.equal(
    UploadedFileRecordSchema.parse({ ...baseRecord, kind: 'idml', status: 'rejected', proofKind: 'none' }).proofKind,
    'none',
  );

  // Positive PDF cases: canonical source-proof-pdf and none
  assert.equal(
    UploadedFileRecordSchema.parse({
      ...baseRecord,
      originalName: 'proof.pdf',
      sanitizedName: 'proof.pdf',
      mimeType: 'application/pdf',
      kind: 'pdf',
      proofKind: 'source-proof-pdf',
    }).proofKind,
    'source-proof-pdf',
  );
  assert.equal(
    UploadedFileRecordSchema.parse({
      ...baseRecord,
      originalName: 'proof.pdf',
      sanitizedName: 'proof.pdf',
      mimeType: 'application/pdf',
      kind: 'pdf',
      status: 'rejected',
      proofKind: 'none',
    }).proofKind,
    'none',
  );

  // Positive non-proof file kinds with none
  for (const kind of ['docx', 'image', 'unsupported'] as const) {
    assert.equal(
      UploadedFileRecordSchema.parse({ ...baseRecord, kind, proofKind: 'none' }).proofKind,
      'none',
    );
  }

  // Mismatch rejections
  const invalidPairs: Array<{ kind: 'idml' | 'pdf' | 'docx' | 'image' | 'unsupported'; proofKind: string }> = [
    { kind: 'idml', proofKind: 'source-proof-pdf' },
    { kind: 'pdf', proofKind: 'approximate-structural-idml' },
    { kind: 'pdf', proofKind: 'approximate-idml-preview' },
    { kind: 'docx', proofKind: 'source-proof-pdf' },
    { kind: 'docx', proofKind: 'approximate-structural-idml' },
    { kind: 'image', proofKind: 'approximate-structural-idml' },
    { kind: 'unsupported', proofKind: 'source-proof-pdf' },
  ];
  for (const pair of invalidPairs) {
    const result = UploadedFileRecordSchema.safeParse({
      ...baseRecord,
      kind: pair.kind,
      proofKind: pair.proofKind,
    });
    assert.equal(
      result.success,
      false,
      `Expected ${pair.kind} + ${pair.proofKind} to be rejected`,
    );
  }
});

test('OfflineProofBundle accepts native-produced-unreviewed only for native-indesign renderers with nativeLayoutVerified=false', () => {
  const preflight = evaluatePrintVisualPreflight({
    assertedPrintReady: false,
    nativePdfBinaryAvailable: false,
    nativeFontBinariesAvailable: false,
  });
  const artifact = {
    role: 'derivative' as const,
    path: 'derivatives/native-draft.pdf',
    mediaType: 'application/pdf',
    bytes: Buffer.from('%PDF-1.7 synthetic'),
  };

  assert.throws(() => {
    buildOfflineProofBundle({
      bundleId: 'bundle-forged-native-unreviewed',
      createdAt: '2026-12-25T00:00:00.000Z',
      projectId: 'proj-1',
      proofKind: 'native-produced-unreviewed',
      rendererId: 'dry-run-structural-validator',
      rendererKind: 'structural',
      nativeLayoutVerified: false,
      artifacts: [artifact],
      preflight,
    });
  }, /Forged native-produced-unreviewed claim rejected/);

  const honestNativeUnreviewed = buildOfflineProofBundle({
    bundleId: 'bundle-native-unreviewed',
    createdAt: '2026-12-25T00:00:00.000Z',
    projectId: 'proj-1',
    proofKind: 'native-produced-unreviewed',
    rendererId: 'adobe-indesign-uxp-bridge',
    rendererKind: 'native-indesign',
    nativeLayoutVerified: false,
    artifacts: [artifact],
    preflight,
  });
  assert.equal(honestNativeUnreviewed.proofKind, 'native-produced-unreviewed');
  assert.equal(honestNativeUnreviewed.nativeLayoutVerified, false);
});

test('QualityControlView renders green %100 accountability only when all loss-accounting totals reconcile with zero issues', () => {
  const cleanArticle = makeArticle('clean', { totalSourceBlocks: 10, preservedBlocks: 10 });
  const secondCleanArticle = makeArticle('clean-2', { totalSourceBlocks: 6, preservedBlocks: 6 });
  const cleanSummary = summarizeDocxAccountability([cleanArticle, secondCleanArticle]);
  assert.equal(cleanSummary.status, 'complete');
  assert.equal(cleanSummary.inconsistentArticlesCount, 0);
  assert.equal(cleanSummary.totalSourceBlocks, 16);
  assert.equal(cleanSummary.preservedBlocks, 16);
  assert.equal(cleanSummary.toneClass, 'text-[#137A3B]');
  assert.equal(cleanSummary.label, '%100 (Sessiz silme yok)');

  const cleanHtml = renderToStaticMarkup(React.createElement(QualityControlView, {
    idmlReports: {},
    articles: [cleanArticle, secondCleanArticle],
    plan: null,
  }));
  assert.match(cleanHtml, /text-\[#137A3B\][^>]*>%100 \(Sessiz silme yok\)/);

  const emptySummary = summarizeDocxAccountability([]);
  assert.equal(emptySummary.status, 'empty');
  assert.notEqual(emptySummary.toneClass, 'text-[#137A3B]');
});

test('summarizeDocxAccountability rejects missing, contradictory, and over-counted totals from rendering green %100', () => {
  const contradictory = makeArticle('contradictory', {
    totalSourceBlocks: 10,
    preservedBlocks: 0,
    reviewRequiredBlocks: 0,
    unsupportedBlocks: 0,
    unlinkedFootnotesCount: 0,
    warnings: [],
  });
  const missingZeroTotal = makeArticle('missing-zero', {
    totalSourceBlocks: 0,
    preservedBlocks: 0,
    reviewRequiredBlocks: 0,
    unsupportedBlocks: 0,
    unlinkedFootnotesCount: 0,
    warnings: [],
  });
  const missingFields = {
    ...makeArticle('missing-fields'),
    lossAccounting: {
      ...makeArticle('missing-fields').lossAccounting,
      totalSourceBlocks: undefined as unknown as number,
      preservedBlocks: NaN,
    },
  };
  const overcountedPreserved = makeArticle('overcounted-preserved', {
    totalSourceBlocks: 10,
    preservedBlocks: 12,
    reviewRequiredBlocks: 0,
    unsupportedBlocks: 0,
  });
  const overcountedSum = makeArticle('overcounted-sum', {
    totalSourceBlocks: 5,
    preservedBlocks: 4,
    reviewRequiredBlocks: 2,
    unsupportedBlocks: 0,
  });

  for (const [name, articleList, expectedInconsistent] of [
    ['contradictory (10 total, 0 preserved, 0 issues)', [contradictory], 1],
    ['missing zero totalSourceBlocks', [missingZeroTotal], 1],
    ['missing/NaN lossAccounting fields', [missingFields], 1],
    ['over-counted preservedBlocks > totalSourceBlocks', [overcountedPreserved], 1],
    ['over-counted accounted sum > totalSourceBlocks', [overcountedSum], 1],
    [
      'cross-article cancellation (-2 and +2)',
      [
        makeArticle('under', { totalSourceBlocks: 10, preservedBlocks: 8 }),
        makeArticle('over', { totalSourceBlocks: 10, preservedBlocks: 12 }),
      ],
      2,
    ],
  ] as Array<[string, StructuredArticle[], number]>) {
    const summary = summarizeDocxAccountability(articleList);
    assert.equal(summary.status, 'review-required', `${name} must not render complete`);
    assert.equal(summary.hasIssues, true, `${name} must flag hasIssues`);
    assert.equal(summary.inconsistentArticlesCount, expectedInconsistent, `${name} inconsistent article count`);
    assert.equal(summary.toneClass, 'text-[#B45309]', `${name} must use amber tone`);
    assert.notEqual(summary.toneClass, 'text-[#137A3B]');
    assert.match(summary.detail, /tutarsız blok muhasebesi/);

    const html = renderToStaticMarkup(React.createElement(QualityControlView, {
      idmlReports: {},
      articles: articleList,
      plan: null,
    }));
    assert.match(html, /text-\[#B45309\][^>]*>İnceleme Gerekli/);
    assert.doesNotMatch(html, /%100 \(Sessiz silme yok\)/);
  }
});

test('QualityControlView renders amber non-green warning state with exact counts when any DOCX loss or warning exists', () => {
  const cases: Array<{ name: string; overrides: Partial<DocxLossAccounting>; expectedPattern: RegExp }> = [
    { name: 'unsupportedBlocks', overrides: { unsupportedBlocks: 2 }, expectedPattern: /2 desteklenmeyen blok/ },
    { name: 'reviewRequiredBlocks', overrides: { reviewRequiredBlocks: 3 }, expectedPattern: /3 inceleme gereken blok/ },
    { name: 'unlinkedFootnotesCount', overrides: { unlinkedFootnotesCount: 1 }, expectedPattern: /1 eşleşmemiş dipnot/ },
    { name: 'warnings', overrides: { warnings: ['Tablo hücresi birleştirildi'] }, expectedPattern: /1 uyarı/ },
  ];

  for (const testCase of cases) {
    const article = makeArticle(testCase.name, testCase.overrides);
    const summary = summarizeDocxAccountability([article]);
    assert.equal(summary.status, 'review-required', `${testCase.name} must trigger review-required`);
    assert.equal(summary.toneClass, 'text-[#B45309]', `${testCase.name} must use amber tone`);
    assert.match(summary.detail, testCase.expectedPattern);

    const html = renderToStaticMarkup(React.createElement(QualityControlView, {
      idmlReports: {},
      articles: [article],
      plan: null,
    }));
    assert.match(html, /text-\[#B45309\][^>]*>İnceleme Gerekli/);
    assert.match(html, testCase.expectedPattern);
    assert.doesNotMatch(html, /%100 \(Sessiz silme yok\)/);
  }
});

test('ExportView render status presentation separates visual and native-app verification predicates while preserving displayed status labels', () => {
  const structural = getRenderStatusPresentation('structurally-validated', 'succeeded');
  assert.equal(structural.isVisuallyVerified, false);
  assert.equal(structural.isNativeAppVerified, false);
  assert.equal('isNativeVerified' in structural, false);
  assert.equal(structural.panelState, 'structurally-validated');
  assert.match(structural.statusClassName, /text-\[#B45309\]/);
  assert.doesNotMatch(structural.statusClassName, /text-\[#137A3B\]/);
  assert.equal(structural.badgeLabel, 'structurally-validated (Yerel InDesign doğrulaması yapılmadı)');
  assert.equal(
    structural.notice,
    'Yapısal ön doğrulama tamamlandı; yerel Adobe InDesign doğrulaması henüz yapılmadı.',
  );

  const panelHtml = renderToStaticMarkup(React.createElement(JobProgressPanel, {
    jobId: 'job-dryrun-1',
    state: structural.panelState,
    warnings: [],
  }));
  assert.match(panelHtml, /Yapısal doğrulandı \(Yerel InDesign doğrulanmadı\)/);
  assert.doesNotMatch(panelHtml, /İş durumu: Tamamlandı\./);

  const visuallyVerified = getRenderStatusPresentation('visually-verified', 'succeeded');
  assert.equal(visuallyVerified.isVisuallyVerified, true);
  assert.equal(visuallyVerified.isNativeAppVerified, false);
  assert.equal('isNativeVerified' in visuallyVerified, false);
  assert.match(visuallyVerified.statusClassName, /text-\[#137A3B\]/);
  assert.equal(visuallyVerified.badgeLabel, 'visually-verified');
  assert.equal(visuallyVerified.panelState, 'succeeded');
  assert.equal(visuallyVerified.notice, null);

  const nativeAppVerified = getRenderStatusPresentation('native-app-verified', 'succeeded');
  assert.equal(nativeAppVerified.isVisuallyVerified, false);
  assert.equal(nativeAppVerified.isNativeAppVerified, true);
  assert.equal('isNativeVerified' in nativeAppVerified, false);
  assert.match(nativeAppVerified.statusClassName, /text-\[#137A3B\]/);
  assert.equal(nativeAppVerified.badgeLabel, 'native-app-verified');
  assert.equal(nativeAppVerified.panelState, 'succeeded');
  assert.equal(nativeAppVerified.notice, null);

  const failed = getRenderStatusPresentation('failed');
  assert.equal(failed.isVisuallyVerified, false);
  assert.equal(failed.isNativeAppVerified, false);
  assert.match(failed.statusClassName, /text-\[#DC2626\]/);
  assert.equal(failed.badgeLabel, 'failed');
  assert.equal(failed.panelState, 'failed');
  assert.equal(failed.notice, null);

  for (const nonVerifiedStatus of ['not-configured', 'queued', 'running', 'native-produced-unreviewed'] as const) {
    const nonVerified = getRenderStatusPresentation(nonVerifiedStatus);
    assert.equal(nonVerified.isVisuallyVerified, false);
    assert.equal(nonVerified.isNativeAppVerified, false);
    assert.equal(nonVerified.badgeLabel, nonVerifiedStatus);
    assert.doesNotMatch(nonVerified.statusClassName, /text-\[#137A3B\]/);
    assert.equal(nonVerified.notice, null);
  }
});

test('presentation predicate refinement preserves canonical proof taxonomy and proof-promotion guards unchanged', () => {
  assert.deepEqual(CanonicalProofKindSchema.options, [
    'approximate-structural-idml',
    'source-proof-pdf',
    'native-produced-unreviewed',
    'native-app-verified',
  ]);
  assert.equal(CanonicalProofKindSchema.safeParse('visually-verified').success, false);
  assert.equal(OfflineProofKindSchema.safeParse('visually-verified').success, false);

  const preflight = evaluatePrintVisualPreflight({
    assertedPrintReady: false,
    nativePdfBinaryAvailable: false,
    nativeFontBinariesAvailable: false,
  });
  const artifact = {
    role: 'derivative' as const,
    path: 'derivatives/native-draft.pdf',
    mediaType: 'application/pdf',
    bytes: Buffer.from('%PDF-1.7 synthetic'),
  };

  assert.throws(() => {
    buildOfflineProofBundle({
      bundleId: 'bundle-forged-native-verified',
      createdAt: '2026-12-25T00:00:00.000Z',
      projectId: 'proj-1',
      proofKind: 'native-app-verified',
      rendererId: 'dry-run-structural-validator',
      rendererKind: 'structural',
      nativeLayoutVerified: true,
      artifacts: [artifact],
      preflight,
    });
  }, /Forged native-app-verified claim rejected/);

  assert.throws(() => {
    buildOfflineProofBundle({
      bundleId: 'bundle-unreviewed-promoted-true',
      createdAt: '2026-12-25T00:00:00.000Z',
      projectId: 'proj-1',
      proofKind: 'native-produced-unreviewed',
      rendererId: 'adobe-indesign-uxp-bridge',
      rendererKind: 'native-indesign',
      nativeLayoutVerified: true,
      artifacts: [artifact],
      preflight,
    });
  }, /nativeLayoutVerified|native-app-verified/i);
});
