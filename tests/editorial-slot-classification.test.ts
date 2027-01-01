import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DesignProfile,
  IdmlInspectionReport,
  ProvenanceRichLayoutArchetype,
  SCHEMA_VERSION,
} from '../packages/contracts/src/index.ts';
import {
  ArchetypeLibraryStore,
  deriveLayoutArchetypes,
  extractPublicationLayoutFeatures,
} from '../packages/design-dna/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { deriveArchetypesFromIdml } from '../packages/issue-planner/src/index.ts';
import {
  DEFAULT_DESIGN_ERA_ID,
  PersistedProjectDesignDnaState,
  syncDesignProfileFromLibrary,
} from '../src/server/design-dna-state.ts';
import {
  inferEditorialSlotRole,
  inferSlotFromParagraphStyle,
} from '../src/server/design-slot-mapping.ts';

const BASE_PROFILE: DesignProfile = {
  schemaVersion: SCHEMA_VERSION,
  profileId: 'profile-slot-parity',
  version: '1.0.0',
  publicationName: 'Test Dergi',
  issueLineageCount: 1,
  pageDimensionsMm: { width: 210, height: 297 },
  globalTokens: {
    fontFamilies: ['Minion Pro'],
    primaryBodySizePt: 10,
    primaryLeadingPt: 14,
    swatches: ['Black'],
    columnGrid: '2 sütun',
  },
  rules: [],
  archetypes: [],
  isSampleData: false,
};

async function buildBaseRichArchetype(): Promise<ProvenanceRichLayoutArchetype> {
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(bytes, {
    fileId: 'slot-parity-file',
    fileName: 'slot-parity.idml',
    isSampleData: false,
  });
  const features = extractPublicationLayoutFeatures(report);
  const derived = deriveLayoutArchetypes(features, DEFAULT_DESIGN_ERA_ID);
  assert.ok(derived.length > 0, 'Expected at least one derived archetype from minimal-valid fixture');
  return derived[0];
}

function syncExpectedSlotsForStyles(
  baseArchetype: ProvenanceRichLayoutArchetype,
  appliedParagraphStyles: string[]
): string[] {
  const store = new ArchetypeLibraryStore('lib-slot-parity', 'Test Dergi');
  store.registerArchetype({
    ...baseArchetype,
    archetypeId: 'arch-slot-parity',
    slots: [],
    typography: {
      ...baseArchetype.typography,
      appliedParagraphStyles,
    },
  });

  const state: PersistedProjectDesignDnaState = {
    schemaVersion: SCHEMA_VERSION,
    stateVersion: 1,
    activeEraId: DEFAULT_DESIGN_ERA_ID,
    eras: [],
    library: store.toJSON(),
    overrideTraces: [],
    lastExtractedAt: '2026-01-01T00:00:00.000Z',
  };

  const profile = syncDesignProfileFromLibrary({
    existingProfile: BASE_PROFILE,
    state,
  });
  assert.equal(profile.archetypes.length, 1);
  return profile.archetypes[0].expectedSlots;
}

function buildIdmlReportForStyles(appliedParagraphStyles: string[]): IdmlInspectionReport {
  return {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'slot-parity-idml',
    fileName: 'slot-parity.idml',
    sha256: 'c'.repeat(64),
    documentFingerprint: 'fp-slot-parity',
    inspectedAt: '2026-01-01T00:00:00.000Z',
    idmlVersion: '18.0',
    status: 'parsed',
    previewMode: 'approximate-structural-idml',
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
      paragraphStyles: appliedParagraphStyles.length,
      characterStyles: 0,
      objectStyles: 0,
      swatches: 0,
    },
    zipManifest: [],
    spreads: [
      {
        spreadId: 'spread-1',
        filePath: 'Spreads/Spread_1.xml',
        spreadType: 'document-spread',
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
        characterCount: 120,
        wordCount: 20,
        paragraphCount: appliedParagraphStyles.length,
        sampleExcerpt: '',
        appliedParagraphStyles,
        appliedCharacterStyles: [],
        referencedByFrameIds: ['frame-1'],
        referencedOnSpreadIds: ['spread-1'],
        referencedByMasterFrameIds: [],
        referencedOnMasterSpreadIds: [],
        isActive: true,
        storyContext: 'document-active',
        editSafety: 'safe-editable',
        unsupportedConstructs: [],
      },
    ],
    textFrames: [
      {
        frameId: 'frame-1',
        spreadId: 'spread-1',
        spreadType: 'document-spread',
        isVisible: true,
        parentStoryId: 'story-1',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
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
}

test('each caption alias alone produces a caption in the profile, planner and paragraph mapping', async () => {
  const baseArchetype = await buildBaseRichArchetype();
  for (const style of ['Resim Alt', 'Resim Altı', 'RESIM_ALT', 'Fotoğraf Altı', 'Cutline']) {
    assert.deepEqual(syncExpectedSlotsForStyles(baseArchetype, [style]), ['caption'], style);
    const [planned] = deriveArchetypesFromIdml(buildIdmlReportForStyles([style]));
    assert.deepEqual(planned.expectedSlots, ['caption'], style);
    assert.equal(inferSlotFromParagraphStyle(style), 'caption', style);
  }
});

test('editorial roles fold uppercase ASCII and Turkish styles while retaining their own vocabulary', () => {
  assert.equal(inferEditorialSlotRole('TITLE'), 'title');
  assert.equal(inferEditorialSlotRole('SUBTITLE'), 'spot');
  assert.equal(inferEditorialSlotRole('ALT BAS\u0327LIK'), 'spot');
  assert.equal(inferEditorialSlotRole('ÜST BAŞLIK'), 'kicker');
  assert.equal(inferEditorialSlotRole('BYLINE'), 'byline');
  assert.equal(inferEditorialSlotRole('RESIM_ALT'), 'caption');
  assert.equal(inferEditorialSlotRole('FOTOĞRAFÇI'), 'credit');
  assert.equal(inferEditorialSlotRole('FOLIO'), 'folio');
  assert.equal(inferEditorialSlotRole('İÇİNDEKİLER'), 'fixed');
  assert.equal(inferEditorialSlotRole('ILAN'), 'ad');
  assert.equal(inferEditorialSlotRole('METIN'), 'body');
});

test('syncDesignProfileFromLibrary classifies Turkish subheadings, Turkish aliases, and uppercase ASCII styles without shadowing', async () => {
  const baseArchetype = await buildBaseRichArchetype();

  // Turkish subheadings must NOT be shadowed into headline
  assert.deepEqual(
    syncExpectedSlotsForStyles(baseArchetype, ['Alt Başlık', 'Ara Başlık', 'ALT BAŞLIK']),
    ['heading', 'subtitle']
  );

  // Turkish aliases including Resim Altı, İmza, Alıntı, Gövde Metni
  assert.deepEqual(
    syncExpectedSlotsForStyles(baseArchetype, ['Resim Altı', 'İmza', 'Alıntı', 'Gövde Metni']),
    ['body', 'byline', 'caption', 'pullQuote']
  );

  // Uppercase ASCII styles with 'I' must not be corrupted by tr-TR lowercasing
  assert.deepEqual(
    syncExpectedSlotsForStyles(baseArchetype, [
      'HEADLINE',
      'TITLE',
      'SUBTITLE',
      'BYLINE',
      'CAPTION',
      'HEADING',
      'BASLIK',
      'METIN',
    ]),
    ['body', 'byline', 'caption', 'heading', 'headline', 'subtitle']
  );
});

test('syncDesignProfileFromLibrary and deriveArchetypesFromIdml stay in parity while preserving caller body-slot semantics', async () => {
  const baseArchetype = await buildBaseRichArchetype();

  // Shared non-body styles produce identical expectedSlots in both classifiers
  const nonBodyStyles = [
    'Alt Başlık',
    'Ara Başlık',
    'Resim Altı',
    'İmza',
    'Alıntı',
    'HEADLINE',
    'TITLE',
    'SUBTITLE',
    'BYLINE',
    'CAPTION',
    'HEADING',
    'BASLIK',
  ];
  const designDnaSlots = syncExpectedSlotsForStyles(baseArchetype, nonBodyStyles);
  const issuePlannerSlots = deriveArchetypesFromIdml(buildIdmlReportForStyles(nonBodyStyles))[0].expectedSlots;
  assert.deepEqual(designDnaSlots, ['byline', 'caption', 'heading', 'headline', 'subtitle', 'pullQuote'].sort());
  assert.deepEqual(issuePlannerSlots, designDnaSlots);

  // When body styles appear alongside non-body styles:
  // - syncDesignProfileFromLibrary includes 'body' explicitly
  // - deriveArchetypesFromIdml omits 'body' (fallback-only)
  const mixedStyles = ['Alt Başlık', 'Ara Başlık', 'Gövde Metni', 'METIN'];
  const mixedDesignDnaSlots = syncExpectedSlotsForStyles(baseArchetype, mixedStyles);
  const mixedIssuePlannerSlots = deriveArchetypesFromIdml(buildIdmlReportForStyles(mixedStyles))[0].expectedSlots;
  assert.deepEqual(mixedDesignDnaSlots, ['body', 'heading', 'subtitle']);
  assert.deepEqual(mixedIssuePlannerSlots, ['heading', 'subtitle']);

  // When only body styles appear, both resolve to ['body']
  const bodyOnlyStyles = ['Gövde Metni', 'METIN'];
  assert.deepEqual(syncExpectedSlotsForStyles(baseArchetype, bodyOnlyStyles), ['body']);
  assert.deepEqual(deriveArchetypesFromIdml(buildIdmlReportForStyles(bodyOnlyStyles))[0].expectedSlots, ['body']);
});
