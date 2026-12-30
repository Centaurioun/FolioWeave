import type { WrappedLine } from './contracts.ts';

/**
 * Pure, browser-safe Turkish-aware Unicode grapheme-cluster segmentation and
 * exact-character line wrapping.
 *
 * Invariant: concatenating wrapped lines reproduces the exact input codepoints
 * verbatim (zero `.trim()`, zero whitespace collapsing, zero NFC/NFD rewrite).
 */

const COMBINING_MARK_RE = /^\p{M}$/u;

type GraphemeSegmenter = {
  segment: (input: string) => Iterable<{ segment: string }>;
};

type SegmenterConstructor = new (
  locales?: string | string[],
  options?: { granularity?: 'grapheme' | 'word' | 'sentence' }
) => GraphemeSegmenter;

let cachedSegmenterCtor: SegmenterConstructor | null = null;
let cachedGraphemeSegmenter: GraphemeSegmenter | null = null;

function getGraphemeSegmenter(): GraphemeSegmenter | null {
  const SegmenterCtor = (
    Intl as unknown as {
      Segmenter?: SegmenterConstructor;
    }
  ).Segmenter;

  if (typeof SegmenterCtor !== 'function') {
    return null;
  }

  if (cachedSegmenterCtor !== SegmenterCtor || cachedGraphemeSegmenter === null) {
    cachedGraphemeSegmenter = new SegmenterCtor('tr-TR', { granularity: 'grapheme' });
    cachedSegmenterCtor = SegmenterCtor;
  }

  return cachedGraphemeSegmenter;
}

/**
 * Browser-safe Unicode grapheme-cluster counter.
 * Reuses the lazy Intl.Segmenter('tr-TR', { granularity: 'grapheme' }) singleton
 * without allocating an intermediate string array, and matches
 * `segmentGraphemeClusters(text).length` identically in both Intl.Segmenter
 * and codepoint fallback modes.
 * Never performs NFC/NFD normalization or drops code units.
 */
export function countGraphemeClusters(text: string): number {
  if (text.length === 0) return 0;

  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    let count = 0;
    for (const _part of segmenter.segment(text)) {
      count += 1;
    }
    return count;
  }

  let count = 0;
  for (const cp of text) {
    if (count > 0 && COMBINING_MARK_RE.test(cp)) {
      continue;
    }
    count += 1;
  }
  return count;
}

/**
 * Browser-safe Unicode grapheme-cluster splitter.
 * Uses Intl.Segmenter('tr-TR', { granularity: 'grapheme' }) when available,
 * and falls back to codepoint-safe grouping that keeps combining marks (e.g.
 * 'i' + '\u0307') and surrogate pairs attached to their base character.
 * Never performs NFC/NFD normalization or drops code units.
 */
export function segmentGraphemeClusters(text: string): string[] {
  if (text.length === 0) return [];

  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    const result: string[] = [];
    for (const part of segmenter.segment(text)) {
      result.push(part.segment);
    }
    return result;
  }

  const clusters: string[] = [];
  for (const cp of text) {
    if (clusters.length > 0 && COMBINING_MARK_RE.test(cp)) {
      clusters[clusters.length - 1] += cp;
    } else {
      clusters.push(cp);
    }
  }
  return clusters;
}

/**
 * Split a single oversized token strictly at Unicode grapheme-cluster
 * boundaries so surrogate pairs and combining marks (e.g. Turkish `i` + U+0307)
 * are never split. Concatenating returned chunks reproduces `token` verbatim.
 */
export function splitOversizedToken(token: string, maxCharsPerLine: number): WrappedLine[] {
  const limit = Math.max(1, Math.floor(maxCharsPerLine));
  const graphemes = segmentGraphemeClusters(token);
  if (graphemes.length === 0) return [];

  const lines: WrappedLine[] = [];
  for (let i = 0; i < graphemes.length; i += limit) {
    const slice = graphemes.slice(i, i + limit);
    lines.push({
      text: slice.join(''),
      visualWidth: slice.length,
    });
  }
  return lines;
}

/**
 * Tokenize a single paragraph line (without explicit newline breaks) while
 * preserving ALL whitespace and punctuation verbatim.
 * Non-breaking spaces (\u00A0) stay attached inside tokens so words joined by
 * NBSP do not wrap apart.
 * Hyphens ('-' and soft hyphen '\u00AD') terminate a token so wrapping may
 * occur right after them without losing characters.
 */
function tokenizeLineExact(lineText: string): string[] {
  if (lineText.length === 0) return [];
  const tokens: string[] = [];
  let current = '';
  let inWhitespace = false;

  const isBreakableWhitespace = (ch: string) =>
    ch === ' ' || ch === '\t' || ch === '\u2002' || ch === '\u2003' || ch === '\u2009';

  for (const ch of lineText) {
    const isWs = isBreakableWhitespace(ch);
    if (isWs) {
      if (!inWhitespace && current.length > 0) {
        tokens.push(current);
        current = '';
      }
      current += ch;
      inWhitespace = true;
    } else {
      if (inWhitespace && current.length > 0) {
        tokens.push(current);
        current = '';
      }
      inWhitespace = false;
      current += ch;
      if (ch === '-' || ch === '\u00AD') {
        tokens.push(current);
        current = '';
      }
    }
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function splitHardLinesPreservingDelimiters(text: string): string[] {
  const hardLines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\r' && text[i + 1] === '\n') {
      hardLines.push(text.slice(start, i + 2));
      start = i + 2;
      i++;
    } else if (ch === '\n' || ch === '\u2028') {
      hardLines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    hardLines.push(text.slice(start));
  }
  return hardLines;
}

function splitHardLineBodyAndTerminator(rawHardLine: string): { body: string; terminator: string } {
  if (rawHardLine.endsWith('\r\n')) {
    return { body: rawHardLine.slice(0, -2), terminator: '\r\n' };
  }
  if (rawHardLine.endsWith('\n') || rawHardLine.endsWith('\u2028')) {
    return { body: rawHardLine.slice(0, -1), terminator: rawHardLine.slice(-1) };
  }
  return { body: rawHardLine, terminator: '' };
}

function startLineWithToken(
  token: string,
  tokenWidth: number,
  limit: number,
  output: WrappedLine[]
): { text: string; width: number } {
  if (tokenWidth <= limit) {
    return { text: token, width: tokenWidth };
  }
  const splitChunks = splitOversizedToken(token, limit);
  for (let j = 0; j < splitChunks.length - 1; j++) {
    output.push(splitChunks[j]);
  }
  const last = splitChunks[splitChunks.length - 1];
  return { text: last.text, width: last.visualWidth };
}

/**
 * Deterministic Turkish-aware line wrapper preserving EXACT source characters
 * and codepoints. Invariant: `lines.map((l) => l.text).join('') === text`.
 * Never calls `.trim()`, never collapses whitespace, never normalizes Unicode.
 */
export function wrapTextPreservingExactCharacters(
  text: string,
  charsPerLine: number
): WrappedLine[] {
  const limit = Math.max(1, Math.floor(charsPerLine));
  if (text.length === 0) {
    return [{ text: '', visualWidth: 0 }];
  }

  const hardLines = splitHardLinesPreservingDelimiters(text);
  const output: WrappedLine[] = [];

  for (const rawHardLine of hardLines) {
    const { body, terminator } = splitHardLineBodyAndTerminator(rawHardLine);

    if (body.length === 0) {
      output.push({ text: terminator, visualWidth: 0 });
      continue;
    }

    const tokens = tokenizeLineExact(body);
    let currentText = '';
    let currentWidth = 0;

    for (const token of tokens) {
      const tokenWidth = countGraphemeClusters(token);
      if (currentWidth === 0) {
        const started = startLineWithToken(token, tokenWidth, limit, output);
        currentText = started.text;
        currentWidth = started.width;
      } else if (currentWidth + tokenWidth <= limit) {
        currentText += token;
        currentWidth += tokenWidth;
      } else {
        output.push({ text: currentText, visualWidth: currentWidth });
        const started = startLineWithToken(token, tokenWidth, limit, output);
        currentText = started.text;
        currentWidth = started.width;
      }
    }

    output.push({ text: currentText + terminator, visualWidth: currentWidth });
  }

  return output;
}
