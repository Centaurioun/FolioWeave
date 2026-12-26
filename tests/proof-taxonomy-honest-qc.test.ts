import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CanonicalProofKindSchema,
  PageFitEvidenceClassificationSchema,
  SCHEMA_VERSION,
  UploadedFileRecordSchema,
  normalizeProofKind,
  normalizeUploadedFileProofKind,
  type DocxLossAccounting,
  type StructuredArticle,
} from '../packages/contracts/src/index.ts';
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

test('legacy approximate-idml-preview normalizes cleanly to approximate-structural-idml', () => {
  assert.equal(normalizeProofKind('approximate-idml-preview'), 'approximate-structural-idml');
  assert.equal(normalizeUploadedFileProofKind('approximate-idml-preview'), 'approximate-structural-idml');
  assert.equal(normalizeUploadedFileProofKind('none'), 'none');

  const parsed = UploadedFileRecordSchema.parse({
    fileId: 'file-legacy-1',
    projectId: 'proj-1',
    originalName: 'legacy.idml',
    sanitizedName: 'legacy.idml',
    kind: 'idml',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    sizeBytes: 128,
    sha256: 'b'.repeat(64),
    uploadedAt: '2026-01-01T00:00:00.000Z',
    status: 'parsed',
    proofKind: 'approximate-idml-preview',
    isSampleData: false,
  });
  assert.equal(parsed.proofKind, 'approximate-structural-idml');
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

test('QualityControlView renders green %100 accountability only when all loss-accounting issue counts are zero', () => {
  const cleanArticle = makeArticle('clean');
  const cleanSummary = summarizeDocxAccountability([cleanArticle]);
  assert.equal(cleanSummary.status, 'complete');
  assert.equal(cleanSummary.toneClass, 'text-[#137A3B]');
  assert.equal(cleanSummary.label, '%100 (Sessiz silme yok)');

  const cleanHtml = renderToStaticMarkup(React.createElement(QualityControlView, {
    idmlReports: {},
    articles: [cleanArticle],
    plan: null,
  }));
  assert.match(cleanHtml, /text-\[#137A3B\][^>]*>%100 \(Sessiz silme yok\)/);

  const emptySummary = summarizeDocxAccountability([]);
  assert.equal(emptySummary.status, 'empty');
  assert.notEqual(emptySummary.toneClass, 'text-[#137A3B]');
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

test('ExportView render status presentation keeps structurally-validated amber and reserves green strictly for native/visual verification', () => {
  const structural = getRenderStatusPresentation('structurally-validated', 'succeeded');
  assert.equal(structural.isNativeVerified, false);
  assert.equal(structural.panelState, 'structurally-validated');
  assert.match(structural.statusClassName, /text-\[#B45309\]/);
  assert.doesNotMatch(structural.statusClassName, /text-\[#137A3B\]/);
  assert.match(structural.badgeLabel, /Yerel InDesign doğrulaması yapılmadı/);
  assert.ok(structural.notice);

  const panelHtml = renderToStaticMarkup(React.createElement(JobProgressPanel, {
    jobId: 'job-dryrun-1',
    state: structural.panelState,
    warnings: [],
  }));
  assert.match(panelHtml, /Yapısal doğrulandı \(Yerel InDesign doğrulanmadı\)/);
  assert.doesNotMatch(panelHtml, /İş durumu: Tamamlandı\./);

  for (const verifiedStatus of ['visually-verified', 'native-app-verified'] as const) {
    const verified = getRenderStatusPresentation(verifiedStatus, 'succeeded');
    assert.equal(verified.isNativeVerified, true);
    assert.match(verified.statusClassName, /text-\[#137A3B\]/);
    assert.equal(verified.panelState, 'succeeded');
  }

  const unconfigured = getRenderStatusPresentation('not-configured');
  assert.equal(unconfigured.isNativeVerified, false);
  assert.doesNotMatch(unconfigured.statusClassName, /text-\[#137A3B\]/);
});
