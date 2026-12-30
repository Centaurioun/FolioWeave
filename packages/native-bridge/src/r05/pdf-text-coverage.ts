import {
  PDF_EXTRACTION_NORMALIZATION_CONTRACT,
  PdfProofExportError,
  type PdfTextAmbiguousMatch,
  type PdfTextCoverageResult,
  type UnexpectedPdfTextSegment,
  type VerifyOrderedPdfTextCoverageInput,
} from './contracts.ts';

const PREFIX_ANCHOR_LENGTH = 4;

interface NormalizedPageStream {
  readonly pageIndex: number;
  readonly normalizedText: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

interface MatchedParagraphSpan {
  readonly paragraphIndex: number;
  readonly start: number;
  readonly end: number;
}

interface NonWhitespaceUncoveredRange {
  readonly start: number;
  readonly end: number;
  readonly trimmed: string;
}

interface UncoveredRangesSummary {
  readonly ranges: readonly NonWhitespaceUncoveredRange[];
  readonly maxRangeLength: number;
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
  readonly prefixIndex: ReadonlyMap<string, readonly number[]>;
  readonly missingTextSet: ReadonlySet<string>;
  readonly matchedSpans: readonly MatchedParagraphSpan[];
  readonly uncoveredSummary: UncoveredRangesSummary;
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

function lowerBound(sortedOffsets: readonly number[], target: number): number {
  let lo = 0;
  let hi = sortedOffsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedOffsets[mid]! < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function matchesAtOffset(
  combinedText: string,
  needle: string,
  pos: number,
  midOffset: number,
  midCode: number,
  lastOffset: number,
  lastCode: number,
): boolean {
  return (
    combinedText.charCodeAt(pos + lastOffset) === lastCode &&
    combinedText.charCodeAt(pos + midOffset) === midCode &&
    combinedText.startsWith(needle, pos)
  );
}

function findExactMatchFrom(
  combinedText: string,
  needle: string,
  offsets: readonly number[],
  minPos: number,
  maxEnd: number = combinedText.length,
): number {
  const needleLen = needle.length;
  const maxStart = maxEnd - needleLen;
  if (minPos > maxStart) {
    return -1;
  }
  const lastOffset = needleLen - 1;
  const lastCode = needle.charCodeAt(lastOffset);
  const midOffset = needleLen >>> 1;
  const midCode = needle.charCodeAt(midOffset);

  let idx = lowerBound(offsets, minPos);
  while (idx < offsets.length) {
    const pos = offsets[idx]!;
    if (pos > maxStart) {
      return -1;
    }
    if (matchesAtOffset(combinedText, needle, pos, midOffset, midCode, lastOffset, lastCode)) {
      return pos;
    }
    idx += 1;
  }
  return -1;
}

function hasExactMatchBefore(
  combinedText: string,
  needle: string,
  offsets: readonly number[],
  exclusiveEndPos: number,
): boolean {
  const needleLen = needle.length;
  const maxStart = Math.min(exclusiveEndPos - 1, combinedText.length - needleLen);
  if (maxStart < 0) {
    return false;
  }
  const lastOffset = needleLen - 1;
  const lastCode = needle.charCodeAt(lastOffset);
  const midOffset = needleLen >>> 1;
  const midCode = needle.charCodeAt(midOffset);

  for (let idx = 0; idx < offsets.length; idx += 1) {
    const pos = offsets[idx]!;
    if (pos > maxStart) {
      return false;
    }
    if (matchesAtOffset(combinedText, needle, pos, midOffset, midCode, lastOffset, lastCode)) {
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
  const combinedParts: string[] = [];
  let combinedOffset = 0;

  for (let pageIndex = 0; pageIndex < pagesText.length; pageIndex += 1) {
    const normalizedText = normalizePdfExtractionText(pagesText[pageIndex] ?? '');
    if (normalizedText.length === 0) continue;
    if (combinedParts.length > 0) {
      combinedOffset += 1;
    }
    const startOffset = combinedOffset;
    combinedParts.push(normalizedText);
    combinedOffset += normalizedText.length;
    const endOffset = combinedOffset;
    pageStreams.push({ pageIndex, normalizedText, startOffset, endOffset });
  }
  return { pageStreams, combinedText: combinedParts.join(' ') };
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

/**
 * Builds a filtered UTF-16 prefix-anchor offset index in a single O(L) pass
 * over combinedText, indexing only K-code-unit prefixes present in expectedCounts.
 */
function buildPrefixAnchorIndex(
  combinedText: string,
  expectedCounts: ReadonlyMap<string, number>,
): Map<string, number[]> {
  const prefixIndex = new Map<string, number[]>();
  const indexedPrefixPairs = new Set<number>();

  for (const text of expectedCounts.keys()) {
    if (text.length < PREFIX_ANCHOR_LENGTH) continue;
    const prefix = text.slice(0, PREFIX_ANCHOR_LENGTH);
    if (!prefixIndex.has(prefix)) {
      prefixIndex.set(prefix, []);
      indexedPrefixPairs.add((prefix.charCodeAt(0) << 16) | prefix.charCodeAt(1));
    }
  }

  if (prefixIndex.size === 0 || combinedText.length < PREFIX_ANCHOR_LENGTH) {
    return prefixIndex;
  }

  const limit = combinedText.length - PREFIX_ANCHOR_LENGTH;
  for (let pos = 0; pos <= limit; pos += 1) {
    const pair = (combinedText.charCodeAt(pos) << 16) | combinedText.charCodeAt(pos + 1);
    if (!indexedPrefixPairs.has(pair)) continue;
    const offsets = prefixIndex.get(combinedText.slice(pos, pos + PREFIX_ANCHOR_LENGTH));
    if (offsets !== undefined) {
      offsets.push(pos);
    }
  }

  return prefixIndex;
}

function findNextCandidate(
  combinedText: string,
  expectedPara: string,
  offsets: readonly number[] | undefined,
  minPos: number,
): number {
  if (expectedPara.length < PREFIX_ANCHOR_LENGTH) {
    return combinedText.indexOf(expectedPara, minPos);
  }
  if (offsets === undefined) {
    return -1;
  }
  return findExactMatchFrom(combinedText, expectedPara, offsets, minPos);
}

function hasCandidateBeforeCursor(
  combinedText: string,
  expectedPara: string,
  offsets: readonly number[] | undefined,
  cursor: number,
): boolean {
  if (expectedPara.length < PREFIX_ANCHOR_LENGTH) {
    return combinedText.indexOf(expectedPara, 0) !== -1;
  }
  return offsets !== undefined && hasExactMatchBefore(combinedText, expectedPara, offsets, cursor);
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

function matchExpectedParagraphs(input: {
  readonly combinedText: string;
  readonly pageStreams: readonly NormalizedPageStream[];
  readonly normalizedExpected: readonly string[];
  readonly prefixIndex: ReadonlyMap<string, readonly number[]>;
  readonly pageCount: number;
}): {
  readonly matchedSpans: MatchedParagraphSpan[];
  readonly matchedParagraphCount: number;
  readonly perBlockPageIndices: number[][];
  readonly perPageBlockIndicesRaw: number[][];
  readonly missingParagraphIndices: number[];
  readonly reorderedParagraphIndices: number[];
  readonly ambiguousMatches: PdfTextAmbiguousMatch[];
  readonly missingTextSet: ReadonlySet<string>;
} {
  const { combinedText, pageStreams, normalizedExpected, prefixIndex, pageCount } = input;
  const perBlockPageIndices: number[][] = normalizedExpected.map(() => []);
  const perPageBlockIndicesRaw: number[][] = Array.from({ length: pageCount }, () => []);
  const missingParagraphIndices: number[] = [];
  const reorderedParagraphIndices: number[] = [];
  const ambiguousMatches: PdfTextAmbiguousMatch[] = [];
  const matchedSpans: MatchedParagraphSpan[] = [];
  const missingTextSet = new Set<string>();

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

    if (missingTextSet.has(expectedPara)) {
      missingParagraphIndices.push(i);
      continue;
    }

    const offsets =
      expectedPara.length >= PREFIX_ANCHOR_LENGTH
        ? prefixIndex.get(expectedPara.slice(0, PREFIX_ANCHOR_LENGTH))
        : undefined;

    const matchStart = findNextCandidate(combinedText, expectedPara, offsets, cursor);
    if (matchStart === -1) {
      if (hasCandidateBeforeCursor(combinedText, expectedPara, offsets, cursor)) {
        reorderedParagraphIndices.push(i);
      } else {
        missingParagraphIndices.push(i);
        missingTextSet.add(expectedPara);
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
      hasNonWhitespaceInRange(combinedText, cursor, matchStart) &&
      findNextCandidate(combinedText, expectedPara, offsets, matchStart + 1) !== -1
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
    missingTextSet,
  };
}

function collectUncoveredRanges(
  combinedText: string,
  matchedSpans: readonly MatchedParagraphSpan[],
): UncoveredRangesSummary {
  const ranges: NonWhitespaceUncoveredRange[] = [];
  let maxRangeLength = 0;

  const pushRange = (start: number, end: number): void => {
    if (end <= start) return;
    if (end - start === 1 && combinedText.charCodeAt(start) === 0x20) return;
    const trimmed = combinedText.slice(start, end).trim();
    if (trimmed.length === 0) return;
    ranges.push({ start, end, trimmed });
    const rangeLen = end - start;
    if (rangeLen > maxRangeLength) {
      maxRangeLength = rangeLen;
    }
  };

  if (matchedSpans.length === 0) {
    pushRange(0, combinedText.length);
  } else {
    pushRange(0, matchedSpans[0]!.start);
    for (let k = 0; k < matchedSpans.length - 1; k += 1) {
      pushRange(matchedSpans[k]!.end, matchedSpans[k + 1]!.start);
    }
    pushRange(matchedSpans[matchedSpans.length - 1]!.end, combinedText.length);
  }

  return { ranges, maxRangeLength };
}

function findContainingRange(
  ranges: readonly NonWhitespaceUncoveredRange[],
  pos: number,
): NonWhitespaceUncoveredRange | undefined {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid]!.start <= pos) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const candidateIdx = lo - 1;
  if (candidateIdx < 0) {
    return undefined;
  }
  const candidate = ranges[candidateIdx]!;
  return pos < candidate.end ? candidate : undefined;
}

function hasIndexedOccurrenceInUncoveredRanges(
  combinedText: string,
  text: string,
  offsets: readonly number[],
  ranges: readonly NonWhitespaceUncoveredRange[],
): boolean {
  if (offsets.length <= ranges.length) {
    for (let idx = 0; idx < offsets.length; idx += 1) {
      const pos = offsets[idx]!;
      const range = findContainingRange(ranges, pos);
      if (
        range !== undefined &&
        pos + text.length <= range.end &&
        combinedText.startsWith(text, pos)
      ) {
        return true;
      }
    }
    return false;
  }

  for (let r = 0; r < ranges.length; r += 1) {
    const range = ranges[r]!;
    if (range.end - range.start < text.length) continue;
    if (findExactMatchFrom(combinedText, text, offsets, range.start, range.end) !== -1) {
      return true;
    }
  }
  return false;
}

function hasOccurrenceInUncoveredRanges(
  combinedText: string,
  text: string,
  offsets: readonly number[] | undefined,
  ranges: readonly NonWhitespaceUncoveredRange[],
): boolean {
  if (ranges.length === 0) {
    return false;
  }

  if (text.length >= PREFIX_ANCHOR_LENGTH) {
    if (offsets === undefined || offsets.length === 0) {
      return false;
    }
    return hasIndexedOccurrenceInUncoveredRanges(combinedText, text, offsets, ranges);
  }

  for (let r = 0; r < ranges.length; r += 1) {
    const range = ranges[r]!;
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
    prefixIndex,
    missingTextSet,
    matchedSpans,
    uncoveredSummary,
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
    let isDuplicated = matchedCount > expectedCount;

    if (
      !isDuplicated &&
      uncoveredSummary.ranges.length > 0 &&
      text.length <= uncoveredSummary.maxRangeLength &&
      !missingTextSet.has(text)
    ) {
      const offsets =
        text.length >= PREFIX_ANCHOR_LENGTH
          ? prefixIndex.get(text.slice(0, PREFIX_ANCHOR_LENGTH))
          : undefined;
      isDuplicated = hasOccurrenceInUncoveredRanges(
        combinedText,
        text,
        offsets,
        uncoveredSummary.ranges,
      );
    }

    if (isDuplicated) {
      for (const idx of indicesByText.get(text) ?? []) {
        duplicatedParagraphIndicesSet.add(idx);
      }
    }
  }
  return [...duplicatedParagraphIndicesSet].sort((a, b) => a - b);
}

function collectUnexpectedTextSegments(
  ranges: readonly NonWhitespaceUncoveredRange[],
): UnexpectedPdfTextSegment[] {
  return ranges.map((range) => ({
    startOffset: range.start,
    endOffset: range.end,
    charLength: range.trimmed.length,
    preview: range.trimmed.slice(0, 120),
  }));
}

export function verifyOrderedPdfTextCoverage(
  input: VerifyOrderedPdfTextCoverageInput,
): PdfTextCoverageResult {
  const rejectUnexpectedText = input.rejectUnexpectedText ?? true;
  const { pageStreams, combinedText } = buildNormalizedPageStreams(input.pagesText);
  const { normalizedExpected, expectedCounts, indicesByText } = indexExpectedParagraphs(
    input.expectedTextParagraphs,
  );
  const prefixIndex = buildPrefixAnchorIndex(combinedText, expectedCounts);

  const matchResult = matchExpectedParagraphs({
    combinedText,
    pageStreams,
    normalizedExpected,
    prefixIndex,
    pageCount: input.pagesText.length,
  });

  const uncoveredSummary = collectUncoveredRanges(combinedText, matchResult.matchedSpans);
  const duplicatedParagraphIndices = findDuplicatedParagraphIndices({
    combinedText,
    normalizedExpected,
    expectedCounts,
    indicesByText,
    prefixIndex,
    missingTextSet: matchResult.missingTextSet,
    matchedSpans: matchResult.matchedSpans,
    uncoveredSummary,
  });
  const unexpectedTextSegments = rejectUnexpectedText
    ? collectUnexpectedTextSegments(uncoveredSummary.ranges)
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
