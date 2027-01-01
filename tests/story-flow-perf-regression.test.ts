import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  analyzeStoryFlows,
  countGraphemeClusters,
  segmentGraphemeClusters,
  solveOverflowLayout,
  wrapTextPreservingExactCharacters,
  type EditorialFlowBlock,
  type LayoutFrameGeometry,
  type OccupiedFrame,
  type OverflowExpansionPolicy,
  type ReservedRegion,
} from '../packages/story-flow/src/index.ts';
import { validateExistingLinks } from '../packages/story-flow/src/r11/constraints.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { SCHEMA_VERSION, validateStoryTarget, type EditOperation, type SemanticDocumentContext } from '../packages/contracts/src/index.ts';

const TURKISH_AND_UNICODE_SAMPLES = [
  '',
  'İstanbul’un eski matbaalarında ş, ğ, ü, ö, ç, ı, İ dengesi korunur.',
  'I\u0307stanbul ve i\u0307nsanlık — birleşik işaretler e\u0301\u0327',
  'Okur\u00A0deneyimi ve yumuşak\u00ADtireler',
  'Emoji & surrogate pairs: 😀 𝄞 🇹🇷 👨‍👩‍👧‍👦 👍🏽',
  '\u0307leading-combining-mark',
];

test('countGraphemeClusters matches segmentGraphemeClusters(text).length across Turkish prose, combining marks, and emojis', () => {
  for (const sample of TURKISH_AND_UNICODE_SAMPLES) {
    const clusters = segmentGraphemeClusters(sample);
    const count = countGraphemeClusters(sample);
    assert.equal(count, clusters.length, `Mismatch for sample: ${JSON.stringify(sample)}`);
    // Verify exact codepoint preservation without NFC/NFD normalization
    assert.equal(clusters.join(''), sample);
  }
});

test('countGraphemeClusters matches segmentGraphemeClusters(text).length in fallback mode without Intl.Segmenter', () => {
  const intlRecord = Intl as unknown as { Segmenter?: unknown };
  const originalSegmenter = intlRecord.Segmenter;
  try {
    intlRecord.Segmenter = undefined;
    for (const sample of TURKISH_AND_UNICODE_SAMPLES) {
      const clusters = segmentGraphemeClusters(sample);
      const count = countGraphemeClusters(sample);
      assert.equal(count, clusters.length, `Fallback mismatch for sample: ${JSON.stringify(sample)}`);
      assert.equal(clusters.join(''), sample);
    }
    // Combining dot stays attached to base 'i' / 'I' in fallback mode
    assert.equal(countGraphemeClusters('i\u0307'), 1);
    assert.equal(countGraphemeClusters('I\u0307'), 1);
  } finally {
    intlRecord.Segmenter = originalSegmenter;
  }
});

test('wrapTextPreservingExactCharacters instantiates Intl.Segmenter at most once across repeated calls', () => {
  const intlRecord = Intl as unknown as {
    Segmenter?: new (
      locales?: string | string[],
      options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
    ) => { segment: (input: string) => Iterable<{ segment: string }> };
  };
  const OriginalSegmenter = intlRecord.Segmenter;
  assert.equal(typeof OriginalSegmenter, 'function', 'Node 22 should provide Intl.Segmenter');

  let constructions = 0;
  class SpySegmenter {
    private readonly inner: { segment: (input: string) => Iterable<{ segment: string }> };
    constructor(
      locales?: string | string[],
      options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
    ) {
      constructions += 1;
      assert.equal(locales, 'tr-TR');
      assert.deepEqual(options, { granularity: 'grapheme' });
      this.inner = new OriginalSegmenter!(locales, options);
    }
    segment(input: string) {
      return this.inner.segment(input);
    }
  }

  try {
    intlRecord.Segmenter = SpySegmenter;
    for (let i = 0; i < 20; i++) {
      const wrapped = wrapTextPreservingExactCharacters(
        'I\u0307stanbul ve Cağaloğlu matbaalarında şğüöçı İ karakterleri eksiksiz korunur.',
        22
      );
      assert.equal(
        wrapped.map((line) => line.text).join(''),
        'I\u0307stanbul ve Cağaloğlu matbaalarında şğüöçı İ karakterleri eksiksiz korunur.'
      );
      countGraphemeClusters('i\u0307nsanlık');
      segmentGraphemeClusters('şğüöçıİ');
    }
    assert.equal(constructions, 1, 'Intl.Segmenter must be instantiated lazily once per constructor');
  } finally {
    intlRecord.Segmenter = OriginalSegmenter;
  }
});

test('replacing Intl.Segmenter refreshes the cached grapheme segmenter instance', () => {
  const intlRecord = Intl as unknown as {
    Segmenter?: new (
      locales?: string | string[],
      options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
    ) => { segment: (input: string) => Iterable<{ segment: string }> };
  };
  const OriginalSegmenter = intlRecord.Segmenter;
  assert.equal(typeof OriginalSegmenter, 'function', 'Node 22 should provide Intl.Segmenter');

  let firstConstructions = 0;
  let replacementConstructions = 0;
  class FirstSegmenter {
    private readonly inner: { segment: (input: string) => Iterable<{ segment: string }> };
    constructor(
      locales?: string | string[],
      options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
    ) {
      firstConstructions += 1;
      this.inner = new OriginalSegmenter!(locales, options);
    }
    segment(input: string) {
      return this.inner.segment(input);
    }
  }
  class ReplacementSegmenter {
    private readonly inner: { segment: (input: string) => Iterable<{ segment: string }> };
    constructor(
      locales?: string | string[],
      options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
    ) {
      replacementConstructions += 1;
      this.inner = new OriginalSegmenter!(locales, options);
    }
    segment(input: string) {
      return this.inner.segment(input);
    }
  }

  try {
    intlRecord.Segmenter = FirstSegmenter;
    assert.deepEqual(segmentGraphemeClusters('i\u0307'), ['i\u0307']);
    assert.equal(firstConstructions, 1);

    intlRecord.Segmenter = ReplacementSegmenter;
    assert.deepEqual(segmentGraphemeClusters('i\u0307'), ['i\u0307']);
    assert.deepEqual(segmentGraphemeClusters('şğüöçıİ'), ['ş', 'ğ', 'ü', 'ö', 'ç', 'ı', 'İ']);
    assert.equal(replacementConstructions, 1, 'a new constructor must replace the cached instance once');
  } finally {
    intlRecord.Segmenter = OriginalSegmenter;
  }
});

test('validateExistingLinks preserves a chain longer than the JS function argument limit', () => {
  const frames = Array.from({ length: 130_000 }, (_, i): LayoutFrameGeometry => ({
    frameId: 'frame-' + i, pageIndex: i, pageId: 'page-' + i, spreadId: 'spread-' + i,
    widthPt: 220, heightPt: 110, columnCount: 1, columnGutterPt: 12,
  }));
  const links = frames.map(({ frameId }, i) => ({
    frameId,
    previousFrameId: frames[i - 1]?.frameId ?? null,
    nextFrameId: frames[i + 1]?.frameId ?? null,
  }));
  const result = validateExistingLinks(frames.reverse(), links);
  assert.equal(result.valid, true);
  assert.deepEqual(result.orderedFrameIds, links.map((link) => link.frameId));
});

test('solveOverflowLayout preserves source IDs and segment indexes for repeated identical paragraphs', () => {
  const repeatedText = 'Aynı paragraf iki farklı kaynak kimliğini korur.';
  const blocks: EditorialFlowBlock[] = [
    {
      sourceBlockId: 'repeat-a',
      orderIndex: 0,
      role: 'body',
      text: repeatedText,
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
    {
      sourceBlockId: 'repeat-b',
      orderIndex: 1,
      role: 'body',
      text: repeatedText,
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
  ];
  const result = solveOverflowLayout({
    storyId: 'story_repeated_identity',
    blocks,
    initialFrames: [{
      frameId: 'tf-repeated-identity',
      pageIndex: 0,
      pageId: 'pg-1',
      spreadId: 'sp-1',
      widthPt: 250,
      heightPt: 180,
      columnCount: 1,
      columnGutterPt: 12,
      topPt: 56,
      leftPt: 48,
      pageBoundsPt: { top: 0, left: 0, bottom: 842, right: 595 },
    }],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy: {
      allowFrameExpansion: false,
      allowPageExpansion: false,
      maxContinuationFrames: 0,
      maxContinuationPages: 0,
      targetPageBudget: 1,
      templatePageGeometry: {
        pageWidthPt: 595,
        pageHeightPt: 842,
        frameWidthPt: 250,
        frameHeightPt: 180,
        columnCount: 1,
        columnGutterPt: 12,
      },
    },
    existingTotalPageCount: 1,
  });

  assert.equal(result.status, 'fit');
  assert.deepEqual(
    result.frameAssignments.flatMap((frame) => frame.segments).map((segment) => ({
      sourceBlockId: segment.sourceBlockId,
      orderIndex: segment.orderIndex,
      segmentIndex: segment.segmentIndex,
      totalSegments: segment.totalSegments,
      text: segment.text,
    })),
    [
      { sourceBlockId: 'repeat-a', orderIndex: 0, segmentIndex: 0, totalSegments: 1, text: repeatedText },
      { sourceBlockId: 'repeat-b', orderIndex: 1, segmentIndex: 0, totalSegments: 1, text: repeatedText },
    ]
  );
});

test('Golden regression: wrapTextPreservingExactCharacters and solveOverflowLayout preserve exact lines and slot coordinates under dense obstacles', () => {
  const wrapped = wrapTextPreservingExactCharacters(
    'I\u0307stanbul’un eski matbaalarında\u00A0tipografi — şğüöçı İ ve i\u0307nce işçilik\u00ADdeneyimi.',
    24
  );
  assert.deepEqual(wrapped, [
    { text: 'I\u0307stanbul’un eski ', visualWidth: 17 },
    { text: 'matbaalarında\u00A0tipografi ', visualWidth: 24 },
    { text: '— şğüöçı İ ve i\u0307nce ', visualWidth: 19 },
    { text: 'işçilik\u00ADdeneyimi.', visualWidth: 17 },
  ]);

  const blocks: EditorialFlowBlock[] = [
    {
      sourceBlockId: 'g-headline',
      orderIndex: 0,
      role: 'headline',
      text: 'I\u0307stanbul’da Ölçülü Çoklu Çerçeve Akışı',
      styleName: 'Baslik_Ana',
      headingLevel: 1,
    },
    {
      sourceBlockId: 'g-body-1',
      orderIndex: 1,
      role: 'body',
      text: 'Cağaloğlu’ndaki atölyelerde i\u0307nce işçilik, şğüöçı İ harfleri ve noktalama işaretleri eksiksiz korunur. Uzun metinler kilitli tipografi bozulmadan bağlı çerçevelere aktarılır.',
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
    {
      sourceBlockId: 'g-quote',
      orderIndex: 2,
      role: 'pullQuote',
      text: '“Doğru satır aralığı düşüncenin sayfada nefes almasını sağlar.”',
      styleName: 'Spot_Giris',
      headingLevel: null,
    },
    {
      sourceBlockId: 'g-body-2',
      orderIndex: 3,
      role: 'body',
      text: 'Devam eden paragraflar mevcut engellerle ve ayrılmış bölgelerle çakışmadan aynı sayfada veya yeni devam sayfalarında deterministik konumlara yerleştirilir. Hiçbir karakter sessizce değişmez.',
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
  ];

  const initialFrames: LayoutFrameGeometry[] = [
    {
      frameId: 'tf-init-0',
      pageIndex: 0,
      pageId: 'pg-1',
      spreadId: 'sp-1',
      widthPt: 160,
      heightPt: 110,
      columnCount: 1,
      columnGutterPt: 12,
      topPt: 56,
      leftPt: 48,
      pageBoundsPt: { top: 0, left: 0, bottom: 842, right: 595 },
    },
  ];

  const occupiedFrames: OccupiedFrame[] = [
    { frameId: 'occ-1', pageIndex: 0, boundsPt: { top: 56, left: 220, bottom: 166, right: 380 } },
    { frameId: 'occ-2', pageIndex: 0, boundsPt: { top: 180, left: 48, bottom: 290, right: 208 } },
    { frameId: 'occ-3', pageIndex: 0, boundsPt: { top: 180, left: 220, bottom: 290, right: 540 } },
    { frameId: 'occ-4', pageIndex: 0, boundsPt: { top: 310, left: 48, bottom: 450, right: 360 } },
  ];

  const reservedRegions: ReservedRegion[] = [
    { id: 'res-1', pageIndex: 0, boundsPt: { top: 56, left: 392, bottom: 166, right: 547 } },
    { id: 'res-2', pageIndex: 0, boundsPt: { top: 470, left: 48, bottom: 780, right: 547 } },
    { id: 'res-3', pageIndex: 1, boundsPt: { top: 56, left: 48, bottom: 200, right: 547 } },
  ];

  const policy: OverflowExpansionPolicy = {
    allowFrameExpansion: true,
    allowPageExpansion: true,
    maxContinuationFrames: 12,
    maxContinuationPages: 4,
    targetPageBudget: 6,
    templatePageGeometry: {
      pageWidthPt: 595,
      pageHeightPt: 842,
      frameWidthPt: 160,
      frameHeightPt: 110,
      columnCount: 1,
      columnGutterPt: 12,
    },
  };

  const result = solveOverflowLayout({
    storyId: 'story_golden_tr',
    blocks,
    initialFrames,
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy,
    existingTotalPageCount: 1,
    occupiedFrames,
    reservedRegions,
  });

  assert.equal(result.status, 'fit');
  assert.equal(result.hasOverset, false);
  assert.equal(
    result.frameAssignments.map((f) => f.assignedText).join(''),
    blocks.map((b) => b.text).join('')
  );
  // Generated continuation on page 0 must pick the exact non-overlapping slot at (top=302, left=372)
  // matching baseline c6e644f, and subsequent overflow must skip occupied pageIndex=1 (res-3) onto pageIndex=2.
  assert.deepEqual(
    result.frameAssignments.map((f) => ({
      frameId: f.frameId,
      pageIndex: f.pageIndex,
      boundsPt: f.boundsPt,
    })),
    [
      {
        frameId: 'tf-init-0',
        pageIndex: 0,
        boundsPt: { top: 56, left: 48, bottom: 166, right: 208 },
      },
      {
        frameId: 'cont-story_5f_golden_5f_tr-frame-1',
        pageIndex: 0,
        boundsPt: { top: 302, left: 372, bottom: 412, right: 532 },
      },
      {
        frameId: 'cont-story_5f_golden_5f_tr-frame-2',
        pageIndex: 2,
        boundsPt: { top: 36, left: 36, bottom: 146, right: 196 },
      },
    ]
  );
  assert.deepEqual(result.generatedPages.map((p) => p.pageIndex), [2]);
});

test('Graph regression: analyzeStoryFlows emits deterministic diagnostics, page resolution, and uc29 orphan separation', async () => {
  const report = await inspectIdmlBuffer(await buildSyntheticIdmlBuffer('threaded-story'), {
    fileId: 'graph-regression',
    fileName: 'graph-regression.idml',
    isSampleData: true,
  });

  // Add an orphan story uc29, a cross-story link story, an ambiguous-page-assignment story,
  // and an unsupported-page-assignment story to exercise all indexed lookup paths.
  const baseStory = report.stories[0]!;
  report.stories.push(
    {
      ...baseStory,
      storyId: 'uc29',
      isActive: false,
      storyContext: 'orphan',
      referencedByFrameIds: [],
      wordCount: 2,
      editSafety: 'unsupported-read-only',
      unsupportedConstructs: [],
    },
    {
      ...baseStory,
      storyId: 'u_ambig',
      isActive: true,
      storyContext: 'document-active',
      referencedByFrameIds: ['tf_ambig_1'],
      wordCount: 2,
      editSafety: 'safe-editable',
      unsupportedConstructs: [],
    },
    {
      ...baseStory,
      storyId: 'u_unsup',
      isActive: true,
      storyContext: 'document-active',
      referencedByFrameIds: ['tf_unsup_1', 'tf_chain_1'],
      wordCount: 4,
      editSafety: 'safe-editable',
      unsupportedConstructs: [],
    }
  );

  // Duplicate pageName 'DUP' on first spread to verify pagesBySpreadAndName ambiguity handling
  const basePage = report.spreads[0]!.pages[0]!;
  report.spreads[0]!.pages.push(
    { ...basePage, pageId: 'p_dup_1', name: 'DUP' },
    { ...basePage, pageId: 'p_dup_2', name: 'DUP' }
  );

  const baseFrame = report.textFrames[0]!;
  report.textFrames.push(
    {
      ...baseFrame,
      frameId: 'tf_ambig_1',
      parentStoryId: 'u_ambig',
      spreadId: report.spreads[0]!.spreadId,
      spreadType: 'document-spread',
      pageId: undefined,
      pageName: 'DUP',
      isVisible: true,
      previousFrameId: null,
      nextFrameId: null,
      bounds: { top: 10, left: 10, bottom: 100, right: 100 },
    },
    {
      ...baseFrame,
      frameId: 'tf_unsup_1',
      parentStoryId: 'u_unsup',
      spreadId: report.spreads[0]!.spreadId,
      spreadType: 'document-spread',
      // pageId belongs to second spread -> unsupported-page-assignment
      pageId: report.spreads[1]!.pages[0]!.pageId,
      pageName: undefined,
      isVisible: true,
      previousFrameId: null,
      nextFrameId: null,
      bounds: { top: 10, left: 10, bottom: 100, right: 100 },
    }
  );

  // Verify upstream validateStoryTarget still rejects uc29 orphan story and accepts active u500
  const docContext: SemanticDocumentContext = {
    fingerprint: report.sha256,
    activeStoryIds: new Set(report.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)),
    masterOnlyStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'master-spread-only').map((s) => s.storyId)),
    knownFrameIds: new Set(report.textFrames.map((f) => f.frameId)),
    knownArchetypeIds: new Set(),
    approvedOperationIds: new Set(['op-uc29', 'op-u500']),
  };
  const makeOp = (storyId: string): EditOperation => ({
    schemaVersion: SCHEMA_VERSION,
    operationId: `op-${storyId}`,
    operation: 'replace_story_content',
    documentFingerprint: report.sha256,
    target: { storyId },
    preconditions: [],
    preserve: [],
    requiresApproval: true,
    bindingState: 'confirmed',
  });
  assert.throws(() => validateStoryTarget(makeOp('uc29'), docContext), /YETIM_OYKU_HEDEFLENDI|AKTIF_OLMAYAN_OYKU/);
  assert.equal(validateStoryTarget(makeOp('u500'), docContext).valid, true);

  const flows = analyzeStoryFlows(report);
  const byStoryId = new Map(flows.map((f) => [f.storyId, f]));

  // Active threaded chain
  const active = byStoryId.get('u500')!;
  assert.equal(active.status, 'verified-structural-chain');
  assert.deepEqual(active.orderedFrameIds, ['tf_chain_1', 'tf_chain_2', 'tf_chain_3']);
  assert.equal(active.pageAssignmentStatus, 'resolved');

  // Orphan uc29
  const orphan = byStoryId.get('uc29')!;
  assert.equal(orphan.status, 'unsupported-chain');
  assert.deepEqual(orphan.orderedFrameIds, []);
  assert.ok(orphan.diagnostics.some((d) => d.code === 'ineligible-story'));

  // Ambiguous page assignment via duplicate pageName on same spread
  const ambig = byStoryId.get('u_ambig')!;
  assert.equal(ambig.status, 'ambiguous-chain');
  assert.equal(ambig.pageAssignmentStatus, 'ambiguous');
  assert.ok(ambig.diagnostics.some((d) => d.code === 'ambiguous-page-assignment'));

  // Unsupported page assignment + cross-story link
  const unsup = byStoryId.get('u_unsup')!;
  assert.equal(unsup.status, 'unsupported-chain');
  assert.ok(unsup.diagnostics.some((d) => d.code === 'unsupported-page-assignment'));
  assert.ok(unsup.diagnostics.some((d) => d.code === 'cross-story-link'));
});
