import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  PageObstacleIndex,
  SPATIAL_GRID_GEOMETRY_EPS,
  UniformSpatialGrid2D,
  analyzeStoryFlows,
  countGraphemeClusters,
  hasAabbOverlap,
  segmentGraphemeClusters,
  solveOverflowLayout,
  wrapTextPreservingExactCharacters,
  type BoundsPt,
  type EditorialFlowBlock,
  type LayoutFrameGeometry,
  type OccupiedFrame,
  type OverflowExpansionPolicy,
  type ReservedRegion,
  type TypographyLockSpec,
} from '../packages/story-flow/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 1. Property tests: UniformSpatialGrid2D vs brute-force hasAabbOverlap
// ---------------------------------------------------------------------------
test('Spatial grid property: matches brute-force hasAabbOverlap across randomized rectangles and cell sizes', () => {
  const rng = createMulberry32(20261224);

  for (const cellSize of [16, 36, 72, 128]) {
    const grid = new UniformSpatialGrid2D(cellSize);
    const obstacles: BoundsPt[] = [];

    for (let i = 0; i < 80; i++) {
      const left = (rng() - 0.1) * 700;
      const top = (rng() - 0.1) * 900;
      const width = 5 + rng() * 140;
      const height = 5 + rng() * 140;
      const rect: BoundsPt = {
        top,
        left,
        bottom: top + height,
        right: left + width,
      };
      obstacles.push(rect);
      grid.insert(rect);
    }

    // Include one huge rectangle that triggers the large-item fallback list
    const hugeRect: BoundsPt = { top: -50000, left: -50000, bottom: -49900, right: 50000 };
    obstacles.push(hugeRect);
    grid.insert(hugeRect);

    for (let q = 0; q < 500; q++) {
      const left = (rng() - 0.15) * 750;
      const top = (rng() - 0.15) * 950;
      const width = 1 + rng() * 180;
      const height = 1 + rng() * 180;
      const candidate: BoundsPt = {
        top,
        left,
        bottom: top + height,
        right: left + width,
      };

      const brute = obstacles.some((obs) => hasAabbOverlap(candidate, obs, SPATIAL_GRID_GEOMETRY_EPS));
      const indexed = grid.hasOverlap(candidate, SPATIAL_GRID_GEOMETRY_EPS);
      assert.equal(
        indexed,
        brute,
        `Mismatch at cellSize=${cellSize}, q=${q}, candidate=${JSON.stringify(candidate)}`
      );
    }
  }
});

test('Spatial grid property: conservative boundary inclusion on exact cell boundaries and touching edges', () => {
  const cellSize = 72;
  const grid = new UniformSpatialGrid2D(cellSize);
  const obstacles: BoundsPt[] = [
    // Exact cell boundary edges at 72, 144, 216
    { top: 72, left: 72, bottom: 144, right: 144 },
    { top: 144, left: 144, bottom: 216, right: 216 },
    // Near-boundary fractional box
    { top: 72 - 5e-7, left: 216 - 5e-7, bottom: 144 + 5e-7, right: 288 + 5e-7 },
  ];
  for (const obs of obstacles) {
    grid.insert(obs);
  }

  const probes: BoundsPt[] = [
    // Strictly touching on right edge (no overlap with eps = 1e-6)
    { top: 72, left: 144, bottom: 144, right: 216 },
    // Strictly touching on bottom edge
    { top: 144, left: 72, bottom: 216, right: 144 },
    // Overlapping by 2e-6 across cell boundary (must detect overlap)
    { top: 72, left: 144 - 2e-6, bottom: 144, right: 216 },
    // Overlapping by 0.5e-6 (< eps, must NOT detect overlap)
    { top: 72, left: 144 - 5e-7, bottom: 144, right: 216 },
    // Overlapping near-boundary fractional box
    { top: 144, left: 216, bottom: 150, right: 220 },
    // Negative-coordinate non-overlapping
    { top: -72, left: -72, bottom: 0, right: 0 },
  ];

  for (const probe of probes) {
    for (const eps of [SPATIAL_GRID_GEOMETRY_EPS, 0, -1e-6]) {
      const brute = obstacles.some((obs) => hasAabbOverlap(probe, obs, eps));
      const indexed = grid.hasOverlap(probe, eps);
      assert.equal(
        indexed,
        brute,
        `Boundary mismatch for probe=${JSON.stringify(probe)}, eps=${eps}`
      );
    }
  }
});

test('PageObstacleIndex maintains per-page grids and occupied page indices accurately', () => {
  const index = new PageObstacleIndex(72);
  index.addObstacle(0, { top: 36, left: 36, bottom: 136, right: 136 });
  index.addObstacle(2, { top: 200, left: 200, bottom: 300, right: 300 });

  assert.deepEqual([...index.getOccupiedPageIndices()].sort((a, b) => a - b), [0, 2]);
  assert.equal(index.getObstaclesOnPage(0).length, 1);
  assert.equal(index.getObstaclesOnPage(1).length, 0);
  assert.equal(index.getGridForPage(1), undefined);
  assert.equal(
    index.getGridForPage(0)?.hasOverlap({ top: 50, left: 50, bottom: 80, right: 80 }),
    true
  );
  assert.equal(
    index.getGridForPage(0)?.hasOverlap({ top: 136, left: 36, bottom: 200, right: 136 }),
    false
  );
});

// ---------------------------------------------------------------------------
// 2. Grapheme counter & Turkish tr-TR exact preservation
// ---------------------------------------------------------------------------
test('countGraphemeClusters matches segmentGraphemeClusters().length on Turkish tr-TR and Unicode strings', () => {
  const samples = [
    '',
    'İstanbul',
    'I\u0307stanbul',
    'i\u0307nsanlık',
    'ğüşöçıİÇÖŞÜĞ',
    'Okur\u00A0deneyimi — yumuşak\u00ADtire',
    'a\u0301\u0308b\u0327',
    '😀🇹🇷👩‍👩‍👧‍👦',
    '  çift  boşluk\t\r\n',
  ];

  for (const sample of samples) {
    assert.equal(
      countGraphemeClusters(sample),
      segmentGraphemeClusters(sample).length,
      `Grapheme count mismatch for ${JSON.stringify(sample)}`
    );
  }
});

test('wrapTextPreservingExactCharacters preserves exact Turkish codepoints without normalization', () => {
  const text = '  I\u0307stanbul’un  ğ, ş, ı, İ, ö, ü, ç harfleri\u00A0korunur\u00ADdaima.\r\nİkinci satır  ';
  for (const width of [4, 12, 25, 80]) {
    const lines = wrapTextPreservingExactCharacters(text, width);
    assert.equal(lines.map((l) => l.text).join(''), text);
    assert.equal(lines.some((l) => l.text.includes('I\u0307')), true);
  }
});

// ---------------------------------------------------------------------------
// 3. Dense-obstacle overflow solver & memoized block measurement regression
// ---------------------------------------------------------------------------
function buildDenseObstacleTestBlocks(): EditorialFlowBlock[] {
  return [
    {
      sourceBlockId: 'b1',
      orderIndex: 0,
      role: 'headline',
      text: 'İstanbul’un Yoğun Görselli Dergi Sayfalarında Akış',
      styleName: 'Baslik_Ana',
      headingLevel: 1,
    },
    {
      sourceBlockId: 'b2',
      orderIndex: 1,
      role: 'byline',
      text: 'Çağla Şahin — I\u0307stanbul Dosyası',
      styleName: 'Spot_Giris',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b3',
      orderIndex: 2,
      role: 'body',
      text: 'Iğdır’dan İzmir’e uzanan bu metin, çok sayıda kesit ve ayrılmış bölge arasında çakışmadan akmalıdır. '.repeat(8),
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b4',
      orderIndex: 3,
      role: 'pullQuote',
      text: '“Ölçülü tipografi ve 2D uzamsal ızgara ile hiçbir karakter kaybolmaz.”',
      styleName: 'Spot_Giris',
      headingLevel: null,
    },
    {
      sourceBlockId: 'b5',
      orderIndex: 4,
      role: 'heading',
      text: 'İkinci Bölüm: Tekrarlı Genişlik Ölçümleri',
      styleName: 'Baslik_Ana',
      headingLevel: 2,
    },
    {
      sourceBlockId: 'b6',
      orderIndex: 5,
      role: 'body',
      text: 'Okur\u00A0deneyimi için noktalama işaretleri ve Türkçe karakterler (ğüşöçıİ) birebir korunur. '.repeat(12),
      styleName: 'Govde_Metin',
      headingLevel: null,
    },
  ];
}

function buildDensePageObstacles(): {
  occupiedFrames: OccupiedFrame[];
  reservedRegions: ReservedRegion[];
} {
  const occupiedFrames: OccupiedFrame[] = [];
  const reservedRegions: ReservedRegion[] = [];
  for (let i = 0; i < 50; i++) {
    const col = i % 10;
    const row = Math.floor(i / 10);
    const boundsPt: BoundsPt = {
      top: 40 + row * 30,
      left: 220 + col * 36,
      bottom: 64 + row * 30,
      right: 252 + col * 36,
    };
    if (i % 2 === 0) {
      occupiedFrames.push({ frameId: `occ-${i}`, pageIndex: 0, boundsPt });
    } else {
      reservedRegions.push({ id: `res-${i}`, pageIndex: 0, boundsPt, locked: true });
    }
  }
  return { occupiedFrames, reservedRegions };
}

function assertFrameAvoidsAllObstacles(
  frameId: string,
  frameBounds: BoundsPt,
  obstacles: readonly BoundsPt[]
): void {
  for (const obs of obstacles) {
    assert.equal(hasAabbOverlap(frameBounds, obs), false, `Generated frame ${frameId} overlapped obstacle`);
  }
}

function assertGeneratedFramesNonOverlapping(
  generatedFrames: readonly LayoutFrameGeometry[],
  initialObstacles: readonly BoundsPt[]
): void {
  const accumulated = [...initialObstacles];
  for (const frame of generatedFrames) {
    const frameBounds: BoundsPt = {
      top: frame.topPt!,
      left: frame.leftPt!,
      bottom: frame.topPt! + frame.heightPt,
      right: frame.leftPt! + frame.widthPt,
    };
    assertFrameAvoidsAllObstacles(frame.frameId, frameBounds, accumulated);
    accumulated.push(frameBounds);
  }
}

test('solveOverflowLayout handles dense (50 obstacles/page) spreads with pullQuote and keepWithNext probes deterministically', () => {
  const blocks = buildDenseObstacleTestBlocks();
  const { occupiedFrames, reservedRegions } = buildDensePageObstacles();

  const initialFrames: LayoutFrameGeometry[] = [
    {
      frameId: 'tf-0',
      pageIndex: 0,
      pageId: 'p1',
      spreadId: 'sp1',
      widthPt: 160,
      heightPt: 160,
      columnCount: 1,
      columnGutterPt: 12,
      topPt: 36,
      leftPt: 36,
      pageBoundsPt: { top: 0, left: 0, bottom: 842, right: 640 },
    },
  ];

  const policy: OverflowExpansionPolicy = {
    allowFrameExpansion: true,
    allowPageExpansion: true,
    maxContinuationFrames: 12,
    maxContinuationPages: 6,
    targetPageBudget: 8,
    templatePageGeometry: {
      pageWidthPt: 640,
      pageHeightPt: 842,
      frameWidthPt: 160,
      frameHeightPt: 160,
      columnCount: 1,
      columnGutterPt: 12,
    },
  };

  const runInput = {
    storyId: 'dense-story-1',
    blocks,
    initialFrames,
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy,
    occupiedFrames,
    reservedRegions,
  };
  const run1 = solveOverflowLayout(runInput);
  const run2 = solveOverflowLayout(runInput);

  assert.equal(run1.status, 'fit');
  assert.equal(run1.fidelityCheck.exactMatch, true);
  assert.deepEqual(run1, run2);

  // Verify no generated frame on page 0 overlaps any obstacle or initial frame
  const allObstaclesP0: BoundsPt[] = [
    { top: 36, left: 36, bottom: 196, right: 196 },
    ...occupiedFrames.map((o) => o.boundsPt),
    ...reservedRegions.map((r) => r.boundsPt),
  ];
  const genOnP0 = run1.generatedFrames.filter((f) => f.pageIndex === 0);
  assertGeneratedFramesNonOverlapping(genOnP0, allObstaclesP0);
});

// ---------------------------------------------------------------------------
// 4. Graph regression: analyzeStoryFlows active vs orphan (uc29) & determinism
// ---------------------------------------------------------------------------
test('analyzeStoryFlows preserves exact diagnostics and active vs orphan (uc29) handling across multi-story reports', async () => {
  const report = await inspectIdmlBuffer(await buildSyntheticIdmlBuffer('threaded-story'), {
    fileId: 'graph-reg',
    fileName: 'threaded-story.idml',
    isSampleData: true,
  });

  // Add an orphan uc29 story to verify active vs orphan handling
  report.stories.push({
    ...report.stories[0],
    storyId: 'uc29',
    filePath: 'Stories/Story_uc29.xml',
    isActive: false,
    storyContext: 'orphan',
    referencedByFrameIds: [],
    editSafety: 'unsupported-read-only',
    unsupportedConstructs: [],
    paragraphCount: 1,
    characterCount: 10,
    wordCount: 1,
    sampleExcerpt: 'Yetim',
  });

  const flowsA = analyzeStoryFlows(report);
  const flowsB = analyzeStoryFlows(report);
  assert.equal(JSON.stringify(flowsA), JSON.stringify(flowsB));

  const active = flowsA.find((f) => f.storyId === 'u500');
  const orphan = flowsA.find((f) => f.storyId === 'uc29');
  assert.ok(active);
  assert.ok(orphan);
  assert.equal(active.status, 'verified-structural-chain');
  assert.deepEqual(active.orderedFrameIds, ['tf_chain_1', 'tf_chain_2', 'tf_chain_3']);
  assert.equal(orphan.status, 'unsupported-chain');
  assert.deepEqual(orphan.orderedFrameIds, []);
  assert.ok(orphan.diagnostics.some((d) => d.code === 'ineligible-story'));
});

// ---------------------------------------------------------------------------
// 5. Memory hygiene & cross-run isolation of per-run memoization
// ---------------------------------------------------------------------------
test('solveOverflowLayout per-run memoization does not leak across invocations or retain caller inputs', async () => {
  const makeBlocks = (label: string): EditorialFlowBlock[] => [
    {
      sourceBlockId: 'b-quote',
      orderIndex: 0,
      role: 'pullQuote',
      text: `${label}: Çağdaş dergi tasarımında satır uzunluğu tipografiye bağlıdır.`,
      styleName: 'Spot_Giris',
      headingLevel: null,
    },
  ];

  const frame: LayoutFrameGeometry = {
    frameId: 'tf-hygiene',
    pageIndex: 0,
    pageId: 'p1',
    spreadId: 'sp1',
    widthPt: 200,
    heightPt: 200,
    columnCount: 1,
    columnGutterPt: 12,
  };
  const policy: OverflowExpansionPolicy = {
    allowFrameExpansion: false,
    allowPageExpansion: false,
    maxContinuationFrames: 0,
    maxContinuationPages: 0,
    targetPageBudget: 1,
    templatePageGeometry: {
      pageWidthPt: 595,
      pageHeightPt: 842,
      frameWidthPt: 200,
      frameHeightPt: 200,
      columnCount: 1,
      columnGutterPt: 12,
    },
  };

  const compactTypography: TypographyLockSpec = {
    ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    fontSizePt: 8,
    leadingPt: 10,
  };
  const largeTypography: TypographyLockSpec = {
    ...DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    fontSizePt: 16,
    leadingPt: 22,
  };

  const rCompact = solveOverflowLayout({
    storyId: 'hygiene-story',
    blocks: makeBlocks('Deneme'),
    initialFrames: [frame],
    typography: compactTypography,
    policy,
  });
  const rLarge = solveOverflowLayout({
    storyId: 'hygiene-story',
    blocks: makeBlocks('Deneme'),
    initialFrames: [frame],
    typography: largeTypography,
    policy,
  });

  assert.equal(rCompact.status, 'fit');
  assert.equal(rLarge.status, 'fit');
  assert.ok(
    rLarge.frameAssignments[0].usedLines > rCompact.frameAssignments[0].usedLines,
    'Larger typography must produce more wrapped lines without stale cache hits'
  );

  // If GC is exposed (e.g. node --expose-gc), verify caller block objects are collectible after return
  let weakBlockRef: WeakRef<EditorialFlowBlock> | null = null;
  (() => {
    const ephemeralBlock: EditorialFlowBlock = {
      sourceBlockId: 'ephemeral-1',
      orderIndex: 0,
      role: 'body',
      text: 'Geçici metin bloğu bellek hijyeni testi için kullanılır. '.repeat(3),
      styleName: 'Govde_Metin',
      headingLevel: null,
    };
    weakBlockRef = new WeakRef(ephemeralBlock);
    const res = solveOverflowLayout({
      storyId: 'hygiene-gc',
      blocks: [ephemeralBlock],
      initialFrames: [frame],
      typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      policy,
    });
    assert.equal(res.status, 'fit');
  })();

  const maybeGc = (globalThis as { gc?: () => void }).gc;
  if (typeof maybeGc === 'function') {
    // Allow WeakRef liveness guarantee for the current turn to end before GC
    await new Promise((resolve) => setTimeout(resolve, 0));
    maybeGc();
    await new Promise((resolve) => setTimeout(resolve, 0));
    maybeGc();
    assert.equal(
      weakBlockRef!.deref(),
      undefined,
      'Ephemeral block input should be garbage-collected after solveOverflowLayout returns'
    );
  }
});
