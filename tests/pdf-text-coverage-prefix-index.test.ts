import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PDF_EXTRACTION_NORMALIZATION_CONTRACT,
  PdfProofExportError,
  verifyOrderedPdfTextCoverage,
} from '../packages/native-bridge/src/pdf-proof-service.ts';
import {
  normalizeRenderedFootnoteLabels,
  verifyOrderedPdfTextCoverage as directVerifyOrderedPdfTextCoverage,
} from '../packages/native-bridge/src/r05/pdf-text-coverage.ts';

function assertCoverageFailureExact(run: () => void, expectedMessage: string): void {
  assert.throws(run, (err: unknown) => {
    if (!(err instanceof PdfProofExportError)) {
      return false;
    }
    assert.equal(err.code, 'PDF_TEXT_COVERAGE_FAILED');
    assert.equal(err.message, expectedMessage);
    return true;
  });
}

function assertCoverageFailureIncludes(run: () => void, expectedFragment: string): void {
  assert.throws(run, (err: unknown) => {
    if (!(err instanceof PdfProofExportError)) {
      return false;
    }
    assert.equal(err.code, 'PDF_TEXT_COVERAGE_FAILED');
    assert.ok(err.message.includes(expectedFragment), `Expected "${err.message}" to include "${expectedFragment}"`);
    return true;
  });
}

function buildTurkishScaleFixture(pageCount: number, paragraphsPerPage: number): {
  expectedTextParagraphs: string[];
  pagesText: string[];
  splitIdx: number;
} {
  const expectedTextParagraphs: string[] = [];
  const pagesText: string[] = [];

  for (let p = 0; p < pageCount; p += 1) {
    const pageLines: string[] = [];
    for (let k = 0; k < paragraphsPerPage; k += 1) {
      const idx = p * paragraphsPerPage + k;
      const para =
        `Bölüm ${idx + 1}: İstanbul, İzmir, Ağrı ve Çanakkale kıyılarında ğüşiöçİĞÜŞÖÇ ` +
        `harfleriyle dizilen I/İ/ı/i tipografi paragrafı (#${idx}).`;
      expectedTextParagraphs.push(para);
      pageLines.push(para);
    }
    pagesText.push(pageLines.join('\n'));
  }

  // Split the last paragraph of page 47 across page 47 and page 48 to verify cross-page continuation at scale
  const splitIdx = 47 * paragraphsPerPage + (paragraphsPerPage - 1);
  const splitPara = expectedTextParagraphs[splitIdx]!;
  const splitAt = splitPara.indexOf('harfleriyle');
  const page47Parts = pagesText[47]!.split('\n');
  page47Parts[page47Parts.length - 1] = splitPara.slice(0, splitAt).trimEnd();
  pagesText[47] = page47Parts.join('\n');
  pagesText[48] = `${splitPara.slice(splitAt)}\n${pagesText[48]}`;

  return { expectedTextParagraphs, pagesText, splitIdx };
}

test('PDF text coverage: clean 96-page Turkish proof (2,400 paragraphs with diacritics & cross-page continuations)', () => {
  assert.equal(directVerifyOrderedPdfTextCoverage, verifyOrderedPdfTextCoverage);

  const pageCount = 96;
  const paragraphsPerPage = 25;
  const { expectedTextParagraphs, pagesText, splitIdx } = buildTurkishScaleFixture(pageCount, paragraphsPerPage);

  const result = verifyOrderedPdfTextCoverage({
    pagesText,
    expectedTextParagraphs,
  });

  assert.equal(result.normalizationContract, PDF_EXTRACTION_NORMALIZATION_CONTRACT);
  assert.equal(result.matchedParagraphCount, pageCount * paragraphsPerPage);
  assert.equal(result.perBlockPageIndices.length, pageCount * paragraphsPerPage);
  assert.equal(result.perPageBlockIndices.length, pageCount);
  assert.deepEqual(result.perBlockPageIndices[0], [0]);
  assert.deepEqual(result.perBlockPageIndices[splitIdx], [47, 48]);
  assert.deepEqual(result.perBlockPageIndices[pageCount * paragraphsPerPage - 1], [95]);
  assert.deepEqual(result.missingParagraphIndices, []);
  assert.deepEqual(result.reorderedParagraphIndices, []);
  assert.deepEqual(result.duplicatedParagraphIndices, []);
  assert.deepEqual(result.unexpectedTextSegments, []);
  assert.deepEqual(result.ambiguousMatches, []);
});

test('PDF text coverage: hundreds of missing paragraphs with large uncovered gaps share 4-char prefix', () => {
  const totalParagraphs = 600;
  const expectedMissingCase: string[] = [];
  const presentPages: string[] = [];
  const expectedMissingIndices: number[] = [];

  for (let i = 0; i < totalParagraphs; i += 1) {
    const para = `Bölüm ${i}: Türkçe dizgi denetimi için benzersiz paragraf içeriği #${i}.`;
    expectedMissingCase.push(para);
    if (i % 2 === 0) {
      presentPages.push(`${para}\nBEKLENMEYEN EK METİN BLOĞU ${i} BURADA BULUNUYOR.`);
    } else {
      expectedMissingIndices.push(i);
    }
  }

  assertCoverageFailureExact(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: presentPages,
        expectedTextParagraphs: expectedMissingCase,
      }),
    `PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[${expectedMissingIndices.join(', ')}], reordered=[], duplicated=[], unexpectedCount=300, ambiguousCount=0.`,
  );
});

test('PDF text coverage: hundreds of reordered paragraphs fail closed with exact error message', () => {
  const expectedReorderedCase: string[] = [];
  for (let i = 0; i < 400; i += 1) {
    expectedReorderedCase.push(`Bölüm ${i}: Sıralama testi için benzersiz İstanbul paragrafı #${i}.`);
  }
  const reorderedPdfText = [...expectedReorderedCase].reverse().join('\n');
  const expectedReorderedIndices: number[] = [];
  for (let i = 1; i < 400; i += 1) {
    expectedReorderedIndices.push(i);
  }

  assertCoverageFailureExact(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: [reorderedPdfText],
        expectedTextParagraphs: expectedReorderedCase,
        rejectUnexpectedText: false,
      }),
    `PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[], reordered=[${expectedReorderedIndices.join(', ')}], duplicated=[${expectedReorderedIndices.join(', ')}], unexpectedCount=0, ambiguousCount=0.`,
  );
});

test('PDF text coverage: short 1-to-3 char headings and Turkish I/İ/ı/i sensitivity', () => {
  const shortHeadingsExpected = [
    'I',
    'İ',
    'Ek',
    'Not',
    'Bu bölümde Ek ve Not ile İ harfi ve I rakamı geçer.',
  ];
  const shortPass = verifyOrderedPdfTextCoverage({
    pagesText: [
      'I\nİ\nEk',
      'Not\nBu bölümde Ek ve Not ile İ harfi ve I rakamı geçer.',
    ],
    expectedTextParagraphs: shortHeadingsExpected,
  });
  assert.equal(shortPass.matchedParagraphCount, 5);
  assert.deepEqual(shortPass.perBlockPageIndices, [[0], [0], [0], [1], [1]]);
  assert.deepEqual(shortPass.duplicatedParagraphIndices, []);

  // Short heading duplicated in an uncovered gap must fail closed even when rejectUnexpectedText=false
  assertCoverageFailureExact(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['I\nİ\nEk\nEk\nNot\nBu bölümde Ek ve Not ile İ harfi ve I rakamı geçer.'],
        expectedTextParagraphs: shortHeadingsExpected,
        rejectUnexpectedText: false,
      }),
    'PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[], reordered=[], duplicated=[2], unexpectedCount=0, ambiguousCount=1.',
  );

  // Turkish I vs İ case/code-unit distinction (no locale-insensitive folding)
  assertCoverageFailureIncludes(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['I\nI\nEk\nNot\nBu bölümde Ek ve Not ile I harfi ve I rakamı geçer.'],
        expectedTextParagraphs: shortHeadingsExpected,
      }),
    'missing=[1, 4]',
  );
});

test('PDF text coverage: fused-word rejection and shared 4-char UTF-16 prefix collisions', () => {
  const fusedExpected = ['ÖnsözBaşlık', 'İstanbulKıyıları', 'SonuçBölümü'];
  assertCoverageFailureExact(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['ÖnsözBaşlıkİstanbulKıyılarıSonuçBölümü'],
        expectedTextParagraphs: fusedExpected,
      }),
    'PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[0, 1, 2], reordered=[], duplicated=[], unexpectedCount=1, ambiguousCount=0.',
  );

  const prefixCollisionExpected = [
    'Bölüm 1: İlk paragraf',
    'Bölüm 2: İkinci paragraf',
    'Bölüm 3: Üçüncü paragraf',
  ];
  assertCoverageFailureExact(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Bölüm 1: İlk paragraf\nBölüm 2: FARKLI METİN\nBölüm 3: Üçüncü paragraf'],
        expectedTextParagraphs: prefixCollisionExpected,
      }),
    'PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[1], reordered=[], duplicated=[], unexpectedCount=1, ambiguousCount=0.',
  );
});

interface HyphenatedScaleFixture {
  readonly expectedTextParagraphs: string[];
  readonly pagesText: string[];
  readonly splitIdx: number;
}

function formatHyphenatedParagraph(para: string, idx: number, wrapMode: 'single' | 'dense'): string {
  if (wrapMode === 'single') {
    return idx === 0 ? para.replace('yayıncılık', 'yayın-\ncılık') : para;
  }
  if (idx % 3 === 0) {
    return para.replace('yayıncılık', 'yayın-\ncılık').replace('2026-2027', '2026-\n2027');
  }
  if (idx % 3 === 1) {
    return para.replace('hyphenation', 'hyphen\u00ad\nation');
  }
  return para.replace('justification', 'justifi\u2010\ncation');
}

function buildHyphenatedMultilingualScaleFixture(
  pageCount: number,
  paragraphsPerPage: number,
  wrapMode: 'single' | 'dense',
): HyphenatedScaleFixture {
  const expectedTextParagraphs: string[] = [];
  const pageParagraphs: string[][] = [];

  for (let p = 0; p < pageCount; p += 1) {
    const pageLines: string[] = [];
    for (let k = 0; k < paragraphsPerPage; k += 1) {
      const idx = p * paragraphsPerPage + k;
      const para =
        `Bölüm ${idx + 1}: İstanbul, İzmir ve Çanakkale yayıncılık (2026-2027) ` +
        `I/İ/ı/i typography hyphenation justification paragraph (#${idx}).`;
      expectedTextParagraphs.push(para);
      pageLines.push(formatHyphenatedParagraph(para, idx, wrapMode));
    }
    pageParagraphs.push(pageLines);
  }

  const splitIdx = 47 * paragraphsPerPage + (paragraphsPerPage - 1);
  const splitPara = expectedTextParagraphs[splitIdx]!;
  const splitAt = splitPara.indexOf('cılık');
  pageParagraphs[47]![paragraphsPerPage - 1] = `${splitPara.slice(0, splitAt)}-`;
  pageParagraphs[48]!.unshift(splitPara.slice(splitAt));

  return {
    expectedTextParagraphs,
    pagesText: pageParagraphs.map((lines) => lines.join('\n')),
    splitIdx,
  };
}

test('PDF text coverage: clean 96-page Turkish and Latin hyphenated proofs (single-wrap and dense-wrap)', () => {
  for (const wrapMode of ['single', 'dense'] as const) {
    const { expectedTextParagraphs, pagesText, splitIdx } = buildHyphenatedMultilingualScaleFixture(96, 25, wrapMode);
    const result = verifyOrderedPdfTextCoverage({ pagesText, expectedTextParagraphs });
    assert.equal(result.matchedParagraphCount, 2400);
    assert.deepEqual(result.perBlockPageIndices[0], [0]);
    assert.deepEqual(result.perBlockPageIndices[splitIdx], [47, 48]);
    assert.deepEqual(result.perBlockPageIndices[2399], [95]);
    assert.deepEqual(result.missingParagraphIndices, []);
    assert.deepEqual(result.reorderedParagraphIndices, []);
    assert.deepEqual(result.duplicatedParagraphIndices, []);
    assert.deepEqual(result.unexpectedTextSegments, []);
    assert.deepEqual(result.ambiguousMatches, []);
  }
});

test('PDF text coverage: overset 96-page Turkish and Latin hyphenated proof reports missing tail paragraphs', () => {
  const { expectedTextParagraphs, pagesText } = buildHyphenatedMultilingualScaleFixture(96, 25, 'dense');
  const oversetPages = pagesText.slice(0, 94);
  const expectedMissing: number[] = [];
  for (let i = 94 * 25; i < 96 * 25; i += 1) {
    expectedMissing.push(i);
  }

  assertCoverageFailureExact(
    () => verifyOrderedPdfTextCoverage({ pagesText: oversetPages, expectedTextParagraphs }),
    `PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[${expectedMissing.join(', ')}], reordered=[], duplicated=[], unexpectedCount=0, ambiguousCount=0.`,
  );
});

test('PDF text coverage: reordered 96-page Turkish and Latin hyphenated proof fails closed with exact indices', () => {
  const { expectedTextParagraphs, pagesText } = buildHyphenatedMultilingualScaleFixture(96, 25, 'dense');
  const reorderedPages = [...pagesText];
  const page40 = reorderedPages[40]!;
  reorderedPages[40] = reorderedPages[41]!;
  reorderedPages[41] = page40;

  const expectedReordered: number[] = [];
  for (let i = 41 * 25; i < 42 * 25; i += 1) {
    expectedReordered.push(i);
  }

  assertCoverageFailureExact(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: reorderedPages,
        expectedTextParagraphs,
        rejectUnexpectedText: false,
      }),
    `PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[], reordered=[${expectedReordered.join(', ')}], duplicated=[${expectedReordered.join(', ')}], unexpectedCount=0, ambiguousCount=0.`,
  );
});

test('PDF text coverage: footnote-normalized 96-page Turkish and Latin hyphenated proof preserves wraps', () => {
  const { expectedTextParagraphs, pagesText, splitIdx } = buildHyphenatedMultilingualScaleFixture(96, 25, 'dense');
  const footnotePages = [...pagesText];
  const sources: { text: string; anchorsUtf16: number[] }[] = [];

  for (let p = 0; p < 8; p += 1) {
    const startIdx = p * 25;
    footnotePages[p] = footnotePages[p]!.replaceAll('İstanbul', `${p + 1}İstanbul`);
    for (let k = 0; k < 25; k += 1) {
      const text = expectedTextParagraphs[startIdx + k]!;
      sources.push({ text, anchorsUtf16: [text.indexOf('İstanbul')] });
    }
  }

  const normalizedPages = normalizeRenderedFootnoteLabels(footnotePages, sources);
  const result = verifyOrderedPdfTextCoverage({
    pagesText: normalizedPages,
    expectedTextParagraphs,
  });

  assert.equal(result.matchedParagraphCount, 2400);
  assert.deepEqual(result.perBlockPageIndices[0], [0]);
  assert.deepEqual(result.perBlockPageIndices[splitIdx], [47, 48]);
  assert.deepEqual(result.unexpectedTextSegments, []);
});

test('PDF text coverage: earliest wrapped match precedes later verbatim match and adjacent wraps deduplicate', () => {
  const earliest = verifyOrderedPdfTextCoverage({
    pagesText: ['Ya-\nyın Yayın'],
    expectedTextParagraphs: ['Yayın', 'Yayın'],
  });
  assert.equal(earliest.matchedParagraphCount, 2);

  const adjacent = verifyOrderedPdfTextCoverage({
    pagesText: ['ya-\nyın-\ncı-\nlık ve hy-\nphe-\nna-\ntion'],
    expectedTextParagraphs: ['yayıncılık ve hyphenation'],
  });
  assert.equal(adjacent.matchedParagraphCount, 1);
  assert.deepEqual(adjacent.unexpectedTextSegments, []);
});
