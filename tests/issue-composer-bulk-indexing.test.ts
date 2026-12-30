import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import JSZip from 'jszip';
import {
  type CompiledManuscriptCompositionContract,
  ContentSegment,
  digestIssueCompositionProposal,
  IdmlStoryRecord,
  IdmlStyleRecord,
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import {
  applyBulkRoleStyleToArticle,
  applyBulkStoryToArticle,
  blockIsBlocked,
  buildComposerProposalInputsKey,
  buildIssueCompositionProposal,
  buildOtherArticleStoryIds,
  ComposerMapping,
  computeArticleReadiness,
  copyRoleStylesFromArticle,
  extractArticleEmphasisRequirements,
  filterComposerBlocks,
  getActiveEditableStories,
  indexMappingsByArticleAndBlock,
  paginateItems,
  sanitizeEmphasisStyleMappings,
  seedMappingsFromPlan,
  updateMappingWithSync,
} from '../src/lib/issue-composer.ts';
import { EditableIssueComposerPanel } from '../src/components/EditableIssueComposerPanel.tsx';
import {
  compileArticleForComposition,
  validateAndResolveCompiledArticle,
} from '../src/server/compiled-manuscript-composition.ts';

function makeInlineFormatting(
  overrides: Partial<ContentSegment['inlineFormatting']> = {}
): ContentSegment['inlineFormatting'] {
  return {
    hasBold: false,
    hasItalic: false,
    hasUnderline: false,
    hasLinks: false,
    hasFootnoteRefs: false,
    isPartialRunFormatting: false,
    ...overrides,
  };
}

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
    inlineFormatting: makeInlineFormatting(),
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

function makeBulkSyncFixtures() {
  const art1 = makeArticle('art-1', 'Kapak Dosyası', [
    makeSegment(0, { role: 'heading', text: 'Başlık 1' }),
    makeSegment(1, { role: 'body', text: 'Gövde 1' }),
    makeSegment(2, {
      role: 'body',
      text: 'Gövde 2 italik',
      inlineFormatting: makeInlineFormatting({ hasItalic: true }),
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
  return { art1, art2, plan };
}

function applyBulkSyncMappings(art1: StructuredArticle, art2: StructuredArticle): ComposerMapping[] {
  let mappings: ComposerMapping[] = [];
  mappings = applyBulkStoryToArticle(mappings, art1, 'u100');
  assert.equal(mappings.filter((m) => m.articleId === 'art-1' && m.storyId === 'u100').length, 3);

  mappings = applyBulkRoleStyleToArticle({
    mappings,
    article: art1,
    role: 'heading',
    styleId: 'p-h1',
    characterStyleId: null,
  });
  mappings = applyBulkRoleStyleToArticle({
    mappings,
    article: art1,
    role: 'body',
    styleId: 'p-body',
    characterStyleId: 'c-emph',
  });
  mappings = copyRoleStylesFromArticle(mappings, art1, art2);
  return updateMappingWithSync({
    mappings,
    article: art2,
    block: art2.segments[0]!,
    field: 'storyId',
    value: 'u200',
    autoSync: true,
  });
}

test('bulk Story apply, bulk role-style apply, cross-article copy, and sibling auto-sync produce valid IssueCompositionRequest', async () => {
  const { art1, art2, plan } = makeBulkSyncFixtures();
  const mappings = applyBulkSyncMappings(art1, art2);

  // Verify auto-sync propagated u200 to all 3 blocks of art-2 without touching art-1
  assert.equal(mappings.filter((m) => m.articleId === 'art-2' && m.storyId === 'u200').length, 3);
  assert.equal(mappings.filter((m) => m.articleId === 'art-1' && m.storyId === 'u100').length, 3);

  // Verify readiness & valid IssueCompositionRequest with SHA-256 digest
  const readiness = computeArticleReadiness([art1, art2], indexMappingsByArticleAndBlock(mappings));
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

  // Verify autoSync=false updates only a single block and triggers roleStylesConsistent=false
  const unsynced = updateMappingWithSync({
    mappings,
    article: art2,
    block: art2.segments[1]!,
    field: 'styleId',
    value: 'p-quote',
    autoSync: false,
  });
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
  mappings = applyBulkRoleStyleToArticle({
    mappings,
    article: art1,
    role: 'heading',
    styleId: 'p-h1',
    characterStyleId: null,
  });
  mappings = applyBulkRoleStyleToArticle({
    mappings,
    article: art1,
    role: 'body',
    styleId: 'p-body',
    characterStyleId: null,
  });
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

async function verifyR66MixedEmphasizedAndPlainBlocks() {
  const mixedArticle = makeArticle('art-r66-mixed', 'Karışık Vurgu Makalesi', [
    makeSegment(0, {
      sourceBlockId: 'block-bold-1',
      role: 'body',
      text: 'Doğrudan kalın paragraf',
      inlineFormatting: makeInlineFormatting({ hasBold: true }),
    }),
    makeSegment(1, {
      sourceBlockId: 'block-plain-2',
      role: 'body',
      text: 'Aynı rolde düz paragraf',
    }),
  ]);

  const mappings = applyBulkRoleStyleToArticle({
    mappings: applyBulkStoryToArticle([], mixedArticle, 'u100'),
    article: mixedArticle,
    role: 'body',
    styleId: 'p-body',
    characterStyleId: 'c-emph',
  });
  const indexed = indexMappingsByArticleAndBlock(mappings);
  const readiness = computeArticleReadiness([mixedArticle], indexed);
  const firstReadiness = readiness[0]!;
  const firstRole = firstReadiness.roleSummaries[0]!;

  assert.equal(firstReadiness.ready, true);
  assert.equal(firstReadiness.ambiguousEmphasisRolesCount, 0);
  assert.equal(firstRole.mixedCharacterStyleBlocks, true);
  assert.equal(firstRole.characterStyleBlockCount, 1);
  assert.deepEqual(firstRole.distinctEmphasisKeys, ['bold']);

  // Plain block must not inherit characterStyleId from emphasized sibling
  assert.equal(indexed.get('art-r66-mixed\u0000block-bold-1')!.characterStyleId, 'c-emph');
  assert.equal(indexed.get('art-r66-mixed\u0000block-plain-2')!.characterStyleId, null);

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
  const parsedArticle = IssueCompositionRequestSchema.parse(request).articles[0]!;
  assert.equal(parsedArticle.lossReportDigest, lossDigest);
  assert.equal(parsedArticle.roleStyleMappings[0]!.characterStyleId, 'c-emph');
}

function makeR66AmbiguousArticleFixture() {
  const ambiguousArticle = makeArticle('art-r66-ambiguous', 'Çakışan Vurgu Makalesi', [
    makeSegment(0, {
      sourceBlockId: 'block-bold-a',
      role: 'body',
      text: 'Kalın gövde',
      inlineFormatting: makeInlineFormatting({ hasBold: true }),
    }),
    makeSegment(1, {
      sourceBlockId: 'block-italic-b',
      role: 'body',
      text: 'İtalik gövde',
      inlineFormatting: makeInlineFormatting({ hasItalic: true }),
    }),
  ]);
  const ambMappings = applyBulkRoleStyleToArticle({
    mappings: applyBulkStoryToArticle([], ambiguousArticle, 'u100'),
    article: ambiguousArticle,
    role: 'body',
    styleId: 'p-body',
    characterStyleId: 'c-emph',
  });
  return { ambiguousArticle, ambMappings };
}

async function verifyR66AmbiguousDirectEmphasisBehavior() {
  const { ambiguousArticle, ambMappings } = makeR66AmbiguousArticleFixture();
  const indexed = indexMappingsByArticleAndBlock(ambMappings);
  const ambReadiness = computeArticleReadiness([ambiguousArticle], indexed);
  const ambSummary = ambReadiness[0]!;

  assert.equal(ambSummary.ready, false);
  assert.equal(ambSummary.ambiguousEmphasisRolesCount, 1);
  assert.equal(ambSummary.roleSummaries[0]!.hasAmbiguousDirectEmphasis, true);

  const plan = makePlan([{ articleId: ambiguousArticle.articleId, position: 1, targetStoryId: 'u100' }]);
  await assert.rejects(
    buildIssueCompositionProposal({
      projectId: 'proj-test',
      plan,
      sourceIdml: sampleIdmlFile,
      mode: 'single',
      articleReadiness: ambReadiness,
      idempotencyKey: 'idem-r66-ambiguous',
    }),
    /COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS/
  );

  // Ambiguous direct emphases succeed when article-level emphasisStyleMappings covers all observed keys
  const resolvedEmphasis = {
    [ambiguousArticle.articleId]: {
      bold: 'CharacterStyle/Bold',
      italic: 'CharacterStyle/Italic',
    },
  };
  const resolvedReadiness = computeArticleReadiness([ambiguousArticle], indexed, {
    emphasisMappingsByArticleId: resolvedEmphasis,
  });
  const resolvedSummary = resolvedReadiness[0]!;
  assert.equal(resolvedSummary.ready, true);
  assert.equal(resolvedSummary.ambiguousEmphasisRolesCount, 0);
  assert.equal(resolvedSummary.missingEmphasisCount, 0);

  const resolvedProposal = await buildIssueCompositionProposal({
    projectId: 'proj-test',
    plan,
    sourceIdml: sampleIdmlFile,
    mode: 'single',
    articleReadiness: resolvedReadiness,
    emphasisMappingsByArticleId: resolvedEmphasis,
    idempotencyKey: 'idem-r66-ambiguous-resolved',
  });
  const parsedArticle = IssueCompositionRequestSchema.parse(resolvedProposal.request).articles[0]!;
  assert.deepEqual(parsedArticle.emphasisStyleMappings, {
    bold: 'CharacterStyle/Bold',
    italic: 'CharacterStyle/Italic',
  });
  assert.deepEqual(parsedArticle.roleStyleMappings, [
    { role: 'body', paragraphStyleId: 'p-body' },
  ]);
}

test('R66: mixed emphasized+plain blocks preserve per-block character style, bind lossReportDigest, and fail closed on ambiguous direct emphases', async () => {
  await verifyR66MixedEmphasizedAndPlainBlocks();
  await verifyR66AmbiguousDirectEmphasisBehavior();
});

async function buildInlineEmphasisAndNamedStyleDocx(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>
  <w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="character" w:styleId="Emphasis"><w:name w:val="Emphasis"/></w:style>
</w:styles>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Başlık</w:t></w:r></w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t xml:space="preserve">Gövde metninde </w:t></w:r>
      <w:r><w:rPr><w:b/></w:rPr><w:t>kalın terim</w:t></w:r>
      <w:r><w:t xml:space="preserve"> ve </w:t></w:r>
      <w:r><w:rPr><w:i/></w:rPr><w:t>italik kitap adı</w:t></w:r>
      <w:r><w:t xml:space="preserve"> birlikte yer alır.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Normal"/></w:pPr>
      <w:r><w:t xml:space="preserve">Adlandırılmış stil: </w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="Emphasis"/></w:rPr><w:t>özel vurgu</w:t></w:r>
      <w:r><w:t>.</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function prepareInlineEmphasisArticleContext() {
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

  const requirements = extractArticleEmphasisRequirements(
    parsedArticle.segments,
    compiled.contract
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
  assert.equal(parsedArticle.segments.some((segment) => blockIsBlocked(segment)), false);

  let mappings = applyBulkStoryToArticle([], parsedArticle, 'u100');
  mappings = applyBulkRoleStyleToArticle({
    mappings,
    article: parsedArticle,
    role: 'headline',
    styleId: 'p-h1',
    characterStyleId: null,
  });
  mappings = applyBulkRoleStyleToArticle({
    mappings,
    article: parsedArticle,
    role: 'body',
    styleId: 'p-body',
    characterStyleId: null,
  });
  return {
    docxBytes,
    parsedArticle,
    compiled,
    indexed: indexMappingsByArticleAndBlock(mappings),
    compiledContractsByArticleId: new Map<string, CompiledManuscriptCompositionContract>([
      [parsedArticle.articleId, compiled.contract],
    ]),
  };
}

type InlineEmphasisContext = Awaited<ReturnType<typeof prepareInlineEmphasisArticleContext>>;

async function verifyPartialEmphasisRejected(ctx: InlineEmphasisContext) {
  const { parsedArticle, compiled, indexed, compiledContractsByArticleId } = ctx;
  const partialEmphasis = {
    [parsedArticle.articleId]: {
      bold: 'CharacterStyle/Bold',
      italic: '',
      characterStyles: { Emphasis: '' },
    },
  };
  assert.deepEqual(sanitizeEmphasisStyleMappings(partialEmphasis[parsedArticle.articleId]), {
    bold: 'CharacterStyle/Bold',
  });

  const unready = computeArticleReadiness([parsedArticle], indexed, {
    compiledContractsByArticleId,
    emphasisMappingsByArticleId: partialEmphasis,
  });
  const unreadyItem = unready[0]!;
  assert.equal(unreadyItem.blockedCount, 0);
  assert.equal(unreadyItem.missingEmphasisCount, 2);
  assert.equal(unreadyItem.ready, false);

  await assert.rejects(
    buildIssueCompositionProposal({
      projectId: 'proj-test',
      plan: makePlan([{ articleId: parsedArticle.articleId, position: 1, targetStoryId: 'u100' }]),
      sourceIdml: sampleIdmlFile,
      mode: 'single',
      articleReadiness: unready,
      lossReportDigestsByArticleId: new Map([[parsedArticle.articleId, compiled.lossReportDigest]]),
      emphasisMappingsByArticleId: partialEmphasis,
      idempotencyKey: 'missing-emphasis-key',
    }),
    /COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED/
  );
}

async function verifyCompleteEmphasisServerValidation(ctx: InlineEmphasisContext) {
  const { docxBytes, parsedArticle, compiled, indexed, compiledContractsByArticleId } = ctx;
  const completeEmphasis = {
    [parsedArticle.articleId]: {
      bold: 'CharacterStyle/Bold',
      italic: 'CharacterStyle/Italic',
      underline: null,
      characterStyles: { Emphasis: 'CharacterStyle/NamedEmphasis' },
    },
  };
  const ready = computeArticleReadiness([parsedArticle], indexed, {
    compiledContractsByArticleId,
    emphasisMappingsByArticleId: completeEmphasis,
  });
  const readyItem = ready[0]!;
  assert.equal(readyItem.blockedCount, 0);
  assert.equal(readyItem.unmappedCount, 0);
  assert.equal(readyItem.missingEmphasisCount, 0);
  assert.equal(readyItem.ready, true);

  const { digest, request } = await buildIssueCompositionProposal({
    projectId: 'proj-test',
    plan: makePlan([{ articleId: parsedArticle.articleId, position: 1, targetStoryId: 'u100' }]),
    sourceIdml: sampleIdmlFile,
    mode: 'single',
    articleReadiness: ready,
    lossReportDigestsByArticleId: new Map([[parsedArticle.articleId, compiled.lossReportDigest]]),
    emphasisMappingsByArticleId: completeEmphasis,
    idempotencyKey: 'complete-emphasis-key',
  });

  const parsedRequest = IssueCompositionRequestSchema.parse(request);
  const requestedArticle = parsedRequest.articles[0]!;
  assert.deepEqual(requestedArticle.emphasisStyleMappings, {
    bold: 'CharacterStyle/Bold',
    italic: 'CharacterStyle/Italic',
    characterStyles: { Emphasis: 'CharacterStyle/NamedEmphasis' },
  });
  const { proposalDigest: _, ...proposalWithoutDigest } = parsedRequest;
  assert.equal(digest, await digestIssueCompositionProposal(proposalWithoutDigest));

  const validated = await validateAndResolveCompiledArticle({
    article: parsedArticle,
    sourceDocxBytes: docxBytes,
    requested: requestedArticle,
  });
  assert.equal(validated.paragraphs.length, 3);
  assert.deepEqual(validated.paragraphs[1]!.characterRuns, [
    { text: 'Gövde metninde ' },
    { text: 'kalın terim', characterStyleId: 'CharacterStyle/Bold' },
    { text: ' ve ' },
    { text: 'italik kitap adı', characterStyleId: 'CharacterStyle/Italic' },
    { text: ' birlikte yer alır.' },
  ]);
  assert.deepEqual(validated.paragraphs[2]!.characterRuns, [
    { text: 'Adlandırılmış stil: ' },
    { text: 'özel vurgu', characterStyleId: 'CharacterStyle/NamedEmphasis' },
    { text: '.' },
  ]);
}

test('partial inline runs and named DOCX character styles map through issue-composer and pass server validateAndResolveCompiledArticle', async () => {
  const ctx = await prepareInlineEmphasisArticleContext();
  await verifyPartialEmphasisRejected(ctx);
  await verifyCompleteEmphasisServerValidation(ctx);
});

function makeProposalInputsKeyBase() {
  const article = makeArticle('art-key-invalidation', 'Onay Geçersizleştirme Testi', [
    makeSegment(0, {
      role: 'body',
      text: 'Vurgulu metin',
      inlineFormatting: makeInlineFormatting({
        hasBold: true,
        hasItalic: true,
        isPartialRunFormatting: true,
      }),
    }),
  ]);
  return {
    articleId: article.articleId,
    baseInput: {
      mode: 'single' as const,
      selectedArticleIds: [article.articleId],
      sourceIdmlFileId: 'idml-1',
      sourceHash: sampleIdmlFile.sha256,
      projectId: 'proj-test',
      planId: 'plan-1',
      planVersion: 1,
      articles: [{ article, lossReportDigest: 'd'.repeat(64), blocks: article.segments }],
      mappings: [
        {
          articleId: article.articleId,
          sourceBlockId: 'block-1',
          storyId: 'u100',
          styleId: 'p-body',
          characterStyleId: null,
        },
      ],
      selectedArticleIdSet: new Set([article.articleId]),
    },
  };
}

test('buildComposerProposalInputsKey invalidates confirmation when composite, direct, or named emphasis mappings change', () => {
  const { articleId, baseInput } = makeProposalInputsKeyBase();
  const keyWith = (boldItalic: string, emphasis: string) =>
    buildComposerProposalInputsKey({
      ...baseInput,
      emphasisMappingsByArticleId: {
        [articleId]: { boldItalic, characterStyles: { Emphasis: emphasis } },
      },
    });

  const keyInitial = keyWith('CharacterStyle/CompositeA', 'CharacterStyle/CompositeA');
  const keyChangedComposite = keyWith('CharacterStyle/CompositeB', 'CharacterStyle/CompositeB');
  const keyChangedDirect = keyWith('CharacterStyle/CompositeB', 'CharacterStyle/CompositeA');
  const keyChangedNamed = keyWith('CharacterStyle/CompositeA', 'CharacterStyle/CompositeB');

  assert.notEqual(keyInitial, keyChangedComposite);
  assert.notEqual(keyInitial, keyChangedDirect);
  assert.notEqual(keyInitial, keyChangedNamed);
});

test('EditableIssueComposerPanel SSR renders shared issue emphasis palette, per-article override toggles, and Column 3 summary for partial inline runs without false block badge', () => {
  const article = makeArticle('art-partial-ssr', 'Satır İçi Vurgu Makalesi', [
    makeSegment(0, { role: 'headline', text: 'Başlık' }),
    makeSegment(1, {
      role: 'body',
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
  ]);
  const plan = makePlan([{ articleId: article.articleId, position: 1, targetStoryId: 'u100' }]);
  const html = renderToStaticMarkup(
    React.createElement(EditableIssueComposerPanel, {
      projectId: 'proj-test',
      plan,
      idmlSources: [sampleIdmlFile],
      sourceIdmlFileId: 'idml-1',
      onSourceIdmlFileIdChange: () => {},
      articles: [article],
      activeStories: [makeStory('u100')],
      styles: sampleStyles,
      mappings: [],
      onMappingsChange: () => {},
      confirmed: false,
      onConfirmationChange: () => {},
      onCompose: () => {},
    })
  );

  assert.match(html, /Sayı geneli vurgu eşlemeleri/);
  assert.match(html, /Kalın \(bold\)/);
  assert.match(html, /İtalik \(italic\)/);
  assert.match(html, /id="issue-emphasis-direct-bold"/);
  assert.match(html, /id="issue-emphasis-direct-italic"/);
  assert.match(html, /Etkin makale geçersiz kılmaları/);
  assert.match(html, /Bu makale için geçersiz kıl/);
  assert.match(html, /Etkin vurgu eşlemeleri/);
  assert.doesNotMatch(html, /Bu blok desteklenmiyor veya editoryal inceleme bekliyor/);
});

test('EditableIssueComposerPanel remounts inner state when projectId, planId, or sourceIdmlFileId changes', () => {
  const renderContext = (EditableIssueComposerPanel as unknown as {
    type: (props: Record<string, unknown>) => React.ReactElement;
  }).type;
  assert.equal(
    (EditableIssueComposerPanel as unknown as { $$typeof?: symbol }).$$typeof,
    Symbol.for('react.memo')
  );
  const baseProps = {
    projectId: 'proj-a',
    plan: makePlan([]),
    idmlSources: [sampleIdmlFile],
    sourceIdmlFileId: 'idml-1',
    onSourceIdmlFileIdChange: () => {},
    articles: [],
    activeStories: [],
    styles: sampleStyles,
    confirmed: false,
    onConfirmationChange: () => {},
    onCompose: () => {},
  };
  const keyA = renderContext(baseProps).key;
  const keyDiffPlan = renderContext({
    ...baseProps,
    plan: { ...baseProps.plan, planId: 'plan-b' },
  }).key;
  const keyDiffProject = renderContext({
    ...baseProps,
    projectId: 'proj-b',
  }).key;
  const keyDiffSource = renderContext({
    ...baseProps,
    sourceIdmlFileId: 'idml-2',
  }).key;

  assert.ok(keyA);
  assert.notEqual(keyA, keyDiffPlan);
  assert.notEqual(keyA, keyDiffProject);
  assert.notEqual(keyA, keyDiffSource);
});
