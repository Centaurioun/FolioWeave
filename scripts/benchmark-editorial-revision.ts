import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { extractStoryParagraphsFromXml } from '../packages/idml-core/src/composer/index.ts';
import {
  escapeXmlText,
  patchStoryParagraphs,
  type RetouchEditRecord,
  type RetouchPreservedRecord,
} from '../src/server/production/neon106/retouched-layout-helpers.ts';
import {
  alignStory,
  computeThreeWayEditorialMerge,
  type ThreeWayRetouchedParagraph,
  type ThreeWaySourceBlock,
} from '../src/server/production/revision-alignment.ts';

export interface EditorialRevisionStageStats {
  readonly sampleCount: number;
  readonly minMs: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly p95DistinctFromMax: boolean;
  readonly samplesMs: number[];
}

export interface EditorialRevisionMemoryStats {
  readonly coldRssBytes: number;
  readonly coldHeapUsedBytes: number;
  readonly maxObservedAfterStageRssBytes: number;
  readonly maxObservedAfterStageHeapUsedBytes: number;
}

export interface EditorialRevisionStageMetrics {
  readonly coldMs: number;
  readonly warm: EditorialRevisionStageStats;
  readonly memory: EditorialRevisionMemoryStats;
}

export interface EditorialRevisionBenchmarkOptions {
  readonly warmRuns?: number;
  readonly patchParagraphCount?: number;
  readonly patchEditCount?: number;
  readonly patchFillerBytesPerParagraph?: number;
  readonly mergeParagraphCount?: number;
  readonly alignParagraphCount?: number;
  readonly alignInsertedCount?: number;
}

export interface EditorialRevisionBenchmarkResult {
  readonly warmRuns: number;
  readonly fixtureBuildMs: number;
  readonly storyPatch: EditorialRevisionStageMetrics & {
    readonly storyXmlBytes: number;
    readonly paragraphCount: number;
    readonly editCount: number;
    readonly patchedSha256: string;
  };
  readonly threeWayMerge: EditorialRevisionStageMetrics & {
    readonly paragraphCount: number;
    readonly selectiveEditCount: number;
    readonly layoutRetouchCount: number;
    readonly mergeDigest: string;
  };
  readonly storyAlign: EditorialRevisionStageMetrics & {
    readonly retainedCount: number;
    readonly insertedCount: number;
    readonly alignedSha256: string;
  };
}

const TURKISH_PHRASES: readonly string[] = Object.freeze([
  'İstanbul & İzmir çağdaş tipografi ölçüsü <özel>',
  'Iğdır ve Şanlıurfa mimarlık sütun boşluğu dengesi',
  'Öğünçlü öykü çerçevesi harf aralığı & okunaklılık',
  'Üsküdar kültür yayını tasarım sayfa akışı > inceleme',
]);

const SPAN_RE = /<ParagraphStyleRange(?:\s[^<>]*)?>[\s\S]*?<\/ParagraphStyleRange>/g;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function summarizeSamples(samples: readonly number[]): EditorialRevisionStageStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
  const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  const p95Ms = round2(sorted[p95Idx]!);
  const maxMs = round2(sorted[sorted.length - 1]!);
  return {
    sampleCount: samples.length,
    minMs: round2(sorted[0]!),
    medianMs: round2(median),
    p95Ms,
    maxMs,
    p95DistinctFromMax: p95Ms !== maxMs,
    samplesMs: samples.map(round2),
  };
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeBlock(text: string, styleName = 'Govde') {
  return {
    kind: 'paragraph',
    styleName,
    text,
    codePointCount: Array.from(text).length,
    fieldReferences: [] as unknown[],
    hyperlinks: [] as unknown[],
    revisions: [] as unknown[],
    media: [] as unknown[],
    noteReferences: [] as unknown[],
    unsupportedConstructs: [] as unknown[],
    runs: [{ text, formatting: { font: 'Minion Pro', size: 10 } }],
  };
}

function buildTurkishFiller(targetBytes: number): string {
  if (targetBytes <= 0) return '';
  const unit = 'Çağdaş İstanbul & İzmir tipografi ölçümü; ığşçöü İI. ';
  const unitBytes = Buffer.byteLength(unit, 'utf8');
  const repeats = Math.max(1, Math.ceil(targetBytes / unitBytes));
  return unit.repeat(repeats);
}

function buildPatchFixture(paragraphCount: number, editCount: number, fillerBytes: number) {
  const filler = buildTurkishFiller(fillerBytes);
  const beforeBlocks = [];
  const afterBlocks = [];
  const ranges: string[] = [];

  for (let i = 0; i < paragraphCount; i++) {
    const phrase = TURKISH_PHRASES[i % TURKISH_PHRASES.length]!;
    const shouldEdit = i < editCount;
    const beforeText = shouldEdit
      ? `Paragraf ${i + 1}: ${phrase}.`
      : `Paragraf ${i + 1}: ${phrase}. ${filler}`;
    const afterText = shouldEdit
      ? `Paragraf ${i + 1} [Güncellendi]: ${phrase} — İ/ı/ğ/ş/ç/ö/ü.`
      : beforeText;
    beforeBlocks.push(makeBlock(beforeText));
    afterBlocks.push(makeBlock(afterText));
    const br = i < paragraphCount - 1 ? '<Br/>' : '';
    ranges.push(
      `<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde">` +
        `<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">` +
        `<Content>${escapeXmlText(beforeText)}</Content>${br}` +
        `</CharacterStyleRange></ParagraphStyleRange>`,
    );
  }

  const xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">` +
    `<Story Self="u100" StoryTitle="SyntheticTurkishStory">${ranges.join('')}</Story></idPkg:Story>`;
  const current = extractStoryParagraphsFromXml(xml);
  const spans = [...xml.matchAll(SPAN_RE)];
  return { xml, beforeBlocks, afterBlocks, current, spans };
}

function buildThreeWayFixture(paragraphCount: number) {
  const original: ThreeWaySourceBlock[] = [];
  const revised: ThreeWaySourceBlock[] = [];
  const baseline: ThreeWayRetouchedParagraph[] = [];
  const retouched: ThreeWayRetouchedParagraph[] = [];

  for (let i = 0; i < paragraphCount; i++) {
    const phrase = TURKISH_PHRASES[i % TURKISH_PHRASES.length]!;
    const text = `Bölüm ${i + 1}: ${phrase}.`;
    const isWordEdit = i % 10 === 1;
    const isStyleRetouch = i % 10 === 2;
    original.push({ sourceBlockId: `b-${i}`, orderIndex: i, kind: 'paragraph', text, styleName: 'Govde' });
    revised.push({
      sourceBlockId: `b-${i}`,
      orderIndex: i,
      kind: 'paragraph',
      text: isWordEdit ? `Bölüm ${i + 1} [Revize]: ${phrase}.` : text,
      styleName: 'Govde',
    });
    baseline.push({ paragraphIndex: i, text, styleName: 'Govde', pointSize: 10, tracking: 0 });
    retouched.push({
      paragraphIndex: i,
      text,
      styleName: isStyleRetouch ? 'GovdeDar' : 'Govde',
      pointSize: isStyleRetouch ? 9.5 : 10,
      tracking: isStyleRetouch ? -5 : 0,
    });
  }
  return { original, revised, baseline, retouched };
}

function buildAlignFixture(retainedCount: number, insertedCount: number) {
  const before = [];
  const after = [];
  const ranges: string[] = [];

  for (let i = 0; i < retainedCount; i++) {
    const phrase = TURKISH_PHRASES[i % TURKISH_PHRASES.length]!;
    const text = `Hizalı paragraf ${i + 1}: ${phrase}.`;
    const block = { text, styleName: 'Govde', runs: [{ text, formatting: { size: 10 } }] };
    before.push(block);
    after.push(block);
    const br = i < retainedCount - 1 ? '<Br/>' : '';
    ranges.push(
      `<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde">` +
        `<CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">` +
        `<Content>${escapeXmlText(text)}</Content>${br}` +
        `</CharacterStyleRange></ParagraphStyleRange>`,
    );
  }
  for (let j = 0; j < insertedCount; j++) {
    const text = `Yeni eklenen paragraf ${j + 1}: İstanbul & Şanlıurfa ölçüsü.`;
    after.push({ text, styleName: 'Govde', runs: [{ text, formatting: { size: 10 } }] });
  }

  const xml = `<Story Self="u200">${ranges.join('')}</Story>`;
  const current = extractStoryParagraphsFromXml(xml);
  const spans = [...xml.matchAll(SPAN_RE)];
  return { xml, before, after, current, spans };
}

function measureStage<T>(warmRuns: number, runOnce: () => T): {
  metrics: EditorialRevisionStageMetrics;
  lastResult: T;
} {
  const tCold = performance.now();
  let lastResult = runOnce();
  const coldMs = round2(performance.now() - tCold);
  const coldMem = process.memoryUsage();
  let maxRss = coldMem.rss;
  let maxHeap = coldMem.heapUsed;

  const warmSamples: number[] = [];
  for (let i = 0; i < warmRuns; i++) {
    const t0 = performance.now();
    lastResult = runOnce();
    warmSamples.push(performance.now() - t0);
    const mem = process.memoryUsage();
    if (mem.rss > maxRss) maxRss = mem.rss;
    if (mem.heapUsed > maxHeap) maxHeap = mem.heapUsed;
  }

  return {
    metrics: {
      coldMs,
      warm: summarizeSamples(warmSamples),
      memory: {
        coldRssBytes: coldMem.rss,
        coldHeapUsedBytes: coldMem.heapUsed,
        maxObservedAfterStageRssBytes: maxRss,
        maxObservedAfterStageHeapUsedBytes: maxHeap,
      },
    },
    lastResult,
  };
}

export function benchmarkEditorialRevision(
  options: EditorialRevisionBenchmarkOptions = {},
): EditorialRevisionBenchmarkResult {
  const warmRuns = options.warmRuns ?? 3;
  const patchParagraphCount = options.patchParagraphCount ?? 1000;
  const patchEditCount = options.patchEditCount ?? 500;
  const patchFillerBytes = options.patchFillerBytesPerParagraph ?? 16000;
  const mergeParagraphCount = options.mergeParagraphCount ?? 5000;
  const alignParagraphCount = options.alignParagraphCount ?? 400;
  const alignInsertedCount = options.alignInsertedCount ?? 100;

  const tFixture = performance.now();
  const patchFixture = buildPatchFixture(patchParagraphCount, patchEditCount, patchFillerBytes);
  const mergeFixture = buildThreeWayFixture(mergeParagraphCount);
  const alignFixture = buildAlignFixture(alignParagraphCount, alignInsertedCount);
  const fixtureBuildMs = round2(performance.now() - tFixture);

  const patchRun = measureStage(warmRuns, () => {
    const edits: RetouchEditRecord[] = [];
    const preserved: RetouchPreservedRecord[] = [];
    const res = patchStoryParagraphs({
      ...patchFixture,
      position: 1,
      localReview: false,
      edits,
      preserved,
      reviewBytes: 0,
    });
    return { xml: res.xml, editCount: edits.length };
  });

  const mergeRun = measureStage(warmRuns, () =>
    computeThreeWayEditorialMerge({
      original: mergeFixture.original,
      revised: mergeFixture.revised,
      baseline: mergeFixture.baseline,
      retouched: mergeFixture.retouched,
    }),
  );

  const alignRun = measureStage(warmRuns, () => {
    const edits: RetouchEditRecord[] = [];
    const preserved: RetouchPreservedRecord[] = [];
    return alignStory({
      ...alignFixture,
      position: 1,
      localReview: false,
      edits,
      preserved,
      reviewBytes: 0,
    });
  });

  return {
    warmRuns,
    fixtureBuildMs,
    storyPatch: {
      ...patchRun.metrics,
      storyXmlBytes: Buffer.byteLength(patchFixture.xml, 'utf8'),
      paragraphCount: patchParagraphCount,
      editCount: patchRun.lastResult.editCount,
      patchedSha256: sha256Text(patchRun.lastResult.xml),
    },
    threeWayMerge: {
      ...mergeRun.metrics,
      paragraphCount: mergeParagraphCount,
      selectiveEditCount: mergeRun.lastResult.selectiveEdits.length,
      layoutRetouchCount: mergeRun.lastResult.counts.layoutOnlyRetouch,
      mergeDigest: mergeRun.lastResult.mergeDigest,
    },
    storyAlign: {
      ...alignRun.metrics,
      retainedCount: alignParagraphCount,
      insertedCount: alignInsertedCount,
      alignedSha256: sha256Text(alignRun.lastResult.xml),
    },
  };
}
