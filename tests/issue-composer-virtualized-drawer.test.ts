import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  SCHEMA_VERSION,
  type ContentSegment,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { computeArticleMetadata } from '../src/hooks/useIssueComposerState.ts';
import {
  VirtualizedBlockInspectorDrawer,
  computeVirtualWindow,
  filterInspectorBlocks,
} from '../src/components/VirtualizedBlockInspectorDrawer.tsx';
import { EditableIssueComposerPanel } from '../src/components/EditableIssueComposerPanel.tsx';

const hash = (ch: string) => ch.repeat(64);

function createLongArticle(blockCount: number): StructuredArticle {
  const segments: ContentSegment[] = [];
  for (let i = 0; i < blockCount; i += 1) {
    const role: ContentSegment['role'] =
      i === 0 ? 'heading' : i % 15 === 0 ? 'pullQuote' : 'body';
    const isBlocked = i === 13 || i === 120;
    segments.push({
      sourceBlockId: `blk-${String(i + 1).padStart(4, '0')}`,
      orderIndex: i,
      role,
      text:
        i === 2
          ? 'İstanbul ve İzmir kent belleği üzerine çok uzun Türkçe paragraf içeriği; satır kesilmeden genişletilebilir önizleme olarak sunulmalıdır. '.repeat(3)
          : `Türkçe makale paragrafı #${i + 1} — mimari katmanlar ve tipografi incelemesi.`,
      preservationStatus: isBlocked ? 'unsupported' : 'preserved',
      unsupportedFormattingFlags: isBlocked ? ['nested-table-ref'] : [],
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
    } as unknown as ContentSegment);
  }

  return {
    articleId: 'art-long',
    projectId: 'proj-1',
    sourceFileId: 'docx-long',
    sourceFileName: 'uzun-makale.docx',
    sourceSha256: hash('a'),
    title: 'Mimarlık ve Kent Belleği',
    wordCount: blockCount * 10,
    segments,
    isSampleData: false,
  } as unknown as StructuredArticle;
}

const styles: IdmlStyleRecord[] = [
  { styleId: 'ParagraphStyle/H1', name: 'H1_Editorial_Serif', kind: 'paragraph' } as IdmlStyleRecord,
  { styleId: 'ParagraphStyle/Body', name: 'Body_10pt_Regular', kind: 'paragraph' } as IdmlStyleRecord,
  { styleId: 'ParagraphStyle/Quote', name: 'PullQuote_Terracotta', kind: 'paragraph' } as IdmlStyleRecord,
];

test('computeVirtualWindow bounds mounted rows to O(viewport + overscan) for 1,000 blocks and accounts for expanded rows', () => {
  const topWindow = computeVirtualWindow({
    itemCount: 1000,
    scrollTop: 0,
    viewportHeight: 480,
    baseRowHeight: 104,
    overscan: 4,
  });
  assert.equal(topWindow.startIndex, 0);
  assert.equal(topWindow.endIndex, 9); // ceil(480/104)=5 + 4 overscan
  assert.equal(topWindow.totalHeight, 104_000);
  assert.equal(topWindow.offsetTop, 0);

  const midWindow = computeVirtualWindow({
    itemCount: 1000,
    scrollTop: 52_000, // item 500
    viewportHeight: 480,
    baseRowHeight: 104,
    overscan: 4,
  });
  assert.equal(midWindow.startIndex, 496);
  assert.equal(midWindow.endIndex, 509);
  assert.equal(midWindow.endIndex - midWindow.startIndex, 13);

  const expandedWindow = computeVirtualWindow({
    itemCount: 1000,
    scrollTop: 0,
    viewportHeight: 480,
    baseRowHeight: 104,
    overscan: 2,
    expandedIndices: new Set([0, 1]),
    expandedExtraHeight: 120,
  });
  assert.equal(expandedWindow.totalHeight, 104_000 + 240);
  assert.equal(expandedWindow.rowHeights[0], 224);
  assert.equal(expandedWindow.rowHeights[2], 104);

  // Row 0 expanded (220px total): remains in window until scrolled past its 220px end + overscan
  const midExpandedRow0 = computeVirtualWindow({
    itemCount: 1000,
    scrollTop: 210,
    viewportHeight: 480,
    baseRowHeight: 104,
    overscan: 4,
    expandedIndices: new Set([0]),
    expandedExtraHeight: 116,
  });
  assert.equal(midExpandedRow0.startIndex, 0);
  assert.equal(midExpandedRow0.rowHeights[0], 220);

  const pastExpandedRow0 = computeVirtualWindow({
    itemCount: 1000,
    scrollTop: 660,
    viewportHeight: 480,
    baseRowHeight: 104,
    overscan: 4,
    expandedIndices: new Set([0]),
    expandedExtraHeight: 116,
  });
  assert.ok(pastExpandedRow0.startIndex > 0);
  assert.ok(pastExpandedRow0.endIndex - pastExpandedRow0.startIndex <= 15);

  // Stale large scrollTop when narrowing filter or switching to a short article must clamp safely
  const clampedCollapsed = computeVirtualWindow({
    itemCount: 5,
    scrollTop: 50_000,
    viewportHeight: 480,
    baseRowHeight: 104,
    overscan: 4,
  });
  assert.equal(clampedCollapsed.startIndex, 0);
  assert.equal(clampedCollapsed.endIndex, 5);
  assert.equal(clampedCollapsed.rowHeights.length, 5);

  const clampedExpanded = computeVirtualWindow({
    itemCount: 5,
    scrollTop: 50_000,
    viewportHeight: 480,
    baseRowHeight: 104,
    overscan: 4,
    expandedIndices: new Set([0]),
    expandedExtraHeight: 116,
  });
  assert.equal(clampedExpanded.startIndex, 0);
  assert.equal(clampedExpanded.endIndex, 5);
  assert.equal(clampedExpanded.rowHeights.length, 5);
});

test('filterInspectorBlocks filters accurately by Turkish-case search, role, and blocked-only status', () => {
  const article = createLongArticle(200);
  const meta = computeArticleMetadata(article);

  // Turkish İ/i case-insensitive matching
  const searchMatches = filterInspectorBlocks(meta.sortedBlocks, 'istanbul', 'all', false);
  assert.equal(searchMatches.length, 1);
  assert.equal(searchMatches[0]!.sourceBlockId, 'blk-0003');

  const quoteMatches = filterInspectorBlocks(meta.sortedBlocks, '', 'pullQuote', false);
  assert.ok(quoteMatches.length > 0);
  assert.ok(quoteMatches.every((b) => b.role === 'pullQuote'));

  const blockedMatches = filterInspectorBlocks(meta.sortedBlocks, '', 'all', true);
  assert.equal(blockedMatches.length, 2);
  assert.deepEqual(
    blockedMatches.map((b) => b.sourceBlockId),
    ['blk-0014', 'blk-0121'],
  );
});

test('VirtualizedBlockInspectorDrawer mounts a bounded DOM window for a 500-block article', () => {
  const article = createLongArticle(500);
  const meta = computeArticleMetadata(article);
  const stylesById = new Map(styles.map((s) => [s.styleId, s]));

  const html = renderToStaticMarkup(
    React.createElement(VirtualizedBlockInspectorDrawer, {
      articleMeta: meta,
      roleStyles: {
        heading: { paragraphStyleId: 'ParagraphStyle/H1', characterStyleId: '' },
        body: { paragraphStyleId: 'ParagraphStyle/Body', characterStyleId: '' },
      },
      stylesById,
      targetStoryLabel: 'Story_01 (story-1)',
      onClose: () => {},
    }),
  );

  const renderedRows = html.match(/data-testid="virtualized-block-row"/g) ?? [];
  assert.ok(renderedRows.length > 0 && renderedRows.length <= 15, `Expected bounded DOM window, got ${renderedRows.length}`);
  assert.match(html, /Blok 1–\d+ \/ 500/);
  assert.match(html, /blk-0001/);
  assert.doesNotMatch(html, /blk-0500/);
  assert.match(html, /Tamamını göster/);
});

test('EditableIssueComposerPanel renders two-zone matrix, honest proof labels, and Turkish controls without mounting unvirtualized blocks', () => {
  const article = createLongArticle(500);
  const plan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    version: 1,
    articles: [
      {
        articleId: 'art-long',
        position: 1,
        sectionLabel: 'Dosya',
        archetypeCandidates: ['arch-1'],
        estimatedPages: { min: 2, max: 4, source: 'heuristic-unmeasured' },
        targetStoryId: 'story-1',
        bindingStatus: 'inferred',
        locked: false,
        reviewRequired: false,
      },
    ],
  } as unknown as VersionedIssuePlan;

  const idmlSource = {
    fileId: 'idml-1',
    projectId: 'proj-1',
    originalName: 'sayi-2026.idml',
    sanitizedName: 'sayi-2026.idml',
    kind: 'idml',
    mimeType: 'application/octet-stream',
    sizeBytes: 2048,
    sha256: hash('f'),
    uploadedAt: '2026-10-25T00:00:00.000Z',
    status: 'parsed',
    isSampleData: false,
  } as UploadedFileRecord;

  const stories: IdmlStoryRecord[] = [
    {
      storyId: 'story-1',
      storyTitle: 'Kapak Story',
      filePath: 'Stories/story-1.xml',
      characterCount: 100,
      wordCount: 20,
      paragraphCount: 2,
      sampleExcerpt: 'Örnek',
      appliedParagraphStyles: [],
      appliedCharacterStyles: [],
      referencedByFrameIds: ['tf-1'],
      referencedOnSpreadIds: ['spread-1'],
      referencedByMasterFrameIds: [],
      referencedOnMasterSpreadIds: [],
      isActive: true,
      storyContext: 'document-active',
      editSafety: 'safe-editable',
      unsupportedConstructs: [],
    } as IdmlStoryRecord,
  ];

  const html = renderToStaticMarkup(
    React.createElement(EditableIssueComposerPanel, {
      projectId: 'proj-1',
      plan,
      idmlSources: [idmlSource],
      sourceIdmlFileId: 'idml-1',
      onSourceIdmlFileIdChange: () => {},
      articles: [article],
      activeStories: stories,
      styles,
      onCompose: () => {},
    }),
  );

  // Honest proof badges preserved
  assert.match(html, /Yaklaşık yapısal IDML · Adobe InDesign renderı değildir/);
  assert.match(html, /Native InDesign: NOT TESTED/);
  // Matrix & controls rendered
  assert.match(html, /Sayı Geneli Varsayılan Rol Stilleri/);
  assert.match(html, /Seçili makalelere uygula/);
  assert.match(html, /Sayı Eşleme Matrisi/);
  assert.match(html, /Blokları incele/);
  assert.match(html, /2 engelli/);
  // Zero unvirtualized block rows mounted on initial matrix render
  assert.doesNotMatch(html, /blk-0001/);
  assert.doesNotMatch(html, /blk-0500/);
});
