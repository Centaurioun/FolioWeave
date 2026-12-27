import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ContentSegment,
  IdmlStoryRecord,
  IdmlStyleRecord,
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import {
  applyBulkRoleStyleToArticle,
  applyBulkStoryToArticle,
  buildIssueCompositionProposal,
  buildOtherArticleStoryIds,
  ComposerMapping,
  computeArticleReadiness,
  copyRoleStylesFromArticle,
  filterComposerBlocks,
  getActiveEditableStories,
  indexMappingsByArticleAndBlock,
  paginateItems,
  seedMappingsFromPlan,
  updateMappingWithSync,
} from '../src/lib/issue-composer.ts';
import { EditableIssueComposerPanel } from '../src/components/EditableIssueComposerPanel.tsx';

function makeSegment(
  orderIndex: number,
  overrides: Partial<ContentSegment> = {}
): ContentSegment {
  return {
    sourceBlockId: `block-${orderIndex + 1}`,
    orderIndex,
    role: orderIndex === 0 ? 'heading' : 'body',
    styleName: null,
    headingLevel: orderIndex === 0 ? 1 : null,
    text: `Örnek paragraf ${orderIndex + 1} İstanbul mimarlığı`,
    wordCount: 5,
    charCount: 38,
    preservationStatus: 'preserved',
    unsupportedFormattingFlags: [],
    inlineFormatting: {
      hasBold: false,
      hasItalic: false,
      hasUnderline: false,
      hasLinks: false,
      hasFootnoteRefs: false,
      isPartialRunFormatting: false,
    },
    revisions: [],
    referencedFootnoteIds: [],
    notes: [],
    ...overrides,
  } as ContentSegment;
}

function makeArticle(
  articleId: string,
  title: string,
  segments: ContentSegment[]
): StructuredArticle {
  return {
    schemaVersion: SCHEMA_VERSION,
    articleId,
    projectId: 'proj-test',
    sourceFileId: `docx-${articleId}`,
    sourceFileName: `${articleId}.docx`,
    sourceSha256: articleId.padEnd(64, 'a').slice(0, 64).replace(/[^0-9a-f]/gi, 'a'),
    title,
    wordCount: segments.reduce((sum, seg) => sum + seg.wordCount, 0),
    charCount: segments.reduce((sum, seg) => sum + seg.charCount, 0),
    segments,
    footnotes: [],
    endnotes: [],
    tables: [],
    media: [],
    citations: [],
    fidelitySummary: {
      preservedCount: segments.length,
      degradedCount: 0,
      blockedCount: 0,
      hasUnresolvedRevisions: false,
      hasUnsupportedFormatting: false,
    },
    isSampleData: false,
    parsedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as StructuredArticle;
}

function makeStory(
  storyId: string,
  overrides: Partial<IdmlStoryRecord> = {}
): IdmlStoryRecord {
  return {
    storyId,
    storyTitle: `Story ${storyId}`,
    xmlPath: `Stories/Story_${storyId}.xml`,
    isActive: true,
    referencedOnSpreadIds: ['spread-1'],
    referencedByFrameIds: [`frame-${storyId}`],
    editSafety: 'safe-editable',
    unsupportedConstructs: [],
    paragraphCount: 1,
    wordCount: 10,
    charCount: 60,
    previewText: 'Sample story',
    ...overrides,
  } as unknown as IdmlStoryRecord;
}

const sampleStyles: IdmlStyleRecord[] = [
  { styleId: 'p-h1', name: 'H1_Editorial_Serif', kind: 'paragraph' },
  { styleId: 'p-body', name: 'Body_10pt_Regular', kind: 'paragraph' },
  { styleId: 'p-quote', name: 'Quote_Italic', kind: 'paragraph' },
  { styleId: 'c-emph', name: 'Italic_Emphasis', kind: 'character' },
] as unknown as IdmlStyleRecord[];

const sampleIdmlFile: UploadedFileRecord = {
  fileId: 'idml-1',
  projectId: 'proj-test',
  originalName: 'sayi-2026-01.idml',
  sanitizedName: 'sayi-2026-01.idml',
  kind: 'idml',
  mimeType: 'application/octet-stream',
  sizeBytes: 1024,
  sha256: 'b'.repeat(64),
  uploadedAt: '2026-01-01T00:00:00.000Z',
  status: 'parsed',
  proofKind: 'approximate-idml-preview',
  isSampleData: false,
};

function makePlan(
  articles: Array<{ articleId: string; position: number; targetStoryId?: string | null }>
): VersionedIssuePlan {
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'proj-test',
    publicationId: 'pub-1',
    version: 1,
    articles: articles.map((item) => ({
      articleId: item.articleId,
      position: item.position,
      sectionLabel: 'Dosya',
      archetypeCandidates: ['feature-standard'],
      estimatedPages: { min: 2, max: 4, source: 'heuristic-unmeasured' },
      targetIssueFileId: 'idml-1',
      targetStoryId: item.targetStoryId ?? null,
      bindingStatus: item.targetStoryId ? 'confirmed' : 'unassigned',
      locked: false,
      reviewRequired: false,
    })),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as VersionedIssuePlan;
}

test('bulk Story apply, bulk role-style apply, cross-article copy, and sibling auto-sync produce valid IssueCompositionRequest', async () => {
  const art1 = makeArticle('art-1', 'Kapak Dosyası', [
    makeSegment(0, { role: 'heading', text: 'Başlık 1' }),
    makeSegment(1, { role: 'body', text: 'Gövde 1' }),
    makeSegment(2, {
      role: 'body',
      text: 'Gövde 2 italik',
      inlineFormatting: {
        hasBold: false,
        hasItalic: true,
        hasUnderline: false,
        hasLinks: false,
        hasFootnoteRefs: false,
        isPartialRunFormatting: false,
      },
    }),
  ]);
  const art2 = makeArticle('art-2', 'Kent Belleği', [
    makeSegment(0, { role: 'heading', text: 'Başlık 2' }),
    makeSegment(1, { role: 'body', text: 'Gövde A' }),
    makeSegment(2, { role: 'body', text: 'Gövde B' }),
  ]);

  const plan = makePlan([
    { articleId: 'art-1', position: 1 },
    { articleId: 'art-2', position: 2 },
  ]);

  let mappings: ComposerMapping[] = [];

  // 1. Bulk Story apply on art-1
  mappings = applyBulkStoryToArticle(mappings, art1, 'u100');
  assert.equal(mappings.filter((m) => m.articleId === 'art-1' && m.storyId === 'u100').length, 3);

  // 2. Bulk role-style apply on art-1
  mappings = applyBulkRoleStyleToArticle(mappings, art1, 'heading', 'p-h1', null);
  mappings = applyBulkRoleStyleToArticle(mappings, art1, 'body', 'p-body', 'c-emph');

  // 3. Copy role styles from art-1 to art-2, then assign Story to art-2 via auto-sync on single block
  mappings = copyRoleStylesFromArticle(mappings, art1, art2);
  mappings = updateMappingWithSync(mappings, art2, art2.segments[0]!, 'storyId', 'u200', true);

  // Verify auto-sync propagated u200 to all 3 blocks of art-2 without touching art-1
  assert.equal(mappings.filter((m) => m.articleId === 'art-2' && m.storyId === 'u200').length, 3);
  assert.equal(mappings.filter((m) => m.articleId === 'art-1' && m.storyId === 'u100').length, 3);

  // 4. Verify readiness & valid IssueCompositionRequest with SHA-256 digest
  const indexed = indexMappingsByArticleAndBlock(mappings);
  const readiness = computeArticleReadiness([art1, art2], indexed);
  assert.equal(readiness.every((r) => r.ready), true);
  assert.equal(readiness[0]!.targetStoryId, 'u100');
  assert.equal(readiness[1]!.targetStoryId, 'u200');

  const { digest, request } = await buildIssueCompositionProposal({
    projectId: 'proj-test',
    plan,
    sourceIdml: sampleIdmlFile,
    mode: 'issue',
    articleReadiness: readiness,
    idempotencyKey: 'idem-bulk-test-1',
  });

  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(request.proposalDigest, digest);
  assert.equal(request.articles.length, 2);
  assert.doesNotThrow(() => IssueCompositionRequestSchema.parse(request));

  // 5. Verify autoSync=false updates only a single block and triggers roleStylesConsistent=false
  const unsynced = updateMappingWithSync(mappings, art2, art2.segments[1]!, 'styleId', 'p-quote', false);
  const unsyncedReadiness = computeArticleReadiness(
    [art1, art2],
    indexMappingsByArticleAndBlock(unsynced)
  );
  assert.equal(unsyncedReadiness[1]!.roleStylesConsistent, false);
  assert.equal(unsyncedReadiness[1]!.ready, false);
});

test('plan seeding populates only active, safe-editable, non-conflicting Stories', () => {
  const art1 = makeArticle('art-1', 'Makale 1', [makeSegment(0), makeSegment(1)]);
  const art2 = makeArticle('art-2', 'Makale 2', [makeSegment(0)]);
  const art3 = makeArticle('art-3', 'Makale 3', [makeSegment(0)]);
  const art4 = makeArticle('art-4', 'Makale 4', [makeSegment(0)]);
  const art5 = makeArticle('art-5', 'Makale 5', [makeSegment(0)]);

  const stories: IdmlStoryRecord[] = [
    makeStory('u-good'),
    makeStory('u-orphan', { isActive: false }),
    makeStory('u-readonly', { editSafety: 'unsupported-read-only' }),
    makeStory('u-unsupported', { unsupportedConstructs: ['table'] }),
    makeStory('u-conflict'),
  ];

  const editableStories = getActiveEditableStories(stories);
  assert.deepEqual(
    editableStories.map((s) => s.storyId),
    ['u-good', 'u-conflict']
  );

  const plan = makePlan([
    { articleId: 'art-1', position: 1, targetStoryId: 'u-good' },
    { articleId: 'art-2', position: 2, targetStoryId: 'u-orphan' },
    { articleId: 'art-3', position: 3, targetStoryId: 'u-readonly' },
    { articleId: 'art-4', position: 4, targetStoryId: 'u-conflict' },
    { articleId: 'art-5', position: 5, targetStoryId: 'u-conflict' },
  ]);

  const seeded = seedMappingsFromPlan({
    plan,
    articles: [art1, art2, art3, art4, art5],
    activeEditableStories: editableStories,
    existingMappings: [],
  });

  // Only art-1 ('u-good') should be seeded; orphan, read-only, and conflicting u-conflict must be skipped
  assert.equal(seeded.length, 2);
  assert.equal(seeded.every((m) => m.articleId === 'art-1' && m.storyId === 'u-good'), true);

  // Verify existing claims by another article block seeding into that Story
  const planSingleClaim = makePlan([
    { articleId: 'art-4', position: 1, targetStoryId: 'u-conflict' },
  ]);
  const existingClaim: ComposerMapping[] = [
    { articleId: 'art-5', sourceBlockId: 'block-1', storyId: 'u-conflict', styleId: null },
  ];
  const seededWithConflict = seedMappingsFromPlan({
    plan: planSingleClaim,
    articles: [art4, art5],
    activeEditableStories: editableStories,
    existingMappings: existingClaim,
  });
  assert.equal(seededWithConflict.filter((m) => m.articleId === 'art-4').length, 0);
});

test('filtering supports Turkish tr-TR search, role filter, status filter, and 25/50 pagination', () => {
  const blocks: ContentSegment[] = [];
  for (let i = 0; i < 60; i++) {
    blocks.push(
      makeSegment(i, {
        role: i === 0 ? 'heading' : i === 5 ? 'pullQuote' : 'body',
        text: i === 5 ? 'İSTANBUL MİMARLIK ARŞİVİ' : `Gövde metni ${i + 1}`,
        ...(i === 10 ? { unsupportedFormattingFlags: ['inline-table'] } : {}),
      })
    );
  }
  const mappingByBlockId = new Map<string, ComposerMapping>([
    ['block-1', { articleId: 'art-1', sourceBlockId: 'block-1', storyId: 'u1', styleId: 'p-h1' }],
  ]);

  // Turkish case-insensitive search (İ -> i)
  const trFiltered = filterComposerBlocks(blocks, mappingByBlockId, {
    role: 'all',
    status: 'all',
    search: 'istanbul',
  });
  assert.equal(trFiltered.length, 1);
  assert.equal(trFiltered[0]!.sourceBlockId, 'block-6');

  // Blocked filter
  const blocked = filterComposerBlocks(blocks, mappingByBlockId, {
    role: 'all',
    status: 'blocked',
    search: '',
  });
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0]!.sourceBlockId, 'block-11');

  // Unmapped filter excludes mapped (block-1) and blocked (block-11)
  const unmapped = filterComposerBlocks(blocks, mappingByBlockId, {
    role: 'all',
    status: 'unmapped',
    search: '',
  });
  assert.equal(unmapped.length, 58);

  // Pagination with 25 and 50 per page
  const page1of25 = paginateItems(blocks, 1, 25);
  assert.equal(page1of25.items.length, 25);
  assert.equal(page1of25.totalPages, 3);

  const page3of25 = paginateItems(blocks, 3, 25);
  assert.equal(page3of25.items.length, 10);

  const page2of50 = paginateItems(blocks, 2, 50);
  assert.equal(page2of50.items.length, 10);
  assert.equal(page2of50.totalPages, 2);
});

test('O(N) indexed readiness and otherArticleStoryIds scale cleanly to 500+ blocks', () => {
  const art1 = makeArticle(
    'art-1',
    'Uzun Dosya 1',
    Array.from({ length: 260 }, (_, idx) => makeSegment(idx))
  );
  const art2 = makeArticle(
    'art-2',
    'Uzun Dosya 2',
    Array.from({ length: 260 }, (_, idx) => makeSegment(idx))
  );

  let mappings: ComposerMapping[] = [];
  mappings = applyBulkStoryToArticle(mappings, art1, 'u1');
  mappings = applyBulkRoleStyleToArticle(mappings, art1, 'heading', 'p-h1', null);
  mappings = applyBulkRoleStyleToArticle(mappings, art1, 'body', 'p-body', null);
  mappings = applyBulkStoryToArticle(mappings, art2, 'u2');
  mappings = copyRoleStylesFromArticle(mappings, art1, art2);

  const start = performance.now();
  const indexed = indexMappingsByArticleAndBlock(mappings);
  const readiness = computeArticleReadiness([art1, art2], indexed);
  const otherStories = buildOtherArticleStoryIds(
    mappings,
    new Set(['art-1', 'art-2']),
    'art-1'
  );
  const elapsedMs = performance.now() - start;

  assert.equal(readiness.length, 2);
  assert.equal(readiness[0]!.ready, true);
  assert.equal(readiness[1]!.ready, true);
  assert.deepEqual([...otherStories], ['u2']);
  assert.ok(elapsedMs < 500, `Expected linear O(N) readiness under 500ms, got ${elapsedMs}ms`);
});

test('EditableIssueComposerPanel renders bulk toolbar, auto-sync switch, filters, pagination, and honest proof labels', () => {
  const art1 = makeArticle(
    'art-1',
    'Anadolu Modernizmi',
    Array.from({ length: 30 }, (_, idx) => makeSegment(idx))
  );
  const art2 = makeArticle(
    'art-2',
    'Kent Belleği',
    Array.from({ length: 28 }, (_, idx) => makeSegment(idx))
  );
  const plan = makePlan([
    { articleId: 'art-1', position: 1, targetStoryId: 'u100' },
    { articleId: 'art-2', position: 2, targetStoryId: 'u200' },
  ]);

  const html = renderToStaticMarkup(
    React.createElement(EditableIssueComposerPanel, {
      projectId: 'proj-test',
      plan,
      idmlSources: [sampleIdmlFile],
      sourceIdmlFileId: sampleIdmlFile.fileId,
      onSourceIdmlFileIdChange: () => {},
      articles: [art1, art2],
      activeStories: [makeStory('u100'), makeStory('u200')],
      styles: sampleStyles,
      mappings: [],
      onMappingsChange: () => {},
      confirmed: false,
      onConfirmationChange: () => {},
      onCompose: () => {},
    })
  );

  assert.match(html, /Toplu Eşleme Araç Çubuğu/);
  assert.match(html, /Tüm bloklara Story uygula/);
  assert.match(html, /Rol bazlı toplu stil uygula/);
  assert.match(html, /Başka makaleden rol stillerini kopyala/);
  assert.match(html, /Aynı makale ve rolü otomatik eşitle/);
  assert.match(html, /role="switch"[^>]*aria-checked="true"/);
  assert.match(html, /25 \/ sayfa/);
  assert.match(html, /50 \/ sayfa/);
  assert.match(html, /Yaklaşık yapısal IDML · Adobe InDesign renderı değildir/);
  assert.match(html, /Native InDesign: NOT TESTED/);
  assert.match(html, /Blokları genişlet \(30\)/);
  assert.match(html, /Kayıp muhasebesi raporu/);
});

test('R66: mixed emphasized+plain blocks preserve per-block character style, bind lossReportDigest, and fail closed on ambiguous direct emphases', async () => {
  const mixedArticle = makeArticle('art-r66-mixed', 'Karışık Vurgu Makalesi', [
    makeSegment(0, {
      sourceBlockId: 'block-bold-1',
      role: 'body',
      text: 'Doğrudan kalın paragraf',
      inlineFormatting: {
        hasBold: true,
        hasItalic: false,
        hasUnderline: false,
        hasLinks: false,
        hasFootnoteRefs: false,
        isPartialRunFormatting: false,
      },
    }),
    makeSegment(1, {
      sourceBlockId: 'block-plain-2',
      role: 'body',
      text: 'Aynı rolde düz paragraf',
    }),
  ]);

  let mappings: ComposerMapping[] = [];
  mappings = applyBulkStoryToArticle(mappings, mixedArticle, 'u100');
  mappings = applyBulkRoleStyleToArticle(mappings, mixedArticle, 'body', 'p-body', 'c-emph');

  const indexed = indexMappingsByArticleAndBlock(mappings);
  const readiness = computeArticleReadiness([mixedArticle], indexed);
  assert.equal(readiness[0]?.ready, true);
  assert.equal(readiness[0]?.ambiguousEmphasisRolesCount, 0);
  assert.equal(readiness[0]?.roleSummaries[0]?.mixedCharacterStyleBlocks, true);
  assert.equal(readiness[0]?.roleSummaries[0]?.characterStyleBlockCount, 1);
  assert.deepEqual(readiness[0]?.roleSummaries[0]?.distinctEmphasisKeys, ['bold']);

  // Plain block must not inherit characterStyleId from emphasized sibling
  assert.equal(indexed.get('art-r66-mixed\u0000block-bold-1')?.characterStyleId, 'c-emph');
  assert.equal(indexed.get('art-r66-mixed\u0000block-plain-2')?.characterStyleId, null);

  const lossDigest = 'c'.repeat(64);
  const plan = makePlan([{ articleId: mixedArticle.articleId, position: 1, targetStoryId: 'u100' }]);
  const { request } = await buildIssueCompositionProposal({
    projectId: 'proj-test',
    plan,
    sourceIdml: sampleIdmlFile,
    mode: 'single',
    articleReadiness: readiness,
    lossReportDigestsByArticleId: new Map([[mixedArticle.articleId, lossDigest]]),
    idempotencyKey: 'idem-r66-mixed',
  });
  const parsed = IssueCompositionRequestSchema.parse(request);
  assert.equal(parsed.articles[0]?.lossReportDigest, lossDigest);
  assert.equal(parsed.articles[0]?.roleStyleMappings[0]?.characterStyleId, 'c-emph');

  // Ambiguous direct emphases (bold + italic) in same role must fail closed
  const ambiguousArticle = makeArticle('art-r66-ambiguous', 'Çakışan Vurgu Makalesi', [
    makeSegment(0, {
      sourceBlockId: 'block-bold-a',
      role: 'body',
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
    makeSegment(1, {
      sourceBlockId: 'block-italic-b',
      role: 'body',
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
  ]);
  const ambMappings = applyBulkRoleStyleToArticle(
    applyBulkStoryToArticle([], ambiguousArticle, 'u100'),
    ambiguousArticle,
    'body',
    'p-body',
    'c-emph'
  );
  const ambReadiness = computeArticleReadiness(
    [ambiguousArticle],
    indexMappingsByArticleAndBlock(ambMappings)
  );
  assert.equal(ambReadiness[0]?.ready, false);
  assert.equal(ambReadiness[0]?.ambiguousEmphasisRolesCount, 1);
  assert.equal(ambReadiness[0]?.roleSummaries[0]?.hasAmbiguousDirectEmphasis, true);

  await assert.rejects(
    buildIssueCompositionProposal({
      projectId: 'proj-test',
      plan: makePlan([{ articleId: ambiguousArticle.articleId, position: 1, targetStoryId: 'u100' }]),
      sourceIdml: sampleIdmlFile,
      mode: 'single',
      articleReadiness: ambReadiness,
      idempotencyKey: 'idem-r66-ambiguous',
    }),
    /COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS/
  );
});
