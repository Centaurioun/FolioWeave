import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import JSZip from 'jszip';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  type CompiledManuscriptCompositionContract,
  ContentSegment,
  digestIssueCompositionProposal,
  IdmlStoryRecord,
  IdmlStyleRecord,
  IssueCompositionRequestSchema,
  resolveIssueCompositionStyleMapping,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import {
  blockIsBlocked,
  buildIssueCompositionProposal,
  buildProposalInputsKey,
  clearArticleCharacterStyleOverride,
  clearArticleDirectEmphasisOverride,
  COMPOSER_BLOCKS_PER_PAGE,
  computeOtherArticleStoryIds,
  createEmptyIssueEmphasisPalette,
  createSignedIssueCompositionRequest,
  evaluateArticleReadiness,
  extractArticleEmphasisRequirements,
  filterArticleBlocks,
  getActiveEditableStories,
  getStyleGroupKey,
  type IssueEmphasisPaletteState,
  type ComposerArticleMappings,
  resolveArticleEmphasisState,
  resolveBlockStyleMapping,
  sanitizeEmphasisStyleMappings,
  seedArticleMappings,
  setArticleCharacterStyleOverride,
  setArticleDirectEmphasisOverride,
  summarizeArticleRoles,
  summarizeArticleStyleGroups,
  summarizeIssueEmphasisRequirements,
} from '../src/components/composerModel.ts';
import {
  EditableIssueComposerPanel,
  type EditableIssueComposerPanelProps,
} from '../src/components/EditableIssueComposerPanel.tsx';
import {
  compileArticleForComposition,
  validateAndResolveCompiledArticle,
} from '../src/server/compiled-manuscript-composition.ts';
import {
  buildComposerMappingContextKey,
  suggestEmphasisStyleMappings,
} from '../src/components/composerEmphasisPalette.ts';

import { createSharedEmphasisAction } from '../src/components/r26/draftStateHelpers.ts';
import { ComposerEffectiveEmphasisSummary, ComposerEmphasisSuggestions } from '../src/components/ComposerEmphasisControls.tsx';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_IDML = 'c'.repeat(64);

test('Composer mapping context is isolated by project, issue plan, and source IDML', () => {
  const context = buildComposerMappingContextKey('project-a', 'plan-a', 'source-a');

  assert.equal(context, buildComposerMappingContextKey('project-a', 'plan-a', 'source-a'));
  assert.notEqual(context, buildComposerMappingContextKey('project-a', 'plan-b', 'source-a'));
  assert.notEqual(context, buildComposerMappingContextKey('project-b', 'plan-a', 'source-a'));
  assert.notEqual(context, buildComposerMappingContextKey('project-a', 'plan-a', 'source-b'));
});

test('Composer remounts mapping state synchronously when project, plan, or source identity changes', () => {
  const renderContext = (EditableIssueComposerPanel as unknown as {
    type: (props: EditableIssueComposerPanelProps) => React.ReactElement;
  }).type;
  const baseProps = {
    projectId: 'project-a',
    plan: { planId: 'plan-a' },
    sourceIdmlFileId: 'source-a',
  } as EditableIssueComposerPanelProps;
  const renderKey = (props: EditableIssueComposerPanelProps) => renderContext(props).key;

  const planAKey = renderKey(baseProps);
  const planBKey = renderKey({ ...baseProps, plan: { planId: 'plan-b' } as VersionedIssuePlan });
  assert.notEqual(planAKey, planBKey, 'Plan A state must be unmounted before Plan B renders');
  assert.notEqual(planBKey, renderKey(baseProps), 'Returning to Plan A must not revive its old state');
  assert.notEqual(planAKey, renderKey({ ...baseProps, projectId: 'project-b' }));
  assert.notEqual(planAKey, renderKey({ ...baseProps, sourceIdmlFileId: 'source-b' }));
});

function makeBlock(
  index: number,
  overrides: Partial<ContentSegment> = {}
): ContentSegment {
  const text = overrides.text ?? `Blok metni ${index + 1}`;
  return {
    sourceBlockId: `block-${index + 1}`,
    orderIndex: index,
    role: 'body',
    styleName: 'Normal',
    headingLevel: null,
    text,
    charCount: text.length,
    wordCount: text.split(/\s+/).filter(Boolean).length,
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
    preservationStatus: 'preserved',
    notes: [],
    ...overrides,
  };
}

function makeArticle(
  articleId: string,
  title: string,
  segments: ContentSegment[],
  sourceSha256 = SHA_A
): StructuredArticle {
  const totalWords = segments.reduce((sum, seg) => sum + seg.wordCount, 0);
  const totalChars = segments.reduce((sum, seg) => sum + seg.charCount, 0);
  return {
    schemaVersion: SCHEMA_VERSION,
    articleId,
    sourceFileId: `file-${articleId}`,
    sourceFileName: `${articleId}.docx`,
    sourceSha256,
    importedAt: '2026-10-01T10:00:00.000Z',
    editorialType: 'dossier',
    title,
    bylineCandidate: null,
    subtitleCandidate: null,
    segments,
    images: [],
    lossAccounting: {
      totalSourceBlocks: segments.length,
      preservedBlocks: segments.length,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: totalChars,
      totalWordsExtracted: totalWords,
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
    isSampleData: false,
  };
}

function makeStory(
  storyId: string,
  overrides: Partial<IdmlStoryRecord> = {}
): IdmlStoryRecord {
  return {
    storyId,
    storyTitle: `Story_${storyId}`,
    filePath: `Stories/Story_${storyId}.xml`,
    characterCount: 200,
    wordCount: 30,
    paragraphCount: 2,
    sampleExcerpt: 'Örnek metin',
    appliedParagraphStyles: ['ParagraphStyle/Body'],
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
  };
}

const STYLES: IdmlStyleRecord[] = [
  { styleId: 'ParagraphStyle/H1', name: 'H1_Editorial_Serif', kind: 'paragraph', basedOn: null, fontFamily: null, pointSize: null, leading: null },
  { styleId: 'ParagraphStyle/H2', name: 'H2_Deck_Sans', kind: 'paragraph', basedOn: null, fontFamily: null, pointSize: null, leading: null },
  { styleId: 'ParagraphStyle/Body', name: 'Body_10pt_Regular', kind: 'paragraph', basedOn: null, fontFamily: null, pointSize: null, leading: null },
  { styleId: 'ParagraphStyle/Quote', name: 'PullQuote_Terracotta', kind: 'paragraph', basedOn: null, fontFamily: null, pointSize: null, leading: null },
  { styleId: 'CharacterStyle/Italic', name: 'Italic_Emphasis', kind: 'character', basedOn: null, fontFamily: null, pointSize: null, leading: null },
];

test('composer style suggestions are exact, unambiguous, additive, and leave overrides untouched', () => {
  const empty = createEmptyIssueEmphasisPalette();
  const suggested = suggestEmphasisStyleMappings({
    requirements: { directEmphasisKeys: ['bold', 'italic'], characterStyles: ['Editorial Note'] },
    characterStyles: [
      { styleId: 'CharacterStyle/Bold', name: 'Bold' },
      { styleId: 'CharacterStyle/Italic', name: 'Italic' },
      { styleId: 'CharacterStyle/EditorialNote', name: 'Editorial Note' },
      { styleId: 'CharacterStyle/EditorialNoteAlt', name: 'Editorial Note' },
      { styleId: 'CharacterStyle/BoldStrong', name: 'Bold' },
    ],
    existing: empty,
  });
  assert.deepEqual(suggested.direct, { italic: 'CharacterStyle/Italic' });
  assert.deepEqual(suggested.characterStyles, {});
  assert.deepEqual(suggested.ambiguous, ['direct:bold', 'character:Editorial Note']);
  assert.deepEqual(suggested.basis, { 'direct:italic': 'exact-style-name' });

  const existing = createEmptyIssueEmphasisPalette();
  existing.direct.bold = 'CharacterStyle/OwnerChoice';
  existing.characterStyles['Editorial Note'] = 'CharacterStyle/OwnerNote';
  const preserved = suggestEmphasisStyleMappings({
    requirements: { directEmphasisKeys: ['bold'], characterStyles: ['Editorial Note'] },
    characterStyles: [{ styleId: 'CharacterStyle/Bold', name: 'Bold' }],
    existing,
  });
  assert.deepEqual(preserved, { direct: {}, characterStyles: {}, ambiguous: [], basis: {} });
  assert.equal(existing.direct.bold, 'CharacterStyle/OwnerChoice');
  assert.equal(existing.characterStyles['Editorial Note'], 'CharacterStyle/OwnerNote');
});

test('composer style suggestions reject colliding exact style-ID suffixes', () => {
  const collidingCharacterStyles: Pick<IdmlStyleRecord, 'styleId' | 'name' | 'kind'>[] = [
    { styleId: 'CharacterStyle/GroupA/Bold', name: 'Heavy A', kind: 'character' },
    { styleId: 'CharacterStyle/GroupB/Bold', name: 'Heavy B', kind: 'character' },
    { styleId: 'CharacterStyle/GroupA/EditorialNote', name: 'Comment A', kind: 'character' },
    { styleId: 'CharacterStyle/GroupB/EditorialNote', name: 'Comment B', kind: 'character' },
  ];
  const suggested = suggestEmphasisStyleMappings({
    requirements: { directEmphasisKeys: ['bold'], characterStyles: ['Editorial Note'] },
    characterStyles: collidingCharacterStyles,
    existing: createEmptyIssueEmphasisPalette(),
  });
  assert.deepEqual(suggested.direct, {});
  assert.deepEqual(suggested.characterStyles, {});
  assert.deepEqual(suggested.ambiguous, ['direct:bold', 'character:Editorial Note']);
});

const IDML_SOURCES: UploadedFileRecord[] = [
  {
    fileId: 'idml-1',
    projectId: 'proj-1',
    originalName: 'sayi-2026-sonbahar.idml',
    sanitizedName: 'sayi-2026-sonbahar.idml',
    kind: 'idml',
    mimeType: 'application/octet-stream',
    sizeBytes: 4096,
    sha256: SHA_IDML,
    uploadedAt: '2026-10-01T10:00:00.000Z',
    status: 'parsed',
    proofKind: 'approximate-idml-preview',
    isSampleData: false,
  },
];

function makePlan(articleItems: Array<{ articleId: string; targetStoryId?: string | null; targetIssueFileId?: string | null }>): VersionedIssuePlan {
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    issueTitle: 'Sonbahar Sayısı',
    issueNumber: '42',
    version: 3,
    updatedAt: '2026-10-01T10:00:00.000Z',
    status: 'proposed',
    targetPageBudget: 16,
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
    articles: articleItems.map((item, index) => ({
      articleId: item.articleId,
      position: index + 1,
      sectionLabel: 'Dosya',
      archetypeCandidates: ['feature-spread'],
      estimatedPages: { min: 2, max: 4, source: 'heuristic-unmeasured' },
      targetIssueFileId: item.targetIssueFileId ?? 'idml-1',
      targetStoryId: item.targetStoryId ?? null,
      bindingStatus: item.targetStoryId ? 'confirmed' : 'unassigned',
      locked: false,
      reviewRequired: false,
    })),
  };
}

test('seedArticleMappings pre-seeds valid active plan stories and prevents duplicate or unsafe claims', () => {
  const stories = [
    makeStory('u1a4'),
    makeStory('u2b8'),
    makeStory('uc29', { isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only' }),
  ];
  const activeEditableStoryIds = new Set(getActiveEditableStories(stories).map((s) => s.storyId));
  const plan = makePlan([
    { articleId: 'art-1', targetStoryId: 'u1a4', targetIssueFileId: 'idml-1' },
    { articleId: 'art-2', targetStoryId: 'u1a4', targetIssueFileId: 'idml-1' }, // duplicate of art-1
    { articleId: 'art-3', targetStoryId: 'uc29', targetIssueFileId: 'idml-1' }, // orphan story
    { articleId: 'art-4', targetStoryId: 'u2b8', targetIssueFileId: 'idml-other' }, // different IDML file
  ]);

  const seeded = seedArticleMappings({
    selectedArticleIds: ['art-1', 'art-2', 'art-3', 'art-4'],
    plan,
    sourceIdmlFileId: 'idml-1',
    activeEditableStoryIds,
  });

  assert.equal(seeded['art-1']?.targetStoryId, 'u1a4');
  assert.equal(seeded['art-1']?.seededFromPlan, true);
  assert.equal(seeded['art-2']?.targetStoryId, '');
  assert.equal(seeded['art-2']?.seededFromPlan, false);
  assert.equal(seeded['art-3']?.targetStoryId, '');
  assert.equal(seeded['art-4']?.targetStoryId, '');
});

test('computeOtherArticleStoryIds excludes only stories claimed by other selected articles', () => {
  const mappings = {
    'art-1': { targetStoryId: 'u1a4', seededFromPlan: true, roleStyles: {} },
    'art-2': { targetStoryId: 'u2b8', seededFromPlan: true, roleStyles: {} },
    'art-3': { targetStoryId: 'u3c1', seededFromPlan: false, roleStyles: {} },
  };
  const excludedForArt1 = computeOtherArticleStoryIds(['art-1', 'art-2'], 'art-1', mappings);
  assert.deepEqual([...excludedForArt1], ['u2b8']);
});

test('evaluateArticleReadiness enforces character style only for roles with inline formatting and blocks unsafe blocks', async () => {
  const art1 = makeArticle(
    'art-1',
    'Kapak Dosyası',
    [
      makeBlock(0, { role: 'headline', text: 'Başlık' }),
      makeBlock(1, {
        role: 'body',
        text: 'Vurgulu paragraf',
        inlineFormatting: {
          hasBold: false,
          hasItalic: true,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
      }),
    ],
    SHA_A
  );
  const art2 = makeArticle(
    'art-2',
    'Kent Belleği',
    [
      makeBlock(0, { role: 'headline', text: 'İkinci Başlık' }),
      makeBlock(1, { role: 'body', text: 'Düz gövde metni' }),
    ],
    SHA_B
  );

  const selectedArticles = [art1, art2];
  const sortedBlocksByArticleId = new Map(selectedArticles.map((a) => [a.articleId, a.segments]));
  const roleSummariesByArticleId = new Map(
    selectedArticles.map((a) => [a.articleId, summarizeArticleRoles(a.segments)])
  );
  const activeEditableStoryIds = new Set(['u1a4', 'u2b8']);

  // Missing character style on art-1 body role => not ready
  const incompleteMappings = {
    'art-1': {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
      },
    },
    'art-2': {
      targetStoryId: 'u2b8',
      seededFromPlan: true,
      roleStyles: {
        headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
      },
    },
  };

  const incompleteReadiness = evaluateArticleReadiness({
    selectedArticles,
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    articleMappings: incompleteMappings,
    activeEditableStoryIds,
  });
  assert.equal(incompleteReadiness[0]?.ready, false);
  assert.equal(incompleteReadiness[0]?.missingRolesCount, 1);
  assert.equal(incompleteReadiness[1]?.ready, true);

  // Add character style for art-1 body role => both ready & valid IssueCompositionRequest
  const completeMappings = {
    ...incompleteMappings,
    'art-1': {
      ...incompleteMappings['art-1'],
      roleStyles: {
        ...incompleteMappings['art-1'].roleStyles,
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: 'CharacterStyle/Italic' },
      },
    },
  };
  const completeReadiness = evaluateArticleReadiness({
    selectedArticles,
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    articleMappings: completeMappings,
    activeEditableStoryIds,
  });
  assert.equal(completeReadiness.every((item) => item.ready), true);

  const plan = makePlan([
    { articleId: 'art-1', targetStoryId: 'u1a4' },
    { articleId: 'art-2', targetStoryId: 'u2b8' },
  ]);
  const { digest, request } = await createSignedIssueCompositionRequest({
    projectId: 'proj-1',
    sourceIdml: IDML_SOURCES[0]!,
    plan,
    mode: 'issue',
    articleReadiness: completeReadiness,
    articleMappings: completeMappings,
    idempotencyKey: 'fixed-idempotency-key',
  });

  const parsed = IssueCompositionRequestSchema.parse(request);
  assert.equal(parsed.articles.length, 2);
  assert.equal(parsed.articles[0]?.targetStoryId, 'u1a4');
  assert.deepEqual(parsed.articles[0]?.roleStyleMappings, [
    { role: 'headline', paragraphStyleId: 'ParagraphStyle/H1' },
    { role: 'body', paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: 'CharacterStyle/Italic' },
  ]);
  assert.deepEqual(parsed.articles[1]?.roleStyleMappings, [
    { role: 'headline', paragraphStyleId: 'ParagraphStyle/H1' },
    { role: 'body', paragraphStyleId: 'ParagraphStyle/Body' },
  ]);

  const { proposalDigest: _, ...proposalWithoutDigest } = parsed;
  const expectedDigest = await digestIssueCompositionProposal(proposalWithoutDigest);
  assert.equal(digest, expectedDigest);
  assert.equal(parsed.proposalDigest, expectedDigest);
});

test('filterArticleBlocks supports Turkish case-insensitive search, role filter, and blocked-only toggle', () => {
  const blocks = [
    makeBlock(0, { role: 'headline', text: 'İSTANBUL MODERNİZMİ' }),
    makeBlock(1, { role: 'body', text: 'Işık ve mekan ilişkisi' }),
    makeBlock(2, {
      role: 'body',
      text: 'İç içe tablo uyarısı',
      unsupportedFormattingFlags: ['nested-table'],
    }),
  ];

  assert.equal(
    filterArticleBlocks(blocks, { searchQuery: 'istanbul', roleFilter: 'all', blockedOnly: false }).length,
    1
  );
  assert.equal(
    filterArticleBlocks(blocks, { searchQuery: 'ışık', roleFilter: 'body', blockedOnly: false }).length,
    1
  );
  assert.equal(
    filterArticleBlocks(blocks, { searchQuery: '', roleFilter: 'all', blockedOnly: true }).length,
    1
  );
});

test('EditableIssueComposerPanel renders 1 Story selector, role-level cards, paginated Column 1, and collapsed Column 3 at scale', () => {
  const buildLargeArticle = (id: string, title: string, count: number, sha: string) => {
    const blocks: ContentSegment[] = [];
    for (let i = 0; i < count; i += 1) {
      const role: ContentSegment['role'] =
        i === 0 ? 'headline' : i === 1 ? 'subtitle' : i % 15 === 0 ? 'pullQuote' : 'body';
      blocks.push(
        makeBlock(i, {
          role,
          text: `${title} paragraf ${i + 1}`,
          inlineFormatting: {
            hasBold: role === 'body' && i === 2,
            hasItalic: false,
            hasUnderline: false,
            hasLinks: false,
            hasFootnoteRefs: false,
            isPartialRunFormatting: false,
          },
        })
      );
    }
    return makeArticle(id, title, blocks, sha);
  };

  const articles = [
    buildLargeArticle('art-1', 'Kapak Dosyası', 100, SHA_A),
    buildLargeArticle('art-2', 'Kent Belleği', 100, SHA_B),
    buildLargeArticle('art-3', 'Söyleşi', 100, 'd'.repeat(64)),
    buildLargeArticle('art-4', 'Tipografi', 100, 'e'.repeat(64)),
    buildLargeArticle('art-5', 'Arşiv', 100, 'f'.repeat(64)),
  ];
  const stories = ['u1a4', 'u2b8', 'u3c1', 'u4d9', 'u5e2'].map((id) => makeStory(id));
  const plan = makePlan(articles.map((art, index) => ({ articleId: art.articleId, targetStoryId: stories[index]!.storyId })));

  const start = performance.now();
  const html = renderToStaticMarkup(
    React.createElement(EditableIssueComposerPanel, {
      projectId: 'proj-1',
      plan,
      idmlSources: IDML_SOURCES,
      sourceIdmlFileId: 'idml-1',
      onSourceIdmlFileIdChange: () => {},
      articles,
      activeStories: stories,
      styles: STYLES,
      confirmed: false,
      onConfirmationChange: () => {},
      onCompose: () => {},
    })
  );
  const elapsedMs = performance.now() - start;

  // Honest proof labels remain visible
  assert.match(html, /Yaklaşık yapısal IDML · Adobe InDesign renderı değildir/);
  assert.match(html, /Native InDesign: NOT TESTED/);

  // Plan-seeded badge and single article Story selector
  assert.match(html, /Plandan dolduruldu/);
  assert.match(html, /id="story-art-1"/);
  assert.doesNotMatch(html, /id="story-art-1-block-1"/);

  // Column 2 has 4 role cards (headline, subtitle, body, pullQuote), NOT 100 per-block fieldsets
  assert.match(html, /Rol bazlı stil eşlemesi \(4 benzersiz rol\)/);
  assert.match(html, /id="style-art-1-headline"/);
  assert.match(html, /id="style-art-1-body"/);
  assert.match(html, /id="char-art-1-body"/);
  assert.doesNotMatch(html, /id="char-art-1-headline"/);

  // Column 1 is paginated to COMPOSER_BLOCKS_PER_PAGE (50) of 100 blocks
  assert.match(html, new RegExp(`${COMPOSER_BLOCKS_PER_PAGE} / 100 blok gösteriliyor`));
  assert.match(html, /Daha fazla yükle/);
  assert.doesNotMatch(html, /block-51/);

  // Column 3 renders collapsible summaries without mounting 500 block rows
  assert.match(html, /Blokları genişlet \(100\)/);
  assert.doesNotMatch(html, /block-100/);

  // Duplicate story exclusion: u2b8..u5e2 claimed by art-2..art-5 are excluded from art-1's Story select
  const storySelectMatch = html.match(/<select[^>]*id="story-art-1"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(storySelectMatch, 'Expected story-art-1 select');
  assert.match(storySelectMatch[1]!, /value="u1a4"/);
  assert.doesNotMatch(storySelectMatch[1]!, /value="u2b8"/);

  // 500 blocks across 5 articles renders linearly and swiftly
  assert.ok(elapsedMs < 1000, `Expected 500-block render under 1000ms, got ${elapsedMs.toFixed(1)}ms`);
});

test('LayoutWorkspaceView owns no lifted composerMappings state and memoizes composer props', async () => {
  const { readFile } = await import('node:fs/promises');
  const workspaceSource = await readFile(
    new URL('../src/components/LayoutWorkspaceView.tsx', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(workspaceSource, /composerMappings/);
  assert.doesNotMatch(workspaceSource, /onMappingsChange/);
  assert.match(workspaceSource, /nonSampleIdmlSources\s*=\s*useMemo/);
  assert.match(workspaceSource, /nonSampleArticles\s*=\s*useMemo/);
  assert.equal((EditableIssueComposerPanel as unknown as { $$typeof?: symbol }).$$typeof, Symbol.for('react.memo'));
});

test('summarizeArticleRoles and evaluateArticleReadiness scale linearly on 1000-block issues', () => {
  const articles = Array.from({ length: 5 }, (_, articleIndex) => {
    const blocks = Array.from({ length: 200 }, (_, blockIndex) =>
      makeBlock(blockIndex, {
        role: blockIndex === 0 ? 'headline' : blockIndex % 25 === 0 ? 'pullQuote' : 'body',
      })
    );
    return makeArticle(`scale-art-${articleIndex}`, `Makale ${articleIndex + 1}`, blocks, SHA_A);
  });
  const sortedBlocksByArticleId = new Map(articles.map((a) => [a.articleId, a.segments]));
  const stories = new Set(['s1', 's2', 's3', 's4', 's5']);
  const mappings = Object.fromEntries(
    articles.map((a, idx) => [
      a.articleId,
      {
        targetStoryId: `s${idx + 1}`,
        seededFromPlan: true,
        roleStyles: {
          headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
          pullQuote: { paragraphStyleId: 'ParagraphStyle/Quote', characterStyleId: null },
          body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
        },
      },
    ])
  );

  const start = performance.now();
  const roleSummariesByArticleId = new Map(
    articles.map((a) => [a.articleId, summarizeArticleRoles(a.segments)])
  );
  const readiness = evaluateArticleReadiness({
    selectedArticles: articles,
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    articleMappings: mappings,
    activeEditableStoryIds: stories,
  });
  const elapsedMs = performance.now() - start;

  assert.equal(readiness.length, 5);
  assert.equal(readiness.every((item) => item.ready), true);
  assert.ok(elapsedMs < 100, `Expected 1000-block readiness evaluation under 100ms, got ${elapsedMs.toFixed(2)}ms`);
});

test('same-role distinct source styles stay separate through style groups, conditional character styles, and IssueCompositionRequest', async () => {
  const mixedBodyArticle = makeArticle(
    'art-mixed-body',
    'Aynı Rolde İki Kaynak Stili',
    [
      makeBlock(0, { sourceBlockId: 'block-1', role: 'headline', styleName: 'Title', text: 'Kapak Başlığı' }),
      makeBlock(1, {
        sourceBlockId: 'block-2',
        role: 'body',
        styleName: 'BodyIntro',
        text: 'Vurgulu giriş gövdesi',
        inlineFormatting: {
          hasBold: false,
          hasItalic: true,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
      }),
      makeBlock(2, {
        sourceBlockId: 'block-3',
        role: 'body',
        styleName: 'BodyStandard',
        text: 'Düz standart gövde metni',
      }),
      makeBlock(3, {
        sourceBlockId: 'block-4',
        role: 'body',
        styleName: 'BodyIntro',
        text: 'İkinci vurgulu giriş paragrafı',
        inlineFormatting: {
          hasBold: false,
          hasItalic: true,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
      }),
      makeBlock(4, {
        sourceBlockId: 'block-5',
        role: 'body',
        styleName: 'BodyStandard',
        text: 'Son standart gövde paragrafı',
      }),
    ],
    SHA_A
  );

  const styleGroups = summarizeArticleStyleGroups(mixedBodyArticle.segments);
  assert.equal(styleGroups.length, 3);
  assert.equal(styleGroups[0]?.role, 'headline');
  assert.equal(styleGroups[0]?.sourceStyleName, 'Title');
  assert.equal(styleGroups[0]?.hasSiblingSourceStyles, false);
  assert.equal(styleGroups[0]?.needsCharacterStyle, false);

  assert.equal(styleGroups[1]?.role, 'body');
  assert.equal(styleGroups[1]?.sourceStyleName, 'BodyIntro');
  assert.equal(styleGroups[1]?.hasSiblingSourceStyles, true);
  assert.equal(styleGroups[1]?.blockCount, 2);
  assert.equal(styleGroups[1]?.needsCharacterStyle, true);

  assert.equal(styleGroups[2]?.role, 'body');
  assert.equal(styleGroups[2]?.sourceStyleName, 'BodyStandard');
  assert.equal(styleGroups[2]?.hasSiblingSourceStyles, true);
  assert.equal(styleGroups[2]?.blockCount, 2);
  assert.equal(styleGroups[2]?.needsCharacterStyle, false);

  const sortedBlocksByArticleId = new Map([[mixedBodyArticle.articleId, mixedBodyArticle.segments]]);
  const roleSummariesByArticleId = new Map([
    [mixedBodyArticle.articleId, summarizeArticleRoles(mixedBodyArticle.segments)],
  ]);
  const styleGroupsByArticleId = new Map([[mixedBodyArticle.articleId, styleGroups]]);
  const activeEditableStoryIds = new Set(['u1a4']);

  // An unscoped role-level `body` default MUST NOT silently satisfy distinguishable source styles.
  const roleDefaultOnly = {
    [mixedBodyArticle.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: 'CharacterStyle/Italic' },
      },
    },
  };
  const roleDefaultReadiness = evaluateArticleReadiness({
    selectedArticles: [mixedBodyArticle],
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    styleGroupsByArticleId,
    articleMappings: roleDefaultOnly,
    activeEditableStoryIds,
  });
  assert.equal(roleDefaultReadiness[0]?.ready, false);
  assert.equal(roleDefaultReadiness[0]?.missingRolesCount, 2);

  // Missing character style on italic BodyIntro (while plain BodyStandard has none) => still not ready.
  const missingCharOnIntro = {
    [mixedBodyArticle.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        [getStyleGroupKey('headline', 'Title')]: {
          paragraphStyleId: 'ParagraphStyle/H1',
          characterStyleId: null,
        },
        [getStyleGroupKey('body', 'BodyIntro')]: {
          paragraphStyleId: 'ParagraphStyle/H2',
          characterStyleId: null,
        },
        [getStyleGroupKey('body', 'BodyStandard')]: {
          paragraphStyleId: 'ParagraphStyle/Body',
          characterStyleId: null,
        },
      },
    },
  };
  const missingCharReadiness = evaluateArticleReadiness({
    selectedArticles: [mixedBodyArticle],
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    styleGroupsByArticleId,
    articleMappings: missingCharOnIntro,
    activeEditableStoryIds,
  });
  assert.equal(missingCharReadiness[0]?.ready, false);
  assert.equal(missingCharReadiness[0]?.missingRolesCount, 1);

  // Distinct paragraph & character style for BodyIntro, distinct paragraph style (no char style) for BodyStandard => ready.
  const distinctMappings = {
    [mixedBodyArticle.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        [getStyleGroupKey('headline', 'Title')]: {
          paragraphStyleId: 'ParagraphStyle/H1',
          characterStyleId: null,
        },
        [getStyleGroupKey('body', 'BodyIntro')]: {
          paragraphStyleId: 'ParagraphStyle/H2',
          characterStyleId: 'CharacterStyle/Italic',
        },
        [getStyleGroupKey('body', 'BodyStandard')]: {
          paragraphStyleId: 'ParagraphStyle/Body',
          characterStyleId: null,
        },
      },
    },
  };
  const readyState = evaluateArticleReadiness({
    selectedArticles: [mixedBodyArticle],
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    styleGroupsByArticleId,
    articleMappings: distinctMappings,
    activeEditableStoryIds,
  });
  assert.equal(readyState[0]?.ready, true);
  assert.equal(readyState[0]?.missingRolesCount, 0);

  const plan = makePlan([{ articleId: mixedBodyArticle.articleId, targetStoryId: 'u1a4' }]);
  const { digest, request } = await createSignedIssueCompositionRequest({
    projectId: 'proj-1',
    sourceIdml: IDML_SOURCES[0]!,
    plan,
    mode: 'single',
    articleReadiness: readyState,
    articleMappings: distinctMappings,
    idempotencyKey: 'same-role-distinct-styles-key',
  });

  const parsed = IssueCompositionRequestSchema.parse(request);
  assert.equal(parsed.articles.length, 1);
  assert.deepEqual(parsed.articles[0]?.roleStyleMappings, [
    { role: 'headline', paragraphStyleId: 'ParagraphStyle/H1' },
    {
      role: 'body',
      sourceStyleName: 'BodyIntro',
      paragraphStyleId: 'ParagraphStyle/H2',
      characterStyleId: 'CharacterStyle/Italic',
    },
    {
      role: 'body',
      sourceStyleName: 'BodyStandard',
      paragraphStyleId: 'ParagraphStyle/Body',
    },
  ]);

  // Exact sourceBlockIds and contiguous orderIndex preserved
  assert.deepEqual(
    parsed.articles[0]?.blocks.map((b) => ({ id: b.sourceBlockId, order: b.orderIndex, role: b.role })),
    [
      { id: 'block-1', order: 0, role: 'headline' },
      { id: 'block-2', order: 1, role: 'body' },
      { id: 'block-3', order: 2, role: 'body' },
      { id: 'block-4', order: 3, role: 'body' },
      { id: 'block-5', order: 4, role: 'body' },
    ]
  );

  // Per-segment resolution preserves each source style without cross-bleed
  const resolvedIntro = resolveIssueCompositionStyleMapping(
    parsed.articles[0]!.roleStyleMappings,
    mixedBodyArticle.segments[1]!
  );
  const resolvedStandard = resolveIssueCompositionStyleMapping(
    parsed.articles[0]!.roleStyleMappings,
    mixedBodyArticle.segments[2]!
  );
  assert.equal(resolvedIntro?.paragraphStyleId, 'ParagraphStyle/H2');
  assert.equal(resolvedIntro?.characterStyleId, 'CharacterStyle/Italic');
  assert.equal(resolvedStandard?.paragraphStyleId, 'ParagraphStyle/Body');
  assert.equal(resolvedStandard?.characterStyleId, undefined);

  const { proposalDigest: _, ...proposalWithoutDigest } = parsed;
  assert.equal(digest, await digestIssueCompositionProposal(proposalWithoutDigest));
});

test('EditableIssueComposerPanel renders separate Column 2 controls and Column 3 summary rows for same-role source styles', () => {
  const article = makeArticle(
    'art-same-role-ui',
    'İki Gövde Stili Makalesi',
    [
      makeBlock(0, { role: 'headline', styleName: 'Title', text: 'Başlık' }),
      makeBlock(1, {
        role: 'body',
        styleName: 'BodyIntro',
        text: 'İtalik giriş paragrafı',
        inlineFormatting: {
          hasBold: false,
          hasItalic: true,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
      }),
      makeBlock(2, {
        role: 'body',
        styleName: 'BodyStandard',
        text: 'Düz gövde paragrafı',
      }),
    ],
    SHA_A
  );
  const stories = [makeStory('u1a4')];
  const plan = makePlan([{ articleId: article.articleId, targetStoryId: 'u1a4' }]);

  const html = renderToStaticMarkup(
    React.createElement(EditableIssueComposerPanel, {
      projectId: 'proj-1',
      plan,
      idmlSources: IDML_SOURCES,
      sourceIdmlFileId: 'idml-1',
      onSourceIdmlFileIdChange: () => {},
      articles: [article],
      activeStories: stories,
      styles: STYLES,
      confirmed: false,
      onConfirmationChange: () => {},
      onCompose: () => {},
    })
  );

  // Column 2 header indicates 3 source styles across 2 semantic roles
  assert.match(html, /Stil ve rol bazlı eşleme \(3 kaynak stili · 2 rol\)/);
  assert.match(html, /Kaynak stili: BodyIntro/);
  assert.match(html, /Kaynak stili: BodyStandard/);

  // Conditional character style selector appears ONLY for BodyIntro, not BodyStandard
  assert.match(html, /id="char-art-same-role-ui-body-1"[^>]*data-source-style="BodyIntro"/);
  assert.doesNotMatch(html, /id="char-art-same-role-ui-body-2"/);

  // Column 3 summary table lists both same-role source styles separately
  assert.match(html, /body · BodyIntro \(1\)/);
  assert.match(html, /body · BodyStandard \(1\)/);
});

test('R66: same-role same-source-style blocks differing in direct whole-paragraph bold preserve per-block character style distinction and fail closed on conflicting direct emphases', async () => {
  const mixedBoldPlainArticle = makeArticle(
    'art-r66-bold-plain',
    'Aynı Rol ve Stilde Kalın ve Düz Bloklar',
    [
      makeBlock(0, {
        sourceBlockId: 'block-bold-1',
        role: 'body',
        styleName: 'Normal',
        text: 'Doğrudan kalın gövde paragrafı',
        inlineFormatting: {
          hasBold: true,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
      }),
      makeBlock(1, {
        sourceBlockId: 'block-plain-2',
        role: 'body',
        styleName: 'Normal',
        text: 'Aynı kaynak stilde düz gövde paragrafı',
      }),
    ],
    SHA_A
  );

  const styleGroups = summarizeArticleStyleGroups(mixedBoldPlainArticle.segments);
  assert.equal(styleGroups.length, 1);
  assert.equal(styleGroups[0]?.role, 'body');
  assert.equal(styleGroups[0]?.sourceStyleName, 'Normal');
  assert.equal(styleGroups[0]?.blockCount, 2);
  assert.equal(styleGroups[0]?.needsCharacterStyle, true);
  assert.equal(styleGroups[0]?.characterStyleBlockCount, 1);
  assert.equal(styleGroups[0]?.mixedCharacterStyleBlocks, true);
  assert.deepEqual(styleGroups[0]?.distinctEmphasisKeys, ['bold']);
  assert.equal(styleGroups[0]?.hasAmbiguousDirectEmphasis, false);

  const groupMapping = {
    paragraphStyleId: 'ParagraphStyle/Body',
    characterStyleId: 'CharacterStyle/Bold',
  };
  // Per-block resolution applies character style ONLY to the direct-bold block, NOT the plain block
  assert.deepEqual(resolveBlockStyleMapping(mixedBoldPlainArticle.segments[0]!, groupMapping), {
    paragraphStyleId: 'ParagraphStyle/Body',
    characterStyleId: 'CharacterStyle/Bold',
  });
  assert.deepEqual(resolveBlockStyleMapping(mixedBoldPlainArticle.segments[1]!, groupMapping), {
    paragraphStyleId: 'ParagraphStyle/Body',
    characterStyleId: null,
  });

  const mappings = {
    [mixedBoldPlainArticle.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        [getStyleGroupKey('body', 'Normal')]: groupMapping,
      },
    },
  };
  const readiness = evaluateArticleReadiness({
    selectedArticles: [mixedBoldPlainArticle],
    sortedBlocksByArticleId: new Map([[mixedBoldPlainArticle.articleId, mixedBoldPlainArticle.segments]]),
    roleSummariesByArticleId: new Map([
      [mixedBoldPlainArticle.articleId, summarizeArticleRoles(mixedBoldPlainArticle.segments)],
    ]),
    styleGroupsByArticleId: new Map([[mixedBoldPlainArticle.articleId, styleGroups]]),
    articleMappings: mappings,
    activeEditableStoryIds: new Set(['u1a4']),
  });
  assert.equal(readiness[0]?.ready, true);
  assert.equal(readiness[0]?.ambiguousEmphasisGroupsCount, 0);

  const plan = makePlan([{ articleId: mixedBoldPlainArticle.articleId, targetStoryId: 'u1a4' }]);
  const { digest, request } = await createSignedIssueCompositionRequest({
    projectId: 'proj-1',
    sourceIdml: IDML_SOURCES[0]!,
    plan,
    mode: 'single',
    articleReadiness: readiness,
    articleMappings: mappings,
    idempotencyKey: 'r66-composer-bold-plain-key',
  });
  const parsed = IssueCompositionRequestSchema.parse(request);
  assert.deepEqual(
    parsed.articles[0]?.blocks.map((b) => ({ id: b.sourceBlockId, order: b.orderIndex, role: b.role })),
    [
      { id: 'block-bold-1', order: 0, role: 'body' },
      { id: 'block-plain-2', order: 1, role: 'body' },
    ]
  );
  const { proposalDigest: _, ...proposalWithoutDigest } = parsed;
  assert.equal(digest, await digestIssueCompositionProposal(proposalWithoutDigest));

  // UI clarifies character style applies only to the emphasized 1/2 block, not the plain block
  const html = renderToStaticMarkup(
    React.createElement(EditableIssueComposerPanel, {
      projectId: 'proj-1',
      plan,
      idmlSources: IDML_SOURCES,
      sourceIdmlFileId: 'idml-1',
      onSourceIdmlFileIdChange: () => {},
      articles: [mixedBoldPlainArticle],
      activeStories: [makeStory('u1a4')],
      styles: STYLES,
      confirmed: false,
      onConfirmationChange: () => {},
      onCompose: () => {},
    })
  );
  assert.match(html, /yalnızca vurgulu 1\/2 blok/);
  assert.match(html, /düz 1 · vurgulu 1/);

  // Conflicting direct emphases (bold + italic) in same (role, sourceStyleName) fail closed
  const ambiguousArticle = makeArticle(
    'art-r66-ambiguous',
    'Aynı Rol ve Stilde Kalın ve İtalik Bloklar',
    [
      makeBlock(0, {
        sourceBlockId: 'block-bold-a',
        role: 'body',
        styleName: 'Normal',
        text: 'Kalın gövde',
        inlineFormatting: {
          hasBold: true,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
      }),
      makeBlock(1, {
        sourceBlockId: 'block-italic-b',
        role: 'body',
        styleName: 'Normal',
        text: 'İtalik gövde',
        inlineFormatting: {
          hasBold: false,
          hasItalic: true,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
      }),
    ],
    SHA_B
  );
  const ambiguousGroups = summarizeArticleStyleGroups(ambiguousArticle.segments);
  assert.equal(ambiguousGroups.length, 1);
  assert.equal(ambiguousGroups[0]?.hasAmbiguousDirectEmphasis, true);
  assert.deepEqual(ambiguousGroups[0]?.distinctEmphasisKeys, ['bold', 'italic']);

  const ambiguousMappings = {
    [ambiguousArticle.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        [getStyleGroupKey('body', 'Normal')]: groupMapping,
      },
    },
  };
  const ambiguousReadiness = evaluateArticleReadiness({
    selectedArticles: [ambiguousArticle],
    sortedBlocksByArticleId: new Map([[ambiguousArticle.articleId, ambiguousArticle.segments]]),
    roleSummariesByArticleId: new Map([
      [ambiguousArticle.articleId, summarizeArticleRoles(ambiguousArticle.segments)],
    ]),
    styleGroupsByArticleId: new Map([[ambiguousArticle.articleId, ambiguousGroups]]),
    articleMappings: ambiguousMappings,
    activeEditableStoryIds: new Set(['u1a4']),
  });
  assert.equal(ambiguousReadiness[0]?.ready, false);
  assert.equal(ambiguousReadiness[0]?.ambiguousEmphasisGroupsCount, 1);

  await assert.rejects(
    createSignedIssueCompositionRequest({
      projectId: 'proj-1',
      sourceIdml: IDML_SOURCES[0]!,
      plan: makePlan([{ articleId: ambiguousArticle.articleId, targetStoryId: 'u1a4' }]),
      mode: 'single',
      articleReadiness: ambiguousReadiness,
      articleMappings: ambiguousMappings,
      idempotencyKey: 'r66-ambiguous-key',
    }),
    /COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS/
  );

  const ambiguousHtml = renderToStaticMarkup(
    React.createElement(EditableIssueComposerPanel, {
      projectId: 'proj-1',
      plan: makePlan([{ articleId: ambiguousArticle.articleId, targetStoryId: 'u1a4' }]),
      idmlSources: IDML_SOURCES,
      sourceIdmlFileId: 'idml-1',
      onSourceIdmlFileIdChange: () => {},
      articles: [ambiguousArticle],
      activeStories: [makeStory('u1a4')],
      styles: STYLES,
      confirmed: false,
      onConfirmationChange: () => {},
      onCompose: () => {},
    })
  );
  assert.match(ambiguousHtml, /birden fazla farklı doğrudan vurgu/);
  assert.match(ambiguousHtml, /desteklenmeyen karışık vurgu/);
});

function makeCompiledContract(
  article: StructuredArticle,
  blocks: CompiledManuscriptCompositionContract['blocks']
): CompiledManuscriptCompositionContract {
  return {
    schemaVersion: SCHEMA_VERSION,
    format: 'folioweave-compiled-manuscript-composition-contract',
    articleId: article.articleId,
    docxFileId: article.sourceFileId,
    docxSha256: article.sourceSha256,
    irMetadata: {
      irSchemaVersion: SCHEMA_VERSION,
      irFormat: 'folioweave-docx-fidelity-ir',
      sourceBytesSha256: article.sourceSha256,
      sourceTextSha256: article.sourceSha256,
      representationSha256: article.sourceSha256,
      lossReportDigest: '9'.repeat(64),
      lossReportDisposition: 'supported',
    },
    blocks,
    capabilities: {
      inlineRuns: true,
      tables: false,
      notes: false,
      media: false,
      hyperlinks: false,
    },
  };
}

test('blockIsBlocked unblocks partial inline runs while preserving fail-closed guards for unsafe constructs', () => {
  const partialRunBlock = makeBlock(0, {
    role: 'body',
    text: 'Satır içi kalın ve italik metin.',
    inlineFormatting: {
      hasBold: true,
      hasItalic: true,
      hasUnderline: false,
      hasLinks: false,
      hasFootnoteRefs: false,
      isPartialRunFormatting: true,
    },
  });
  assert.equal(blockIsBlocked(partialRunBlock), false);

  // Fail-closed checks remain enforced
  assert.equal(blockIsBlocked(makeBlock(1, { role: 'table' })), true);
  assert.equal(blockIsBlocked(makeBlock(2, { role: 'footnote' })), true);
  assert.equal(blockIsBlocked(makeBlock(3, { role: 'endnote' })), true);
  assert.equal(blockIsBlocked(makeBlock(4, { role: 'unsupported' })), true);
  assert.equal(
    blockIsBlocked(
      makeBlock(5, {
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: true,
          hasFootnoteRefs: false,
          isPartialRunFormatting: true,
        },
      })
    ),
    true
  );
  assert.equal(
    blockIsBlocked(
      makeBlock(6, {
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: true,
          isPartialRunFormatting: true,
        },
      })
    ),
    true
  );
  assert.equal(blockIsBlocked(makeBlock(7, { unsupportedFormattingFlags: ['floating-textbox'] })), true);
  assert.equal(blockIsBlocked(makeBlock(8, { preservationStatus: 'review-required' })), true);
  assert.equal(
    blockIsBlocked(
      makeBlock(9, {
        revisions: [{ type: 'insertion', author: 'Editör', date: null, text: 'eklenen' }],
      })
    ),
    true
  );
});

test('issue-wide emphasis palette shares defaults across articles, honors per-article overrides without clobbering, and filters emitted emphasisStyleMappings', async () => {
  const art1 = makeArticle(
    'art-shared-1',
    'Kapak Dosyası',
    [
      makeBlock(0, { role: 'headline', text: 'İstanbul Dosyası' }),
      makeBlock(1, {
        role: 'body',
        text: 'Normal metin ve italik alıntı.',
        inlineFormatting: {
          hasBold: false,
          hasItalic: true,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: true,
        },
      }),
    ],
    SHA_A
  );
  const art2 = makeArticle(
    'art-shared-2',
    'Özel Söyleşi',
    [
      makeBlock(0, { role: 'headline', text: 'Söyleşi Başlığı' }),
      makeBlock(1, {
        role: 'body',
        text: 'Kalın giriş ve italik vurgu ve özel stil.',
        inlineFormatting: {
          hasBold: true,
          hasItalic: true,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: true,
        },
      }),
    ],
    SHA_B
  );
  const art3 = makeArticle(
    'art-plain-3',
    'Düz Yazı',
    [
      makeBlock(0, { role: 'headline', text: 'Düz Başlık' }),
      makeBlock(1, { role: 'body', text: 'Hiç vurgu içermeyen paragraf.' }),
    ],
    'd'.repeat(64)
  );

  const contract1 = makeCompiledContract(art1, [
    {
      sourceBlockId: 'block-1',
      orderIndex: 0,
      kind: 'paragraph',
      role: 'headline',
      text: art1.segments[0]!.text,
      codePointCount: Array.from(art1.segments[0]!.text).length,
      classification: 'supported-text',
      runs: [
        {
          id: 'r1',
          sourceOrder: 0,
          text: art1.segments[0]!.text,
          startUtf16: 0,
          endUtf16: art1.segments[0]!.text.length,
          startCodePoint: 0,
          endCodePoint: Array.from(art1.segments[0]!.text).length,
          formatting: { bold: false, italic: false, underline: false, characterStyle: null },
        },
      ],
      unsupportedConstructs: [],
    },
    {
      sourceBlockId: 'block-2',
      orderIndex: 1,
      kind: 'paragraph',
      role: 'body',
      text: art1.segments[1]!.text,
      codePointCount: Array.from(art1.segments[1]!.text).length,
      classification: 'supported-text',
      runs: [
        {
          id: 'r2',
          sourceOrder: 0,
          text: 'Normal metin ve ',
          startUtf16: 0,
          endUtf16: 16,
          startCodePoint: 0,
          endCodePoint: 16,
          formatting: { bold: false, italic: false, underline: false, characterStyle: null },
        },
        {
          id: 'r3',
          sourceOrder: 1,
          text: 'italik alıntı.',
          startUtf16: 16,
          endUtf16: 30,
          startCodePoint: 16,
          endCodePoint: 30,
          formatting: { bold: false, italic: true, underline: false, characterStyle: null },
        },
      ],
      unsupportedConstructs: [],
    },
  ]);

  const contract2 = makeCompiledContract(art2, [
    {
      sourceBlockId: 'block-1',
      orderIndex: 0,
      kind: 'paragraph',
      role: 'headline',
      text: art2.segments[0]!.text,
      codePointCount: Array.from(art2.segments[0]!.text).length,
      classification: 'supported-text',
      runs: [
        {
          id: 'r1',
          sourceOrder: 0,
          text: art2.segments[0]!.text,
          startUtf16: 0,
          endUtf16: art2.segments[0]!.text.length,
          startCodePoint: 0,
          endCodePoint: Array.from(art2.segments[0]!.text).length,
          formatting: { bold: false, italic: false, underline: false, characterStyle: null },
        },
      ],
      unsupportedConstructs: [],
    },
    {
      sourceBlockId: 'block-2',
      orderIndex: 1,
      kind: 'paragraph',
      role: 'body',
      text: art2.segments[1]!.text,
      codePointCount: Array.from(art2.segments[1]!.text).length,
      classification: 'supported-text',
      runs: [
        {
          id: 'r2',
          sourceOrder: 0,
          text: 'Kalın giriş ',
          startUtf16: 0,
          endUtf16: 12,
          startCodePoint: 0,
          endCodePoint: 12,
          formatting: { bold: true, italic: false, underline: false, characterStyle: null },
        },
        {
          id: 'r3',
          sourceOrder: 1,
          text: 've italik vurgu ',
          startUtf16: 12,
          endUtf16: 28,
          startCodePoint: 12,
          endCodePoint: 28,
          formatting: { bold: false, italic: true, underline: false, characterStyle: null },
        },
        {
          id: 'r4',
          sourceOrder: 2,
          text: 've özel stil.',
          startUtf16: 28,
          endUtf16: 41,
          startCodePoint: 28,
          endCodePoint: 41,
          formatting: { bold: false, italic: false, underline: false, characterStyle: 'SpotVurgu' },
        },
      ],
      unsupportedConstructs: [],
    },
  ]);

  const contract3 = makeCompiledContract(art3, [
    {
      sourceBlockId: 'block-1',
      orderIndex: 0,
      kind: 'paragraph',
      role: 'headline',
      text: art3.segments[0]!.text,
      codePointCount: Array.from(art3.segments[0]!.text).length,
      classification: 'supported-text',
      runs: [
        {
          id: 'r1',
          sourceOrder: 0,
          text: art3.segments[0]!.text,
          startUtf16: 0,
          endUtf16: art3.segments[0]!.text.length,
          startCodePoint: 0,
          endCodePoint: Array.from(art3.segments[0]!.text).length,
          formatting: { bold: false, italic: false, underline: false, characterStyle: null },
        },
      ],
      unsupportedConstructs: [],
    },
    {
      sourceBlockId: 'block-2',
      orderIndex: 1,
      kind: 'paragraph',
      role: 'body',
      text: art3.segments[1]!.text,
      codePointCount: Array.from(art3.segments[1]!.text).length,
      classification: 'supported-text',
      runs: [
        {
          id: 'r2',
          sourceOrder: 0,
          text: art3.segments[1]!.text,
          startUtf16: 0,
          endUtf16: art3.segments[1]!.text.length,
          startCodePoint: 0,
          endCodePoint: Array.from(art3.segments[1]!.text).length,
          formatting: { bold: false, italic: false, underline: false, characterStyle: null },
        },
      ],
      unsupportedConstructs: [],
    },
  ]);

  const selectedArticles = [art1, art2, art3];
  const sortedBlocksByArticleId = new Map(selectedArticles.map((a) => [a.articleId, a.segments]));
  const roleSummariesByArticleId = new Map(
    selectedArticles.map((a) => [a.articleId, summarizeArticleRoles(a.segments)])
  );
  const compiledContractsByArticleId = new Map<string, CompiledManuscriptCompositionContract>([
    [art1.articleId, contract1],
    [art2.articleId, contract2],
    [art3.articleId, contract3],
  ]);

  // Union across selected articles aggregates bold, italic, and SpotVurgu with exact article counts
  const issueReqs = summarizeIssueEmphasisRequirements({
    selectedArticles,
    sortedBlocksByArticleId,
    compiledContractsByArticleId,
  });
  assert.deepEqual(issueReqs.directEmphasisKeys, ['bold', 'italic']);
  assert.deepEqual(issueReqs.characterStyles, ['SpotVurgu']);
  assert.equal(issueReqs.directArticleCounts.italic, 2);
  assert.equal(issueReqs.directArticleCounts.bold, 1);
  assert.equal(issueReqs.characterStyleArticleCounts['SpotVurgu'], 1);

  // Removing art2 from selection recalculates shared requirements cleanly
  const reducedReqs = summarizeIssueEmphasisRequirements({
    selectedArticles: [art1, art3],
    sortedBlocksByArticleId,
    compiledContractsByArticleId,
  });
  assert.deepEqual(reducedReqs.directEmphasisKeys, ['italic']);
  assert.deepEqual(reducedReqs.characterStyles, []);

  const baseMappings = {
    [art1.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
      },
    },
    [art2.articleId]: {
      targetStoryId: 'u2b8',
      seededFromPlan: true,
      roleStyles: {
        headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
      },
    },
    [art3.articleId]: {
      targetStoryId: 'u3c1',
      seededFromPlan: true,
      roleStyles: {
        headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
      },
    },
  };
  const activeEditableStoryIds = new Set(['u1a4', 'u2b8', 'u3c1']);

  // Empty palette => art1 & art2 unready due to missing required emphasis/character styles; art3 ready
  const emptyReadiness = evaluateArticleReadiness({
    selectedArticles,
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    compiledContractsByArticleId,
    issueEmphasisPalette: createEmptyIssueEmphasisPalette(),
    articleMappings: baseMappings,
    activeEditableStoryIds,
  });
  assert.equal(emptyReadiness[0]?.ready, false);
  assert.equal(emptyReadiness[0]?.missingEmphasisCount, 1);
  assert.equal(emptyReadiness[1]?.ready, false);
  assert.equal(emptyReadiness[1]?.missingEmphasisCount, 3);
  assert.equal(emptyReadiness[2]?.ready, true);

  // Setting shared italic satisfies art1 immediately without per-article duplication
  const partialPalette: IssueEmphasisPaletteState = {
    direct: { italic: 'CharacterStyle/Italic' },
    characterStyles: {},
  };
  const partialReadiness = evaluateArticleReadiness({
    selectedArticles,
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    compiledContractsByArticleId,
    issueEmphasisPalette: partialPalette,
    articleMappings: baseMappings,
    activeEditableStoryIds,
  });
  assert.equal(partialReadiness[0]?.ready, true);
  assert.equal(partialReadiness[1]?.ready, false);
  assert.equal(partialReadiness[1]?.missingEmphasisCount, 2);

  // Complete shared palette => all three articles ready
  const sharedPalette: IssueEmphasisPaletteState = {
    direct: {
      italic: 'CharacterStyle/Italic',
      bold: 'CharacterStyle/Bold',
    },
    characterStyles: {
      SpotVurgu: 'CharacterStyle/Spot',
    },
  };
  const sharedReadiness = evaluateArticleReadiness({
    selectedArticles,
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    compiledContractsByArticleId,
    issueEmphasisPalette: sharedPalette,
    articleMappings: baseMappings,
    activeEditableStoryIds,
  });
  assert.equal(sharedReadiness.every((item) => item.ready), true);

  const plan = makePlan([
    { articleId: art1.articleId, targetStoryId: 'u1a4' },
    { articleId: art2.articleId, targetStoryId: 'u2b8' },
    { articleId: art3.articleId, targetStoryId: 'u3c1' },
  ]);

  const sharedSigned = await createSignedIssueCompositionRequest({
    projectId: 'proj-1',
    sourceIdml: IDML_SOURCES[0]!,
    plan,
    mode: 'issue',
    articleReadiness: sharedReadiness,
    articleMappings: baseMappings,
    issueEmphasisPalette: sharedPalette,
    compiledContractsByArticleId,
    idempotencyKey: 'shared-palette-key',
  });
  // Filtered per-article emphasisStyleMappings: art1 gets only italic, art2 gets bold+italic+SpotVurgu, art3 omits it
  assert.deepEqual(sharedSigned.request.articles[0]?.emphasisStyleMappings, {
    italic: 'CharacterStyle/Italic',
  });
  assert.deepEqual(sharedSigned.request.articles[1]?.emphasisStyleMappings, {
    bold: 'CharacterStyle/Bold',
    italic: 'CharacterStyle/Italic',
    characterStyles: { SpotVurgu: 'CharacterStyle/Spot' },
  });
  assert.equal(sharedSigned.request.articles[2]?.emphasisStyleMappings, undefined);

  // Per-article override on art2 for italic changes ONLY art2 and alters proposalDigest
  const overriddenMappings = setArticleDirectEmphasisOverride(
    baseMappings,
    art2.articleId,
    'italic',
    'CharacterStyle/DisplayItalic'
  );
  const overriddenReadiness = evaluateArticleReadiness({
    selectedArticles,
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    compiledContractsByArticleId,
    issueEmphasisPalette: sharedPalette,
    articleMappings: overriddenMappings,
    activeEditableStoryIds,
  });
  assert.equal(overriddenReadiness[1]?.resolvedEmphasis.overrideCount, 1);
  assert.equal(overriddenReadiness[1]?.resolvedEmphasis.direct.italic?.source, 'override');
  assert.equal(overriddenReadiness[0]?.resolvedEmphasis.direct.italic?.source, 'shared');

  const overriddenSigned = await createSignedIssueCompositionRequest({
    projectId: 'proj-1',
    sourceIdml: IDML_SOURCES[0]!,
    plan,
    mode: 'issue',
    articleReadiness: overriddenReadiness,
    articleMappings: overriddenMappings,
    issueEmphasisPalette: sharedPalette,
    compiledContractsByArticleId,
    idempotencyKey: 'shared-palette-key',
  });
  assert.deepEqual(overriddenSigned.request.articles[0]?.emphasisStyleMappings, {
    italic: 'CharacterStyle/Italic',
  });
  assert.deepEqual(overriddenSigned.request.articles[1]?.emphasisStyleMappings, {
    bold: 'CharacterStyle/Bold',
    italic: 'CharacterStyle/DisplayItalic',
    characterStyles: { SpotVurgu: 'CharacterStyle/Spot' },
  });
  assert.notEqual(overriddenSigned.digest, sharedSigned.digest);

  // Editing shared palette italic NEVER overwrites art2's explicit override
  const updatedSharedPalette: IssueEmphasisPaletteState = {
    ...sharedPalette,
    direct: {
      ...sharedPalette.direct,
      italic: 'CharacterStyle/BodyItalicV2',
    },
  };
  const afterSharedEdit = buildIssueCompositionProposal({
    projectId: 'proj-1',
    sourceIdml: IDML_SOURCES[0]!,
    plan,
    mode: 'issue',
    articleReadiness: overriddenReadiness,
    articleMappings: overriddenMappings,
    issueEmphasisPalette: updatedSharedPalette,
    compiledContractsByArticleId,
    idempotencyKey: 'shared-palette-key',
  });
  assert.equal(afterSharedEdit.articles[0]?.emphasisStyleMappings?.italic, 'CharacterStyle/BodyItalicV2');
  assert.equal(afterSharedEdit.articles[1]?.emphasisStyleMappings?.italic, 'CharacterStyle/DisplayItalic');

  // Clearing art2's override falls back to the updated shared palette immediately
  const clearedMappings = clearArticleDirectEmphasisOverride(overriddenMappings, art2.articleId, 'italic');
  const resolvedAfterClear = resolveArticleEmphasisState({
    requirements: extractArticleEmphasisRequirements(art2.segments, contract2),
    issuePalette: updatedSharedPalette,
    articleOverrides: clearedMappings[art2.articleId]?.emphasisOverrides,
  });
  assert.equal(resolvedAfterClear.direct.italic?.characterStyleId, 'CharacterStyle/BodyItalicV2');
  assert.equal(resolvedAfterClear.direct.italic?.source, 'shared');
  assert.equal(resolvedAfterClear.overrideCount, 0);

  // Character style override set & clear round-trip
  const charOverridden = setArticleCharacterStyleOverride(
    clearedMappings,
    art2.articleId,
    'SpotVurgu',
    'CharacterStyle/SpotAlt'
  );
  assert.equal(
    resolveArticleEmphasisState({
      requirements: extractArticleEmphasisRequirements(art2.segments, contract2),
      issuePalette: updatedSharedPalette,
      articleOverrides: charOverridden[art2.articleId]?.emphasisOverrides,
    }).mappings?.characterStyles?.['SpotVurgu'],
    'CharacterStyle/SpotAlt'
  );
  const charCleared = clearArticleCharacterStyleOverride(charOverridden, art2.articleId, 'SpotVurgu');
  assert.equal(
    resolveArticleEmphasisState({
      requirements: extractArticleEmphasisRequirements(art2.segments, contract2),
      issuePalette: updatedSharedPalette,
      articleOverrides: charCleared[art2.articleId]?.emphasisOverrides,
    }).mappings?.characterStyles?.['SpotVurgu'],
    'CharacterStyle/Spot'
  );

  // seedArticleMappings preserves existing emphasisOverrides when re-seeding stories
  const reseeded = seedArticleMappings({
    selectedArticleIds: [art2.articleId],
    plan,
    sourceIdmlFileId: 'idml-1',
    activeEditableStoryIds: new Set(['u2b8']),
    existingMappings: {
      [art2.articleId]: {
        ...overriddenMappings[art2.articleId]!,
        targetStoryId: '',
      },
    },
  });
  assert.equal(reseeded[art2.articleId]?.targetStoryId, 'u2b8');
  assert.equal(reseeded[art2.articleId]?.emphasisOverrides?.direct.italic, 'CharacterStyle/DisplayItalic');
});

test('composer emphasis palette resolves ambiguous multi-emphasis groups and passes server validateAndResolveCompiledArticle parity', async () => {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>Boğaziçi Mimarisi</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t xml:space="preserve">Bu paragrafta </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>italik vurgu</w:t></w:r>
      <w:r><w:t xml:space="preserve"> ve </w:t></w:r>
      <w:r><w:rPr><w:b/></w:rPr><w:t>kalın vurgu</w:t></w:r>
      <w:r><w:t xml:space="preserve"> ile </w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="SpotVurgu"/></w:rPr><w:t>özel stil</w:t></w:r>
      <w:r><w:t> yer alır.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
  );
  const docxBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const docxSha256 = crypto.createHash('sha256').update(docxBuffer).digest('hex');

  const article = await parseDocxBuffer(docxBuffer, {
    articleId: 'art-docx-parity',
    sourceFileId: 'file-docx-parity',
    fileName: 'bogazici.docx',
  });
  assert.equal(article.sourceSha256, docxSha256);

  const compiled = await compileArticleForComposition({
    article,
    sourceDocxBytes: docxBuffer,
  });

  const sortedBlocksByArticleId = new Map([[article.articleId, article.segments]]);
  const roleSummariesByArticleId = new Map([[article.articleId, summarizeArticleRoles(article.segments)]]);
  const compiledContractsByArticleId = new Map([[article.articleId, compiled.contract]]);
  const palette: IssueEmphasisPaletteState = {
    direct: {
      bold: 'CharacterStyle/Bold',
      italic: 'CharacterStyle/Italic',
    },
    characterStyles: {
      SpotVurgu: 'CharacterStyle/Spot',
    },
  };
  const articleMappings = {
    [article.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
      },
    },
  };

  const readiness = evaluateArticleReadiness({
    selectedArticles: [article],
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    compiledContractsByArticleId,
    issueEmphasisPalette: palette,
    articleMappings,
    activeEditableStoryIds: new Set(['u1a4']),
  });
  assert.equal(readiness[0]?.ready, true);
  assert.equal(readiness[0]?.blockedCount, 0);
  assert.equal(readiness[0]?.missingEmphasisCount, 0);

  const { request } = await createSignedIssueCompositionRequest({
    projectId: 'proj-1',
    sourceIdml: IDML_SOURCES[0]!,
    plan: makePlan([{ articleId: article.articleId, targetStoryId: 'u1a4' }]),
    mode: 'single',
    articleReadiness: readiness,
    articleMappings,
    issueEmphasisPalette: palette,
    compiledContractsByArticleId,
    lossReportDigestsByArticleId: new Map([[article.articleId, compiled.lossReportDigest]]),
    idempotencyKey: 'docx-server-parity-key',
  });

  const validated = await validateAndResolveCompiledArticle({
    article,
    sourceDocxBytes: docxBuffer,
    requested: request.articles[0]!,
  });
  assert.equal(validated.paragraphs.length, 2);
  const bodyRuns = validated.paragraphs[1]?.characterRuns ?? [];
  assert.equal(bodyRuns.some((run) => run.text === 'italik vurgu' && run.characterStyleId === 'CharacterStyle/Italic'), true);
  assert.equal(bodyRuns.some((run) => run.text === 'kalın vurgu' && run.characterStyleId === 'CharacterStyle/Bold'), true);
  assert.equal(bodyRuns.some((run) => run.text === 'özel stil' && run.characterStyleId === 'CharacterStyle/Spot'), true);
});

async function buildInlineEmphasisAndNamedStyleDocx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>İstanbul Tipografi Dosyası</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">Gövde metninde </w:t></w:r>
      <w:r><w:rPr><w:b/></w:rPr><w:t>kalın terim</w:t></w:r>
      <w:r><w:t xml:space="preserve"> ve </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>italik kitap adı</w:t></w:r>
      <w:r><w:t> birlikte yer alır.</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t xml:space="preserve">Adlandırılmış stil: </w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="Emphasis"/></w:rPr><w:t>özel vurgu</w:t></w:r>
      <w:r><w:t>.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function buildCombinedNamedStyleAndDirectEmphasisDocx(): Promise<Buffer> {
  const base = await buildInlineEmphasisAndNamedStyleDocx();
  const zip = await JSZip.loadAsync(base);
  const documentFile = zip.file('word/document.xml');
  assert.ok(documentFile);
  const documentXml = await documentFile.async('string');
  const combinedParagraph = '<w:p><w:r><w:rPr><w:rStyle w:val="Emphasis"/><w:b/><w:i/></w:rPr><w:t xml:space="preserve"> birleşik biçim </w:t></w:r></w:p>';
  assert.ok(documentXml.includes('</w:body>'));
  zip.file('word/document.xml', documentXml.replace('</w:body>', `${combinedParagraph}</w:body>`));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function buildNamedStyleWithExplicitOffDocx(): Promise<Buffer> {
  const base = await buildInlineEmphasisAndNamedStyleDocx();
  const zip = await JSZip.loadAsync(base);
  const documentFile = zip.file('word/document.xml');
  assert.ok(documentFile);
  const documentXml = await documentFile.async('string');
  const overrideParagraph = '<w:p>' +
    '<w:r><w:rPr><w:rStyle w:val="Emphasis"/><w:b w:val="0"/></w:rPr><w:t xml:space="preserve"> kalın kapalı </w:t></w:r>' +
    '<w:r><w:rPr><w:rStyle w:val="Emphasis"/><w:i w:val="false"/></w:rPr><w:t xml:space="preserve"> italik kapalı </w:t></w:r>' +
    '<w:r><w:rPr><w:rStyle w:val="Emphasis"/><w:u w:val="none"/></w:rPr><w:t xml:space="preserve"> altı çizili kapalı </w:t></w:r>' +
    '</w:p>';
  assert.ok(documentXml.includes('</w:body>'));
  zip.file('word/document.xml', documentXml.replace('</w:body>', `${overrideParagraph}</w:body>`));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function makeRequestedCompositionArticle(
  article: StructuredArticle,
  lossReportDigest: string,
  emphasisStyleMappings: NonNullable<Parameters<typeof validateAndResolveCompiledArticle>[0]['requested']['emphasisStyleMappings']>
) {
  return {
    articleId: article.articleId,
    docxFileId: article.sourceFileId,
    docxSha256: article.sourceSha256,
    targetStoryId: 'u1a4',
    lossReportDigest,
    roleStyleMappings: [...new Set(article.segments.map((segment) => segment.role))].map((role) => ({
      role,
      paragraphStyleId: 'ParagraphStyle/Body',
    })),
    emphasisStyleMappings,
    blocks: article.segments.map((segment, orderIndex) => ({
      sourceBlockId: segment.sourceBlockId,
      orderIndex,
      role: segment.role,
      preservationStatus: segment.preservationStatus,
    })),
  };
}

const suggestionStyles: IdmlStyleRecord[] = [
  { ...STYLES[4]!, styleId: 'CharacterStyle/StrongLabel', name: 'Kalın' },
  { ...STYLES[4]!, styleId: 'CharacterStyle/Group/Bold', name: 'Different' },
  { ...STYLES[4]!, styleId: 'CharacterStyle/Group/Italic', name: 'Slanted' },
  { ...STYLES[4]!, styleId: 'CharacterStyle/BoldItalic', name: 'Bold Italic' },
  { ...STYLES[4]!, styleId: 'CharacterStyle/Emphasis', name: 'Emphasis' },
];

async function suggestionArticle(articleId: string, bytes: Buffer) {
  const article = await parseDocxBuffer(bytes, {
    articleId, sourceFileId: `file-${articleId}`, fileName: `${articleId}.docx`,
  });
  const { contract } = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  return { article, contract };
}

test('shared suggestions use the displayed action, unique names before suffixes and invalidate the confirmation key', async () => {
  const { article, contract } = await suggestionArticle('suggest', await buildInlineEmphasisAndNamedStyleDocx());
  const articleMappings: ComposerArticleMappings = {
    suggest: { targetStoryId: 's1', seededFromPlan: true, roleStyles: {} },
  };
  let palette = createEmptyIssueEmphasisPalette();
  const options = {
    currentArticleId: article.articleId, articles: [article], selectedArticleIds: [article.articleId],
    contractFor: () => contract, articleMappings, palette, characterStyles: suggestionStyles,
    setPalette: (update: (previous: IssueEmphasisPaletteState) => IssueEmphasisPaletteState) => {
      palette = update(palette);
    },
  };
  const proposalKey = () => buildProposalInputsKey({
    mode: 'single', selectedArticleIds: [article.articleId], sourceIdmlFileId: 'idml-1', sourceHash: SHA_IDML,
    projectId: 'proj-1', planId: 'plan-1', planVersion: 1, articleMappings,
    articles: [{
      article, lossReportDigest: SHA_B, blocks: article.segments, targetStoryId: 's1',
      styleGroups: summarizeArticleStyleGroups(article.segments),
      resolvedEmphasis: resolveArticleEmphasisState({
        requirements: extractArticleEmphasisRequirements(article.segments, contract), issuePalette: palette,
      }),
    }],
  });
  const initialKey = proposalKey();
  const action = createSharedEmphasisAction({
    ...options, characterStyles: [...suggestionStyles, { ...STYLES[0]!, name: 'Bold' }],
  });
  assert.ok(action);
  let message = '';
  const control = ComposerEmphasisSuggestions({
    action, disabled: false, onApplied: (_next, status) => { message = status; },
  });
  const html = renderToStaticMarkup(control);
  assert.match(html, /ortak palete uygula/);
  assert.match(html, /tam stil adı/);
  assert.match(html, /stil kimliği son eki/);
  assert.match(html, /CharacterStyle\/StrongLabel/);
  const button = React.Children.toArray(control.props.children).find(
    (child): child is React.ReactElement<{ onClick: () => void; disabled: boolean }> =>
      React.isValidElement(child) && child.type === 'button'
  );
  assert.ok(button && !button.props.disabled);
  assert.deepEqual(palette, createEmptyIssueEmphasisPalette());
  button.props.onClick();
  assert.match(message, /3 eşleme eklendi \(2 tam stil adı, 1 tam stil kimliği son eki\)/);
  assert.deepEqual(palette, {
    direct: { bold: 'CharacterStyle/StrongLabel', italic: 'CharacterStyle/Group/Italic' },
    characterStyles: { Emphasis: 'CharacterStyle/Emphasis' },
  });
  assert.notEqual(proposalKey(), initialKey);
  palette = { direct: { bold: 'CharacterStyle/Owner' }, characterStyles: {} };
  button.props.onClick();
  assert.deepEqual(palette, { direct: { bold: 'CharacterStyle/Owner' }, characterStyles: {} });
  assert.equal(createSharedEmphasisAction({ ...options, contractFor: () => null }), null);
  assert.equal(createSharedEmphasisAction({ ...options, contractFor: () => ({ ...contract, docxSha256: SHA_B }) }), null);
  assert.equal(createSharedEmphasisAction({ ...options, currentArticleId: 'unselected' }), null);
});

test('shared suggestions protect existing palette entries, overrides and role or source-group choices in other articles', async () => {
  const active = await suggestionArticle('active', await buildInlineEmphasisAndNamedStyleDocx());
  const block = makeBlock(0, { inlineFormatting: { ...makeBlock(0).inlineFormatting, hasBold: true } });
  const other = makeArticle('other', 'Diğer', [block]);
  const contract = makeCompiledContract(other, [{
    sourceBlockId: block.sourceBlockId, orderIndex: 0, kind: 'paragraph', role: block.role,
    text: block.text, codePointCount: block.text.length, classification: 'supported-text',
    runs: [{
      id: 'r1', sourceOrder: 0, text: block.text, startUtf16: 0, endUtf16: block.text.length,
      startCodePoint: 0, endCodePoint: block.text.length,
      formatting: { bold: true, italic: false, underline: false, characterStyle: null },
    }],
    unsupportedConstructs: [],
  }]);
  for (const mappingKey of ['body', getStyleGroupKey('body', 'Normal')]) {
    const articleMappings: ComposerArticleMappings = {
      active: { targetStoryId: 's1', seededFromPlan: true, roleStyles: {},
        emphasisOverrides: { direct: {}, characterStyles: { Emphasis: 'CharacterStyle/OwnerNote' } } },
      other: { targetStoryId: 's2', seededFromPlan: true, roleStyles: {
        [mappingKey]: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: 'CharacterStyle/OwnerBold' },
      } },
    };
    const original = structuredClone(articleMappings);
    let palette: IssueEmphasisPaletteState = { direct: { italic: 'CharacterStyle/OwnerItalic' }, characterStyles: {} };
    const action = createSharedEmphasisAction({
      currentArticleId: 'active', articles: [active.article, other], selectedArticleIds: ['active', 'other'],
      contractFor: (article) => article === other ? contract : active.contract,
      characterStyles: suggestionStyles, articleMappings, palette, setPalette: (update) => { palette = update(palette); },
    });
    assert.ok(action);
    action.apply();
    assert.deepEqual(palette, { direct: { italic: 'CharacterStyle/OwnerItalic' }, characterStyles: {} });
    assert.deepEqual(articleMappings, original);
    assert.match(renderToStaticMarkup(ComposerEmphasisSuggestions({ action, disabled: false })), /mevcut karakter stili/i);
  }
});

test('a combined named and direct run in any affected article stays manual without blocking independent suggestions', async () => {
  const active = await suggestionArticle('active', await buildInlineEmphasisAndNamedStyleDocx());
  const combined = await suggestionArticle('combined', await buildCombinedNamedStyleAndDirectEmphasisDocx());
  const raw = suggestEmphasisStyleMappings({
    requirements: extractArticleEmphasisRequirements(combined.article.segments, combined.contract),
    characterStyles: suggestionStyles,
    existing: createEmptyIssueEmphasisPalette(),
  });
  assert.deepEqual(raw.direct, { bold: 'CharacterStyle/StrongLabel', italic: 'CharacterStyle/Group/Italic' });
  assert.deepEqual(raw.characterStyles, {});
  for (const currentArticleId of ['active', 'combined']) {
    let palette = createEmptyIssueEmphasisPalette();
    const action = createSharedEmphasisAction({
      currentArticleId, articles: [active.article, combined.article], selectedArticleIds: ['active', 'combined'],
      contractFor: (article) => article === combined.article ? combined.contract : active.contract,
      characterStyles: [...suggestionStyles, { ...STYLES[4]!, styleId: 'CharacterStyle/GroupB/Italic' }],
      articleMappings: {}, palette, setPalette: (update) => { palette = update(palette); },
    });
    assert.ok(action);
    const html = renderToStaticMarkup(ComposerEmphasisSuggestions({ action, disabled: false }));
    assert.match(html, /belirsiz/i);
    assert.match(html, /İtalik/);
    assert.match(html, /Emphasis/);
    assert.match(html, /aynı karakter stilini/);
    action.apply();
    assert.deepEqual(palette, { direct: { bold: 'CharacterStyle/StrongLabel' }, characterStyles: {} });
  }
});

test('selecting an uncached article checks each newly combined run against retained shared defaults and its own overrides', async () => {
  const bytes = await buildInlineEmphasisAndNamedStyleDocx();
  const first = await suggestionArticle('first', bytes);
  const secondZip = await JSZip.loadAsync(bytes);
  const xml = await secondZip.file('word/document.xml')!.async('string');
  secondZip.file('word/document.xml', xml
    .replace('<w:b/>', '<w:rStyle w:val="Emphasis"/><w:b/>')
    .replace('<w:i/>', '<w:rStyle w:val="Aside"/><w:i/>'));
  const secondBytes = await secondZip.generateAsync({ type: 'nodebuffer' });
  const second = await suggestionArticle('second', secondBytes);
  const articles = [first.article, second.article];
  const articleMappings: ComposerArticleMappings = Object.fromEntries(articles.map((article, index) => [
    article.articleId, {
      targetStoryId: `s${index}`, seededFromPlan: true,
      roleStyles: Object.fromEntries(summarizeArticleStyleGroups(article.segments).map((group) => [
        group.groupKey, { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
      ])),
    },
  ]));
  let palette = createEmptyIssueEmphasisPalette();
  const action = createSharedEmphasisAction({
    currentArticleId: 'first', articles, selectedArticleIds: ['first'],
    contractFor: (article) => article === first.article ? first.contract : null,
    articleMappings, characterStyles: suggestionStyles, palette,
    setPalette: (update) => { palette = update(palette); },
  });
  assert.ok(action);
  action.apply();
  const original = structuredClone(palette);
  assert.equal(original.direct.bold, 'CharacterStyle/StrongLabel');
  assert.equal(original.characterStyles.Emphasis, 'CharacterStyle/Emphasis');

  const selected = {
    selectedArticles: articles,
    sortedBlocksByArticleId: new Map(articles.map((article) => [article.articleId, article.segments])),
    roleSummariesByArticleId: new Map(articles.map((article) => [article.articleId, summarizeArticleRoles(article.segments)])),
    compiledContractsByArticleId: new Map([['first', first.contract], ['second', second.contract]]),
    activeEditableStoryIds: new Set(['s0', 's1']),
    issueEmphasisPalette: palette,
  };
  const withAside = setArticleCharacterStyleOverride(articleMappings, 'second', 'Aside', palette.direct.italic!);
  const readiness = evaluateArticleReadiness({ ...selected, articleMappings: withAside });
  const conflict = readiness[1]!;
  assert.equal(readiness[0]!.ready, true);
  assert.equal(conflict.missingEmphasisCount, 0);
  assert.equal(conflict.ready, false, 'different IDs on the same run must block confirmation');
  assert.deepEqual(conflict.resolvedEmphasis.conflictingRunPairs, [{ key: 'bold', styleName: 'Emphasis' }]);
  const html = renderToStaticMarkup(React.createElement(ComposerEffectiveEmphasisSummary, {
    articleTitle: second.article.title, emphasisRequirements: conflict.emphasisRequirements,
    resolvedEmphasis: conflict.resolvedEmphasis, stylesById: new Map(),
  }));
  assert.match(html, /role="alert"[^>]*>[^<]*Kalın \(bold\)[^<]*Emphasis[^<]*aynı karakter stilini elle seçin/);
  assert.throws(() => buildIssueCompositionProposal({
    projectId: 'proj-1', sourceIdml: IDML_SOURCES[0]!, plan: makePlan(articles), mode: 'issue',
    articleReadiness: readiness, articleMappings: withAside, issueEmphasisPalette: palette,
    compiledContractsByArticleId: selected.compiledContractsByArticleId, idempotencyKey: 'combined-conflict',
  }), /COMPOSITION_CHARACTER_STYLE_COMPOSITION_MAPPING_REQUIRED:second/);

  const fixed = setArticleCharacterStyleOverride(withAside, 'second', 'Emphasis', palette.direct.bold!);
  const corrected = evaluateArticleReadiness({ ...selected, articleMappings: fixed });
  assert.deepEqual(corrected.map((item) => item.ready), [true, true]);
  assert.deepEqual(corrected[1]!.resolvedEmphasis.conflictingRunPairs, []);
  assert.equal(corrected[0]!.resolvedEmphasis.mappings?.characterStyles?.Emphasis, 'CharacterStyle/Emphasis');
  assert.deepEqual(palette, original);
});

test('synthetic DOCX named style and direct emphasis expose both Composer mappings and require one explicit composite target', async () => {
  const docxBytes = await buildCombinedNamedStyleAndDirectEmphasisDocx();
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-combined-style-emphasis',
    sourceFileId: 'file-combined-style-emphasis',
    fileName: 'combined-style-emphasis.docx',
  });
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: docxBytes });
  const combinedRun = compiled.compilation.ir.blocks
    .flatMap((block) => block.kind === 'paragraph' ? block.runs : [])
    .find((run) => run.text === ' birleşik biçim ');
  assert.ok(combinedRun);
  assert.deepEqual(combinedRun.formatting, {
    bold: true,
    italic: true,
    underline: false,
    characterStyle: 'Emphasis',
  });
  const requirements = extractArticleEmphasisRequirements(
    article.segments,
    compiled.contract,
    summarizeArticleStyleGroups(article.segments),
  );
  assert.ok(requirements.directEmphasis.some((item) => item.key === 'boldItalic'));
  assert.ok(requirements.namedCharacterStyles.some((item) => item.styleName === 'Emphasis'));
  const compositeMappings = {
    boldItalic: 'CharacterStyle/NamedEmphasisBoldItalic',
    characterStyles: { Emphasis: 'CharacterStyle/NamedEmphasisBoldItalic' },
  };
  assert.deepEqual(sanitizeEmphasisStyleMappings(compositeMappings), compositeMappings);

  const requested = makeRequestedCompositionArticle(article, compiled.lossReportDigest, {
    bold: 'CharacterStyle/Bold',
    italic: 'CharacterStyle/Italic',
    boldItalic: 'CharacterStyle/BoldItalic',
    characterStyles: { Emphasis: 'CharacterStyle/NamedEmphasis' },
  });
  await assert.rejects(
    validateAndResolveCompiledArticle({ article, sourceDocxBytes: docxBytes, requested }),
    /COMPOSITION_CHARACTER_STYLE_COMPOSITION_MAPPING_REQUIRED/
  );

  const styleGroups = summarizeArticleStyleGroups(article.segments);
  const articleMappings = {
    [article.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
      },
      emphasisStyleMappings: {
        bold: 'CharacterStyle/Bold',
        italic: 'CharacterStyle/Italic',
        boldItalic: 'CharacterStyle/NamedEmphasisBoldItalic',
        characterStyles: { Emphasis: 'CharacterStyle/NamedEmphasisBoldItalic' },
      },
    },
  };
  const articleReadiness = evaluateArticleReadiness({
    selectedArticles: [article],
    sortedBlocksByArticleId: new Map([[article.articleId, article.segments]]),
    roleSummariesByArticleId: new Map([[article.articleId, summarizeArticleRoles(article.segments)]]),
    styleGroupsByArticleId: new Map([[article.articleId, styleGroups]]),
    compiledContractsByArticleId: new Map([[article.articleId, compiled.contract]]),
    articleMappings,
    activeEditableStoryIds: new Set(['u1a4']),
  });
  assert.equal(articleReadiness[0]?.ready, true);
  assert.equal(articleReadiness[0]?.missingEmphasisCount, 0);
  const { request } = await createSignedIssueCompositionRequest({
    projectId: 'proj-combined-format',
    sourceIdml: IDML_SOURCES[0]!,
    plan: makePlan([{ articleId: article.articleId, targetStoryId: 'u1a4' }]),
    mode: 'single',
    articleReadiness,
    articleMappings,
    lossReportDigestsByArticleId: new Map([[article.articleId, compiled.lossReportDigest]]),
    idempotencyKey: 'combined-named-and-direct-format',
  });
  const signedArticle = IssueCompositionRequestSchema.parse(request).articles[0]!;
  assert.deepEqual(signedArticle.emphasisStyleMappings?.characterStyles, {
    Emphasis: 'CharacterStyle/NamedEmphasisBoldItalic',
  });
  assert.equal(signedArticle.emphasisStyleMappings?.boldItalic, 'CharacterStyle/NamedEmphasisBoldItalic');
  const resolved = await validateAndResolveCompiledArticle({
    article,
    sourceDocxBytes: docxBytes,
    requested: signedArticle,
  });
  const outputRun = resolved.paragraphs.flatMap((paragraph) => paragraph.characterRuns ?? [])
    .find((run) => run.text === ' birleşik biçim ');
  assert.deepEqual(outputRun, {
    text: ' birleşik biçim ',
    characterStyleId: 'CharacterStyle/NamedEmphasisBoldItalic',
  });
});

test('synthetic DOCX explicit false formatting over a named style is refused until override semantics are represented', async () => {
  const docxBytes = await buildNamedStyleWithExplicitOffDocx();
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-explicit-off-style',
    sourceFileId: 'file-explicit-off-style',
    fileName: 'explicit-off-style.docx',
  });
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: docxBytes });
  const overrideRun = compiled.compilation.ir.blocks
    .flatMap((block) => block.kind === 'paragraph' ? block.runs : [])
    .find((run) => run.text === ' kalın kapalı ');
  assert.ok(overrideRun);
  assert.deepEqual(overrideRun.formatting, {
    bold: false,
    italic: false,
    underline: false,
    characterStyle: 'Emphasis',
  });
  assert.deepEqual(
    compiled.lossReport.findings
      .map((finding) => finding.construct)
      .filter((construct) => construct.startsWith('run-formatting-explicit-off-toggle:'))
      .filter((construct, index, all) => all.indexOf(construct) === index)
      .sort(),
    [
      'run-formatting-explicit-off-toggle:bold',
      'run-formatting-explicit-off-toggle:italic',
      'run-formatting-explicit-off-toggle:underline',
    ],
  );
  await assert.rejects(
    validateAndResolveCompiledArticle({
      article,
      sourceDocxBytes: docxBytes,
      requested: makeRequestedCompositionArticle(article, compiled.lossReportDigest, {
        characterStyles: { Emphasis: 'CharacterStyle/NamedEmphasis' },
      }),
    }),
    /COMPOSITION_DOCX_FIDELITY_UNSUPPORTED/
  );
});

test('partial inline runs and named DOCX character styles map through composerModel and pass server validateAndResolveCompiledArticle', async () => {
  const docxBytes = await buildInlineEmphasisAndNamedStyleDocx();
  const parsedArticle = await parseDocxBuffer(docxBytes, {
    articleId: 'art-inline-emphasis',
    sourceFileId: 'file-inline-emphasis',
    fileName: 'inline-emphasis.docx',
  });

  const compiled = await compileArticleForComposition({
    article: parsedArticle,
    sourceDocxBytes: docxBytes,
  });

  const styleGroups = summarizeArticleStyleGroups(parsedArticle.segments);
  const requirements = extractArticleEmphasisRequirements(
    parsedArticle.segments,
    compiled.contract,
    styleGroups
  );

  assert.equal(requirements.hasPartialInlineFormatting, true);
  assert.equal(requirements.requiresEmphasisMappings, true);
  assert.deepEqual(
    requirements.directEmphasis.map((item) => ({ key: item.key, blockCount: item.blockCount })),
    [
      { key: 'bold', blockCount: 1 },
      { key: 'italic', blockCount: 1 },
    ]
  );
  assert.deepEqual(requirements.namedCharacterStyles, [{ styleName: 'Emphasis', blockCount: 1 }]);

  const sortedBlocksByArticleId = new Map([[parsedArticle.articleId, parsedArticle.segments]]);
  const roleSummariesByArticleId = new Map([
    [parsedArticle.articleId, summarizeArticleRoles(parsedArticle.segments)],
  ]);
  const styleGroupsByArticleId = new Map([[parsedArticle.articleId, styleGroups]]);
  const compiledContractsByArticleId = new Map<string, CompiledManuscriptCompositionContract>([
    [parsedArticle.articleId, compiled.contract],
  ]);
  const activeEditableStoryIds = new Set(['u1a4']);

  // Missing named character style and empty direct emphasis string => unready and fail-closed
  const partialMappings = {
    [parsedArticle.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
      },
      emphasisStyleMappings: {
        bold: 'CharacterStyle/Bold',
        italic: '',
        characterStyles: { Emphasis: '' },
      },
    },
  };
  assert.deepEqual(sanitizeEmphasisStyleMappings(partialMappings[parsedArticle.articleId]!.emphasisStyleMappings), {
    bold: 'CharacterStyle/Bold',
  });

  const unready = evaluateArticleReadiness({
    selectedArticles: [parsedArticle],
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    styleGroupsByArticleId,
    compiledContractsByArticleId,
    articleMappings: partialMappings,
    activeEditableStoryIds,
  });
  assert.equal(unready[0]?.blockedCount, 0);
  assert.equal(unready[0]?.missingEmphasisCount, 2);
  assert.equal(unready[0]?.ready, false);

  await assert.rejects(
    createSignedIssueCompositionRequest({
      projectId: 'proj-1',
      sourceIdml: IDML_SOURCES[0]!,
      plan: makePlan([{ articleId: parsedArticle.articleId, targetStoryId: 'u1a4' }]),
      mode: 'single',
      articleReadiness: unready,
      articleMappings: partialMappings,
      lossReportDigestsByArticleId: new Map([[parsedArticle.articleId, compiled.lossReportDigest]]),
      idempotencyKey: 'missing-emphasis-key',
    }),
    /COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED/
  );

  // Complete all direct emphasis keys and named character styles => ready & accepted by server
  const completeMappings = {
    [parsedArticle.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        headline: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: null },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null },
      },
      emphasisStyleMappings: {
        bold: 'CharacterStyle/Bold',
        italic: 'CharacterStyle/Italic',
        underline: null,
        characterStyles: {
          Emphasis: 'CharacterStyle/NamedEmphasis',
        },
      },
    },
  };

  const ready = evaluateArticleReadiness({
    selectedArticles: [parsedArticle],
    sortedBlocksByArticleId,
    roleSummariesByArticleId,
    styleGroupsByArticleId,
    compiledContractsByArticleId,
    articleMappings: completeMappings,
    activeEditableStoryIds,
  });
  assert.equal(ready[0]?.blockedCount, 0);
  assert.equal(ready[0]?.missingRolesCount, 0);
  assert.equal(ready[0]?.missingEmphasisCount, 0);
  assert.equal(ready[0]?.ambiguousEmphasisGroupsCount, 0);
  assert.equal(ready[0]?.ready, true);

  const { digest, request } = await createSignedIssueCompositionRequest({
    projectId: 'proj-1',
    sourceIdml: IDML_SOURCES[0]!,
    plan: makePlan([{ articleId: parsedArticle.articleId, targetStoryId: 'u1a4' }]),
    mode: 'single',
    articleReadiness: ready,
    articleMappings: completeMappings,
    lossReportDigestsByArticleId: new Map([[parsedArticle.articleId, compiled.lossReportDigest]]),
    idempotencyKey: 'complete-emphasis-key',
  });

  const parsedRequest = IssueCompositionRequestSchema.parse(request);
  assert.deepEqual(parsedRequest.articles[0]?.emphasisStyleMappings, {
    bold: 'CharacterStyle/Bold',
    italic: 'CharacterStyle/Italic',
    characterStyles: {
      Emphasis: 'CharacterStyle/NamedEmphasis',
    },
  });
  const { proposalDigest: _, ...proposalWithoutDigest } = parsedRequest;
  assert.equal(digest, await digestIssueCompositionProposal(proposalWithoutDigest));

  // Verify exact backend parity with validateAndResolveCompiledArticle
  const validated = await validateAndResolveCompiledArticle({
    article: parsedArticle,
    sourceDocxBytes: docxBytes,
    requested: parsedRequest.articles[0]!,
  });
  assert.equal(validated.paragraphs.length, 3);
  assert.deepEqual(validated.paragraphs[1]?.characterRuns, [
    { text: 'Gövde metninde ' },
    { text: 'kalın terim', characterStyleId: 'CharacterStyle/Bold' },
    { text: ' ve ' },
    { text: 'italik kitap adı', characterStyleId: 'CharacterStyle/Italic' },
    { text: ' birlikte yer alır.' },
  ]);
  assert.deepEqual(validated.paragraphs[2]?.characterRuns, [
    { text: 'Adlandırılmış stil: ' },
    { text: 'özel vurgu', characterStyleId: 'CharacterStyle/NamedEmphasis' },
    { text: '.' },
  ]);
});

test('mixed bold and italic blocks in one style group succeed when article emphasisStyleMappings covers all observed keys', async () => {
  const mixedGroupArticle = makeArticle(
    'art-mixed-group-resolved',
    'Karışık Vurgu Çözümlendi',
    [
      makeBlock(0, {
        sourceBlockId: 'block-bold-1',
        role: 'body',
        styleName: 'Normal',
        text: 'Kalın paragraf',
        inlineFormatting: {
          hasBold: true,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
      }),
      makeBlock(1, {
        sourceBlockId: 'block-italic-2',
        role: 'body',
        styleName: 'Normal',
        text: 'İtalik paragraf',
        inlineFormatting: {
          hasBold: false,
          hasItalic: true,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
      }),
    ],
    SHA_B
  );

  const styleGroups = summarizeArticleStyleGroups(mixedGroupArticle.segments);
  const mappings = {
    [mixedGroupArticle.articleId]: {
      targetStoryId: 'u1a4',
      seededFromPlan: true,
      roleStyles: {
        [getStyleGroupKey('body', 'Normal')]: {
          paragraphStyleId: 'ParagraphStyle/Body',
          characterStyleId: null,
        },
      },
      emphasisStyleMappings: {
        bold: 'CharacterStyle/Bold',
        italic: 'CharacterStyle/Italic',
      },
    },
  };

  const readiness = evaluateArticleReadiness({
    selectedArticles: [mixedGroupArticle],
    sortedBlocksByArticleId: new Map([[mixedGroupArticle.articleId, mixedGroupArticle.segments]]),
    roleSummariesByArticleId: new Map([
      [mixedGroupArticle.articleId, summarizeArticleRoles(mixedGroupArticle.segments)],
    ]),
    styleGroupsByArticleId: new Map([[mixedGroupArticle.articleId, styleGroups]]),
    articleMappings: mappings,
    activeEditableStoryIds: new Set(['u1a4']),
  });

  assert.equal(readiness[0]?.ready, true);
  assert.equal(readiness[0]?.ambiguousEmphasisGroupsCount, 0);
  assert.equal(readiness[0]?.missingEmphasisCount, 0);

  const { request } = await createSignedIssueCompositionRequest({
    projectId: 'proj-1',
    sourceIdml: IDML_SOURCES[0]!,
    plan: makePlan([{ articleId: mixedGroupArticle.articleId, targetStoryId: 'u1a4' }]),
    mode: 'single',
    articleReadiness: readiness,
    articleMappings: mappings,
    idempotencyKey: 'mixed-group-resolved-key',
  });
  const parsed = IssueCompositionRequestSchema.parse(request);
  assert.deepEqual(parsed.articles[0]?.emphasisStyleMappings, {
    bold: 'CharacterStyle/Bold',
    italic: 'CharacterStyle/Italic',
  });
  assert.deepEqual(parsed.articles[0]?.roleStyleMappings, [
    { role: 'body', paragraphStyleId: 'ParagraphStyle/Body' },
  ]);
});

test('buildProposalInputsKey invalidates confirmation when either a composite mapping or its named style changes', () => {
  const article = makeArticle(
    'art-key-invalidation',
    'Onay Geçersizleştirme Testi',
    [
      makeBlock(0, {
        role: 'body',
        text: 'Vurgulu metin',
        inlineFormatting: {
          hasBold: true,
          hasItalic: true,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: true,
        },
      }),
    ],
    SHA_A
  );
  const styleGroups = summarizeArticleStyleGroups(article.segments);
  const baseInput = {
    mode: 'single' as const,
    selectedArticleIds: [article.articleId],
    sourceIdmlFileId: 'idml-1',
    sourceHash: SHA_IDML,
    projectId: 'proj-1',
    planId: 'plan-1',
    planVersion: 3,
    articles: [
      {
        article,
        lossReportDigest: SHA_B,
        blocks: article.segments,
        styleGroups,
        targetStoryId: 'u1a4',
      },
    ],
  };

  const keyInitial = buildProposalInputsKey({
    ...baseInput,
    articleMappings: {
      [article.articleId]: {
        targetStoryId: 'u1a4',
        seededFromPlan: true,
        roleStyles: { body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null } },
        emphasisStyleMappings: {
          boldItalic: 'CharacterStyle/CompositeA',
          characterStyles: { Emphasis: 'CharacterStyle/CompositeA' },
        },
      },
    },
  });

  const keyChangedComposite = buildProposalInputsKey({
    ...baseInput,
    articleMappings: {
      [article.articleId]: {
        targetStoryId: 'u1a4',
        seededFromPlan: true,
        roleStyles: { body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null } },
        emphasisStyleMappings: {
          boldItalic: 'CharacterStyle/CompositeB',
          characterStyles: { Emphasis: 'CharacterStyle/CompositeB' },
        },
      },
    },
  });

  const keyChangedDirect = buildProposalInputsKey({
    ...baseInput,
    articleMappings: {
      [article.articleId]: {
        targetStoryId: 'u1a4',
        seededFromPlan: true,
        roleStyles: { body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null } },
        emphasisStyleMappings: {
          boldItalic: 'CharacterStyle/CompositeB',
          characterStyles: { Emphasis: 'CharacterStyle/CompositeA' },
        },
      },
    },
  });

  const keyChangedNamed = buildProposalInputsKey({
    ...baseInput,
    articleMappings: {
      [article.articleId]: {
        targetStoryId: 'u1a4',
        seededFromPlan: true,
        roleStyles: { body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: null } },
        emphasisStyleMappings: {
          boldItalic: 'CharacterStyle/CompositeA',
          characterStyles: { Emphasis: 'CharacterStyle/CompositeB' },
        },
      },
    },
  });

  assert.notEqual(keyInitial, keyChangedComposite);
  assert.notEqual(keyInitial, keyChangedDirect);
  assert.notEqual(keyInitial, keyChangedNamed);
});

test('EditableIssueComposerPanel renders shared issue emphasis palette, per-article override toggles, and Column 3 emphasis summary', () => {
  const article = makeArticle(
    'art-partial-ssr',
    'Satır İçi Vurgu Makalesi',
    [
      makeBlock(0, { role: 'headline', styleName: 'Title', text: 'Başlık' }),
      makeBlock(1, {
        role: 'body',
        styleName: 'Normal',
        text: 'Düz metin içinde kalın ve italik ifadeler.',
        inlineFormatting: {
          hasBold: true,
          hasItalic: true,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: true,
        },
      }),
    ],
    SHA_A
  );
  const plan = makePlan([{ articleId: article.articleId, targetStoryId: 'u1a4' }]);
  const html = renderToStaticMarkup(
    React.createElement(EditableIssueComposerPanel, {
      projectId: 'proj-1',
      plan,
      idmlSources: IDML_SOURCES,
      sourceIdmlFileId: 'idml-1',
      onSourceIdmlFileIdChange: () => {},
      articles: [article],
      activeStories: [makeStory('u1a4')],
      styles: [
        ...STYLES,
        { ...STYLES[4]!, styleId: 'CharacterStyle/A/Bold', name: 'Bold' },
        { ...STYLES[4]!, styleId: 'CharacterStyle/B/Bold', name: 'Bold' },
      ],
      confirmed: false,
      onConfirmationChange: () => {},
      onCompose: () => {},
    })
  );

  // Column 1 shows 0 blocked blocks for partial inline runs
  assert.match(html, /0 engelli blok/);
  // Column 2 renders shared issue emphasis palette & per-article override toggles with Turkish labels
  assert.match(html, /Sayı geneli vurgu eşlemeleri/);
  assert.match(html, /Kalın \(bold\)/);
  assert.match(html, /İtalik \(italic\)/);
  assert.match(html, /id="issue-emphasis-direct-bold"/);
  assert.match(html, /id="issue-emphasis-direct-italic"/);
  assert.match(html, /<option value="CharacterStyle\/A\/Bold">Bold · CharacterStyle\/A\/Bold<\/option>/);
  assert.match(html, /<option value="CharacterStyle\/B\/Bold">Bold · CharacterStyle\/B\/Bold<\/option>/);
  assert.match(html, /<option value="CharacterStyle\/Italic">Italic_Emphasis<\/option>/);
  assert.match(html, /Stil adlarına göre boş eşlemeleri öner/);
  assert.match(html, /ortak palete uygula/);
  assert.match(html, /<button[^>]+disabled=""[^>]*>[^<]*ortak palete uygula/);
  assert.match(html, /Etkin makale geçersiz kılmaları/);
  assert.match(html, /Bu makale için geçersiz kıl/);
  // Column 3 renders effective emphasis summary
  assert.match(html, /Etkin vurgu eşlemeleri/);
});
