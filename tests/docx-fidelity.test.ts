import test from 'node:test';
import assert from 'node:assert/strict';
import type { StructuredArticle } from '../packages/contracts/src/index.ts';
import { buildDocxFidelityLedger } from '../packages/docx-core/src/fidelity.ts';

function articleWith(segments: StructuredArticle['segments']): StructuredArticle {
  return {
    schemaVersion: '1.0.0', articleId: 'synthetic', sourceFileId: 'synthetic-file',
    sourceFileName: 'synthetic.docx', sourceSha256: 'synthetic-sha256', importedAt: '2026-01-01T00:00:00Z',
    editorialType: 'essay', title: 'Synthetic', bylineCandidate: null, subtitleCandidate: null,
    segments, images: [], classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: false, isSampleData: true,
    lossAccounting: { totalSourceBlocks: segments.length, preservedBlocks: 0, reviewRequiredBlocks: 0,
      unsupportedBlocks: 0, totalCharactersExtracted: 0, totalWordsExtracted: 0, footnotesDetected: 0,
      unlinkedFootnotesCount: 0, trackedInsertionsCount: 0, trackedDeletionsCount: 0,
      tablesDetected: 0, embeddedMediaCount: 0, warnings: [] },
  } as StructuredArticle;
}

function paragraph(text: string, overrides: Partial<StructuredArticle['segments'][number]> = {}): StructuredArticle['segments'][number] {
  return {
    sourceBlockId: 'block-1', orderIndex: 0, role: 'body', styleName: null, headingLevel: null,
    text, charCount: text.length, wordCount: 0,
    inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false,
      hasFootnoteRefs: false, isPartialRunFormatting: false },
    unsupportedFormattingFlags: [], revisions: [], referencedFootnoteIds: [], footnoteId: null,
    parentBlockId: null, tableMetadata: null, preservationStatus: 'preserved', notes: [], ...overrides,
  };
}

test('fidelity ledger counts Turkish and supplementary Unicode without losing source whitespace', () => {
  const text = '  İyi günler, dünya 👋🏻\tsonra\n  ';
  const ledger = buildDocxFidelityLedger(articleWith([paragraph(text)]));
  assert.equal(ledger.entries[0].text, text);
  assert.equal(ledger.entries[0].codePointCount, Array.from(text).length);
  assert.equal(ledger.entries[0].classification, 'preserved-text');
  assert.equal(ledger.entries[0].runEvidence, 'unavailable');
  assert.equal(ledger.accounting.runBoundariesAvailable, false);
});

test('aggregate flags never invent run boundaries and unsupported constructs require review', () => {
  const ledger = buildDocxFidelityLedger(articleWith([
    paragraph('mixed biçim', { inlineFormatting: { hasBold: true, hasItalic: false, hasUnderline: false,
      hasLinks: true, hasFootnoteRefs: false, isPartialRunFormatting: true } }),
    paragraph('denklem', { preservationStatus: 'unsupported', unsupportedFormattingFlags: ['oMath'] }),
  ]));
  assert.equal(ledger.entries[0].classification, 'review-required');
  assert.ok(ledger.entries[0].unsupportedConstructs.includes('hyperlink-boundaries-unavailable'));
  assert.equal(ledger.entries[0].runEvidence, 'unavailable');
  assert.equal(ledger.entries[1].classification, 'unsupported');
  assert.deepEqual(ledger.accounting, { sourceBlocks: 2, preservedTextBlocks: 0,
    reviewRequiredBlocks: 1, unsupportedBlocks: 1, runBoundariesAvailable: false });
});
