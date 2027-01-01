import { performance } from 'node:perf_hooks';
import { verifyOrderedPdfTextCoverage } from '../packages/native-bridge/src/r05/pdf-text-coverage.ts';

export interface PdfCoverageSummaryStats {
  readonly sampleCount: number;
  readonly minMs: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly p95DistinctFromMax: boolean;
  readonly samplesMs: number[];
}

export interface PdfTextCoverageScenarioSummary {
  readonly scenario: 'zero-wrap-baseline' | 'single-hyphen-wrap' | 'multi-hyphen-wrap';
  readonly pageCount: number;
  readonly paragraphCount: number;
  readonly hyphenWrapCount: number;
  readonly matchedParagraphCount: number;
  readonly coldMs: number;
  readonly warm: PdfCoverageSummaryStats;
}

export interface PdfTextCoverageBenchmarkResult {
  readonly pageCount: number;
  readonly paragraphsPerPage: number;
  readonly paragraphCount: number;
  readonly warmRuns: number;
  readonly fixtureBuildMs: number;
  readonly zeroWrapBaseline: PdfTextCoverageScenarioSummary;
  readonly singleHyphenWrap: PdfTextCoverageScenarioSummary;
  readonly multiHyphenWrap: PdfTextCoverageScenarioSummary;
  readonly singleWrapToZeroWrapMedianRatio: number;
}

interface PdfCoverageFixture {
  readonly expectedTextParagraphs: string[];
  readonly pagesText: string[];
  readonly hyphenWrapCount: number;
}

const HYPHEN_WRAPS = ['-\n', '\u00ad\n', '\u2010\n'] as const;
const DEFAULT_PAGE_COUNT = 96;
const DEFAULT_PARAGRAPHS_PER_PAGE = 25;

function roundMs(value: number): number {
  return Number(value.toFixed(2));
}

function summarizeSamples(samples: readonly number[]): PdfCoverageSummaryStats {
  const sorted = [...samples].sort((a, b) => a - b);
  const sampleCount = sorted.length;
  const median = sorted[Math.floor(sampleCount / 2)] ?? 0;
  const p95Index = Math.min(sampleCount - 1, Math.ceil(sampleCount * 0.95) - 1);
  const p95 = sorted[Math.max(0, p95Index)] ?? 0;
  const max = sorted[sampleCount - 1] ?? 0;
  const p95Ms = roundMs(p95);
  const maxMs = roundMs(max);
  return {
    sampleCount,
    minMs: roundMs(sorted[0] ?? 0),
    medianMs: roundMs(median),
    p95Ms,
    maxMs,
    p95DistinctFromMax: p95Ms !== maxMs,
    samplesMs: samples.map(roundMs),
  };
}

function buildParagraphText(idx: number, mode: 'none' | 'single' | 'multi'): {
  expected: string;
  rendered: string;
  wrapsAdded: number;
} {
  const wrap = HYPHEN_WRAPS[idx % HYPHEN_WRAPS.length]!;
  const isTurkish = idx % 2 === 0;
  const expected = isTurkish
    ? `Bölüm ${idx + 1}: İstanbul, İzmir ve Çanakkale yayıncılık 2026-2027 dönemi I/İ/ı/i tipografi dizgisi (#${idx}).`
    : `Section ${idx + 1}: Typographic hyphenation verification across editorial columns and 2026-2027 archives (#${idx}).`;

  if (mode === 'none') {
    return { expected, rendered: expected, wrapsAdded: 0 };
  }
  if (mode === 'single') {
    if (idx !== 0) return { expected, rendered: expected, wrapsAdded: 0 };
    return { expected, rendered: expected.replace('yayıncılık', 'ya-\nyıncılık'), wrapsAdded: 1 };
  }

  const rendered = isTurkish
    ? expected.replace('yayıncılık', `ya${wrap}yıncılık`).replace('2026-2027', '2026-\n2027')
    : expected.replace('Typographic', `Typo${wrap}graphic`).replace('2026-2027', '2026-\n2027');
  return { expected, rendered, wrapsAdded: 2 };
}

export function buildHyphenatedPdfCoverageFixture(
  pageCount: number,
  paragraphsPerPage: number,
  mode: 'none' | 'single' | 'multi',
): PdfCoverageFixture {
  const expectedTextParagraphs: string[] = [];
  const pagesText: string[] = [];
  let hyphenWrapCount = 0;

  for (let p = 0; p < pageCount; p += 1) {
    const pageLines: string[] = [];
    for (let k = 0; k < paragraphsPerPage; k += 1) {
      const built = buildParagraphText(p * paragraphsPerPage + k, mode);
      expectedTextParagraphs.push(built.expected);
      pageLines.push(built.rendered);
      hyphenWrapCount += built.wrapsAdded;
    }
    pagesText.push(pageLines.join('\n'));
  }

  return { expectedTextParagraphs, pagesText, hyphenWrapCount };
}

function measureCoverageScenario(
  scenario: PdfTextCoverageScenarioSummary['scenario'],
  fixture: PdfCoverageFixture,
  warmRuns: number,
): PdfTextCoverageScenarioSummary {
  const coldStart = performance.now();
  const coldResult = verifyOrderedPdfTextCoverage({
    pagesText: fixture.pagesText,
    expectedTextParagraphs: fixture.expectedTextParagraphs,
  });
  const coldMs = roundMs(performance.now() - coldStart);

  const warmSamples: number[] = [];
  for (let run = 0; run < warmRuns; run += 1) {
    const start = performance.now();
    verifyOrderedPdfTextCoverage({
      pagesText: fixture.pagesText,
      expectedTextParagraphs: fixture.expectedTextParagraphs,
    });
    warmSamples.push(performance.now() - start);
  }

  return {
    scenario,
    pageCount: fixture.pagesText.length,
    paragraphCount: fixture.expectedTextParagraphs.length,
    hyphenWrapCount: fixture.hyphenWrapCount,
    matchedParagraphCount: coldResult.matchedParagraphCount,
    coldMs,
    warm: summarizeSamples(warmSamples),
  };
}

export function benchmarkPdfTextCoverage(
  warmRuns = 5,
  pageCount = DEFAULT_PAGE_COUNT,
  paragraphsPerPage = DEFAULT_PARAGRAPHS_PER_PAGE,
): PdfTextCoverageBenchmarkResult {
  const buildStart = performance.now();
  const zeroWrapFixture = buildHyphenatedPdfCoverageFixture(pageCount, paragraphsPerPage, 'none');
  const singleWrapFixture = buildHyphenatedPdfCoverageFixture(pageCount, paragraphsPerPage, 'single');
  const multiWrapFixture = buildHyphenatedPdfCoverageFixture(pageCount, paragraphsPerPage, 'multi');
  const fixtureBuildMs = roundMs(performance.now() - buildStart);

  const zeroWrapBaseline = measureCoverageScenario('zero-wrap-baseline', zeroWrapFixture, warmRuns);
  const singleHyphenWrap = measureCoverageScenario('single-hyphen-wrap', singleWrapFixture, warmRuns);
  const multiHyphenWrap = measureCoverageScenario('multi-hyphen-wrap', multiWrapFixture, warmRuns);
  const baseMedian = zeroWrapBaseline.warm.medianMs;
  const ratio = baseMedian > 0 ? Number((singleHyphenWrap.warm.medianMs / baseMedian).toFixed(2)) : 1;

  return {
    pageCount,
    paragraphsPerPage,
    paragraphCount: pageCount * paragraphsPerPage,
    warmRuns,
    fixtureBuildMs,
    zeroWrapBaseline,
    singleHyphenWrap,
    multiHyphenWrap,
    singleWrapToZeroWrapMedianRatio: ratio,
  };
}
