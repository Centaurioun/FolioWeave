/**
 * Explicit PDF text normalization contract: whitespace and line-wrap
 * normalization ONLY. PDF text extraction is non-Unicode-exact (line wraps,
 * kerning spaces, and collapsed whitespace); exact UTF-16 codepoint fidelity
 * is verified inside InDesign DOM via `verifyNativeStoryTextFidelity`.
 */
export const PDF_EXTRACTION_NORMALIZATION_CONTRACT =
  'whitespace-and-linewrap-normalized-non-unicode-exact' as const;

export interface UnexpectedPdfTextSegment {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly charLength: number;
  readonly preview: string;
}

export interface PdfTextAmbiguousMatch {
  readonly paragraphIndex: number;
  readonly reason: string;
}

export interface VerifyOrderedPdfTextCoverageInput {
  readonly pagesText: readonly string[];
  readonly expectedTextParagraphs: readonly string[];
  readonly rejectUnexpectedText?: boolean;
}

export interface PdfTextCoverageResult {
  readonly normalizationContract: typeof PDF_EXTRACTION_NORMALIZATION_CONTRACT;
  readonly matchedParagraphCount: number;
  readonly perBlockPageIndices: readonly (readonly number[])[];
  readonly perPageBlockIndices: readonly (readonly number[])[];
  readonly missingParagraphIndices: readonly number[];
  readonly reorderedParagraphIndices: readonly number[];
  readonly duplicatedParagraphIndices: readonly number[];
  readonly unexpectedTextSegments: readonly UnexpectedPdfTextSegment[];
  readonly ambiguousMatches: readonly PdfTextAmbiguousMatch[];
}

export class PdfProofExportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'PdfProofExportError';
    this.code = code;
  }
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

export function verifyOrderedPdfTextCoverage(
  input: VerifyOrderedPdfTextCoverageInput,
): PdfTextCoverageResult {
  if (input.expectedTextParagraphs.length === 0) {
    throw new PdfProofExportError(
      'PDF_TEXT_COVERAGE_FAILED',
      'Exported PDF ordered text coverage failed: expectedTextParagraphs must not be empty.',
    );
  }

  const rejectUnexpectedText = input.rejectUnexpectedText ?? true;

  const pageStreams: Array<{
    readonly pageIndex: number;
    readonly normalizedText: string;
    readonly startOffset: number;
    readonly endOffset: number;
  }> = [];

  let combinedText = '';
  for (let pageIndex = 0; pageIndex < input.pagesText.length; pageIndex += 1) {
    const normalizedText = normalizePdfExtractionText(input.pagesText[pageIndex] ?? '');
    if (normalizedText.length === 0) continue;
    if (combinedText.length > 0) {
      combinedText += ' ';
    }
    const startOffset = combinedText.length;
    combinedText += normalizedText;
    const endOffset = combinedText.length;
    pageStreams.push({ pageIndex, normalizedText, startOffset, endOffset });
  }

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

  const matchedSpans: Array<{ readonly paragraphIndex: number; readonly start: number; readonly end: number }> = [];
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

    let matchStart = combinedText.indexOf(expectedPara, cursor);
    if (cursor > 0) {
      let fusedMatchFound = false;
      while (
        matchStart !== -1 &&
        (matchStart === cursor || !isWhitespaceCodeUnit(combinedText.charCodeAt(matchStart - 1)))
      ) {
        fusedMatchFound = true;
        matchStart = combinedText.indexOf(expectedPara, matchStart + 1);
      }
      if (matchStart === -1) {
        if (fusedMatchFound) {
          ambiguousMatches.push({
            paragraphIndex: i,
            reason: 'missing-whitespace-paragraph-boundary',
          });
        } else if (combinedText.indexOf(expectedPara, 0) === -1) {
          missingParagraphIndices.push(i);
        } else {
          reorderedParagraphIndices.push(i);
        }
        continue;
      }
    } else if (matchStart === -1) {
      missingParagraphIndices.push(i);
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

  // Build non-whitespace uncovered gap slices outside matchedSpans once for both duplicate
  // and unexpected-text checks, preserving exact original [start, end) offsets.
  const uncoveredRanges: Array<{ readonly start: number; readonly end: number }> = [];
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
  const duplicatedParagraphIndices = [...duplicatedParagraphIndicesSet].sort((a, b) => a - b);

  // Detect unmatched leading, interior, and trailing non-whitespace text slices
  if (rejectUnexpectedText) {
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
