import {
  PDF_EXTRACTION_NORMALIZATION_CONTRACT,
  PdfProofExportError,
  type PdfTextAmbiguousMatch,
  type PdfTextCoverageResult,
  type UnexpectedPdfTextSegment,
  type VerifyOrderedPdfTextCoverageInput,
} from './contracts.ts';

const PREFIX_ANCHOR_LENGTH = 4;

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
  readonly prefixIndex?: ReadonlyMap<string, readonly number[]>;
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

interface NonWhitespaceUncoveredRange extends TextSpan {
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

interface DuplicatedParagraphInput extends SearchableText, ExpectedParagraphIndex {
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
    if (
      !text.trim() ||
      !anchors.length ||
      anchors.length > 64 ||
      new Set(anchors).size !== anchors.length ||
      anchors.some((index) => !Number.isSafeInteger(index) || index < 0 || index > text.length)
    ) {
      continue;
    }
    // Split at source UTF-16 positions before collapsing any whitespace.
    const chunks = [0, ...anchors].map((start, i) =>
      text.slice(start, anchors[i] ?? text.length).replace(/\s+/gu, ' '),
    );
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
      const stripped = normalizedText.replace(/[0-9 \n]/gu, (char, index) =>
        removed.has(startOffset + index) ? '' : char,
      );
      if (stripped !== normalizedText) result[pageIndex] = stripped;
    }
  }
  return result;
}

// A label can abut authored digits. Only a unique split with the full
// following source chunk is safe, and a label has at most six digits.
function matchChunkAfterLabel(
  stream: NormalizedPdfStream,
  digitStart: number,
  chunk: string,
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
  stream: NormalizedPdfStream,
  chunks: readonly string[],
  cursor: number,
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

function hasTokenBoundaries(text: string, start: number, end: number): boolean {
  const validLeft = start === 0 || text.charCodeAt(start - 1) === 0x20;
  const validRight = end === text.length || text.charCodeAt(end) === 0x20;
  return validLeft && validRight;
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
    hasTokenBoundaries(combinedText, pos, pos + needle.length) &&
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

function buildNormalizedPageStreams(pagesText: readonly string[]): NormalizedPdfStream {
  const pageStreams: NormalizedPageStream[] = [];
  const markedParts: string[] = [];
  let markedOffset = 0;

  for (let pageIndex = 0; pageIndex < pagesText.length; pageIndex += 1) {
    const normalizedText = (pagesText[pageIndex] ?? '')
      .trim()
      .replace(/\s+/gu, (gap) => (/[\r\n\u2028\u2029]/u.test(gap) ? '\n' : ' '));
    if (!normalizedText) continue;
    if (markedParts.length > 0) {
      markedOffset += 1;
    }
    const startOffset = markedOffset;
    markedParts.push(normalizedText);
    markedOffset += normalizedText.length;
    pageStreams.push({ pageIndex, normalizedText, startOffset, endOffset: markedOffset });
  }

  const markedText = markedParts.join('\n');
  // Both kinds of separators occupy one UTF-16 unit. Record physical breaks
  // before flattening them so ordinary spaces cannot become discretionary.
  const hyphenBoundaries = new Map<number, 'word' | 'literal'>();
  const wraps = /([\p{L}\p{N}]\p{M}*)[-\u00ad\u2010]\n(?=([\p{L}\p{N}]))/gu;
  for (const match of markedText.matchAll(wraps)) {
    const word = /^\p{L}/u.test(match[1]!) && /^\p{L}/u.test(match[2]!);
    hyphenBoundaries.set(match.index! + match[1]!.length, word ? 'word' : 'literal');
  }
  return {
    pageStreams,
    markedText,
    combinedText: markedText.replaceAll('\n', ' '),
    hyphenBoundaries,
  };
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
function renderedWidth(
  stream: SearchableText,
  offset: number,
  expected: string,
  index: number,
): number {
  const text = stream.combinedText;
  const wrap = index > 0 ? availableWrap(stream, offset) : undefined;
  if (text[offset] === expected[index]) {
    return wrap && text[offset + 2] === expected[index + 1] ? 2 : 1;
  }
  return wrap === 'word' && text[offset + 2] === expected[index] ? 3 : 0;
}

// Keep offsets in the original normalized stream for page and gap checks.
function matchTextAt(
  stream: SearchableText,
  expected: string,
  start: number,
  limit = stream.combinedText.length,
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

function findTextMatch(
  stream: SearchableText,
  expected: string,
  from: number,
  limit = stream.combinedText.length,
): TextSpan | undefined {
  if (!expected) return undefined;
  const text = stream.combinedText;
  if (!stream.hyphenBoundaries.size) {
    if (expected.length >= PREFIX_ANCHOR_LENGTH && stream.prefixIndex !== undefined) {
      const offsets = stream.prefixIndex.get(expected.slice(0, PREFIX_ANCHOR_LENGTH));
      if (offsets === undefined) return undefined;
      const start = findExactMatchFrom(text, expected, offsets, from, limit);
      return start === -1 ? undefined : { start, end: start + expected.length };
    }
    const start = text.indexOf(expected, from);
    return start >= 0 && start + expected.length <= limit
      ? { start, end: start + expected.length }
      : undefined;
  }
  // Prefer the earliest occurrence, even if a later one matches verbatim.
  let start = text.indexOf(expected[0]!, from);
  while (start >= 0 && start + expected.length <= limit) {
    const end = matchTextAt(stream, expected, start, limit);
    if (end !== undefined) return { start, end };
    start = text.indexOf(expected[0]!, start + 1);
  }
  return undefined;
}

function findPlainTokenBoundaryMatch(
  stream: SearchableText,
  expected: string,
  from: number,
  effectiveLimit: number,
): TextSpan | undefined {
  const text = stream.combinedText;
  const minPos = Math.max(0, from);
  if (expected.length >= PREFIX_ANCHOR_LENGTH && stream.prefixIndex !== undefined) {
    const offsets = stream.prefixIndex.get(expected.slice(0, PREFIX_ANCHOR_LENGTH));
    if (offsets === undefined) return undefined;
    const start = findExactMatchFrom(text, expected, offsets, minPos, effectiveLimit);
    return start === -1 ? undefined : { start, end: start + expected.length };
  }
  let searchFrom = minPos;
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
  stream: SearchableText,
  expected: string,
  from: number,
  limit = stream.combinedText.length,
): TextSpan | undefined {
  if (!expected) return undefined;
  const text = stream.combinedText;
  const effectiveLimit = Math.min(limit, text.length);
  if (!stream.hyphenBoundaries.size) {
    return findPlainTokenBoundaryMatch(stream, expected, from, effectiveLimit);
  }
  let start = text.indexOf(expected[0]!, Math.max(0, from));
  while (start >= 0 && start + expected.length <= effectiveLimit) {
    const end = matchTextAt(stream, expected, start, effectiveLimit);
    if (end !== undefined && hasTokenBoundaries(text, start, end)) return { start, end };
    start = text.indexOf(expected[0]!, start + 1);
  }
  return undefined;
}

function hasCandidateBeforeCursor(
  stream: SearchableText,
  expected: string,
  cursor: number,
): boolean {
  if (cursor <= 0) {
    return false;
  }
  if (
    !stream.hyphenBoundaries.size &&
    expected.length >= PREFIX_ANCHOR_LENGTH &&
    stream.prefixIndex !== undefined
  ) {
    const offsets = stream.prefixIndex.get(expected.slice(0, PREFIX_ANCHOR_LENGTH));
    return (
      offsets !== undefined && hasExactMatchBefore(stream.combinedText, expected, offsets, cursor)
    );
  }
  return findTokenBoundaryMatch(stream, expected, 0) !== undefined;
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
    if (pos > 0 && combinedText.charCodeAt(pos - 1) !== 0x20) continue;
    const pair = (combinedText.charCodeAt(pos) << 16) | combinedText.charCodeAt(pos + 1);
    if (!indexedPrefixPairs.has(pair)) continue;
    const offsets = prefixIndex.get(combinedText.slice(pos, pos + PREFIX_ANCHOR_LENGTH));
    if (offsets !== undefined) {
      offsets.push(pos);
    }
  }

  return prefixIndex;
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
  stream: SearchableText,
  expectedPara: string,
  cursor: number,
  matchStart: number,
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
  const missingTextSet = new Set<string>();
  let cursor = 0;

  for (const [paragraphIndex, expected] of normalizedExpected.entries()) {
    if (!expected) {
      missingParagraphIndices.push(paragraphIndex);
      ambiguousMatches.push({ paragraphIndex, reason: 'empty-expected-paragraph' });
      continue;
    }
    if (missingTextSet.has(expected)) {
      missingParagraphIndices.push(paragraphIndex);
      continue;
    }
    const match = findTokenBoundaryMatch(stream, expected, cursor);
    if (!match) {
      if (hasCandidateBeforeCursor(stream, expected, cursor)) {
        reorderedParagraphIndices.push(paragraphIndex);
      } else {
        missingParagraphIndices.push(paragraphIndex);
        missingTextSet.add(expected);
      }
      continue;
    }
    if (match.start < cursor) {
      ambiguousMatches.push({ paragraphIndex, reason: 'overlapping-match-span' });
      continue;
    }
    if (cursor > 0 && hasAmbiguousInteriorGapAlignment(stream, expected, cursor, match.start)) {
      ambiguousMatches.push({
        paragraphIndex,
        reason: 'multiple-candidate-alignments-with-interior-gap',
      });
    }
    matchedSpans.push({ paragraphIndex, ...match });
    cursor = match.end;
  }

  return {
    matchedSpans,
    missingParagraphIndices,
    reorderedParagraphIndices,
    ambiguousMatches,
    missingTextSet,
  };
}

// Only body paragraphs contribute to the public block-to-page provenance.
function mapParagraphPages(
  pageStreams: readonly NormalizedPageStream[],
  spans: readonly MatchedParagraphSpan[],
  pageCount: number,
  paragraphCount: number,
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
    if (
      result.missingParagraphIndices.length ||
      result.reorderedParagraphIndices.length ||
      result.ambiguousMatches.length
    ) {
      throw new PdfProofExportError(
        'PDF_TEXT_COVERAGE_FAILED',
        'A supplemental Word text stream could not be matched uniquely in the rendered PDF.',
      );
    }
    claimed.push(...result.matchedSpans);
    available = {
      ...available,
      combinedText: maskClaimedSpans(available.combinedText, result.matchedSpans),
    };
  }
  if (
    streams
      .flat()
      .map(normalizePdfExtractionText)
      .some((paragraph) => findTokenBoundaryMatch(available, paragraph, 0))
  ) {
    throw new PdfProofExportError(
      'PDF_TEXT_COVERAGE_FAILED',
      'The rendered PDF contains an extra occurrence of supplemental Word text.',
    );
  }
  return claimed;
}

function collectUncoveredRanges(
  combinedText: string,
  occupiedSpans: readonly TextSpan[],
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

  if (occupiedSpans.length === 0) {
    pushRange(0, combinedText.length);
  } else {
    pushRange(0, occupiedSpans[0]!.start);
    for (let k = 0; k < occupiedSpans.length - 1; k += 1) {
      pushRange(occupiedSpans[k]!.end, occupiedSpans[k + 1]!.start);
    }
    pushRange(occupiedSpans[occupiedSpans.length - 1]!.end, combinedText.length);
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
      const end = pos + text.length;
      if (
        range !== undefined &&
        end <= range.end &&
        hasTokenBoundaries(combinedText, pos, end) &&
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
  stream: SearchableText,
  text: string,
  ranges: readonly NonWhitespaceUncoveredRange[],
): boolean {
  if (ranges.length === 0) {
    return false;
  }

  if (
    !stream.hyphenBoundaries.size &&
    text.length >= PREFIX_ANCHOR_LENGTH &&
    stream.prefixIndex !== undefined
  ) {
    const offsets = stream.prefixIndex.get(text.slice(0, PREFIX_ANCHOR_LENGTH));
    if (offsets === undefined || offsets.length === 0) {
      return false;
    }
    return hasIndexedOccurrenceInUncoveredRanges(stream.combinedText, text, offsets, ranges);
  }

  for (let r = 0; r < ranges.length; r += 1) {
    const range = ranges[r]!;
    if (range.end - range.start < text.length) continue;
    if (findTokenBoundaryMatch(stream, text, range.start, range.end)) {
      return true;
    }
  }
  return false;
}

function findDuplicatedParagraphIndices(input: DuplicatedParagraphInput): number[] {
  const {
    normalizedExpected,
    expectedCounts,
    indicesByText,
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
      isDuplicated = hasOccurrenceInUncoveredRanges(input, text, uncoveredSummary.ranges);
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
  const prefixIndex =
    hyphenBoundaries.size === 0
      ? buildPrefixAnchorIndex(combinedText, expectedCounts)
      : undefined;
  const indexedStream: SearchableText = { combinedText, hyphenBoundaries, prefixIndex };

  const matchResult = matchExpectedParagraphs(indexedStream, normalizedExpected);

  const supplementalSpans =
    supplementalStreams.length === 0
      ? []
      : matchSupplementalStreams(
          {
            combinedText: maskClaimedSpans(combinedText, matchResult.matchedSpans),
            hyphenBoundaries,
          },
          supplementalStreams,
        );
  const occupied = [...matchResult.matchedSpans, ...supplementalSpans].sort(
    (a, b) => a.start - b.start,
  );
  const uncoveredSummary = collectUncoveredRanges(combinedText, occupied);
  const duplicatedParagraphIndices = findDuplicatedParagraphIndices({
    combinedText,
    hyphenBoundaries,
    prefixIndex,
    normalizedExpected,
    expectedCounts,
    indicesByText,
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
    matchedParagraphCount: matchResult.matchedSpans.length,
    ...mapParagraphPages(
      pageStreams,
      matchResult.matchedSpans,
      input.pagesText.length,
      normalizedExpected.length,
    ),
    missingParagraphIndices: matchResult.missingParagraphIndices,
    reorderedParagraphIndices: matchResult.reorderedParagraphIndices,
    duplicatedParagraphIndices,
    unexpectedTextSegments,
    ambiguousMatches: matchResult.ambiguousMatches,
  };
}
