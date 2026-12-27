import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ArchetypeSlot,
  DesignProfile,
  ProvenanceRichLayoutArchetype,
  SCHEMA_VERSION,
  StructuredArticle,
} from '../packages/contracts/src/index.ts';
import { recommendArchetypes } from '../packages/issue-planner/src/index.ts';
import {
  DEFAULT_DESIGN_ERA_ID,
  PersistedProjectDesignDnaState,
  syncDesignProfileFromLibrary,
} from '../src/server/design-dna-state.ts';

const SAMPLE_SHA256 = 'a'.repeat(64);
const NOW = '2026-12-26T00:00:00.000Z';

function buildExistingProfile(): DesignProfile {
  return {
    schemaVersion: SCHEMA_VERSION,
    profileId: 'prof-test-01',
    version: '1.0.0-initial',
    publicationName: 'Kültür Dergisi',
    issueLineageCount: 1,
    pageDimensionsMm: { width: 210, height: 297 },
    globalTokens: {
      fontFamilies: ['Minion Pro'],
      primaryBodySizePt: 10,
      primaryLeadingPt: 13,
      swatches: ['Black'],
      columnGrid: '2 sütun',
    },
    rules: [],
    archetypes: [],
    isSampleData: false,
  };
}

function buildRichArchetype(params: {
  archetypeId: string;
  appliedParagraphStyles: string[];
  slots?: ArchetypeSlot[];
  bodyFontFamily?: string;
}): ProvenanceRichLayoutArchetype {
  return {
    schemaVersion: SCHEMA_VERSION,
    archetypeId: params.archetypeId,
    designEraId: DEFAULT_DESIGN_ERA_ID,
    label: `Test Archetype ${params.archetypeId}`,
    granularity: 'spread',
    pageCount: 2,
    contentRole: 'essay',
    provenance: {
      issueId: 'issue-2026-01',
      issueFileName: 'issue-2026-01.idml',
      sourceSha256: SAMPLE_SHA256,
      spreadId: 'ub1',
      pageNumber: 1,
      frameIds: ['u100'],
      extractedAt: NOW,
      reviewLifecycleStatus: 'approved',
    },
    secondaryEvidence: [],
    grid: {
      columnCount: 2,
      baselineGridPt: 12,
    },
    metrics: {},
    typography: {
      ...(params.bodyFontFamily ? { bodyFontFamily: params.bodyFontFamily } : {}),
      appliedParagraphStyles: params.appliedParagraphStyles,
      appliedCharacterStyles: [],
    },
    slots: params.slots ?? [],
    hardConstraints: {
      minImages: 0,
      maxImages: 2,
    },
    softConstraints: {
      preferredImageOrientation: 'any',
    },
    adjustableGeometry: true,
    status: 'approved',
  };
}

function syncExpectedSlots(
  appliedParagraphStyles: string[],
  options?: { slots?: ArchetypeSlot[]; bodyFontFamily?: string }
): string[] {
  const archetype = buildRichArchetype({
    archetypeId: 'arch-slot-test',
    appliedParagraphStyles,
    slots: options?.slots,
    bodyFontFamily: options?.bodyFontFamily,
  });
  const state: PersistedProjectDesignDnaState = {
    schemaVersion: SCHEMA_VERSION,
    stateVersion: 1,
    activeEraId: DEFAULT_DESIGN_ERA_ID,
    eras: [
      {
        schemaVersion: SCHEMA_VERSION,
        eraId: DEFAULT_DESIGN_ERA_ID,
        publicationName: 'Kültür Dergisi',
        label: '2026 Varsayılan',
        startIssueNumber: 1,
        endIssueNumber: null,
        issueCount: 1,
        contributingIssueHashes: [SAMPLE_SHA256],
        baselineGeometry: {
          trimWidthMm: 210,
          trimHeightMm: 297,
          defaultColumns: 2,
          defaultMarginsMm: { top: 20, bottom: 20, inside: 18, outside: 18 },
        },
        baselineTypography: {
          primaryBodyFontFamily: 'Minion Pro',
          primaryBodySizePt: 10,
          primaryLeadingPt: 13,
          primaryHeadlineFontFamily: 'Myriad Pro',
        },
        archetypeIds: [archetype.archetypeId],
        status: 'active-current',
      },
    ],
    library: {
      schemaVersion: SCHEMA_VERSION,
      libraryId: 'lib-test-01',
      publicationName: 'Kültür Dergisi',
      updatedAt: NOW,
      archetypes: [archetype],
      rules: [],
    },
    overrideTraces: [],
    lastExtractedAt: NOW,
  };

  const synced = syncDesignProfileFromLibrary({
    existingProfile: buildExistingProfile(),
    state,
  });
  assert.equal(synced.archetypes.length, 1);
  return synced.archetypes[0].expectedSlots;
}

test('syncDesignProfileFromLibrary classifies Turkish subheadings without shadowing into headline', () => {
  assert.deepEqual(syncExpectedSlots(['Alt Başlık']), ['subtitle']);
  assert.deepEqual(syncExpectedSlots(['ALT BAŞLIK']), ['subtitle']);
  assert.deepEqual(syncExpectedSlots(['Ara Başlık']), ['heading']);
  assert.deepEqual(syncExpectedSlots(['ARA BAŞLIK']), ['heading']);
  assert.deepEqual(syncExpectedSlots(['Alt Başlık', 'Ara Başlık']), ['heading', 'subtitle']);
});

test('syncDesignProfileFromLibrary classifies subtitle and subheading variants before generic headline', () => {
  assert.deepEqual(syncExpectedSlots(['subtitle']), ['subtitle']);
  assert.deepEqual(syncExpectedSlots(['SUBTITLE']), ['subtitle']);
  assert.deepEqual(syncExpectedSlots(['Subhead']), ['subtitle']);
  assert.deepEqual(syncExpectedSlots(['SUBHEADING']), ['subtitle']);
  assert.deepEqual(syncExpectedSlots(['Deck']), ['subtitle']);
  assert.deepEqual(syncExpectedSlots(['Dek']), ['subtitle']);
  assert.deepEqual(syncExpectedSlots(['Spot']), ['subtitle']);
});

test('syncDesignProfileFromLibrary classifies uppercase ASCII style names containing I deterministically', () => {
  assert.deepEqual(syncExpectedSlots(['HEADLINE']), ['headline']);
  assert.deepEqual(syncExpectedSlots(['TITLE']), ['headline']);
  assert.deepEqual(syncExpectedSlots(['SUBTITLE']), ['subtitle']);
  assert.deepEqual(syncExpectedSlots(['BYLINE']), ['byline']);
  assert.deepEqual(syncExpectedSlots(['CAPTION']), ['caption']);
  assert.deepEqual(syncExpectedSlots(['HEADING']), ['heading']);
  assert.deepEqual(syncExpectedSlots(['BASLIK']), ['headline']);
  assert.deepEqual(syncExpectedSlots(['METIN']), ['body']);
});

test('syncDesignProfileFromLibrary handles Turkish diacritics and decomposed NFD Unicode style names', () => {
  // Decomposed 'Ş' (S + U+0327) and decomposed 'İ' (I + U+0307)
  assert.deepEqual(syncExpectedSlots(['ALT BAS\u0327LIK']), ['subtitle']);
  assert.deepEqual(syncExpectedSlots(['I\u0307MZA']), ['byline']);
  assert.deepEqual(syncExpectedSlots(['BAŞLIK']), ['headline']);
  assert.deepEqual(syncExpectedSlots(['ALINTI']), ['pullQuote']);
  assert.deepEqual(syncExpectedSlots(['ALTYAZI']), ['caption']);
  assert.deepEqual(syncExpectedSlots(['GÖVDE']), ['body']);
});

test('syncDesignProfileFromLibrary preserves explicit slot mappings and body fallback', () => {
  const imageOnlySlot: ArchetypeSlot = {
    slotId: 'slot-hero',
    role: 'hero-image',
    isRequired: true,
    relativeBounds: null,
  };
  assert.deepEqual(
    syncExpectedSlots(['CustomUnrecognizedStyle'], { slots: [imageOnlySlot] }),
    ['body', 'image']
  );
  assert.deepEqual(
    syncExpectedSlots(['CustomUnrecognizedStyle'], { bodyFontFamily: 'Minion Pro' }),
    ['body']
  );
});

test('synced archetypes with Turkish subheadings and uppercase ASCII styles match recommendArchetypes', () => {
  const expectedSlots = syncExpectedSlots([
    'HEADLINE',
    'Alt Başlık',
    'Ara Başlık',
    'BYLINE',
    'CAPTION',
    'METIN',
  ]);
  assert.deepEqual(expectedSlots, ['body', 'byline', 'caption', 'heading', 'headline', 'subtitle']);

  const article: StructuredArticle = {
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-tr-01',
    sourceFileId: 'docx-tr-01',
    sourceFileName: 'makale.docx',
    sourceSha256: SAMPLE_SHA256,
    importedAt: NOW,
    editorialType: 'essay',
    title: 'Deneme Başlığı',
    bylineCandidate: 'Ayşe Yılmaz',
    subtitleCandidate: 'Kısa alt başlık',
    segments: [
      {
        sourceBlockId: 'block-1',
        orderIndex: 0,
        role: 'headline',
        styleName: 'HEADLINE',
        headingLevel: 1,
        text: 'Deneme Başlığı',
        charCount: 14,
        wordCount: 2,
        inlineFormatting: { hasBold: true, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false },
        unsupportedFormattingFlags: [],
        revisions: [],
        referencedFootnoteIds: [],
        preservationStatus: 'preserved',
        notes: [],
      },
      {
        sourceBlockId: 'block-2',
        orderIndex: 1,
        role: 'subtitle',
        styleName: 'Alt Başlık',
        headingLevel: null,
        text: 'Kısa alt başlık',
        charCount: 15,
        wordCount: 3,
        inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false },
        unsupportedFormattingFlags: [],
        revisions: [],
        referencedFootnoteIds: [],
        preservationStatus: 'preserved',
        notes: [],
      },
      {
        sourceBlockId: 'block-3',
        orderIndex: 2,
        role: 'heading',
        styleName: 'Ara Başlık',
        headingLevel: 2,
        text: 'Birinci Bölüm',
        charCount: 13,
        wordCount: 2,
        inlineFormatting: { hasBold: true, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false },
        unsupportedFormattingFlags: [],
        revisions: [],
        referencedFootnoteIds: [],
        preservationStatus: 'preserved',
        notes: [],
      },
      {
        sourceBlockId: 'block-4',
        orderIndex: 3,
        role: 'byline',
        styleName: 'BYLINE',
        headingLevel: null,
        text: 'Ayşe Yılmaz',
        charCount: 11,
        wordCount: 2,
        inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false },
        unsupportedFormattingFlags: [],
        revisions: [],
        referencedFootnoteIds: [],
        preservationStatus: 'preserved',
        notes: [],
      },
      {
        sourceBlockId: 'block-5',
        orderIndex: 4,
        role: 'caption',
        styleName: 'CAPTION',
        headingLevel: null,
        text: 'Fotoğraf altı',
        charCount: 13,
        wordCount: 2,
        inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false },
        unsupportedFormattingFlags: [],
        revisions: [],
        referencedFootnoteIds: [],
        preservationStatus: 'preserved',
        notes: [],
      },
      {
        sourceBlockId: 'block-6',
        orderIndex: 5,
        role: 'body',
        styleName: 'METIN',
        headingLevel: null,
        text: 'Gövde paragrafı.',
        charCount: 16,
        wordCount: 2,
        inlineFormatting: { hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false, isPartialRunFormatting: false },
        unsupportedFormattingFlags: [],
        revisions: [],
        referencedFootnoteIds: [],
        preservationStatus: 'preserved',
        notes: [],
      },
    ],
    images: [],
    lossAccounting: {
      totalSourceBlocks: 6,
      preservedBlocks: 6,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: 82,
      totalWordsExtracted: 13,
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

  const state: PersistedProjectDesignDnaState = {
    schemaVersion: SCHEMA_VERSION,
    stateVersion: 1,
    activeEraId: DEFAULT_DESIGN_ERA_ID,
    eras: [
      {
        schemaVersion: SCHEMA_VERSION,
        eraId: DEFAULT_DESIGN_ERA_ID,
        publicationName: 'Kültür Dergisi',
        label: '2026 Varsayılan',
        startIssueNumber: 1,
        endIssueNumber: null,
        issueCount: 1,
        contributingIssueHashes: [SAMPLE_SHA256],
        baselineGeometry: {
          trimWidthMm: 210,
          trimHeightMm: 297,
          defaultColumns: 2,
          defaultMarginsMm: { top: 20, bottom: 20, inside: 18, outside: 18 },
        },
        baselineTypography: {
          primaryBodyFontFamily: 'Minion Pro',
          primaryBodySizePt: 10,
          primaryLeadingPt: 13,
          primaryHeadlineFontFamily: 'Myriad Pro',
        },
        archetypeIds: ['arch-tr-essay'],
        status: 'active-current',
      },
    ],
    library: {
      schemaVersion: SCHEMA_VERSION,
      libraryId: 'lib-test-01',
      publicationName: 'Kültür Dergisi',
      updatedAt: NOW,
      archetypes: [
        buildRichArchetype({
          archetypeId: 'arch-tr-essay',
          appliedParagraphStyles: [
            'HEADLINE',
            'Alt Başlık',
            'Ara Başlık',
            'BYLINE',
            'CAPTION',
            'METIN',
          ],
        }),
      ],
      rules: [],
    },
    overrideTraces: [],
    lastExtractedAt: NOW,
  };

  const synced = syncDesignProfileFromLibrary({
    existingProfile: buildExistingProfile(),
    state,
  });
  const recommendations = recommendArchetypes(article, synced.archetypes);
  assert.equal(recommendations.length, 1);
  assert.equal(recommendations[0].archetypeId, 'arch-tr-essay');
  assert.equal(recommendations[0].score, 1);
});
