import test from 'node:test';
import assert from 'node:assert/strict';
import {
  prepareDocxFieldReference,
} from '../packages/docx-core/src/reference-preparation.ts';

test('prepares a quoted HTTPS HYPERLINK field with dual Unicode offsets', () => {
  const input = Object.freeze({
    instruction: 'HYPERLINK "https://example.test/story"',
    cachedResult: 'İlgili 🪶 yazı',
    startUtf16: 4,
    startCodePoint: 4,
    sourcePath: 'word/document.xml:/w:document/w:p[2]/w:fldSimple[1]',
  });
  const original = { ...input };

  const result = prepareDocxFieldReference(input, `xxxx${input.cachedResult}`);

  assert.deepEqual(input, original, 'preparation must not mutate source evidence');
  assert.deepEqual(result, {
    classification: 'supported-text',
    kind: 'hyperlink',
    target: { type: 'uri', value: 'https://example.test/story', anchor: null },
    displayText: 'İlgili 🪶 yazı',
    range: { startUtf16: 4, endUtf16: 18, startCodePoint: 4, endCodePoint: 17 },
    sourcePath: input.sourcePath,
    revision: null,
    reason: null,
  });
});

test('prepares a HYPERLINK bookmark anchor without inventing native placement evidence', () => {
  const input = {
    instruction: 'HYPERLINK "https://example.test" \\l "Section_1"',
    cachedResult: 'Bölüme git',
    startUtf16: 0,
    startCodePoint: 0,
    sourcePath: 'word/document.xml:/w:document/w:p[1]/w:fldSimple[1]',
  };
  const result = prepareDocxFieldReference(input, input.cachedResult);

  assert.equal(result.classification, 'supported-text');
  assert.equal(result.target?.anchor, 'Section_1');
  assert.equal(result.displayText, 'Bölüme git');
});

test('keeps REF result text but requires an explicit bookmark resolver', () => {
  const input = {
    instruction: 'REF _Ref123456 \\h',
    cachedResult: 'Tablo 3',
    startUtf16: 10,
    startCodePoint: 10,
    sourcePath: 'word/document.xml:/w:document/w:p[4]/w:r[2]/w:instrText',
  };
  const result = prepareDocxFieldReference(input, `0123456789${input.cachedResult}`);

  assert.equal(result.classification, 'review-required');
  assert.equal(result.kind, 'reference');
  assert.deepEqual(result.target, { type: 'bookmark', value: '_Ref123456', anchor: null });
  assert.equal(result.reason, 'bookmark-resolution-required');
  assert.equal(result.range.endUtf16, 17);
  assert.equal(result.range.endCodePoint, 17);
});

test('refuses pagination-dependent and unknown field instructions explicitly', () => {
  const pageInput = {
    instruction: 'PAGEREF Figure_1 \\h', cachedResult: '12', startUtf16: 0, startCodePoint: 0, sourcePath: 'doc.xml:p1',
  };
  const page = prepareDocxFieldReference(pageInput, pageInput.cachedResult);
  assert.equal(page.classification, 'unsupported');
  assert.equal(page.reason, 'pagination-dependent-field');

  const unknownInput = {
    instruction: 'SEQ Figure \\* ARABIC', cachedResult: '1', startUtf16: 0, startCodePoint: 0, sourcePath: 'doc.xml:p2',
  };
  const unknown = prepareDocxFieldReference(unknownInput, unknownInput.cachedResult);
  assert.equal(unknown.classification, 'unsupported');
  assert.equal(unknown.kind, 'unknown');
  assert.equal(unknown.reason, 'unsupported-field-instruction');
});

test('refuses unsafe hyperlink schemes, unknown switches, and empty cached display text', () => {
  for (const [instruction, cachedResult, reason] of [
    ['HYPERLINK "javascript:alert(1)"', 'aç', 'unsafe-hyperlink-target'],
    ['HYPERLINK "https://example.test" \\t "_blank"', 'aç', 'unsupported-hyperlink-switch'],
    ['HYPERLINK "https://example.test"', '', 'missing-cached-display-text'],
  ] as const) {
    const result = prepareDocxFieldReference({ instruction, cachedResult, startUtf16: 0, startCodePoint: 0, sourcePath: 'doc.xml:p' }, cachedResult);
    assert.equal(result.classification, 'unsupported');
    assert.equal(result.reason, reason);
  }
});

test('retains accepted tracked-insertion provenance on prepared field results', () => {
  const input = {
    instruction: 'HYPERLINK "mailto:editor@example.test"',
    cachedResult: 'Editöre yaz ✉️',
    startUtf16: 2,
    startCodePoint: 2,
    sourcePath: 'word/document.xml:/w:document/w:ins/w:fldSimple',
    revision: 'accepted-insertion' as const,
  };
  const result = prepareDocxFieldReference(input, `xx${input.cachedResult}`);

  assert.equal(result.revision, 'accepted-insertion');
  assert.equal(result.displayText, 'Editöre yaz ✉️');
  assert.equal(result.range.endUtf16 - result.range.startUtf16, result.displayText.length);
  assert.equal(result.range.endCodePoint - result.range.startCodePoint, Array.from(result.displayText).length);
});

test('refuses source offsets outside the paragraph and cached text that differs from its source range', () => {
  const base = {
    instruction: 'HYPERLINK "https://example.test/story"',
    cachedResult: 'İlgili 🪶 yazı',
    startUtf16: 2,
    startCodePoint: 2,
    sourcePath: 'doc.xml:p1',
  };

  const beyond = prepareDocxFieldReference({ ...base, startUtf16: 500, startCodePoint: 500 }, 'short');
  assert.equal(beyond.classification, 'unsupported');
  assert.equal(beyond.reason, 'invalid-source-range');

  const mismatch = prepareDocxFieldReference(base, 'xxDifferent 🪶 yazı');
  assert.equal(mismatch.classification, 'unsupported');
  assert.equal(mismatch.reason, 'cached-result-source-mismatch');
});
