import assert from 'node:assert/strict';
import test from 'node:test';
import {
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  digestIssueCompositionProposal,
  type ContentSegment,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import {
  applyDefaultsToSelectedArticles,
  buildIssueCompositionProposal,
  computeArticleMetadata,
  evaluateArticleReadiness,
  isStorySafeEditable,
  resolveDefaultSelectedArticleIds,
  seedInitialArticleConfigs,
  setArticleRoleStyleOverride,
  setArticleStoryWithDeduplication,
  type ArticleMetadata,
} from '../src/hooks/useIssueComposerState.ts';

const hash = (ch: string) => ch.repeat(64);

function makeBlock(
  id: string,
  orderIndex: number,
  role: ContentSegment['role'] = 'body',
  overrides: Partial<ContentSegment> = {},
): ContentSegment {
  return {
    sourceBlockId: id,
    orderIndex,
    role,
    text: `Örnek Türkçe metin ${id}`,
    preservationStatus: 'preserved',
    unsupportedFormattingFlags: [],
    inlineFormatting: {
      hasBold: false,
      hasItalic: false,
      hasUnderline: false,
      isPartialRunFormatting: false,
      hasLinks: false,
      hasFootnoteRefs: false,
    },
    referencedFootnoteIds: [],
    revisions: [],
    ...overrides,
  } as unknown as ContentSegment;
}

function makeArticle(
  id: string,
  title: string,
  segments: ContentSegment[],
  hashChar: string,
): StructuredArticle {
  return {
    articleId: id,
    projectId: 'proj-1',
    sourceFileId: `docx-${id}`,
    sourceFileName: `${id}.docx`,
    sourceSha256: hash(hashChar),
    title,
    wordCount: segments.length * 5,
    segments,
    isSampleData: false,
  } as unknown as StructuredArticle;
}

function makeStory(
  storyId: string,
  overrides: Partial<IdmlStoryRecord> = {},
): IdmlStoryRecord {
  return {
    storyId,
    storyTitle: `Story ${storyId}`,
    filePath: `Stories/${storyId}.xml`,
    characterCount: 100,
    wordCount: 20,
    paragraphCount: 2,
    sampleExcerpt: 'Örnek',
    appliedParagraphStyles: [],
    appliedCharacterStyles: [],
    referencedByFrameIds: [`tf-${storyId}`],
    referencedOnSpreadIds: ['spread-1'],
    referencedByMasterFrameIds: [],
    referencedOnMasterSpreadIds: [],
    isActive: true,
    storyContext: 'document-active',
    editSafety: 'safe-editable',
    unsupportedConstructs: [],
    ...overrides,
  } as IdmlStoryRecord;
}

const styles: IdmlStyleRecord[] = [
  { styleId: 'ParagraphStyle/H1', name: 'H1_Editorial_Serif', kind: 'paragraph' } as IdmlStyleRecord,
  { styleId: 'ParagraphStyle/Body', name: 'Body_10pt_Regular', kind: 'paragraph' } as IdmlStyleRecord,
  { styleId: 'ParagraphStyle/AltBody', name: 'Body_9pt_Compact', kind: 'paragraph' } as IdmlStyleRecord,
  { styleId: 'ParagraphStyle/Quote', name: 'PullQuote_Terracotta', kind: 'paragraph' } as IdmlStyleRecord,
  { styleId: 'CharacterStyle/Emphasis', name: 'Italic_Emphasis', kind: 'character' } as IdmlStyleRecord,
];

const sourceIdml: UploadedFileRecord = {
  fileId: 'idml-1',
  projectId: 'proj-1',
  originalName: 'sayi-2026-bahar.idml',
  sanitizedName: 'sayi-2026-bahar.idml',
  kind: 'idml',
  mimeType: 'application/octet-stream',
  sizeBytes: 1024,
  sha256: hash('f'),
  uploadedAt: '2026-10-25T00:00:00.000Z',
  status: 'parsed',
  isSampleData: false,
} as UploadedFileRecord;

test('seedInitialArticleConfigs seeds valid active safe-editable stories and rejects orphan, unsafe, or duplicate targets', () => {
  const stories = [
    makeStory('story-1'),
    makeStory('story-2'),
    makeStory('story-orphan', { isActive: false, storyContext: 'orphan' }),
    makeStory('story-unsafe', { editSafety: 'unsupported-read-only' }),
  ];
  const activeEditableStoryIds = new Set(stories.filter(isStorySafeEditable).map((s) => s.storyId));

  const a1 = makeArticle('art-1', 'Kapak', [makeBlock('b1', 0, 'heading')], 'a');
  const a2 = makeArticle('art-2', 'Söyleşi', [makeBlock('b2', 0, 'body')], 'b');
  const a3 = makeArticle('art-3', 'Notlar', [makeBlock('b3', 0, 'body')], 'c');
  const a4 = makeArticle('art-4', 'Arşiv', [makeBlock('b4', 0, 'body')], 'd');
  const articlesById = new Map([a1, a2, a3, a4].map((a) => [a.articleId, a]));

  const plan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    version: 3,
    articles: [
      { articleId: 'art-1', position: 1, targetStoryId: 'story-1', reviewRequired: false },
      { articleId: 'art-2', position: 2, targetStoryId: 'story-1', reviewRequired: false }, // duplicate of art-1
      { articleId: 'art-3', position: 3, targetStoryId: 'story-orphan', reviewRequired: false }, // orphan
      { articleId: 'art-4', position: 4, targetStoryId: 'story-unsafe', reviewRequired: false }, // unsafe
    ],
  } as unknown as VersionedIssuePlan;

  const seeded = seedInitialArticleConfigs(plan, articlesById, activeEditableStoryIds);
  assert.equal(seeded['art-1']?.targetStoryId, 'story-1');
  assert.equal(seeded['art-2']?.targetStoryId, '');
  assert.equal(seeded['art-3']?.targetStoryId, '');
  assert.equal(seeded['art-4']?.targetStoryId, '');
});

test('applyDefaultsToSelectedArticles propagates issue defaults only to selected articles and preserves per-article overrides cleanly', () => {
  const a1 = makeArticle('art-1', 'Kapak', [
    makeBlock('b1', 0, 'heading'),
    makeBlock('b2', 1, 'body', {
      inlineFormatting: {
        hasBold: true,
        hasItalic: false,
        hasUnderline: false,
        isPartialRunFormatting: false,
        hasLinks: false,
        hasFootnoteRefs: false,
      },
    }),
  ], 'a');
  const a2 = makeArticle('art-2', 'Dosya', [
    makeBlock('b3', 0, 'heading'),
    makeBlock('b4', 1, 'body'),
  ], 'b');
  const a3 = makeArticle('art-3', 'Seçilmemiş', [makeBlock('b5', 0, 'body')], 'c');

  const metaMap = new Map<string, ArticleMetadata>([
    ['art-1', computeArticleMetadata(a1)],
    ['art-2', computeArticleMetadata(a2)],
    ['art-3', computeArticleMetadata(a3)],
  ]);

  const initialConfigs = {
    'art-1': { targetStoryId: 'story-1', roleStyles: {} },
    'art-2': { targetStoryId: 'story-2', roleStyles: {} },
    'art-3': { targetStoryId: '', roleStyles: {} },
  };

  const defaults = {
    heading: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: '' },
    body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: 'CharacterStyle/Emphasis' },
  };

  const applied = applyDefaultsToSelectedArticles(initialConfigs, ['art-1', 'art-2'], defaults, metaMap);
  assert.equal(applied['art-1']?.roleStyles.heading?.paragraphStyleId, 'ParagraphStyle/H1');
  assert.equal(applied['art-1']?.roleStyles.body?.paragraphStyleId, 'ParagraphStyle/Body');
  assert.equal(applied['art-1']?.roleStyles.body?.characterStyleId, 'CharacterStyle/Emphasis');

  // art-2 body does not need character style, so characterStyleId remains empty
  assert.equal(applied['art-2']?.roleStyles.body?.paragraphStyleId, 'ParagraphStyle/Body');
  assert.equal(applied['art-2']?.roleStyles.body?.characterStyleId, '');

  // Unselected art-3 is untouched
  assert.deepEqual(applied['art-3']?.roleStyles, {});

  // Per-article override mutates only art-2 without affecting art-1
  const overridden = setArticleRoleStyleOverride(
    applied,
    'art-2',
    'body',
    'paragraphStyleId',
    'ParagraphStyle/AltBody',
  );
  assert.equal(overridden['art-2']?.roleStyles.body?.paragraphStyleId, 'ParagraphStyle/AltBody');
  assert.equal(overridden['art-1']?.roleStyles.body?.paragraphStyleId, 'ParagraphStyle/Body');
});

test('setArticleStoryWithDeduplication prevents assigning a Story already claimed by another selected article', () => {
  const activeIds = new Set(['story-1', 'story-2']);
  const configs = {
    'art-1': { targetStoryId: 'story-1', roleStyles: {} },
    'art-2': { targetStoryId: '', roleStyles: {} },
  };

  const blockedAttempt = setArticleStoryWithDeduplication(
    configs,
    ['art-1', 'art-2'],
    'art-2',
    'story-1',
    activeIds,
  );
  assert.equal(blockedAttempt['art-2']?.targetStoryId, '');

  const allowedAttempt = setArticleStoryWithDeduplication(
    configs,
    ['art-1', 'art-2'],
    'art-2',
    'story-2',
    activeIds,
  );
  assert.equal(allowedAttempt['art-2']?.targetStoryId, 'story-2');
});

test('evaluateArticleReadiness and buildIssueCompositionProposal produce exact IssueCompositionRequestSchema payload and SHA-256 digest', async () => {
  const a1 = makeArticle('art-1', 'Kapak', [
    makeBlock('b1-2', 1, 'body'),
    makeBlock('b1-1', 0, 'heading'), // intentionally unsorted to verify deterministic orderIndex sorting
  ], 'a');
  const a2 = makeArticle('art-2', 'Söyleşi', [
    makeBlock('b2-1', 0, 'heading'),
    makeBlock('b2-2', 1, 'pullQuote', {
      inlineFormatting: {
        hasBold: false,
        hasItalic: true,
        hasUnderline: false,
        isPartialRunFormatting: false,
        hasLinks: false,
        hasFootnoteRefs: false,
      },
    }),
  ], 'b');

  const metaMap = new Map<string, ArticleMetadata>([
    ['art-1', computeArticleMetadata(a1)],
    ['art-2', computeArticleMetadata(a2)],
  ]);

  const activeIds = new Set(['story-1', 'story-2']);
  const paraIds = new Set(styles.filter((s) => s.kind === 'paragraph').map((s) => s.styleId));
  const charIds = new Set(styles.filter((s) => s.kind === 'character').map((s) => s.styleId));

  const configs = {
    'art-1': {
      targetStoryId: 'story-1',
      roleStyles: {
        heading: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: '' },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: '' },
      },
    },
    'art-2': {
      targetStoryId: 'story-2',
      roleStyles: {
        heading: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: '' },
        pullQuote: { paragraphStyleId: 'ParagraphStyle/Quote', characterStyleId: 'CharacterStyle/Emphasis' },
      },
    },
  };

  const readiness = evaluateArticleReadiness(
    ['art-1', 'art-2'],
    metaMap,
    configs,
    activeIds,
    paraIds,
    charIds,
  );
  assert.equal(readiness.allTargetsDistinct, true);
  assert.equal(readiness.allReady, true);

  const plan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    version: 2,
    articles: [
      { articleId: 'art-1', position: 1, reviewRequired: false },
      { articleId: 'art-2', position: 2, reviewRequired: false },
    ],
  } as unknown as VersionedIssuePlan;

  const defaultSelected = resolveDefaultSelectedArticleIds(
    plan,
    new Map([
      ['art-1', a1],
      ['art-2', a2],
    ]),
  );
  assert.deepEqual(defaultSelected, ['art-1', 'art-2']);

  const { digest, request } = await buildIssueCompositionProposal({
    projectId: 'proj-1',
    plan,
    sourceIdml,
    mode: 'issue',
    readinessList: readiness.readinessList,
    idempotencyKey: 'test-idem-key',
  });

  const parsed = IssueCompositionRequestSchema.safeParse(request);
  assert.equal(parsed.success, true);
  assert.equal(request.articles.length, 2);
  assert.deepEqual(
    request.articles[0]!.blocks.map((b) => b.sourceBlockId),
    ['b1-1', 'b1-2'],
  );
  assert.equal(request.proposalDigest, digest);

  const { proposalDigest: _omitted, ...withoutDigest } = request;
  assert.equal(await digestIssueCompositionProposal(withoutDigest), digest);
});
