import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveArchetypesFromIdml, recommendArchetypes } from '../packages/issue-planner/src/index.ts';
import { LayoutArchetype, StructuredArticle, SCHEMA_VERSION } from '../packages/contracts/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';

function archetype(archetypeId: string, contentRole: LayoutArchetype['contentRole'], expectedSlots: string[]): LayoutArchetype {
  return {
    schemaVersion: SCHEMA_VERSION,
    archetypeId,
    label: archetypeId,
    sourceEvidence: [{ issueId: 'issue-1', pageIndex: 2, sourceFileHash: 'a'.repeat(64) }],
    contentRole,
    expectedSlots,
    hardConstraints: [],
    softConstraints: [],
    adjustableGeometry: true,
    confidence: 0.7,
    status: 'inferred-candidate',
  };
}

const article: StructuredArticle = {
  schemaVersion: SCHEMA_VERSION,
  articleId: 'article-1',
  sourceFileId: 'file-1',
  sourceFileName: 'essay.docx',
  sourceSha256: 'b'.repeat(64),
  importedAt: '2026-10-24T00:00:00.000Z',
  editorialType: 'essay',
  title: 'A Long Essay',
  bylineCandidate: 'A. Writer',
  subtitleCandidate: 'A dek',
  segments: [
    { sourceBlockId: 'block-1', orderIndex: 0, role: 'headline', styleName: null, headingLevel: null, text: 'A Long Essay', charCount: 12, wordCount: 3, inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false }, preservationStatus: 'preserved', unsupportedFormattingFlags: [], revisions: [], referencedFootnoteIds: [], notes: [] },
    { sourceBlockId: 'block-2', orderIndex: 1, role: 'subtitle', styleName: null, headingLevel: null, text: 'A dek', charCount: 5, wordCount: 2, inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false }, preservationStatus: 'preserved', unsupportedFormattingFlags: [], revisions: [], referencedFootnoteIds: [], notes: [] },
    { sourceBlockId: 'block-3', orderIndex: 2, role: 'body', styleName: null, headingLevel: null, text: 'A body', charCount: 6, wordCount: 2, inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false }, preservationStatus: 'preserved', unsupportedFormattingFlags: [], revisions: [], referencedFootnoteIds: [], notes: [] },
    { sourceBlockId: 'block-4', orderIndex: 3, role: 'pullQuote', styleName: null, headingLevel: null, text: 'Quoted', charCount: 6, wordCount: 1, inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false }, preservationStatus: 'preserved', unsupportedFormattingFlags: [], revisions: [], referencedFootnoteIds: [], notes: [] },
  ],
  images: [],
  lossAccounting: { totalSourceBlocks: 4, preservedBlocks: 4, reviewRequiredBlocks: 0, unsupportedBlocks: 0, totalCharactersExtracted: 29, totalWordsExtracted: 8, footnotesDetected: 0, unlinkedFootnotesCount: 0, trackedInsertionsCount: 0, trackedDeletionsCount: 0, tablesDetected: 0, embeddedMediaCount: 0, warnings: [] },
  classificationMethod: 'deterministic-heuristic',
  classificationReviewRequired: true,
  isSampleData: false,
};

test('recommendArchetypes ranks by content role and source block evidence with provenance', () => {
  const recommendations = recommendArchetypes(article, [
    archetype('essay-opener', 'essay', ['headline', 'subtitle', 'byline', 'pullQuote']),
    archetype('interview-opener', 'interview', ['headline', 'byline']),
  ]);
  assert.equal(recommendations[0]?.archetypeId, 'essay-opener');
  assert.ok(recommendations[0]!.evidence.some((item) => item.includes('pullQuote')));
  assert.equal(recommendations[0]!.sourceEvidence[0]!.sourceFileHash, 'a'.repeat(64));
  assert.equal(recommendations[0]!.reviewRequired, true);
  assert.ok(recommendations[0]!.rationale.includes('aday'));
});

test('recommendArchetypes is deterministic and returns no match when no archetypes exist', () => {
  const options = [
    archetype('z-essay', 'essay', ['body']),
    archetype('a-essay', 'essay', ['body']),
  ];
  assert.deepEqual(recommendArchetypes(article, options), recommendArchetypes(article, options));
  assert.equal(recommendArchetypes(article, options)[0]?.archetypeId, 'a-essay');
  assert.deepEqual(recommendArchetypes(article, []), []);
});

test('IDML spreads become evidence-linked candidates for real project recommendations', async () => {
  const bytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const report = await inspectIdmlBuffer(bytes, { fileId: 'layout-file', fileName: 'layout.idml', isSampleData: false });
  const candidates = deriveArchetypesFromIdml(report);
  assert.ok(candidates.length > 0);
  assert.ok(candidates.every((candidate) => candidate.status === 'inferred-candidate'));
  assert.ok(candidates.every((candidate) => candidate.sourceEvidence[0]?.sourceFileHash === report.sha256));
  assert.ok(candidates.every((candidate) => candidate.expectedSlots.length > 0));
});

test('deriveArchetypesFromIdml classifies Turkish compound styles without shadowing and handles uppercase English styles', () => {
  const mockReport = {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'tr-idml-1',
    fileName: 'turkish-issue.idml',
    sha256: 'c'.repeat(64),
    status: 'parsed' as const,
    isSampleData: true,
    spreads: [
      { spreadId: 'spread-tr', filePath: 'Spreads/Spread_tr.xml', spreadType: 'document-spread' as const, pageCount: 2, pages: [], textFrameIds: ['tf-1'], imageFrameIds: [] },
      { spreadId: 'spread-en', filePath: 'Spreads/Spread_en.xml', spreadType: 'document-spread' as const, pageCount: 2, pages: [], textFrameIds: ['tf-2'], imageFrameIds: [] },
    ],
    textFrames: [
      { frameId: 'tf-1', spreadId: 'spread-tr', spreadType: 'document-spread' as const, isVisible: true, parentStoryId: 'st-tr', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, bounds: null },
      { frameId: 'tf-2', spreadId: 'spread-en', spreadType: 'document-spread' as const, isVisible: true, parentStoryId: 'st-en', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, bounds: null },
    ],
    imageFrames: [],
    stories: [
      {
        storyId: 'st-tr',
        filePath: 'Stories/Story_tr.xml',
        isActive: true,
        storyContext: 'document-active' as const,
        appliedParagraphStyles: ['Alt Başlık', 'Ara Başlık', 'Resim Altı', 'Alıntı', 'İmza'],
        appliedCharacterStyles: [],
      },
      {
        storyId: 'st-en',
        filePath: 'Stories/Story_en.xml',
        isActive: true,
        storyContext: 'document-active' as const,
        appliedParagraphStyles: ['TITLE', 'SUBTITLE', 'HEADING 1', 'BYLINE', 'CAPTION'],
        appliedCharacterStyles: [],
      },
    ],
  };

  const candidates = deriveArchetypesFromIdml(mockReport as never);
  assert.equal(candidates.length, 2);

  // Turkish compound styles must not shadow into headline
  assert.deepEqual(candidates[0]!.expectedSlots, ['byline', 'caption', 'heading', 'pullQuote', 'subtitle']);
  // Uppercase English styles with ASCII I must classify accurately
  assert.deepEqual(candidates[1]!.expectedSlots, ['byline', 'caption', 'heading', 'headline', 'subtitle']);
});

