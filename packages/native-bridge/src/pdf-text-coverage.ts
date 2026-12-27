import {
  PDF_EXTRACTION_NORMALIZATION_CONTRACT,
  PdfProofExportError,
  normalizePdfExtractionText,
  type PdfTextAmbiguousMatch,
  type PdfTextCoverageResult,
  type UnexpectedPdfTextSegment,
  type VerifyOrderedPdfTextCoverageInput,
} from './pdf-proof-service.ts';

const PREFIX_ANCHOR_LENGTH = 4;

interface PageStreamSpan {
  readonly pageIndex: number;
  readonly normalizedText: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

interface NonWhitespaceUncoveredRange {
  readonly start: number;
  readonly end: number;
  readonly trimmed: string;
}

/**
 * Returns the smallest index `idx` in `[0, sortedOffsets.length]` such that
 * `sortedOffsets[idx] >= target`.
 */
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

/**
 * Finds the first exact occurrence of `needle` in `combinedText` starting at or
 * after `minPos` using the precomputed sorted prefix offset array.
 */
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
    if (
      combinedText.charCodeAt(pos + lastOffset) === lastCode &&
      combinedText.charCodeAt(pos + midOffset) === midCode &&
      combinedText.startsWith(needle, pos)
    ) {
      return pos;
    }
    idx += 1;
  }
  return -1;
}

/**
 * Returns true if any exact occurrence of `needle` starts strictly before
 * `exclusiveEndPos` (used to distinguish reordered vs missing paragraphs when
 * no match exists at or after `cursor`).
 */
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
    if (
      combinedText.charCodeAt(pos + lastOffset) === lastCode &&
      combinedText.charCodeAt(pos + midOffset) === midCode &&
      combinedText.startsWith(needle, pos)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Fast-paths the common normalized single ASCII space separator while matching
 * `text.slice(start, end).trim().length > 0` identically for all inputs.
 */
function hasNonWhitespaceInRange(text: string, start: number, end: number): boolean {
  if (end <= start) {
    return false;
  }
  if (end - start === 1 && text.charCodeAt(start) === 32) {
    return false;
  }
  return text.slice(start, end).trim().length > 0;
}

/**
 * Finds the disjoint uncovered range containing `pos` (if any) via binary search.
 */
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

/**
 * Checks whether `text` occurs completely inside at least one non-whitespace
 * uncovered range using the filtered UTF-16 prefix-anchor index when available.
 */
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
      if (range.end - range.start < text.length) {
        continue;
      }
      if (findExactMatchFrom(combinedText, text, offsets, range.start, range.end) !== -1) {
        return true;
      }
    }
    return false;
  }

  for (let r = 0; r < ranges.length; r += 1) {
    const range = ranges[r]!;
    if (range.end - range.start < text.length) {
      continue;
    }
    const idx = combinedText.indexOf(text, range.start);
    if (idx !== -1 && idx + text.length <= range.end) {
      return true;
    }
  }
  return false;
}

export function verifyOrderedPdfTextCoverage(
  input: VerifyOrderedPdfTextCoverageInput,
): PdfTextCoverageResult {
  const rejectUnexpectedText = input.rejectUnexpectedText ?? true;

  const pageStreams: PageStreamSpan[] = [];
  const combinedParts: string[] = [];
  let combinedOffset = 0;

  for (let pageIndex = 0; pageIndex < input.pagesText.length; pageIndex += 1) {
    const normalizedText = normalizePdfExtractionText(input.pagesText[pageIndex] ?? '');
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
  const combinedText = combinedParts.join(' ');

  const perBlockPageIndices: number[][] = input.expectedTextParagraphs.map(() => []);
  const perPageBlockIndicesRaw: number[][] = input.pagesText.map(() => []);
  const missingParagraphIndices: number[] = [];
  const reorderedParagraphIndices: number[] = [];
  const duplicatedParagraphIndicesSet = new Set<number>();
  const unexpectedTextSegments: UnexpectedPdfTextSegment[] = [];
  const ambiguousMatches: PdfTextAmbiguousMatch[] = [];

  const expectedCounts = new Map<string, number>();
  const indicesByText = new Map<string, number[]>();
  const normalizedExpected: string[] = [];

  for (let i = 0; i < input.expectedTextParagraphs.length; i += 1) {
    const norm = normalizePdfExtractionText(input.expectedTextParagraphs[i] ?? '');
    normalizedExpected.push(norm);
    if (norm.length > 0) {
      expectedCounts.set(norm, (expectedCounts.get(norm) ?? 0) + 1);
      const list = indicesByText.get(norm) ?? [];
      list.push(i);
      indicesByText.set(norm, list);
    }
  }

  // Build filtered UTF-16 prefix-anchor offset index in a single O(L) pass
  // over combinedText, indexing only K-code-unit prefixes that appear in expectedCounts.
  const prefixIndex = new Map<string, number[]>();
  const indexedPrefixPairs = new Set<number>();
  for (const text of expectedCounts.keys()) {
    if (text.length >= PREFIX_ANCHOR_LENGTH) {
      const prefix = text.slice(0, PREFIX_ANCHOR_LENGTH);
      if (!prefixIndex.has(prefix)) {
        prefixIndex.set(prefix, []);
        indexedPrefixPairs.add((prefix.charCodeAt(0) << 16) | prefix.charCodeAt(1));
      }
    }
  }

  if (prefixIndex.size > 0 && combinedText.length >= PREFIX_ANCHOR_LENGTH) {
    const limit = combinedText.length - PREFIX_ANCHOR_LENGTH;
    for (let pos = 0; pos <= limit; pos += 1) {
      const pair = (combinedText.charCodeAt(pos) << 16) | combinedText.charCodeAt(pos + 1);
      if (!indexedPrefixPairs.has(pair)) {
        continue;
      }
      const prefix = combinedText.slice(pos, pos + PREFIX_ANCHOR_LENGTH);
      const offsets = prefixIndex.get(prefix);
      if (offsets !== undefined) {
        offsets.push(pos);
      }
    }
  }

  const matchedSpans: Array<{ readonly paragraphIndex: number; readonly start: number; readonly end: number }> = [];
  const missingTextSet = new Set<string>();
  let cursor = 0;
  let pageCursor = 0;
  let matchedParagraphCount = 0;

  for (let i = 0; i < normalizedExpected.length; i += 1) {
    const expectedPara = normalizedExpected[i]!;
    if (expectedPara.length === 0) {
      missingParagraphIndices.push(i);
      ambiguousMatches.push({
        paragraphIndex: i,
        reason: 'empty-expected-paragraph',
      });
      continue;
    }

    if (missingTextSet.has(expectedPara)) {
      missingParagraphIndices.push(i);
      continue;
    }

    const usePrefixIndex = expectedPara.length >= PREFIX_ANCHOR_LENGTH;
    const offsets = usePrefixIndex
      ? prefixIndex.get(expectedPara.slice(0, PREFIX_ANCHOR_LENGTH))
      : undefined;

    const matchStart = usePrefixIndex
      ? offsets !== undefined
        ? findExactMatchFrom(combinedText, expectedPara, offsets, cursor)
        : -1
      : combinedText.indexOf(expectedPara, cursor);

    if (matchStart === -1) {
      const existsBeforeCursor = usePrefixIndex
        ? offsets !== undefined && hasExactMatchBefore(combinedText, expectedPara, offsets, cursor)
        : combinedText.indexOf(expectedPara, 0) !== -1;

      if (!existsBeforeCursor) {
        missingParagraphIndices.push(i);
        missingTextSet.add(expectedPara);
      } else {
        reorderedParagraphIndices.push(i);
      }
      continue;
    }

    const matchEnd = matchStart + expectedPara.length;

    const lastSpan = matchedSpans.length > 0 ? matchedSpans[matchedSpans.length - 1]! : undefined;
    const overlapsPrevious = lastSpan !== undefined && matchStart < lastSpan.end;
    if (overlapsPrevious) {
      ambiguousMatches.push({
        paragraphIndex: i,
        reason: 'overlapping-match-span',
      });
      continue;
    }

    if (matchedSpans.length > 0 && hasNonWhitespaceInRange(combinedText, cursor, matchStart)) {
      const hasLaterCandidate = usePrefixIndex
        ? offsets !== undefined &&
          findExactMatchFrom(combinedText, expectedPara, offsets, matchStart + 1) !== -1
        : combinedText.indexOf(expectedPara, matchStart + 1) !== -1;

      if (hasLaterCandidate) {
        ambiguousMatches.push({
          paragraphIndex: i,
          reason: 'multiple-candidate-alignments-with-interior-gap',
        });
      }
    }

    matchedSpans.push({ paragraphIndex: i, start: matchStart, end: matchEnd });
    matchedParagraphCount += 1;
    cursor = matchEnd;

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
        perPageBlockIndicesRaw[ps.pageIndex]!.push(i);
      }
    }
    perBlockPageIndices[i] = touchedPages;
  }

  // Build uncovered non-whitespace gap slices outside matchedSpans once for both
  // duplicate and unexpected-text checks.
  const nonWhitespaceUncoveredRanges: NonWhitespaceUncoveredRange[] = [];
  let maxUncoveredRangeLength = 0;

  const pushUncoveredRange = (start: number, end: number): void => {
    if (end <= start) return;
    if (end - start === 1 && combinedText.charCodeAt(start) === 32) return;
    const trimmed = combinedText.slice(start, end).trim();
    if (trimmed.length === 0) return;
    nonWhitespaceUncoveredRanges.push({ start, end, trimmed });
    const rangeLen = end - start;
    if (rangeLen > maxUncoveredRangeLength) {
      maxUncoveredRangeLength = rangeLen;
    }
  };

  if (matchedSpans.length === 0) {
    pushUncoveredRange(0, combinedText.length);
  } else {
    pushUncoveredRange(0, matchedSpans[0]!.start);
    for (let k = 0; k < matchedSpans.length - 1; k += 1) {
      pushUncoveredRange(matchedSpans[k]!.end, matchedSpans[k + 1]!.start);
    }
    pushUncoveredRange(matchedSpans[matchedSpans.length - 1]!.end, combinedText.length);
  }

  // Count matched occurrences per normalized expected paragraph text
  const matchedCountByText = new Map<string, number>();
  for (const span of matchedSpans) {
    const text = normalizedExpected[span.paragraphIndex]!;
    matchedCountByText.set(text, (matchedCountByText.get(text) ?? 0) + 1);
  }

  // Detect duplicated paragraphs only from extra occurrences in uncovered gap slices
  // (or if matchedSpans claimed more than expectedCount) — never penalizing substrings
  // inside another legitimately matched paragraph span.
  for (const [text, expectedCount] of expectedCounts.entries()) {
    const matchedCount = matchedCountByText.get(text) ?? 0;
    let isDuplicated = matchedCount > expectedCount;

    if (
      !isDuplicated &&
      nonWhitespaceUncoveredRanges.length > 0 &&
      text.length <= maxUncoveredRangeLength &&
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
        nonWhitespaceUncoveredRanges,
      );
    }

    if (isDuplicated) {
      for (const idx of indicesByText.get(text) ?? []) {
        duplicatedParagraphIndicesSet.add(idx);
      }
    }
  }
  const duplicatedParagraphIndices = [...duplicatedParagraphIndicesSet].sort((a, b) => a - b);

  // Detect unmatched leading, interior, and trailing non-whitespace text slices
  if (rejectUnexpectedText) {
    for (const range of nonWhitespaceUncoveredRanges) {
      unexpectedTextSegments.push({
        startOffset: range.start,
        endOffset: range.end,
        charLength: range.trimmed.length,
        preview: range.trimmed.slice(0, 120),
      });
    }
  }

  const hasViolation =
    missingParagraphIndices.length > 0 ||
    reorderedParagraphIndices.length > 0 ||
    duplicatedParagraphIndices.length > 0 ||
    unexpectedTextSegments.length > 0 ||
    ambiguousMatches.length > 0;

  if (hasViolation) {
    throw new PdfProofExportError(
      'PDF_TEXT_COVERAGE_FAILED',
      `Exported PDF ordered text coverage failed: missing=[${missingParagraphIndices.join(', ')}], reordered=[${reorderedParagraphIndices.join(', ')}], duplicated=[${duplicatedParagraphIndices.join(', ')}], unexpectedCount=${unexpectedTextSegments.length}, ambiguousCount=${ambiguousMatches.length}.`,
    );
  }

  return {
    normalizationContract: PDF_EXTRACTION_NORMALIZATION_CONTRACT,
    matchedParagraphCount,
    perBlockPageIndices,
    perPageBlockIndices: perPageBlockIndicesRaw,
    missingParagraphIndices,
    reorderedParagraphIndices,
    duplicatedParagraphIndices,
    unexpectedTextSegments,
    ambiguousMatches,
  };
}
