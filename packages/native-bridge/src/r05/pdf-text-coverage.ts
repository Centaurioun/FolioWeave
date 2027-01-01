import {
  PDF_EXTRACTION_NORMALIZATION_CONTRACT,
  PdfProofExportError,
  type PdfTextAmbiguousMatch,
  type PdfTextCoverageResult,
  type UnexpectedPdfTextSegment,
  type VerifyOrderedPdfTextCoverageInput,
} from './contracts.ts';

type HyphenBoundaries = ReadonlyMap<number, 'word' | 'literal'>;

interface NormalizedPageStream {
  readonly pageIndex: number;
  readonly normalizedText: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

interface SearchableText {
  readonly combinedText: string;
  readonly hyphenBoundaries: HyphenBoundaries;
}

interface NormalizedPdfStream extends SearchableText {
  readonly pageStreams: readonly NormalizedPageStream[];
  readonly markedText: string;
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

interface DuplicatedParagraphInput extends SearchableText, ExpectedParagraphIndex {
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
  const stream = buildNormalizedPageStreams(pages);
  const { pageStreams, combinedText } = stream;
  const removed = new Set<number>();
  for (const { text, anchorsUtf16 } of sources) {
    const anchors = [...anchorsUtf16].sort((a, b) => a - b);
    if (!text.trim() || !anchors.length || anchors.length > 64 || new Set(anchors).size !== anchors.length ||
        anchors.some(index => !Number.isSafeInteger(index) || index < 0 || index > text.length)) continue;
    // Split at source UTF-16 positions before collapsing any whitespace.
    const chunks = [0, ...anchors].map((start, i) => text.slice(start, anchors[i] ?? text.length).replace(/\s+/gu, ' '));
    chunks[0] = chunks[0]!.trimStart();
    const first = chunks[0];
    chunks[anchors.length] = chunks[anchors.length]!.trimEnd();
    const leadingLabels = /[0-9]+/gu;
    let cursor = 0;
    while (cursor < combinedText.length) {
      let afterPrefix: number;
      if (first) {
        const prefix = findTextMatch(stream, first, cursor);
        if (!prefix) break;
        afterPrefix = prefix.end;
        cursor = prefix.start + 1;
      } else {
        leadingLabels.lastIndex = cursor;
        const digits = leadingLabels.exec(combinedText);
        if (!digits) break;
        afterPrefix = digits.index;
        cursor = leadingLabels.lastIndex;
      }
      const match = matchFootnoteChunks(stream, chunks, afterPrefix);
      if (!match) continue;
      for (const { start, end } of match.labels) {
        for (let i = start; i < end; i += 1) removed.add(i);
      }
      cursor = match.end;
    }
  }

  // Remove only the proven labels, never replace a rendered paragraph with source
  // prose. Keep page boundaries and line breaks for the subsequent coverage pass.
  const result = [...pages];
  if (removed.size) {
    for (const { pageIndex, normalizedText, startOffset } of pageStreams) {
      const stripped = normalizedText.replace(/[0-9 \n]/gu, (char, index) => removed.has(startOffset + index) ? '' : char);
      if (stripped !== normalizedText) result[pageIndex] = stripped;
    }
  }
  return result;
}

// A label can abut authored digits. Only a unique split with the full
// following source chunk is safe, and a label has at most six digits.
function matchChunkAfterLabel(
  stream: NormalizedPdfStream, digitStart: number, chunk: string,
): TextSpan | undefined {
  const digits = /[0-9]{1,6}/uy;
  digits.lastIndex = digitStart;
  if (!digits.test(stream.markedText)) return undefined;

  const startsWithDigit = /^[0-9]/u.test(chunk);
  const allowSpace = chunk.length > 0 && !chunk.startsWith(' ');
  let match: TextSpan | undefined;
  for (let split = digitStart + 1; split <= digits.lastIndex; split += 1) {
    const next = stream.markedText[split];
    if (!startsWithDigit && /[0-9]/u.test(next ?? '')) continue;
    const start = allowSpace && next === ' ' ? split + 1 : split;
    const end = matchTextAt(stream, chunk, start);
    if (end === undefined) continue;
    if (match) return undefined;
    match = { start, end };
  }
  return match;
}

function matchFootnoteChunks(
  stream: NormalizedPdfStream, chunks: readonly string[], cursor: number,
): { labels: TextSpan[]; end: number } | undefined {
  const labels: TextSpan[] = [];
  for (let i = 1; i < chunks.length; i += 1) {
    // Optional label spacing cannot consume a line or page break.
    const digitStart = stream.markedText[cursor] === ' ' && chunks[i - 1] ? cursor + 1 : cursor;
    const chunk = matchChunkAfterLabel(stream, digitStart, chunks[i]!);
    if (!chunk) return undefined;
    labels.push({ start: cursor, end: chunk.start });
    cursor = chunk.end;
  }
  return { labels, end: cursor };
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

function buildNormalizedPageStreams(pagesText: readonly string[]): NormalizedPdfStream {
  const pageStreams: NormalizedPageStream[] = [];
  let markedText = '';
  for (let pageIndex = 0; pageIndex < pagesText.length; pageIndex += 1) {
    const normalizedText = (pagesText[pageIndex] ?? '').trim()
      .replace(/\s+/gu, gap => /[\r\n\u2028\u2029]/u.test(gap) ? '\n' : ' ');
    if (!normalizedText) continue;
    if (markedText) markedText += '\n';
    const startOffset = markedText.length;
    markedText += normalizedText;
    pageStreams.push({ pageIndex, normalizedText, startOffset, endOffset: markedText.length });
  }

  // Both kinds of separators occupy one UTF-16 unit. Record physical breaks
  // before flattening them so ordinary spaces cannot become discretionary.
  const hyphenBoundaries = new Map<number, 'word' | 'literal'>();
  const wraps = /([\p{L}\p{N}]\p{M}*)[-\u00ad\u2010]\n(?=([\p{L}\p{N}]))/gu;
  for (const match of markedText.matchAll(wraps)) {
    const word = /^\p{L}/u.test(match[1]!) && /^\p{L}/u.test(match[2]!);
    hyphenBoundaries.set(match.index! + match[1]!.length, word ? 'word' : 'literal');
  }
  return { pageStreams, markedText, combinedText: markedText.replaceAll('\n', ' '), hyphenBoundaries };
}

// A previously claimed span is masked with NULs. A wrap is usable only
// while both its hyphen and its separator remain in the available stream.
function availableWrap(stream: SearchableText, offset: number) {
  const text = stream.combinedText;
  if (text[offset] === '\u0000' || text[offset + 1] !== ' ') return undefined;
  return stream.hyphenBoundaries.get(offset);
}

// Count the rendered UTF-16 units consumed by one source unit. A literal
// hyphen can wrap even in a numeric range. Only word wraps can omit it.
function renderedWidth(stream: SearchableText, offset: number, expected: string, index: number): number {
  const text = stream.combinedText;
  const wrap = index > 0 ? availableWrap(stream, offset) : undefined;
  if (text[offset] === expected[index]) {
    return wrap && text[offset + 2] === expected[index + 1] ? 2 : 1;
  }
  return wrap === 'word' && text[offset + 2] === expected[index] ? 3 : 0;
}

// Keep offsets in the original normalized stream for page and gap checks.
function matchTextAt(
  stream: SearchableText, expected: string, start: number, limit = stream.combinedText.length,
): number | undefined {
  if (start + expected.length > limit) return undefined;
  if (stream.combinedText.startsWith(expected, start)) return start + expected.length;
  let actual = start;
  for (let i = 0; i < expected.length; i += 1) {
    const width = renderedWidth(stream, actual, expected, i);
    if (!width || actual + width > limit) return undefined;
    actual += width;
  }
  return actual;
}

interface WrappedMatchSearch {
  readonly stream: SearchableText;
  readonly expected: string;
  readonly searchFrom: number;
  readonly effectiveLimit: number;
  readonly plainMatch: TextSpan | undefined;
  readonly requireTokenBoundaries: boolean;
}

const sortedBoundaryOffsetsCache = new WeakMap<HyphenBoundaries, readonly number[]>();

function getSortedBoundaryOffsets(boundaries: HyphenBoundaries): readonly number[] {
  const cached = sortedBoundaryOffsetsCache.get(boundaries);
  if (cached) return cached;
  const offsets = [...boundaries.keys()].sort((a, b) => a - b);
  sortedBoundaryOffsetsCache.set(boundaries, offsets);
  return offsets;
}

function findFirstBoundaryAfter(offsets: readonly number[], from: number): number {
  let lo = 0;
  let hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! <= from) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function findPlainTextMatch(
  text: string, expected: string, from: number, effectiveLimit: number,
): TextSpan | undefined {
  const start = text.indexOf(expected, from);
  if (start < 0 || start + expected.length > effectiveLimit) return undefined;
  return { start, end: start + expected.length };
}

function matchCandidateAt(search: WrappedMatchSearch, start: number): TextSpan | undefined {
  const end = matchTextAt(search.stream, search.expected, start, search.effectiveLimit);
  if (end === undefined) return undefined;
  if (search.requireTokenBoundaries && !hasTokenBoundaries(search.stream.combinedText, start, end)) {
    return undefined;
  }
  return { start, end };
}

function scanWrappedWindow(
  search: WrappedMatchSearch,
  windowStart: number,
  windowEnd: number,
): TextSpan | undefined {
  const text = search.stream.combinedText;
  const firstChar = search.expected[0]!;
  let start = text.indexOf(firstChar, windowStart);
  while (start >= 0 && start <= windowEnd) {
    const match = matchCandidateAt(search, start);
    if (match) return match;
    start = text.indexOf(firstChar, start + 1);
  }
  return undefined;
}

function findImmediateWindowMatch(
  search: WrappedMatchSearch,
  offsets: readonly number[],
  firstIdx: number,
): TextSpan | undefined {
  if (firstIdx >= offsets.length) return undefined;
  const boundary = offsets[firstIdx]!;
  if (boundary >= search.searchFrom + search.expected.length) return undefined;
  const maxStart = search.effectiveLimit - search.expected.length;
  const windowEnd = Math.min(boundary - 1, maxStart);
  if (search.searchFrom > windowEnd) return undefined;
  return scanWrappedWindow(search, search.searchFrom, windowEnd);
}

function findWrappedMatchBefore(
  search: WrappedMatchSearch,
  offsets: readonly number[],
  firstIdx: number,
): TextSpan | undefined {
  const { expected, searchFrom, effectiveLimit, plainMatch } = search;
  const maxStart = plainMatch ? plainMatch.start - 1 : effectiveLimit - expected.length;
  if (maxStart < searchFrom) return plainMatch;
  const searchEnd = maxStart + expected.length;
  let nextCandidateStart = searchFrom;

  // Prefer the earliest occurrence, scanning each deduplicated boundary window in order.
  for (let i = firstIdx; i < offsets.length; i += 1) {
    const boundary = offsets[i]!;
    if (boundary >= searchEnd) break;
    const windowStart = Math.max(nextCandidateStart, boundary - expected.length + 1);
    const windowEnd = Math.min(boundary - 1, maxStart);
    if (windowStart > windowEnd) continue;
    const match = scanWrappedWindow(search, windowStart, windowEnd);
    if (match) return match;
    nextCandidateStart = windowEnd + 1;
  }
  return plainMatch;
}

function findMatchWithBoundaries(search: WrappedMatchSearch): TextSpan | undefined {
  const offsets = getSortedBoundaryOffsets(search.stream.hyphenBoundaries);
  const firstIdx = findFirstBoundaryAfter(offsets, search.searchFrom);
  const immediate = findImmediateWindowMatch(search, offsets, firstIdx);
  if (immediate) return immediate;

  const text = search.stream.combinedText;
  const plainMatch = search.requireTokenBoundaries
    ? findPlainTokenBoundaryMatch(text, search.expected, search.searchFrom, search.effectiveLimit)
    : findPlainTextMatch(text, search.expected, search.searchFrom, search.effectiveLimit);
  return findWrappedMatchBefore({ ...search, plainMatch }, offsets, firstIdx);
}

function findTextMatch(
  stream: SearchableText, expected: string, from: number, limit = stream.combinedText.length,
): TextSpan | undefined {
  if (!expected) return undefined;
  const text = stream.combinedText;
  const searchFrom = Math.max(0, from);
  const effectiveLimit = Math.min(limit, text.length);
  if (!stream.hyphenBoundaries.size || expected.length < 2) {
    return findPlainTextMatch(text, expected, searchFrom, effectiveLimit);
  }
  return findMatchWithBoundaries({
    stream, expected, searchFrom, effectiveLimit, plainMatch: undefined, requireTokenBoundaries: false,
  });
}

function hasTokenBoundaries(text: string, start: number, end: number): boolean {
  const validLeft = start === 0 || text[start - 1] === ' ';
  const validRight = end === text.length || text[end] === ' ';
  return validLeft && validRight;
}

function findPlainTokenBoundaryMatch(
  text: string, expected: string, from: number, effectiveLimit: number,
): TextSpan | undefined {
  let searchFrom = Math.max(0, from);
  const maxStart = effectiveLimit - expected.length;
  while (searchFrom <= maxStart) {
    const start = text.indexOf(expected, searchFrom);
    if (start === -1 || start > maxStart) return undefined;
    const end = start + expected.length;
    if (hasTokenBoundaries(text, start, end)) return { start, end };
    searchFrom = start + 1;
  }
  return undefined;
}

function findTokenBoundaryMatch(
  stream: SearchableText, expected: string, from: number, limit = stream.combinedText.length,
): TextSpan | undefined {
  if (!expected) return undefined;
  const text = stream.combinedText;
  const searchFrom = Math.max(0, from);
  const effectiveLimit = Math.min(limit, text.length);
  if (!stream.hyphenBoundaries.size || expected.length < 2) {
    return findPlainTokenBoundaryMatch(text, expected, searchFrom, effectiveLimit);
  }
  return findMatchWithBoundaries({
    stream, expected, searchFrom, effectiveLimit, plainMatch: undefined, requireTokenBoundaries: true,
  });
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
  stream: SearchableText,
  text: string,
  uncoveredRanges: readonly TextSpan[],
): boolean {
  for (const range of uncoveredRanges) {
    if (range.end - range.start < text.length) continue;
    if (findTokenBoundaryMatch(stream, text, range.start, range.end)) {
      return true;
    }
  }
  return false;
}

function findDuplicatedParagraphIndices(input: DuplicatedParagraphInput): number[] {
  const { normalizedExpected, expectedCounts, indicesByText, matchedSpans, uncoveredRanges } = input;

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
      hasOccurrenceInUncoveredRanges(input, text, uncoveredRanges);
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
  stream: SearchableText, expectedPara: string, cursor: number, matchStart: number,
): boolean {
  return (
    hasNonWhitespaceInRange(stream.combinedText, cursor, matchStart) &&
    findTokenBoundaryMatch(stream, expectedPara, matchStart + 1) !== undefined
  );
}

function matchExpectedParagraphs(stream: SearchableText, normalizedExpected: readonly string[]) {
  const missingParagraphIndices: number[] = [];
  const reorderedParagraphIndices: number[] = [];
  const ambiguousMatches: PdfTextAmbiguousMatch[] = [];
  const matchedSpans: MatchedParagraphSpan[] = [];
  let cursor = 0;
  for (const [paragraphIndex, expected] of normalizedExpected.entries()) {
    if (!expected) {
      missingParagraphIndices.push(paragraphIndex);
      ambiguousMatches.push({ paragraphIndex, reason: 'empty-expected-paragraph' });
      continue;
    }
    const match = findTokenBoundaryMatch(stream, expected, cursor);
    if (!match) {
      const reordered = cursor > 0 && findTokenBoundaryMatch(stream, expected, 0);
      const indices = reordered ? reorderedParagraphIndices : missingParagraphIndices;
      indices.push(paragraphIndex);
      continue;
    }
    if (match.start < cursor) {
      ambiguousMatches.push({ paragraphIndex, reason: 'overlapping-match-span' });
      continue;
    }
    if (cursor > 0 && hasAmbiguousInteriorGapAlignment(stream, expected, cursor, match.start)) {
      ambiguousMatches.push({ paragraphIndex, reason: 'multiple-candidate-alignments-with-interior-gap' });
    }
    matchedSpans.push({ paragraphIndex, ...match });
    cursor = match.end;
  }
  return { matchedSpans, missingParagraphIndices, reorderedParagraphIndices, ambiguousMatches };
}

// Only body paragraphs contribute to the public block-to-page provenance.
function mapParagraphPages(
  pageStreams: readonly NormalizedPageStream[], spans: readonly MatchedParagraphSpan[],
  pageCount: number, paragraphCount: number,
) {
  const perBlockPageIndices: number[][] = Array.from({ length: paragraphCount }, () => []);
  const perPageBlockIndices: number[][] = Array.from({ length: pageCount }, () => []);
  let pageCursor = 0;
  for (const { paragraphIndex, start, end } of spans) {
    const pageMatch = recordTouchedPages({
      pageStreams,
      startPageCursor: pageCursor,
      matchStart: start,
      matchEnd: end,
      paragraphIndex,
      perPageBlockIndicesRaw: perPageBlockIndices,
    });
    pageCursor = pageMatch.nextPageCursor;
    perBlockPageIndices[paragraphIndex] = pageMatch.touchedPages;
  }
  return { perBlockPageIndices, perPageBlockIndices };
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
  bodyMasked: SearchableText,
  streams: readonly (readonly string[])[],
): MatchedParagraphSpan[] {
  const claimed: MatchedParagraphSpan[] = [];
  let available = bodyMasked;
  for (const paragraphs of streams) {
    const normalizedExpected = paragraphs.map(normalizePdfExtractionText);
    const result = matchExpectedParagraphs(available, normalizedExpected);
    if (result.missingParagraphIndices.length || result.reorderedParagraphIndices.length || result.ambiguousMatches.length) {
      throw new PdfProofExportError('PDF_TEXT_COVERAGE_FAILED', 'A supplemental Word text stream could not be matched uniquely in the rendered PDF.');
    }
    claimed.push(...result.matchedSpans);
    available = { ...available, combinedText: maskClaimedSpans(available.combinedText, result.matchedSpans) };
  }
  if (streams.flat().map(normalizePdfExtractionText).some(paragraph => findTokenBoundaryMatch(available, paragraph, 0))) {
    throw new PdfProofExportError('PDF_TEXT_COVERAGE_FAILED', 'The rendered PDF contains an extra occurrence of supplemental Word text.');
  }
  return claimed;
}

export function verifyOrderedPdfTextCoverage(
  input: VerifyOrderedPdfTextCoverageInput,
  supplementalStreams: readonly (readonly string[])[] = [],
): PdfTextCoverageResult {
  if (input.expectedTextParagraphs.length === 0) {
    throw new PdfProofExportError(
      'PDF_TEXT_COVERAGE_FAILED',
      'Exported PDF ordered text coverage failed: expectedTextParagraphs must be non-empty.',
    );
  }

  const rejectUnexpectedText = input.rejectUnexpectedText ?? true;
  const stream = buildNormalizedPageStreams(input.pagesText);
  const { pageStreams, combinedText, hyphenBoundaries } = stream;
  const { normalizedExpected, expectedCounts, indicesByText } = indexExpectedParagraphs(
    input.expectedTextParagraphs,
  );

  const matchResult = matchExpectedParagraphs(stream, normalizedExpected);

  const supplementalSpans = supplementalStreams.length === 0 ? [] : matchSupplementalStreams(
    { combinedText: maskClaimedSpans(combinedText, matchResult.matchedSpans), hyphenBoundaries }, supplementalStreams,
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
    hyphenBoundaries,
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
    matchedParagraphCount: matchResult.matchedSpans.length,
    ...mapParagraphPages(pageStreams, matchResult.matchedSpans, input.pagesText.length, normalizedExpected.length),
    missingParagraphIndices: matchResult.missingParagraphIndices,
    reorderedParagraphIndices: matchResult.reorderedParagraphIndices,
    duplicatedParagraphIndices,
    unexpectedTextSegments,
    ambiguousMatches: matchResult.ambiguousMatches,
  };
}
