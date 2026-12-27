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

test('deriveArchetypesFromIdml classifies Turkish Alt Başlık, Ara Başlık, Resim Altı and uppercase English styles without shadowing', () => {
  const report = {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'tr-idml-1',
    fileName: 'turkce-dergi.idml',
    sha256: 'e'.repeat(64),
    documentFingerprint: 'fp-tr-idml',
    inspectedAt: '2026-01-01T00:00:00.000Z',
    idmlVersion: '18.0',
    status: 'parsed' as const,
    previewMode: 'approximate-structural-idml' as const,
    counts: {
      zipEntries: 1,
      totalUncompressedBytes: 100,
      spreads: 1,
      masterSpreads: 0,
      pages: 2,
      storiesTotal: 1,
      storiesActive: 1,
      storiesOrphan: 0,
      storiesMasterOnly: 0,
      textFrames: 1,
      imageFrames: 0,
      nestedGroupFrames: 0,
      paragraphStyles: 6,
      characterStyles: 0,
      objectStyles: 0,
      swatches: 0,
    },
    zipManifest: [],
    spreads: [
      {
        spreadId: 'spread-tr-1',
        filePath: 'Spreads/Spread_1.xml',
        spreadType: 'document-spread' as const,
        pageCount: 2,
        pages: [],
        textFrameIds: ['frame-1'],
        imageFrameIds: [],
      },
    ],
    stories: [
      {
        storyId: 'story-1',
        filePath: 'Stories/Story_1.xml',
        characterCount: 200,
        wordCount: 30,
        paragraphCount: 6,
        sampleExcerpt: '',
        appliedParagraphStyles: ['Alt Başlık', 'Ara Başlık', 'Resim Altı', 'Alıntı', 'İmza'],
        appliedCharacterStyles: [],
        referencedByFrameIds: ['frame-1'],
        referencedOnSpreadIds: ['spread-tr-1'],
        referencedByMasterFrameIds: [],
        referencedOnMasterSpreadIds: [],
        isActive: true,
        storyContext: 'document-active' as const,
        editSafety: 'safe-editable' as const,
        unsupportedConstructs: [],
      },
    ],
    textFrames: [
      {
        frameId: 'frame-1',
        spreadId: 'spread-tr-1',
        spreadType: 'document-spread' as const,
        isVisible: true,
        parentStoryId: 'story-1',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact' as const,
        bounds: { top: 0, left: 0, bottom: 100, right: 100 },
        columnCount: 2,
      },
    ],
    imageFrames: [],
    styles: [],
    swatches: [],
    fonts: [],
    findings: [],
    isSampleData: false,
  };

  const candidates = deriveArchetypesFromIdml(report);
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0].expectedSlots, ['byline', 'caption', 'heading', 'pullQuote', 'subtitle']);
  assert.ok(!candidates[0].expectedSlots.includes('headline'), 'Alt Başlık and Ara Başlık must not be shadowed into headline');

  for (const headlineStyle of ['ANA BAŞLIK', 'ANA BAS\u0327LIK', 'ANA BAŞLİK', 'Ana bas\u0327l\u0131k']) {
    const headlineReport = {
      ...report,
      stories: [{ ...report.stories[0], appliedParagraphStyles: [headlineStyle] }],
    };
    const headlineCandidates = deriveArchetypesFromIdml(headlineReport);
    assert.equal(headlineCandidates.length, 1);
    assert.deepEqual(
      headlineCandidates[0].expectedSlots,
      ['headline'],
      `Expected headline slot for IDML style "${headlineStyle}"`
    );
  }

  const recommendations = recommendArchetypes(
    {
      schemaVersion: SCHEMA_VERSION,
      articleId: 'art-ana-baslik',
      sourceFileId: 'file-ana-baslik',
      fileName: 'ana-baslik.docx',
      sha256: 'f'.repeat(64),
      editorialType: 'essay',
      segments: [
        {
          sourceBlockId: 'block-1',
          orderIndex: 0,
          role: 'headline',
          headingLevel: 1,
          styleName: 'ANA BAŞLIK',
          text: 'İstanbul’da Dergi Tasarımı',
          wordCount: 3,
          characterCount: 26,
        },
      ],
      tables: [],
      footnotes: [],
      images: [],
      lossAccounting: {
        preservedParagraphCount: 1,
        tableCount: 0,
        footnoteCount: 0,
        embeddedMediaCount: 0,
        unsupportedFeatureCount: 0,
        notes: [],
      },
      isSampleData: true,
    } as never,
    [
      {
        ...candidates[0],
        archetypeId: 'arch-ana-baslik',
        expectedSlots: ['ANA BAŞLIK'],
        contentRole: 'essay',
      },
    ]
  );
  assert.equal(recommendations.length, 1);
  assert.equal(recommendations[0].score, 1);
});

test('deriveArchetypesFromIdml retains body slot alongside other slots and derives coherent contentRole', () => {
  const baseReport = {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'planner-heuristics-1',
    fileName: 'editorial-spread.idml',
    sha256: '1'.repeat(64),
    documentFingerprint: 'fp-planner-heuristics',
    inspectedAt: '2026-01-01T00:00:00.000Z',
    idmlVersion: '18.0',
    status: 'parsed' as const,
    previewMode: 'approximate-structural-idml' as const,
    counts: {
      zipEntries: 1,
      totalUncompressedBytes: 100,
      spreads: 3,
      masterSpreads: 0,
      pages: 5,
      storiesTotal: 4,
      storiesActive: 4,
      storiesOrphan: 0,
      storiesMasterOnly: 0,
      textFrames: 4,
      imageFrames: 0,
      nestedGroupFrames: 0,
      paragraphStyles: 4,
      characterStyles: 0,
      objectStyles: 0,
      swatches: 0,
    },
    zipManifest: [],
    spreads: [
      {
        spreadId: 'spread-essay',
        filePath: 'Spreads/Spread_1.xml',
        spreadType: 'document-spread' as const,
        pageCount: 2,
        pages: [
          { pageId: 'p1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } },
          { pageId: 'p2', name: '2', appliedMaster: null, geometricBounds: { top: 0, left: 595, bottom: 842, right: 1190 } },
        ],
        textFrameIds: ['f-essay-1'],
        imageFrameIds: [],
      },
      {
        spreadId: 'spread-unclassified',
        filePath: 'Spreads/Spread_2.xml',
        spreadType: 'document-spread' as const,
        pageCount: 1,
        pages: [
          { pageId: 'p3', name: '3', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } },
        ],
        textFrameIds: ['f-head', 'f-unclassified'],
        imageFrameIds: [],
      },
      {
        spreadId: 'spread-interview',
        filePath: 'Spreads/Spread_3.xml',
        spreadType: 'document-spread' as const,
        pageCount: 2,
        pages: [
          { pageId: 'p4', name: '4', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 842, right: 595 } },
          { pageId: 'p5', name: '5', appliedMaster: null, geometricBounds: { top: 0, left: 595, bottom: 842, right: 1190 } },
        ],
        textFrameIds: ['f-interview'],
        imageFrameIds: [],
      },
    ],
    stories: [
      {
        storyId: 's-essay',
        filePath: 'Stories/Story_1.xml',
        characterCount: 3000,
        wordCount: 500,
        paragraphCount: 10,
        sampleExcerpt: '',
        appliedParagraphStyles: ['Başlık', 'Alt Başlık', 'Gövde Metni', 'Dipnot'],
        appliedCharacterStyles: [],
        referencedByFrameIds: ['f-essay-1'],
        referencedOnSpreadIds: ['spread-essay'],
        referencedByMasterFrameIds: [],
        referencedOnMasterSpreadIds: [],
        isActive: true,
        storyContext: 'document-active' as const,
        editSafety: 'safe-editable' as const,
        unsupportedConstructs: [],
      },
      {
        storyId: 's-head',
        filePath: 'Stories/Story_2.xml',
        characterCount: 50,
        wordCount: 8,
        paragraphCount: 1,
        sampleExcerpt: '',
        appliedParagraphStyles: ['Başlık'],
        appliedCharacterStyles: [],
        referencedByFrameIds: ['f-head'],
        referencedOnSpreadIds: ['spread-unclassified'],
        referencedByMasterFrameIds: [],
        referencedOnMasterSpreadIds: [],
        isActive: true,
        storyContext: 'document-active' as const,
        editSafety: 'safe-editable' as const,
        unsupportedConstructs: [],
      },
      {
        storyId: 's-unclassified',
        filePath: 'Stories/Story_3.xml',
        characterCount: 600,
        wordCount: 100,
        paragraphCount: 3,
        sampleExcerpt: '',
        appliedParagraphStyles: ['Kutu Notu'],
        appliedCharacterStyles: [],
        referencedByFrameIds: ['f-unclassified'],
        referencedOnSpreadIds: ['spread-unclassified'],
        referencedByMasterFrameIds: [],
        referencedOnMasterSpreadIds: [],
        isActive: true,
        storyContext: 'document-active' as const,
        editSafety: 'safe-editable' as const,
        unsupportedConstructs: [],
      },
      {
        storyId: 's-interview',
        filePath: 'Stories/Story_4.xml',
        characterCount: 4000,
        wordCount: 700,
        paragraphCount: 14,
        sampleExcerpt: '',
        appliedParagraphStyles: ['Başlık', 'Söyleşi Soru', 'Söyleşi Cevap'],
        appliedCharacterStyles: [],
        referencedByFrameIds: ['f-interview'],
        referencedOnSpreadIds: ['spread-interview'],
        referencedByMasterFrameIds: [],
        referencedOnMasterSpreadIds: [],
        isActive: true,
        storyContext: 'document-active' as const,
        editSafety: 'safe-editable' as const,
        unsupportedConstructs: [],
      },
    ],
    textFrames: [
      {
        frameId: 'f-essay-1',
        spreadId: 'spread-essay',
        spreadType: 'document-spread' as const,
        isVisible: true,
        parentStoryId: 's-essay',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact' as const,
        bounds: { top: 40, left: 40, bottom: 780, right: 550 },
        columnCount: 2,
      },
      {
        frameId: 'f-head',
        spreadId: 'spread-unclassified',
        spreadType: 'document-spread' as const,
        isVisible: true,
        parentStoryId: 's-head',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact' as const,
        bounds: { top: 40, left: 40, bottom: 120, right: 550 },
        columnCount: 1,
      },
      {
        frameId: 'f-unclassified',
        spreadId: 'spread-unclassified',
        spreadType: 'document-spread' as const,
        isVisible: true,
        parentStoryId: 's-unclassified',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact' as const,
        bounds: { top: 140, left: 40, bottom: 780, right: 550 },
        columnCount: 2,
      },
      {
        frameId: 'f-interview',
        spreadId: 'spread-interview',
        spreadType: 'document-spread' as const,
        isVisible: true,
        parentStoryId: 's-interview',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact' as const,
        bounds: { top: 40, left: 40, bottom: 780, right: 550 },
        columnCount: 2,
      },
    ],
    imageFrames: [],
    styles: [],
    swatches: [],
    fonts: [],
    findings: [],
    isSampleData: false,
  };

  const candidates = deriveArchetypesFromIdml(baseReport);
  assert.equal(candidates.length, 3);

  const essay = candidates.find((c) => c.sourceEvidence[0]?.spreadId === 'spread-essay')!;
  assert.ok(essay.expectedSlots.includes('body'), 'Explicit body style must retain body slot alongside headline/subtitle');
  assert.ok(essay.expectedSlots.includes('headline'));
  assert.ok(essay.expectedSlots.includes('subtitle'));
  assert.ok(essay.expectedSlots.includes('footnote'));
  assert.equal(essay.contentRole, 'essay');

  const column = candidates.find((c) => c.sourceEvidence[0]?.spreadId === 'spread-unclassified')!;
  assert.ok(column.expectedSlots.includes('body'), 'Unclassified text frame must retain body slot alongside headline');
  assert.ok(column.expectedSlots.includes('headline'));
  assert.equal(column.contentRole, 'column');

  const interview = candidates.find((c) => c.sourceEvidence[0]?.spreadId === 'spread-interview')!;
  assert.equal(interview.contentRole, 'interview');
});
