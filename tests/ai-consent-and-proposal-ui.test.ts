import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AIArticleProposal,
  buildMinimizedAISuggestionPayload,
  LayoutArchetype,
  SCHEMA_VERSION,
  StructuredArticle,
  IssuePlanArticleItem,
  IdmlInspectionReport,
} from '../packages/contracts/src/index.ts';
import { AISuggestionPanel } from '../src/components/AISuggestionPanel.tsx';
import { ManuscriptLibraryView } from '../src/components/ManuscriptLibraryView.tsx';
import { LayoutWorkspaceView } from '../src/components/LayoutWorkspaceView.tsx';
import { applyStagedArchetypeDrafts } from '../src/components/IssuePlannerView.tsx';

function makeArticle(id: string, title: string, secretText: string): StructuredArticle {
  return {
    schemaVersion: SCHEMA_VERSION,
    articleId: id,
    sourceFileId: `file-${id}`,
    sourceFileName: `private-${id}.docx`,
    sourceSha256: 'a'.repeat(64),
    title,
    editorialType: 'essay',
    classificationMethod: 'deterministic-rules',
    segments: [
      {
        sourceBlockId: 'block-1',
        orderIndex: 0,
        role: 'headline',
        text: title,
        wordCount: 4,
        characterCount: title.length,
        inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, isPartialRunFormatting: false },
        preservationStatus: 'preserved',
        referencedFootnoteIds: [],
        notes: [],
      },
      {
        sourceBlockId: 'block-2',
        orderIndex: 1,
        role: 'body',
        text: secretText,
        wordCount: 120,
        characterCount: secretText.length,
        inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, isPartialRunFormatting: false },
        preservationStatus: 'preserved',
        referencedFootnoteIds: [],
        notes: [],
      },
    ],
    tables: [],
    footnotes: [],
    images: [],
    lossAccounting: {
      totalSourceBlocks: 2,
      preservedBlocks: 2,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalWordsExtracted: 124,
      tablesDetected: 0,
      footnotesDetected: 0,
      embeddedMediaCount: 0,
      warnings: [],
    },
    isSampleData: true,
  } as unknown as StructuredArticle;
}

const sampleArchetypes: LayoutArchetype[] = [
  {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: 'arch-essay-04',
    label: 'Klasik Deneme 3 Sütun',
    contentRole: 'essay',
    sourceIssueIds: ['issue-1'],
    columnCount: 3,
    typicalPageSpan: { min: 2, max: 4 },
    expectedSlots: ['headline', 'body', 'pullQuote', 'secret-user-slot-name'],
    confidence: 0.9,
    reviewStatus: 'approved',
    isSampleData: true,
  } as unknown as LayoutArchetype,
  {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: 'arch-spread-11',
    label: 'Geniş Açılış Forması',
    contentRole: 'dossier',
    sourceIssueIds: ['issue-1'],
    columnCount: 2,
    typicalPageSpan: { min: 4, max: 6 },
    expectedSlots: ['headline', 'heroImage', 'body'],
    confidence: 0.85,
    reviewStatus: 'approved',
    isSampleData: true,
  } as unknown as LayoutArchetype,
];

const sampleProposal: AIArticleProposal = {
  schemaVersion: SCHEMA_VERSION,
  articleId: 'art-2',
  suggestedEditorialType: 'essay',
  recommendedArchetypeIds: ['arch-essay-04', 'arch-spread-11'],
  rationale: 'Uzun anlatı ve gövde yoğunluğu üç sütunlu deneme kalıbıyla uyumlu.',
  confidence: 0.84,
  unknowns: [
    'Görsel en-boy oranı belirtilmediği için sütun taşması doğrulanamadı.',
    'Alıntı bloklarının karakter uzunluğu bilinmediğinden boşluk dengesi yaklaşık hesaplandı.',
  ],
  reviewRequired: true,
};

test('src/lib/api.ts never uses blocking window.confirm for AI consent', () => {
  const apiSource = readFileSync(new URL('../src/lib/api.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(apiSource, /window\.confirm\s*\(/);
});

test('buildMinimizedAISuggestionPayload omits prose, titles, filenames, IDs, hashes, and non-allowlisted slots', () => {
  const article = makeArticle('art-secret-id', 'Gizli Makale Başlığı', 'Özel yayınlanmamış gövde metni burada yer alır.');
  const payload = buildMinimizedAISuggestionPayload(article, sampleArchetypes);
  const serialized = JSON.stringify(payload);

  assert.ok(!serialized.includes('art-secret-id'));
  assert.ok(!serialized.includes('Gizli Makale Başlığı'));
  assert.ok(!serialized.includes('Özel yayınlanmamış gövde metni'));
  assert.ok(!serialized.includes('private-art-secret-id.docx'));
  assert.ok(!serialized.includes('a'.repeat(64)));
  assert.ok(!serialized.includes('secret-user-slot-name'));
  assert.ok(!serialized.includes('arch-essay-04'));

  assert.equal(payload.boundedSummary.deterministicRole, 'essay');
  assert.equal(payload.boundedSummary.totalWords, 124);
  assert.equal(payload.boundedSummary.segmentCount, 2);
  assert.deepEqual(payload.archetypeCatalog[0]?.expectedSlots, ['headline', 'body', 'pullQuote']);
});

test('AISuggestionPanel renders inline Turkish consent panel with minimized JSON preview and actionable proposal card with unknowns', () => {
  const article = makeArticle('art-2', 'Kent ve Bellek', 'Gizli gövde metni');
  const html = renderToStaticMarkup(
    React.createElement(AISuggestionPanel, {
      article,
      archetypes: sampleArchetypes,
      consentDraft: {
        articleId: 'art-2',
        disclosure: {
          provider: 'Google Gemini API',
          purpose: 'En aza indirilmiş yapısal makale üst verilerinden uygun dergi mizanpaj arketipini önermek.',
          scope: 'Yalnızca izinli yapısal özet gönderilir; tam metin paylaşılmaz.',
          retention: 'Google Gemini API koşulları geçerlidir.',
          disclosureVersion: 'gemini-minimized-v1',
        },
        isLoadingDisclosure: false,
        disclosureError: null,
      },
      proposal: sampleProposal,
      isBusy: false,
      onCancelConsent: () => {},
      onConfirmConsent: async () => {},
      onAcceptProposal: () => {},
      onDismissProposal: () => {},
      onOpenManualReview: () => {},
    })
  );

  // Inline Turkish disclosure & minimized JSON preview
  assert.match(html, /Açık Onay ve Gönderilecek Yapısal Özet/);
  assert.match(html, /Veri Minimizasyonu Aktif/);
  assert.match(html, /Gönderilecek Veri Önizlemesi \(JSON\)/);
  assert.match(html, /boundedSummary/);
  assert.match(html, /archetypeCatalog/);
  assert.ok(!html.includes('Gizli gövde metni'));
  assert.ok(!html.includes('secret-user-slot-name'));
  assert.match(html, />İptal</);
  assert.match(html, />Onayla ve Öneri Al</);

  // Actionable proposal card with unknowns, Accept, and Dismiss
  assert.match(html, /GEMINI YAPISAL ÖNERİSİ \(Onay Bekliyor\)/);
  assert.match(html, /Güven: 84%/);
  assert.match(html, /Belirsizlikler/);
  assert.match(html, /Görsel en-boy oranı belirtilmediği için sütun taşması doğrulanamadı/);
  assert.match(html, />Reddet</);
  assert.match(html, />Sayı Planlayıcı Taslağına Uygula</);
});

test('AISuggestionPanel renders neutral AI_NO_MATCH uncertainty card with manual review CTA and no fallback selection', () => {
  const article = makeArticle('art-2', 'Kent ve Bellek', 'Gizli gövde metni');
  const html = renderToStaticMarkup(
    React.createElement(AISuggestionPanel, {
      article,
      archetypes: sampleArchetypes,
      consentDraft: null,
      noMatch: {
        articleId: 'art-2',
        code: 'AI_NO_MATCH',
        message: 'Mevcut arketip kataloğunda bu makale için güvenilir bir eşleşme bulunamadı.',
      },
      isBusy: false,
      onCancelConsent: () => {},
      onConfirmConsent: async () => {},
      onAcceptProposal: () => {},
      onDismissProposal: () => {},
      onOpenManualReview: () => {},
    })
  );

  assert.match(html, /Eşleşen Arketip Bulunamadı \(Manuel İnceleme Gerekli\)/);
  assert.match(html, /AI_NO_MATCH/);
  assert.match(html, /Sayı Planlayıcıda Manuel İncele/);
  assert.doesNotMatch(html, /Sayı Planlayıcı Taslağına Uygula/);
});

test('ManuscriptLibraryView and LayoutWorkspaceView target the selected article and render its proposal with unknowns and actions', () => {
  const art1 = makeArticle('art-1', 'Birinci Makale', 'Birinci metin');
  const art2 = makeArticle('art-2', 'İkinci Seçili Makale', 'İkinci metin');
  const idmlReport = {
    fileId: 'idml-1',
    fileName: 'sayı-1.idml',
    sha256: 'b'.repeat(64),
    documentFingerprint: 'fp-1',
    inspectedAt: '2026-10-25T00:00:00Z',
    idmlVersion: null,
    status: 'parsed',
    previewMode: 'approximate-structural-idml',
    counts: {
      zipEntries: 1,
      totalUncompressedBytes: 1,
      spreads: 1,
      masterSpreads: 0,
      stories: 1,
      storiesActive: 1,
      storiesOrphan: 0,
      textFrames: 1,
      imageFrames: 0,
      styles: 0,
      links: 0,
      securityWarnings: 0,
    },
    spreads: [{ spreadId: 'spread-1', filePath: 'Spreads/S1.xml', spreadType: 'document-spread', pages: [], textFrameIds: ['frame-1'], imageFrameIds: [] }],
    textFrames: [{ frameId: 'frame-1', spreadId: 'spread-1', spreadType: 'document-spread', isVisible: true, pageId: null, parentStoryId: 'story-1', parentStoryResolved: true, previousFrameId: null, nextFrameId: null, bounds: null, rawBounds: null, worldBounds: null }],
    imageFrames: [],
    stories: [{ storyId: 'story-1', filePath: 'Stories/S1.xml', characterCount: 10, wordCount: 2, paragraphCount: 1, sampleExcerpt: '', appliedParagraphStyles: [], appliedCharacterStyles: [], referencedByFrameIds: ['frame-1'], referencedOnSpreadIds: ['spread-1'], referencedByMasterFrameIds: [], referencedOnMasterSpreadIds: [], isActive: true, storyContext: 'document-active', editSafety: 'safe-editable', unsupportedConstructs: [] }],
    styles: [],
    findings: [],
  } as unknown as IdmlInspectionReport;

  const manuscriptHtml = renderToStaticMarkup(
    React.createElement(ManuscriptLibraryView, {
      articles: [art1, art2],
      archetypes: sampleArchetypes,
      selectedArticleId: 'art-2',
      onSelectArticle: () => {},
      onUploadDocx: async () => {},
      onLoadFixture: async () => {},
      onRequestAISuggestion: async () => {},
      aiProposalsByArticleId: { 'art-2': sampleProposal },
      aiAvailable: true,
      aiNotice: '',
      isBusy: false,
    })
  );
  assert.match(manuscriptHtml, /Belirsizlikler/);
  assert.match(manuscriptHtml, /Sayı Planlayıcı Taslağına Uygula/);
  assert.match(manuscriptHtml, /Reddet/);

  const layoutHtml = renderToStaticMarkup(
    React.createElement(LayoutWorkspaceView, {
      projectId: 'proj-1',
      files: [{ fileId: 'idml-1', originalName: 'sayı-1.idml', kind: 'idml', isSampleData: true } as never],
      idmlReports: { 'idml-1': idmlReport },
      articles: [art1, art2],
      archetypes: sampleArchetypes,
      selectedArticleId: 'art-2',
      onValidateOperation: async () => ({ valid: true }),
      onRequestAISuggestion: async () => {},
      aiProposalsByArticleId: { 'art-2': sampleProposal },
      aiAvailable: true,
      isBusy: false,
    })
  );
  assert.match(layoutHtml, /&quot;İkinci Seçili Makale&quot; İçin AI Önerisi İste/);
  assert.doesNotMatch(layoutHtml, /&quot;Birinci Makale&quot; İçin AI Önerisi İste/);
  assert.match(layoutHtml, /GEMINI YAPISAL ÖNERİSİ \(Onay Bekliyor\)/);
  assert.match(layoutHtml, /Belirsizlikler/);
  assert.match(layoutHtml, /Sayı Planlayıcı Taslağına Uygula/);
});

test('applyStagedArchetypeDrafts stages reversible unsaved changes for unlocked and unscheduled articles without mutating locked items', () => {
  const art1 = makeArticle('art-1', 'Kilitli Makale', 'Metin 1');
  const art2 = makeArticle('art-2', 'Açık Makale', 'Metin 2');
  const art3 = makeArticle('art-3', 'Planda Olmayan Makale', 'Metin 3');
  const baselineItems: IssuePlanArticleItem[] = [
    {
      articleId: 'art-1',
      position: 1,
      sectionLabel: 'Dosya',
      archetypeCandidates: ['arch-spread-11'],
      estimatedPages: { min: 4, max: 6, source: 'heuristic-unmeasured' },
      targetIssueFileId: null,
      targetStoryId: null,
      bindingStatus: 'unassigned',
      locked: true,
      reviewRequired: true,
    },
    {
      articleId: 'art-2',
      position: 2,
      sectionLabel: 'Deneme',
      archetypeCandidates: ['arch-spread-11'],
      estimatedPages: { min: 4, max: 6, source: 'heuristic-unmeasured' },
      targetIssueFileId: null,
      targetStoryId: null,
      bindingStatus: 'unassigned',
      locked: false,
      reviewRequired: true,
    },
  ];

  const { items, notices } = applyStagedArchetypeDrafts(
    baselineItems,
    [
      { articleId: 'art-1', archetypeId: 'arch-essay-04' },
      { articleId: 'art-2', archetypeId: 'arch-essay-04' },
      { articleId: 'art-3', archetypeId: 'arch-essay-04' },
    ],
    [art1, art2, art3],
    sampleArchetypes,
  );

  // Baseline array is never mutated in place
  assert.deepEqual(baselineItems[1]?.archetypeCandidates, ['arch-spread-11']);

  // Locked item remains unchanged and emits warning notice
  assert.deepEqual(items[0]?.archetypeCandidates, ['arch-spread-11']);
  assert.ok(notices.some((n) => n.includes('kilitli olduğu için')));

  // Unlocked existing item gets updated archetype candidate
  assert.deepEqual(items[1]?.archetypeCandidates, ['arch-essay-04']);

  // Unscheduled article is added to draft with chosen archetype
  assert.equal(items.length, 3);
  assert.equal(items[2]?.articleId, 'art-3');
  assert.deepEqual(items[2]?.archetypeCandidates, ['arch-essay-04']);
});
