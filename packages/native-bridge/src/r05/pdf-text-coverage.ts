import {
  PDF_EXTRACTION_NORMALIZATION_CONTRACT,
  PdfProofExportError,
  type PdfTextAmbiguousMatch,
  type PdfTextCoverageResult,
  type UnexpectedPdfTextSegment,
  type VerifyOrderedPdfTextCoverageInput,
} from './contracts.ts';

interface NormalizedPageStream {
  readonly pageIndex: number;
  readonly normalizedText: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

interface MatchedParagraphSpan extends TextSpan {
  readonly paragraphIndex: number;
}

interface ExpectedParagraphIndex {
  readonly normalizedExpected: readonly string[];
  readonly expectedCounts: ReadonlyMap<string, number>;
  readonly indicesByText: ReadonlyMap<string, readonly number[]>;
}

interface DuplicatedParagraphInput {
  readonly combinedText: string;
  readonly normalizedExpected: readonly string[];
  readonly expectedCounts: ReadonlyMap<string, number>;
  readonly indicesByText: ReadonlyMap<string, readonly number[]>;
  readonly matchedSpans: readonly MatchedParagraphSpan[];
  readonly uncoveredRanges: readonly TextSpan[];
}

interface RecordTouchedPagesInput {
  readonly pageStreams: readonly NormalizedPageStream[];
  readonly startPageCursor: number;
  readonly matchStart: number;
  readonly matchEnd: number;
  readonly paragraphIndex: number;
  readonly perPageBlockIndicesRaw: number[][];
}

const WHITESPACE_CODE_UNITS = new Set<number>([
  0x20,
  0xa0,
  0x1680,
  0x2028,
  0x2029,
  0x202f,
  0x205f,
  0x3000,
  0xfeff,
]);

export function normalizePdfExtractionText(text: string): string {
  return text
    .replace(/\r\n?|\n|\u2028/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The reopened INDD establishes the anchors. Remove rendered decimal note labels
 * only where the remainder of that exact source paragraph matches in the PDF. */
export function normalizeRenderedFootnoteLabels(
  pages: readonly string[],
  sources: readonly { readonly text: string; readonly anchorsUtf16: readonly number[] }[],
): string[] {
  const patterns = sources.flatMap(({ text, anchorsUtf16 }) => {
    const anchors = [...anchorsUtf16].sort((a, b) => a - b);
    if (!anchors.length || anchors.length > 64 || new Set(anchors).size !== anchors.length ||
        anchors.some(index => !Number.isSafeInteger(index) || index < 0 || index > text.length)) return [];
    const chunks = [0, ...anchors].map((start, index) =>
      text.slice(start, anchors[index] ?? text.length).replace(/\s+/g, ' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const expected = normalizePdfExtractionText(text);
    const pattern = chunks.join(' ?[0-9]{1,6} ?').trim();
    return expected ? [{ expected, pattern: new RegExp(pattern, 'gu') }] : [];
  });
  return pages.map(page => {
    let text = normalizePdfExtractionText(page);
    for (const { expected, pattern } of patterns) text = text.replace(pattern, () => expected);
    return text;
  });
}

function isWhitespaceCodeUnit(code: number): boolean {
  return (
    WHITESPACE_CODE_UNITS.has(code) ||
    (code >= 0x09 && code <= 0x0d) ||
    (code >= 0x2000 && code <= 0x200a)
  );
}

function hasNonWhitespaceInRange(text: string, start: number, end: number): boolean {
  for (let idx = start; idx < end; idx += 1) {
    if (!isWhitespaceCodeUnit(text.charCodeAt(idx))) {
      return true;
    }
  }
  return false;
}

function buildNormalizedPageStreams(pagesText: readonly string[]): {
  readonly pageStreams: readonly NormalizedPageStream[];
  readonly combinedText: string;
} {
  const pageStreams: NormalizedPageStream[] = [];
  let combinedText = '';
  for (let pageIndex = 0; pageIndex < pagesText.length; pageIndex += 1) {
    const normalizedText = normalizePdfExtractionText(pagesText[pageIndex] ?? '');
    if (normalizedText.length === 0) continue;
    if (combinedText.length > 0) {
      combinedText += ' ';
    }
    const startOffset = combinedText.length;
    combinedText += normalizedText;
    const endOffset = combinedText.length;
    pageStreams.push({ pageIndex, normalizedText, startOffset, endOffset });
  }
  return { pageStreams, combinedText };
}

function collectUncoveredRanges(
  combinedText: string,
  matchedSpans: readonly MatchedParagraphSpan[],
): readonly TextSpan[] {
  const uncoveredRanges: TextSpan[] = [];
  const pushNonWhitespaceGap = (start: number, end: number): void => {
    if (end > start && hasNonWhitespaceInRange(combinedText, start, end)) {
      uncoveredRanges.push({ start, end });
    }
  };
  if (matchedSpans.length === 0) {
    pushNonWhitespaceGap(0, combinedText.length);
  } else {
    pushNonWhitespaceGap(0, matchedSpans[0]!.start);
    for (let k = 0; k < matchedSpans.length - 1; k += 1) {
      pushNonWhitespaceGap(matchedSpans[k]!.end, matchedSpans[k + 1]!.start);
    }
    pushNonWhitespaceGap(matchedSpans[matchedSpans.length - 1]!.end, combinedText.length);
  }
  return uncoveredRanges;
}

function hasOccurrenceInUncoveredRanges(
  combinedText: string,
  text: string,
  uncoveredRanges: readonly TextSpan[],
): boolean {
  for (const range of uncoveredRanges) {
    if (range.end - range.start < text.length) continue;
    const idx = combinedText.indexOf(text, range.start);
    if (idx !== -1 && idx + text.length <= range.end) {
      return true;
    }
  }
  return false;
}

function findDuplicatedParagraphIndices(input: DuplicatedParagraphInput): number[] {
  const {
    combinedText,
    normalizedExpected,
    expectedCounts,
    indicesByText,
    matchedSpans,
    uncoveredRanges,
  } = input;

  const matchedCountByText = new Map<string, number>();
  for (const span of matchedSpans) {
    const text = normalizedExpected[span.paragraphIndex]!;
    matchedCountByText.set(text, (matchedCountByText.get(text) ?? 0) + 1);
  }

  // Detect duplicated paragraphs only from extra occurrences in uncovered gap slices
  // (or if matchedSpans claimed more than expectedCount) — never penalizing substrings
  // inside another legitimately matched paragraph span.
  const duplicatedParagraphIndicesSet = new Set<number>();
  for (const [text, expectedCount] of expectedCounts.entries()) {
    const matchedCount = matchedCountByText.get(text) ?? 0;
    const isDuplicated =
      matchedCount > expectedCount ||
      hasOccurrenceInUncoveredRanges(combinedText, text, uncoveredRanges);
    if (isDuplicated) {
      for (const idx of indicesByText.get(text) ?? []) {
        duplicatedParagraphIndicesSet.add(idx);
      }
    }
  }
  return [...duplicatedParagraphIndicesSet].sort((a, b) => a - b);
}

function collectUnexpectedTextSegments(
  combinedText: string,
  uncoveredRanges: readonly TextSpan[],
): UnexpectedPdfTextSegment[] {
  const unexpectedTextSegments: UnexpectedPdfTextSegment[] = [];
  for (const range of uncoveredRanges) {
    const trimmed = combinedText.slice(range.start, range.end).trim();
    if (trimmed.length > 0) {
      unexpectedTextSegments.push({
        startOffset: range.start,
        endOffset: range.end,
        charLength: trimmed.length,
        preview: trimmed.slice(0, 120),
      });
    }
  }
  return unexpectedTextSegments;
}

function indexExpectedParagraphs(
  expectedTextParagraphs: readonly string[],
): ExpectedParagraphIndex {
  const expectedCounts = new Map<string, number>();
  const indicesByText = new Map<string, number[]>();
  const normalizedExpected: string[] = [];

  for (let i = 0; i < expectedTextParagraphs.length; i += 1) {
    const norm = normalizePdfExtractionText(expectedTextParagraphs[i] ?? '');
    normalizedExpected.push(norm);
    if (norm.length > 0) {
      expectedCounts.set(norm, (expectedCounts.get(norm) ?? 0) + 1);
      const list = indicesByText.get(norm) ?? [];
      list.push(i);
      indicesByText.set(norm, list);
    }
  }

  return { normalizedExpected, expectedCounts, indicesByText };
}

function recordTouchedPages(input: RecordTouchedPagesInput): {
  readonly touchedPages: number[];
  readonly nextPageCursor: number;
} {
  const { pageStreams, matchStart, matchEnd, paragraphIndex, perPageBlockIndicesRaw } = input;
  let pageCursor = input.startPageCursor;
  while (pageCursor < pageStreams.length && pageStreams[pageCursor]!.endOffset <= matchStart) {
    pageCursor += 1;
  }

  const touchedPages: number[] = [];
  for (let p = pageCursor; p < pageStreams.length; p += 1) {
    const ps = pageStreams[p]!;
    if (ps.startOffset >= matchEnd) {
      break;
    }
    if (ps.endOffset > matchStart) {
      touchedPages.push(ps.pageIndex);
      perPageBlockIndicesRaw[ps.pageIndex]!.push(paragraphIndex);
    }
  }

  return { touchedPages, nextPageCursor: pageCursor };
}

function hasAmbiguousInteriorGapAlignment(
  combinedText: string,
  expectedPara: string,
  cursor: number,
  matchStart: number,
): boolean {
  return (
    hasNonWhitespaceInRange(combinedText, cursor, matchStart) &&
    combinedText.indexOf(expectedPara, matchStart + 1) !== -1
  );
}

function matchExpectedParagraphs(input: {
  readonly combinedText: string;
  readonly pageStreams: readonly NormalizedPageStream[];
  readonly normalizedExpected: readonly string[];
  readonly pageCount: number;
}): {
  readonly matchedSpans: MatchedParagraphSpan[];
  readonly matchedParagraphCount: number;
  readonly perBlockPageIndices: number[][];
  readonly perPageBlockIndicesRaw: number[][];
  readonly missingParagraphIndices: number[];
  readonly reorderedParagraphIndices: number[];
  readonly ambiguousMatches: PdfTextAmbiguousMatch[];
} {
  const { combinedText, pageStreams, normalizedExpected, pageCount } = input;
  const perBlockPageIndices: number[][] = normalizedExpected.map(() => []);
  const perPageBlockIndicesRaw: number[][] = Array.from({ length: pageCount }, () => []);
  const missingParagraphIndices: number[] = [];
  const reorderedParagraphIndices: number[] = [];
  const ambiguousMatches: PdfTextAmbiguousMatch[] = [];
  const matchedSpans: MatchedParagraphSpan[] = [];

  let cursor = 0;
  let pageCursor = 0;
  let matchedParagraphCount = 0;

  for (let i = 0; i < normalizedExpected.length; i += 1) {
    const expectedPara = normalizedExpected[i]!;
    if (expectedPara.length === 0) {
      missingParagraphIndices.push(i);
      ambiguousMatches.push({ paragraphIndex: i, reason: 'empty-expected-paragraph' });
      continue;
    }

    const matchStart = combinedText.indexOf(expectedPara, cursor);
    if (matchStart === -1) {
      if (cursor === 0 || combinedText.indexOf(expectedPara, 0) === -1) {
        missingParagraphIndices.push(i);
      } else {
        reorderedParagraphIndices.push(i);
      }
      continue;
    }

    const lastSpan = matchedSpans[matchedSpans.length - 1];
    if (lastSpan !== undefined && matchStart < lastSpan.end) {
      ambiguousMatches.push({ paragraphIndex: i, reason: 'overlapping-match-span' });
      continue;
    }

    if (
      matchedSpans.length > 0 &&
      hasAmbiguousInteriorGapAlignment(combinedText, expectedPara, cursor, matchStart)
    ) {
      ambiguousMatches.push({
        paragraphIndex: i,
        reason: 'multiple-candidate-alignments-with-interior-gap',
      });
    }

    const matchEnd = matchStart + expectedPara.length;
    matchedSpans.push({ paragraphIndex: i, start: matchStart, end: matchEnd });
    matchedParagraphCount += 1;
    cursor = matchEnd;

    const pageMatch = recordTouchedPages({
      pageStreams,
      startPageCursor: pageCursor,
      matchStart,
      matchEnd,
      paragraphIndex: i,
      perPageBlockIndicesRaw,
    });
    pageCursor = pageMatch.nextPageCursor;
    perBlockPageIndices[i] = pageMatch.touchedPages;
  }

  return {
    matchedSpans,
    matchedParagraphCount,
    perBlockPageIndices,
    perPageBlockIndicesRaw,
    missingParagraphIndices,
    reorderedParagraphIndices,
    ambiguousMatches,
  };
}

function maskClaimedSpans(text: string, spans: readonly TextSpan[]): string {
  const chunks: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    chunks.push(text.slice(cursor, span.start), '\u0000'.repeat(span.end - span.start));
    cursor = span.end;
  }
  chunks.push(text.slice(cursor));
  return chunks.join('');
}

function matchSupplementalStreams(
  pageStreams: readonly NormalizedPageStream[],
  bodyMasked: string,
  streams: readonly (readonly string[])[],
): MatchedParagraphSpan[] {
  const claimed: MatchedParagraphSpan[] = [];
  let available = bodyMasked;
  for (const paragraphs of streams) {
    const normalizedExpected = paragraphs.map(normalizePdfExtractionText);
    const result = matchExpectedParagraphs({
      combinedText: available, pageStreams, normalizedExpected, pageCount: pageStreams.length,
    });
    if (result.missingParagraphIndices.length || result.reorderedParagraphIndices.length || result.ambiguousMatches.length) {
      throw new PdfProofExportError('PDF_TEXT_COVERAGE_FAILED', 'A supplemental Word text stream could not be matched uniquely in the rendered PDF.');
    }
    claimed.push(...result.matchedSpans);
    available = maskClaimedSpans(available, result.matchedSpans);
  }
  if (streams.flat().map(normalizePdfExtractionText).some(paragraph => available.includes(paragraph))) {
    throw new PdfProofExportError('PDF_TEXT_COVERAGE_FAILED', 'The rendered PDF contains an extra occurrence of supplemental Word text.');
  }
  return claimed;
}

export function verifyOrderedPdfTextCoverage(
  input: VerifyOrderedPdfTextCoverageInput,
  supplementalStreams: readonly (readonly string[])[] = [],
): PdfTextCoverageResult {
  const rejectUnexpectedText = input.rejectUnexpectedText ?? true;
  const { pageStreams, combinedText } = buildNormalizedPageStreams(input.pagesText);
  const { normalizedExpected, expectedCounts, indicesByText } = indexExpectedParagraphs(
    input.expectedTextParagraphs,
  );

  const matchResult = matchExpectedParagraphs({
    combinedText,
    pageStreams,
    normalizedExpected,
    pageCount: input.pagesText.length,
  });

  const supplementalSpans = supplementalStreams.length === 0 ? [] : matchSupplementalStreams(
    pageStreams, maskClaimedSpans(combinedText, matchResult.matchedSpans), supplementalStreams,
  );
  const occupied = [...matchResult.matchedSpans, ...supplementalSpans].sort((a, b) => a.start - b.start);
  const uncoveredRanges = collectUncoveredRanges(combinedText, occupied);
  const duplicatedParagraphIndices = findDuplicatedParagraphIndices({
    combinedText,
    normalizedExpected,
    expectedCounts,
    indicesByText,
    matchedSpans: matchResult.matchedSpans,
    uncoveredRanges,
  });
  const unexpectedTextSegments = rejectUnexpectedText
    ? collectUnexpectedTextSegments(combinedText, uncoveredRanges)
    : [];

  const violationLists = [
    matchResult.missingParagraphIndices,
    matchResult.reorderedParagraphIndices,
    duplicatedParagraphIndices,
    unexpectedTextSegments,
    matchResult.ambiguousMatches,
  ];
  if (violationLists.some((list) => list.length > 0)) {
    throw new PdfProofExportError(
      'PDF_TEXT_COVERAGE_FAILED',
      `Exported PDF ordered text coverage failed: missing=[${matchResult.missingParagraphIndices.join(', ')}], reordered=[${matchResult.reorderedParagraphIndices.join(', ')}], duplicated=[${duplicatedParagraphIndices.join(', ')}], unexpectedCount=${unexpectedTextSegments.length}, ambiguousCount=${matchResult.ambiguousMatches.length}.`,
    );
  }

  return {
    normalizationContract: PDF_EXTRACTION_NORMALIZATION_CONTRACT,
    matchedParagraphCount: matchResult.matchedParagraphCount,
    perBlockPageIndices: matchResult.perBlockPageIndices,
    perPageBlockIndices: matchResult.perPageBlockIndicesRaw,
    missingParagraphIndices: matchResult.missingParagraphIndices,
    reorderedParagraphIndices: matchResult.reorderedParagraphIndices,
    duplicatedParagraphIndices,
    unexpectedTextSegments,
    ambiguousMatches: matchResult.ambiguousMatches,
  };
}
