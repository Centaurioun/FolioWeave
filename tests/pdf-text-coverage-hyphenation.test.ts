import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeRenderedFootnoteLabels,
  verifyOrderedPdfTextCoverage,
} from '../packages/native-bridge/src/r05/pdf-text-coverage.ts';

function verify(pagesText: string[], expectedTextParagraphs: string[], rejectUnexpectedText = true) {
  return verifyOrderedPdfTextCoverage({ pagesText, expectedTextParagraphs, rejectUnexpectedText });
}

test('physical line and page wraps keep the actual pages of every body paragraph', () => {
  const pages = ['Önsöz.\r\n  Yayın- \r\n\tcılık ve öğre\u00ad\nnim ör-', '', 'nek‐\u2028leri.\nSonuç.'];
  const coverage = verify(pages, ['Önsöz.', 'Yayıncılık ve öğrenim örnekleri.', 'Sonuç.']);
  assert.deepEqual(coverage.perBlockPageIndices, [[0], [0, 2], [2]]);
  assert.deepEqual(coverage.perPageBlockIndices, [[0, 1], [], [1, 2]]);
  assert.deepEqual(coverage.unexpectedTextSegments, []);
});

test('a source hyphen stays significant even when the same paragraph has discretionary wraps', () => {
  const expected = ['E-posta, e- kitap ve 2026-2027 yılları.'];
  verify(['E-\nposta, e-\nkitap ve 2026-', '2027 yıl-\nları.'], expected);
  for (const actual of [
    'Eposta, e- kitap ve 2026-2027 yılları.',
    'E posta, e- kitap ve 2026-2027 yılları.',
    'E‐\nposta, e- kitap ve 2026-2027 yılları.',
  ]) assert.throws(() => verify([actual], expected), /missing=\[0\]/);
});

test('ordinary spaces, inline punctuation, numbers and altered letters cannot masquerade as wraps', () => {
  for (const actual of ['Ya-yın', 'Ya- yın', 'Ya -\nyın', 'Ya–\nyın', 'Ya‑\nyın', 'Ya-\nın', 'Ya-\nyin', 'Ya-\nyyın']) {
    assert.throws(() => verify([actual], ['Yayın'], false), /missing=\[0\]/);
  }
  assert.throws(() => verify(['12-', '34'], ['1234'], false), /missing=\[0\]/);
  assert.throws(() => verify(['Ya-\nyın EK'], ['Yayın']), /unexpectedCount=1/);
  assert.throws(() => verify(['Ya-\nyın'], ['Yayın', ' ']), /missing=\[1\].*ambiguousCount=1/);
});

test('wrapped matches obey ordering, ambiguity, multiplicity and uncovered-range checks', () => {
  assert.throws(() => verify(['Ya-\nyın\nÖnce'], ['Önce', 'Yayın'], false), /reordered=\[1\]/);
  for (const pages of [['Ya-\nyın', 'Yayın'], ['Yayın', 'Ya-', 'yın'], ['Ya-\nyın', 'Ya-\nyın']]) {
    assert.throws(() => verify(pages, ['Yayın'], false), /duplicated=\[0\]/);
    assert.equal(verify(pages, ['Yayın', 'Yayın']).matchedParagraphCount, 2);
  }
  assert.throws(() => verify(['Önce EK Ya-\nyın Yayın'], ['Önce', 'Yayın'], false), /ambiguousCount=1/);
  assert.equal(verify(['Ya-\nyın\nBu bir Ya-\nyın örneği.'], ['Yayın', 'Bu bir Yayın örneği.']).matchedParagraphCount, 2);
});

test('supplemental streams match disjoint wrapped spans, even after an empty page', () => {
  const check = (pagesText: string[]) => verifyOrderedPdfTextCoverage({
    pagesText, expectedTextParagraphs: ['Yayın başlığı.', 'Sonuç.'], rejectUnexpectedText: false,
  }, [['Yayın', 'İkinci kutu.'], ['Açıklama.']]);
  const pages = ['Ya-\nyın başlığı.', '', 'Ya-', 'yın\nSonuç.\nAçık-\nlama.\nİkin-\nci kutu.'];
  assert.deepEqual(check(pages).perPageBlockIndices, [[0], [], [], [1]]);
  assert.throws(() => check([...pages, 'Ya-\nyın']), /extra occurrence/);
  assert.throws(() => check([pages[0]!, pages[3]!]), /supplemental Word text stream/);
  assert.throws(() => check(['Yayın başlığı. İkinci kutu. Ya-\nyın Sonuç. Açıklama.']), /supplemental Word text stream/);
});

test('footnote labels retain physical breaks on their page and inside a cross-page source paragraph', () => {
  const text = 'Öncesonra yayıncılık örneği.';
  const source = [{ text, anchorsUtf16: [4] }];
  const pages = ['Gü-\nzel.\nÖnce12sonra ya-', 'yın-\ncılık örneği.\nBil-\ngi.'];
  const normalized = normalizeRenderedFootnoteLabels(pages, source);
  const result = verifyOrderedPdfTextCoverage({
    pagesText: normalized, expectedTextParagraphs: ['Güzel.', text],
  }, [['Bilgi.']]);
  assert.deepEqual(result.perBlockPageIndices, [[0], [0, 1]]);
  assert.deepEqual(result.perPageBlockIndices, [[0, 1], [1]]);
  assert.throws(() => verify(normalizeRenderedFootnoteLabels(['Öncesonra 12ya-\nyıncılık örneği.'], source), [text]), /missing=\[0\]/);
  assert.throws(() => verify(normalizeRenderedFootnoteLabels(['Önce12sonra ya-\nyıncı örneği.'], source), [text]), /missing=\[0\]/);
});

test('label removal does not flatten unrelated hyphenated body or box text', () => {
  const text = 'Önce sonra.';
  const pagesText = normalizeRenderedFootnoteLabels(['Ya-\nyın.\nÖnce 1 sonra.\nKu-\ntu.'], [{ text, anchorsUtf16: [4] }]);
  assert.equal(verifyOrderedPdfTextCoverage({ pagesText, expectedTextParagraphs: ['Yayın.', text] }, [['Kutu.']]).matchedParagraphCount, 2);
});

test('a supplemental match may not cross a wrap already claimed by a body paragraph', () => {
  assert.throws(() => verifyOrderedPdfTextCoverage({
    pagesText: ['Ya-\nyın'], expectedTextParagraphs: ['Ya-'], rejectUnexpectedText: false,
  }, [['Yayın']]), /supplemental Word text stream/);
});

test('leading or trailing anchors cannot absorb a folio or authored year across a physical break', () => {
  for (const [pages, offset] of [[['Bölüm', '2027'], 5], [['2027', 'Bölüm'], 0], [['Bölüm\n2027'], 5]] as const) {
    const normalized = normalizeRenderedFootnoteLabels(pages, [{ text: 'Bölüm', anchorsUtf16: [offset] }]);
    assert.deepEqual(normalized, pages);
    assert.throws(() => verify(normalized, ['Bölüm']), /unexpectedCount=1/);
  }
});

test('label normalization respects UTF-16 anchors, authored numbers and bounded decimal labels', () => {
  const text = '📖2027. Son.';
  const source = [{ text, anchorsUtf16: [2, text.length] }];
  const pages = ['📖12027. Son.42'];
  assert.deepEqual(normalizeRenderedFootnoteLabels(pages, source), [text]);
  for (const bad of ['📖12026. Son.42', '📖12027. Son.1234567', '📖12027. Son.']) {
    assert.deepEqual(normalizeRenderedFootnoteLabels([bad], source), [bad]);
  }
  assert.deepEqual(normalizeRenderedFootnoteLabels(['11Önsöz.'], [{ text: 'Önsöz.', anchorsUtf16: [0] }]), ['Önsöz.']);
});
