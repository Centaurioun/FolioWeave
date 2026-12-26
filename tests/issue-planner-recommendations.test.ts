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

test('deriveArchetypesFromIdml classifies altbaşlık and ara başlık without başlık shadowing, retains body slot, and infers contentRole', async () => {
  const bytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const baseReport = await inspectIdmlBuffer(bytes, { fileId: 'turkish-roles', fileName: 'turkish-roles.idml', isSampleData: false });
  const docSpread = baseReport.spreads.find((s) => s.spreadType === 'document-spread')!;
  const baseFrame = baseReport.textFrames[0]!;
  const baseStory = baseReport.stories.find((s) => s.isActive)!;

  const report = {
    ...baseReport,
    spreads: [
      { ...docSpread, spreadId: 'sp_essay', pageCount: 2, pages: docSpread.pages.slice(0, 2) },
      { ...docSpread, spreadId: 'sp_interview', pageCount: 2, pages: docSpread.pages.slice(0, 2) },
      { ...docSpread, spreadId: 'sp_column', pageCount: 1, pages: docSpread.pages.slice(0, 1) },
      { ...docSpread, spreadId: 'sp_photo', pageCount: 2, pages: docSpread.pages.slice(0, 2) },
    ],
    textFrames: [
      { ...baseFrame, frameId: 'tf_e1', spreadId: 'sp_essay', parentStoryId: 'st_essay', isVisible: true, columnCount: 2 },
      { ...baseFrame, frameId: 'tf_i1', spreadId: 'sp_interview', parentStoryId: 'st_interview', isVisible: true, columnCount: 2 },
      { ...baseFrame, frameId: 'tf_c1', spreadId: 'sp_column', parentStoryId: 'st_column', isVisible: true, columnCount: 1 },
    ],
    imageFrames: [
      { frameId: 'img_p1', spreadId: 'sp_photo', spreadType: 'document-spread' as const, isVisible: true, nestingDepth: 0, resolutionConfidence: 'exact' as const, linkedResourceUri: null, bounds: null },
      { frameId: 'img_p2', spreadId: 'sp_photo', spreadType: 'document-spread' as const, isVisible: true, nestingDepth: 0, resolutionConfidence: 'exact' as const, linkedResourceUri: null, bounds: null },
    ],
    stories: [
      {
        ...baseStory,
        storyId: 'st_essay',
        isActive: true,
        wordCount: 450,
        paragraphCount: 8,
        appliedParagraphStyles: ['Altbaşlık', 'Ara Başlık', 'Resim Altı', 'Gövde Metin'],
        appliedCharacterStyles: [],
        unsupportedConstructs: [],
      },
      {
        ...baseStory,
        storyId: 'st_interview',
        isActive: true,
        wordCount: 520,
        paragraphCount: 12,
        appliedParagraphStyles: ['Ana Başlık', 'Soru_Etiketi', 'Gövde Metin'],
        appliedCharacterStyles: ['Konusmaci_Kalin'],
        unsupportedConstructs: [],
      },
      {
        ...baseStory,
        storyId: 'st_column',
        isActive: true,
        wordCount: 280,
        paragraphCount: 5,
        appliedParagraphStyles: ['Başlık', 'Yazar'],
        appliedCharacterStyles: [],
        unsupportedConstructs: [],
      },
    ],
  };

  const derived = deriveArchetypesFromIdml(report);
  const bySpread = new Map(derived.map((a) => [a.sourceEvidence[0]!.spreadId, a]));

  const essayArch = bySpread.get('sp_essay')!;
  assert.equal(essayArch.contentRole, 'essay');
  // Altbaşlık -> subtitle, Ara Başlık -> heading, Resim Altı -> caption, Gövde Metin -> body (and NOT headline!)
  assert.ok(essayArch.expectedSlots.includes('subtitle'), 'Altbaşlık must classify as subtitle');
  assert.ok(essayArch.expectedSlots.includes('heading'), 'Ara Başlık must classify as heading');
  assert.ok(essayArch.expectedSlots.includes('caption'), 'Resim Altı must classify as caption');
  assert.ok(essayArch.expectedSlots.includes('body'), 'body slot must be retained alongside other slots');
  assert.ok(!essayArch.expectedSlots.includes('headline'), 'Altbaşlık/Ara Başlık must not be shadowed into headline');

  const interviewArch = bySpread.get('sp_interview')!;
  assert.equal(interviewArch.contentRole, 'interview');
  assert.ok(interviewArch.expectedSlots.includes('headline'));
  assert.ok(interviewArch.expectedSlots.includes('body'));

  const columnArch = bySpread.get('sp_column')!;
  assert.equal(columnArch.contentRole, 'column');
  assert.ok(columnArch.expectedSlots.includes('body'), 'multi-paragraph story must retain body slot alongside headline/byline');

  const photoArch = bySpread.get('sp_photo')!;
  assert.equal(photoArch.contentRole, 'photo-essay');
  assert.deepEqual(photoArch.expectedSlots, ['image']);
});
