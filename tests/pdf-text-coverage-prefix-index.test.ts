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

const HYPHEN_WRAPS = ['-\n', '\u00ad\n', '\u2010\n'] as const;

function renderHyphenatedParagraph(idx: number): { expected: string; rendered: string } {
  const wrap = HYPHEN_WRAPS[idx % HYPHEN_WRAPS.length]!;
  if (idx % 2 === 0) {
    const expected =
      `Bölüm ${idx + 1}: İstanbul, İzmir ve Çanakkale yayıncılık 2026-2027 ` +
      `dönemi I/İ/ı/i tipografi dizgisi (#${idx}).`;
    const rendered =
      `Bölüm ${idx + 1}: İstanbul, İzmir ve Çanakkale ya${wrap}yıncılık 2026-\n2027 ` +
      `dönemi I/İ/ı/i tipog${wrap}rafi dizgisi (#${idx}).`;
    return { expected, rendered };
  }
  const expected =
    `Section ${idx + 1}: Typographic hyphenation verification across editorial ` +
    `columns and 2026-2027 archives (#${idx}).`;
  const rendered =
    `Section ${idx + 1}: Typo${wrap}graphic hyphen${wrap}ation verification across editorial ` +
    `columns and 2026-\n2027 archives (#${idx}).`;
  return { expected, rendered };
}

function buildHyphenatedScaleFixture(pageCount: number, paragraphsPerPage: number): {
  expectedTextParagraphs: string[];
  pagesText: string[];
  splitIdx: number;
} {
  const expectedTextParagraphs: string[] = [];
  const pageParagraphs: string[][] = [];

  for (let p = 0; p < pageCount; p += 1) {
    const pageLines: string[] = [];
    for (let k = 0; k < paragraphsPerPage; k += 1) {
      const { expected, rendered } = renderHyphenatedParagraph(p * paragraphsPerPage + k);
      expectedTextParagraphs.push(expected);
      pageLines.push(rendered);
    }
    pageParagraphs.push(pageLines);
  }

  const splitIdx = 47 * paragraphsPerPage + (paragraphsPerPage - 1);
  const page47Lines = pageParagraphs[47]!;
  const splitRendered = page47Lines[page47Lines.length - 1]!;
  const splitAt = splitRendered.indexOf('verification');
  page47Lines[page47Lines.length - 1] = splitRendered.slice(0, splitAt).trimEnd();
  pageParagraphs[48]!.unshift(splitRendered.slice(splitAt));

  return {
    expectedTextParagraphs,
    pagesText: pageParagraphs.map((lines) => lines.join('\n')),
    splitIdx,
  };
}

test('PDF text coverage: clean 96-page Turkish & Latin hyphenated proof (-\\n, \\u00ad\\n, \\u2010\\n)', () => {
  const pageCount = 96;
  const paragraphsPerPage = 25;
  const { expectedTextParagraphs, pagesText, splitIdx } = buildHyphenatedScaleFixture(
    pageCount,
    paragraphsPerPage,
  );

  const result = verifyOrderedPdfTextCoverage({ pagesText, expectedTextParagraphs });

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

test('PDF text coverage: 96-page hyphenated Turkish & Latin proof with 50 missing overset paragraphs', () => {
  const pageCount = 96;
  const paragraphsPerPage = 25;
  const total = pageCount * paragraphsPerPage;
  const oversetCount = 50;
  const { expectedTextParagraphs, pagesText } = buildHyphenatedScaleFixture(
    pageCount,
    paragraphsPerPage,
  );

  const truncatedPages = pagesText.slice(0, pageCount - 2);
  const expectedMissingIndices = Array.from(
    { length: oversetCount },
    (_, offset) => total - oversetCount + offset,
  );

  assertCoverageFailureExact(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: truncatedPages,
        expectedTextParagraphs,
      }),
    `PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[${expectedMissingIndices.join(', ')}], reordered=[], duplicated=[], unexpectedCount=0, ambiguousCount=0.`,
  );
});

test('PDF text coverage: 96-page hyphenated Turkish & Latin proof with 50 reordered paragraphs', () => {
  const pageCount = 96;
  const paragraphsPerPage = 25;
  const { expectedTextParagraphs, pagesText } = buildHyphenatedScaleFixture(
    pageCount,
    paragraphsPerPage,
  );

  const movedPages = [...pagesText.slice(94, 96), ...pagesText.slice(0, 94)];
  const expectedReorderedIndices = Array.from({ length: 50 }, (_, offset) => 2350 + offset);

  assertCoverageFailureExact(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: movedPages,
        expectedTextParagraphs,
        rejectUnexpectedText: false,
      }),
    `PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[], reordered=[${expectedReorderedIndices.join(', ')}], duplicated=[${expectedReorderedIndices.join(', ')}], unexpectedCount=0, ambiguousCount=0.`,
  );
});

test('PDF text coverage: 96-page hyphenated Turkish & Latin proof with normalizeRenderedFootnoteLabels', () => {
  const pageCount = 96;
  const paragraphsPerPage = 25;
  const { expectedTextParagraphs, pagesText } = buildHyphenatedScaleFixture(
    pageCount,
    paragraphsPerPage,
  );

  const sources: { text: string; anchorsUtf16: number[] }[] = [];
  const labeledPages = pagesText.map((page, pageIndex) => {
    if (pageIndex % 4 !== 0) return page;
    const paraIdx = pageIndex * paragraphsPerPage;
    const expected = expectedTextParagraphs[paraIdx]!;
    const marker = ' dönemi';
    const anchor = expected.indexOf(marker);
    sources.push({ text: expected, anchorsUtf16: [anchor] });
    const noteNumber = pageIndex / 4 + 1;
    const markerPos = page.indexOf(marker);
    return `${page.slice(0, markerPos)}${noteNumber}${page.slice(markerPos)}`;
  });

  const normalized = normalizeRenderedFootnoteLabels(labeledPages, sources);
  const result = verifyOrderedPdfTextCoverage({
    pagesText: normalized,
    expectedTextParagraphs,
  });

  assert.equal(result.matchedParagraphCount, pageCount * paragraphsPerPage);
  assert.deepEqual(result.missingParagraphIndices, []);
  assert.deepEqual(result.reorderedParagraphIndices, []);
  assert.deepEqual(result.duplicatedParagraphIndices, []);
  assert.deepEqual(result.unexpectedTextSegments, []);
});
