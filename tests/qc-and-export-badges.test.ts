import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  describeExportRenderStatus,
  ExportRenderResultPanel,
  QualityControlView,
  summarizeDocxAccountability,
} from '../src/components/DesignDnaAndQualityViews.tsx';
import type { DocxLossAccounting, StructuredArticle } from '../packages/contracts/src/index.ts';

function makeArticle(
  id: string,
  lossOverrides: Partial<DocxLossAccounting> = {},
): StructuredArticle {
  return {
    schemaVersion: '1.0.0',
    articleId: id,
    sourceFileId: `file-${id}`,
    sourceFileName: `${id}.docx`,
    sourceSha256: 'a'.repeat(64),
    importedAt: '2026-01-01T00:00:00.000Z',
    editorialType: 'essay',
    classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: false,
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
    isSampleData: true,
  };
}

test('summarizeDocxAccountability returns neutral empty state when no articles exist', () => {
  const summary = summarizeDocxAccountability([]);
  assert.equal(summary.status, 'empty');
  assert.notEqual(summary.toneClass, 'text-[#137A3B]');
});

test('summarizeDocxAccountability returns green clean state only when all articles have zero issues', () => {
  const summary = summarizeDocxAccountability([makeArticle('clean-1'), makeArticle('clean-2')]);
  assert.equal(summary.status, 'complete');
  assert.equal(summary.toneClass, 'text-[#137A3B]');
  assert.match(summary.label, /%100/);
});

test('summarizeDocxAccountability returns amber warning for unsupported blocks, review-required blocks, unlinked footnotes, warnings, or partial preservation', () => {
  const cases: Array<{ name: string; overrides: Partial<DocxLossAccounting>; expectedText: RegExp }> = [
    { name: 'unsupportedBlocks', overrides: { unsupportedBlocks: 2 }, expectedText: /2 desteklenmeyen blok/ },
    { name: 'reviewRequiredBlocks', overrides: { reviewRequiredBlocks: 3 }, expectedText: /3 inceleme gereken blok/ },
    { name: 'unlinkedFootnotesCount', overrides: { unlinkedFootnotesCount: 1 }, expectedText: /1 eşleşmemiş dipnot/ },
    { name: 'warnings', overrides: { warnings: ['Tablo karmaşık birleştirme içeriyor'] }, expectedText: /1 uyarı/ },
    { name: 'partialPreservation', overrides: { totalSourceBlocks: 10, preservedBlocks: 8 }, expectedText: /tutarsız blok muhasebesi/ },
  ];

  for (const testCase of cases) {
    const summary = summarizeDocxAccountability([makeArticle('clean'), makeArticle(testCase.name, testCase.overrides)]);
    assert.equal(summary.status, 'review-required', `${testCase.name} must trigger review-required status`);
    assert.equal(summary.toneClass, 'text-[#B45309]', `${testCase.name} must use amber warning color`);
    assert.notEqual(summary.toneClass, 'text-[#137A3B]', `${testCase.name} must never use green`);
    assert.match(summary.detail, testCase.expectedText);
  }
});

test('QualityControlView renders amber warning badge instead of false-green 100% when DOCX issues exist', () => {
  const html = renderToStaticMarkup(
    React.createElement(QualityControlView, {
      idmlReports: {},
      articles: [makeArticle('warn-1', { unsupportedBlocks: 1, warnings: ['Desteklenmeyen alan'] })],
      plan: null,
    }),
  );
  assert.doesNotMatch(html, /%100 \(Sessiz silme yok\)/);
  assert.match(html, /text-\[#B45309\]/);
  assert.match(html, /1 desteklenmeyen blok/);
  assert.match(html, /1 uyarı/);
});

test('ExportRenderResultPanel styles structurally-validated in amber and clarifies native InDesign verification has not run', () => {
  const presentation = describeExportRenderStatus('structurally-validated');
  assert.equal(presentation.toneClassName, 'text-[#B45309] font-semibold');
  assert.equal(presentation.fallbackJobState, 'structurally-validated');
  assert.ok(presentation.nativeVerificationNote);

  const html = renderToStaticMarkup(
    React.createElement(ExportRenderResultPanel, {
      result: {
        jobId: 'job-struct-1',
        status: 'structurally-validated',
        artifacts: [],
        warnings: ['Yalnızca yapısal önizleme'],
      },
    }),
  );
  assert.doesNotMatch(html, /text-\[#137A3B\]/);
  assert.match(html, /text-\[#B45309\]/);
  assert.match(html, /structurally-validated/);
  assert.match(html, /yerel Adobe InDesign doğrulaması henüz yapılmadı/i);
  assert.doesNotMatch(html, /İş durumu: Tamamlandı/);
});

test('describeExportRenderStatus reserves green styling only for visually-verified proofs', () => {
  assert.equal(describeExportRenderStatus('visually-verified').toneClassName, 'text-[#137A3B] font-semibold');
  assert.equal(describeExportRenderStatus('not-configured').toneClassName, 'text-[#B45309] font-semibold');
});
