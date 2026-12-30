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

export function normalizePdfExtractionText(text: string): string {
  return text
    .replace(/\r\n?|\n|\u2028/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isWhitespaceCodeUnit(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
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

function findDuplicatedParagraphIndices(
  combinedText: string,
  normalizedExpected: readonly string[],
  expectedCounts: ReadonlyMap<string, number>,
  indicesByText: ReadonlyMap<string, readonly number[]>,
  matchedSpans: readonly MatchedParagraphSpan[],
  uncoveredRanges: readonly TextSpan[],
): number[] {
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
    if (!isDuplicated && uncoveredRanges.length > 0) {
      for (const range of uncoveredRanges) {
        if (range.end - range.start < text.length) continue;
        const idx = combinedText.indexOf(text, range.start);
        if (idx !== -1 && idx + text.length <= range.end) {
          isDuplicated = true;
          break;
        }
      }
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

export function verifyOrderedPdfTextCoverage(
  input: VerifyOrderedPdfTextCoverageInput,
): PdfTextCoverageResult {
  const rejectUnexpectedText = input.rejectUnexpectedText ?? true;
  const { pageStreams, combinedText } = buildNormalizedPageStreams(input.pagesText);

  const perBlockPageIndices: number[][] = input.expectedTextParagraphs.map(() => []);
  const perPageBlockIndicesRaw: number[][] = input.pagesText.map(() => []);
  const missingParagraphIndices: number[] = [];
  const reorderedParagraphIndices: number[] = [];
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

  const matchedSpans: MatchedParagraphSpan[] = [];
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

    const matchStart = combinedText.indexOf(expectedPara, cursor);
    if (matchStart === -1) {
      if (cursor === 0 || combinedText.indexOf(expectedPara, 0) === -1) {
        missingParagraphIndices.push(i);
      } else {
        reorderedParagraphIndices.push(i);
      }
      continue;
    }

    const matchEnd = matchStart + expectedPara.length;

    const lastSpan = matchedSpans[matchedSpans.length - 1];
    const overlapsPrevious = lastSpan !== undefined && matchStart < lastSpan.end;
    if (overlapsPrevious) {
      ambiguousMatches.push({
        paragraphIndex: i,
        reason: 'overlapping-match-span',
      });
      continue;
    }

    if (
      matchedSpans.length > 0 &&
      hasNonWhitespaceInRange(combinedText, cursor, matchStart) &&
      combinedText.indexOf(expectedPara, matchStart + 1) !== -1
    ) {
      ambiguousMatches.push({
        paragraphIndex: i,
        reason: 'multiple-candidate-alignments-with-interior-gap',
      });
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

  const uncoveredRanges = collectUncoveredRanges(combinedText, matchedSpans);
  const duplicatedParagraphIndices = findDuplicatedParagraphIndices(
    combinedText,
    normalizedExpected,
    expectedCounts,
    indicesByText,
    matchedSpans,
    uncoveredRanges,
  );
  const unexpectedTextSegments = rejectUnexpectedText
    ? collectUnexpectedTextSegments(combinedText, uncoveredRanges)
    : [];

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
