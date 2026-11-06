/**
 * Loss-aware preparation for the small subset of Word field codes that can be
 * interpreted without executing Word or an InDesign host. This module does not
 * resolve bookmarks or claim that a native application can place the result.
 */
export interface DocxFieldReferenceInput {
  instruction: string;
  /** Cached visible result text from the DOCX field result run(s). */
  cachedResult: string;
  /** Position of the cached result in its paragraph, in both documented units. */
  startUtf16: number;
  startCodePoint: number;
  sourcePath: string;
  revision?: 'accepted-insertion' | null;
}

export type DocxFieldReferenceKind = 'hyperlink' | 'reference' | 'page-reference' | 'unknown';

export interface DocxFieldReferencePreparation {
  classification: 'supported-text' | 'review-required' | 'unsupported';
  kind: DocxFieldReferenceKind;
  target: { type: 'uri' | 'bookmark'; value: string; anchor: string | null } | null;
  displayText: string;
  range: { startUtf16: number; endUtf16: number; startCodePoint: number; endCodePoint: number };
  sourcePath: string;
  revision: 'accepted-insertion' | null;
  reason: string | null;
}

function isValidOffset(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function resultRange(input: DocxFieldReferenceInput): DocxFieldReferencePreparation['range'] {
  return {
    startUtf16: input.startUtf16,
    endUtf16: input.startUtf16 + input.cachedResult.length,
    startCodePoint: input.startCodePoint,
    endCodePoint: input.startCodePoint + Array.from(input.cachedResult).length,
  };
}

function unsupported(input: DocxFieldReferenceInput, kind: DocxFieldReferenceKind, reason: string): DocxFieldReferencePreparation {
  return {
    classification: 'unsupported', kind, target: null, displayText: input.cachedResult,
    range: resultRange(input), sourcePath: input.sourcePath, revision: input.revision ?? null, reason,
  };
}

function supported(
  input: DocxFieldReferenceInput,
  kind: DocxFieldReferenceKind,
  target: NonNullable<DocxFieldReferencePreparation['target']>,
): DocxFieldReferencePreparation {
  return {
    classification: 'supported-text', kind, target, displayText: input.cachedResult,
    range: resultRange(input), sourcePath: input.sourcePath, revision: input.revision ?? null, reason: null,
  };
}

/**
 * Classifies and maps a cached Word field result without rewriting its text.
 * Only quoted HTTP(S)/mailto HYPERLINK targets, optionally with a bookmark
 * anchor, are marked supported. REF remains review-required until a caller
 * supplies and verifies a document bookmark map. PAGEREF and other fields are
 * explicitly refused for automatic placement.
 */
export function prepareDocxFieldReference(input: DocxFieldReferenceInput, sourceText: string): DocxFieldReferencePreparation {
  if (!isValidOffset(input.startUtf16) || !isValidOffset(input.startCodePoint)) {
    return unsupported(input, 'unknown', 'invalid-source-range');
  }
  if (!input.sourcePath.trim()) return unsupported(input, 'unknown', 'missing-source-provenance');
  if (!isValidOffset(input.startUtf16 + input.cachedResult.length)
    || !isValidOffset(input.startCodePoint + Array.from(input.cachedResult).length)) {
    return unsupported(input, 'unknown', 'invalid-source-range');
  }
  const endUtf16 = input.startUtf16 + input.cachedResult.length;
  const endCodePoint = input.startCodePoint + Array.from(input.cachedResult).length;
  if (endUtf16 > sourceText.length || input.startUtf16 > sourceText.length
    || Array.from(sourceText.slice(0, input.startUtf16)).length !== input.startCodePoint
    || Array.from(sourceText.slice(0, endUtf16)).length !== endCodePoint
    || (input.startUtf16 > 0 && input.startUtf16 < sourceText.length
      && sourceText.charCodeAt(input.startUtf16 - 1) >= 0xD800 && sourceText.charCodeAt(input.startUtf16 - 1) <= 0xDBFF
      && sourceText.charCodeAt(input.startUtf16) >= 0xDC00 && sourceText.charCodeAt(input.startUtf16) <= 0xDFFF)) {
    return unsupported(input, 'unknown', 'invalid-source-range');
  }
  if (sourceText.slice(input.startUtf16, endUtf16) !== input.cachedResult) {
    return unsupported(input, 'unknown', 'cached-result-source-mismatch');
  }

  const instruction = input.instruction.trim();
  const keyword = /^([a-z]+)/i.exec(instruction)?.[1]?.toUpperCase();
  if (keyword === 'HYPERLINK') {
    if (!input.cachedResult) return unsupported(input, 'hyperlink', 'missing-cached-display-text');
    const match = /^HYPERLINK\s+"([^"\r\n]+)"(?:\s+\\l\s+"([A-Za-z0-9_.:-]+)")?\s*$/i.exec(instruction);
    if (!match) return unsupported(input, 'hyperlink', 'unsupported-hyperlink-switch');
    let url: URL;
    try { url = new URL(match[1]); } catch { return unsupported(input, 'hyperlink', 'invalid-hyperlink-target'); }
    if (!['http:', 'https:', 'mailto:'].includes(url.protocol) || (url.protocol !== 'mailto:' && (url.username || url.password))) {
      return unsupported(input, 'hyperlink', 'unsafe-hyperlink-target');
    }
    return supported(input, 'hyperlink', { type: 'uri', value: match[1], anchor: match[2] ?? null });
  }

  if (keyword === 'REF') {
    const match = /^REF\s+([A-Za-z0-9_.:-]+)(?:\s+\\h)?\s*$/i.exec(instruction);
    if (!match) return unsupported(input, 'reference', 'unsupported-reference-switch');
    if (!input.cachedResult) return unsupported(input, 'reference', 'missing-cached-display-text');
    return {
      classification: 'review-required', kind: 'reference',
      target: { type: 'bookmark', value: match[1], anchor: null }, displayText: input.cachedResult,
      range: resultRange(input), sourcePath: input.sourcePath, revision: input.revision ?? null,
      reason: 'bookmark-resolution-required',
    };
  }

  if (keyword === 'PAGEREF') return unsupported(input, 'page-reference', 'pagination-dependent-field');
  return unsupported(input, keyword ? 'unknown' : 'unknown', 'unsupported-field-instruction');
}
