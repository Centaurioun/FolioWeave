import assert from 'node:assert/strict';
import test from 'node:test';
import {
  reviewFolios,
  type FolioPageInput,
  type TocRowInput,
} from '../src/server/production/folio-review.ts';

test('Clean verified issue with hidden cover, Roman front matter, prefixes, leading zeros and section reset produces zero findings and never sets readiness flags', () => {
  const pages: readonly FolioPageInput[] = [
    { physicalPage: 1, nativeLabel: 'C1', printedObservation: null, observationSource: 'editor', expectedHidden: true },
    { physicalPage: 2, nativeLabel: 'i', printedObservation: 'i', observationSource: 'render', expectedHidden: false },
    { physicalPage: 3, nativeLabel: 'ii', printedObservation: 'ii', observationSource: 'render', expectedHidden: false },
    { physicalPage: 4, nativeLabel: '01', printedObservation: '01', observationSource: 'render', expectedHidden: false },
    { physicalPage: 5, nativeLabel: '02', printedObservation: '02', observationSource: 'editor', expectedHidden: false },
    { physicalPage: 6, nativeLabel: 'S-01', printedObservation: 'S-01', observationSource: 'render', expectedHidden: false },
  ];
  const toc: readonly TocRowInput[] = [
    { position: 1, physicalPage: 2, label: 'i' },
    { position: 2, physicalPage: 4, label: '01' },
    { position: 3, physicalPage: 6, label: 'S-01' },
  ];

  const result = reviewFolios(pages, toc);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.summary, {
    pageCount: 6,
    tocRowCount: 3,
    observedPageCount: 6,
    unverifiedPageCount: 0,
    findingCount: 0,
    hasUnverifiedObservations: false,
  });
  assert.equal('printedFoliosVerified' in result, false);
  assert.equal('printReady' in result, false);
  assert.equal('printedFoliosVerified' in result.summary, false);
  assert.equal('printReady' in result.summary, false);
});

test('Hidden cover with unexpected visible folio is flagged', () => {
  const pages: readonly FolioPageInput[] = [
    { physicalPage: 1, nativeLabel: '1', printedObservation: '1', observationSource: 'render', expectedHidden: true },
    { physicalPage: 2, nativeLabel: null, printedObservation: null, observationSource: 'editor', expectedHidden: true },
  ];

  const result = reviewFolios(pages, []);
  assert.deepEqual(result.findings, [
    { code: 'UNEXPECTED_VISIBLE_FOLIO', physicalPage: 1, position: null },
  ]);
});

test('Absent evidence is reported as unverified and never inferred from native metadata', () => {
  const pages: readonly FolioPageInput[] = [
    { physicalPage: 1, nativeLabel: 'C1', printedObservation: null, observationSource: null, expectedHidden: true },
    { physicalPage: 2, nativeLabel: '1', printedObservation: null, observationSource: null, expectedHidden: false },
  ];
  const toc: readonly TocRowInput[] = [
    { position: 1, physicalPage: 2, label: '1' },
  ];

  const result = reviewFolios(pages, toc);
  assert.deepEqual(result.findings, [
    { code: 'UNVERIFIED_OBSERVATION', physicalPage: 1, position: null },
    { code: 'UNVERIFIED_OBSERVATION', physicalPage: 2, position: null },
    { code: 'TOC_UNVERIFIED_OBSERVATION', physicalPage: 2, position: 1 },
  ]);
  assert.equal(result.summary.observedPageCount, 0);
  assert.equal(result.summary.unverifiedPageCount, 2);
  assert.equal(result.summary.hasUnverifiedObservations, true);
});

test('Section restarts that reuse unprefixed labels are detected as ambiguous repeated labels without altering preserved labels', () => {
  const pages: readonly FolioPageInput[] = [
    { physicalPage: 1, nativeLabel: '1', printedObservation: '1', observationSource: 'render', expectedHidden: false },
    { physicalPage: 2, nativeLabel: '2', printedObservation: '2', observationSource: 'render', expectedHidden: false },
    { physicalPage: 3, nativeLabel: '1', printedObservation: '1', observationSource: 'render', expectedHidden: false },
  ];

  const result = reviewFolios(pages, []);
  assert.deepEqual(result.findings, [
    { code: 'AMBIGUOUS_REPEATED_NATIVE_LABEL', physicalPage: 1, position: null },
    { code: 'AMBIGUOUS_REPEATED_PRINTED_LABEL', physicalPage: 1, position: null },
    { code: 'AMBIGUOUS_REPEATED_NATIVE_LABEL', physicalPage: 3, position: null },
    { code: 'AMBIGUOUS_REPEATED_PRINTED_LABEL', physicalPage: 3, position: null },
  ]);
});

test('Preserves Roman case, prefixes, and leading zeros strictly as exact mismatches', () => {
  const pages: readonly FolioPageInput[] = [
    { physicalPage: 1, nativeLabel: 'IV', printedObservation: 'iv', observationSource: 'render', expectedHidden: false },
    { physicalPage: 2, nativeLabel: '04', printedObservation: '4', observationSource: 'render', expectedHidden: false },
    { physicalPage: 3, nativeLabel: 'A-1', printedObservation: '1', observationSource: 'editor', expectedHidden: false },
  ];

  const result = reviewFolios(pages, []);
  assert.deepEqual(result.findings, [
    { code: 'PRINTED_NATIVE_MISMATCH', physicalPage: 1, position: null },
    { code: 'PRINTED_NATIVE_MISMATCH', physicalPage: 2, position: null },
    { code: 'PRINTED_NATIVE_MISMATCH', physicalPage: 3, position: null },
  ]);
});

test('Shifted contents, multiple TOC entries on one page, and invalid TOC references are detected with codes and page/position only', () => {
  const pages: readonly FolioPageInput[] = [
    { physicalPage: 1, nativeLabel: '1', printedObservation: '1', observationSource: 'render', expectedHidden: false },
    { physicalPage: 2, nativeLabel: '2', printedObservation: '2', observationSource: 'render', expectedHidden: false },
    { physicalPage: 3, nativeLabel: '3', printedObservation: null, observationSource: 'editor', expectedHidden: false },
  ];
  const toc: readonly TocRowInput[] = [
    { position: 1, physicalPage: 2, label: '1' },
    { position: 2, physicalPage: 2, label: '2' },
    { position: 3, physicalPage: 3, label: '3' },
    { position: 4, physicalPage: 9, label: '9' },
  ];

  const result = reviewFolios(pages, toc);
  assert.deepEqual(result.findings, [
    { code: 'TOC_NATIVE_MISMATCH', physicalPage: 2, position: 1 },
    { code: 'TOC_PRINTED_MISMATCH', physicalPage: 2, position: 1 },
    { code: 'MISSING_PRINTED_FOLIO', physicalPage: 3, position: null },
    { code: 'TOC_PRINTED_MISMATCH', physicalPage: 3, position: 3 },
    { code: 'TOC_INVALID_REFERENCE', physicalPage: 9, position: 4 },
  ]);
  for (const finding of result.findings) {
    assert.deepEqual(Object.keys(finding).sort(), ['code', 'physicalPage', 'position']);
  }
});

test('Detects missing native labels and blank TOC labels', () => {
  const pages: readonly FolioPageInput[] = [
    { physicalPage: 1, nativeLabel: null, printedObservation: '1', observationSource: 'render', expectedHidden: false },
    { physicalPage: 2, nativeLabel: '   ', printedObservation: '2', observationSource: 'editor', expectedHidden: false },
  ];
  const toc: readonly TocRowInput[] = [
    { position: 1, physicalPage: 1, label: '' },
    { position: 2, physicalPage: 2, label: '   ' },
  ];

  const result = reviewFolios(pages, toc);
  assert.deepEqual(result.findings, [
    { code: 'MISSING_NATIVE_LABEL', physicalPage: 1, position: null },
    { code: 'TOC_MISSING_LABEL', physicalPage: 1, position: 1 },
    { code: 'MISSING_NATIVE_LABEL', physicalPage: 2, position: null },
    { code: 'TOC_MISSING_LABEL', physicalPage: 2, position: 2 },
  ]);
});

test('Preserves input immutability and produces deterministic output regardless of input ordering', () => {
  const p1: FolioPageInput = Object.freeze({
    physicalPage: 1,
    nativeLabel: '1',
    printedObservation: '2',
    observationSource: 'render',
    expectedHidden: false,
  });
  const p2: FolioPageInput = Object.freeze({
    physicalPage: 2,
    nativeLabel: '2',
    printedObservation: null,
    observationSource: null,
    expectedHidden: false,
  });
  const t1: TocRowInput = Object.freeze({ position: 1, physicalPage: 1, label: '1' });
  const t2: TocRowInput = Object.freeze({ position: 2, physicalPage: 2, label: '2' });

  const orderedPages = Object.freeze([p1, p2]);
  const reversedPages = Object.freeze([p2, p1]);
  const orderedToc = Object.freeze([t1, t2]);
  const reversedToc = Object.freeze([t2, t1]);

  const forward = reviewFolios(orderedPages, orderedToc);
  const reversed = reviewFolios(reversedPages, reversedToc);

  assert.deepEqual(forward, reversed);
  assert.equal(orderedPages[0], p1);
  assert.equal(reversedPages[0], p2);
});

test('Accepts empty inputs and null-prototype plain records', () => {
  const empty = reviewFolios([], []);
  assert.deepEqual(empty.findings, []);
  assert.equal(empty.summary.pageCount, 0);
  assert.equal(empty.summary.tocRowCount, 0);

  const nullProtoPage = Object.assign(Object.create(null) as Record<string, unknown>, {
    physicalPage: 1,
    nativeLabel: '1',
    printedObservation: '1',
    observationSource: 'render',
    expectedHidden: false,
  }) as unknown as FolioPageInput;

  const res = reviewFolios([nullProtoPage], []);
  assert.deepEqual(res.findings, []);
});

test('Rejects duplicate physical pages, invalid indices, unattributed observations, untrusted payloads, and row count limits', () => {
  const validPage: FolioPageInput = {
    physicalPage: 1,
    nativeLabel: '1',
    printedObservation: '1',
    observationSource: 'render',
    expectedHidden: false,
  };
  const protoPage = Object.create(validPage) as FolioPageInput;

  assert.throws(() => reviewFolios(null as unknown as readonly FolioPageInput[], []), /INVALID_PAGES_INPUT/);
  assert.throws(() => reviewFolios([validPage], null as unknown as readonly TocRowInput[]), /INVALID_TOC_INPUT/);
  assert.throws(() => reviewFolios([protoPage], []), /INVALID_PAGE_RECORD/);
  assert.throws(() => reviewFolios([new Date() as unknown as FolioPageInput], []), /INVALID_PAGE_RECORD/);
  assert.throws(() => reviewFolios([validPage, validPage], []), /DUPLICATE_PHYSICAL_PAGE/);
  assert.throws(() => reviewFolios([{ ...validPage, physicalPage: 0 }], []), /INVALID_PHYSICAL_PAGE_INDEX/);
  assert.throws(() => reviewFolios([{ ...validPage, physicalPage: -1 }], []), /INVALID_PHYSICAL_PAGE_INDEX/);
  assert.throws(() => reviewFolios([{ ...validPage, physicalPage: 1.5 }], []), /INVALID_PHYSICAL_PAGE_INDEX/);
  assert.throws(() => reviewFolios([{ ...validPage, physicalPage: Number.NaN }], []), /INVALID_PHYSICAL_PAGE_INDEX/);
  assert.throws(() => reviewFolios([{ ...validPage, physicalPage: 10_001 }], []), /INVALID_PHYSICAL_PAGE_INDEX/);
  assert.throws(() => reviewFolios([validPage], [{ position: 0, physicalPage: 1, label: '1' }]), /INVALID_TOC_POSITION_INDEX/);
  assert.throws(() => reviewFolios([validPage], [{ position: 1, physicalPage: 0, label: '1' }]), /INVALID_TOC_PHYSICAL_PAGE_INDEX/);
  assert.throws(() => reviewFolios([{ ...validPage, observationSource: null }], []), /UNATTRIBUTED_PRINTED_OBSERVATION/);
  assert.throws(() => reviewFolios([{ ...validPage, nativeLabel: '1\n2' }], []), /INVALID_NATIVE_LABEL/);
  assert.throws(() => reviewFolios([{ ...validPage, printedObservation: '1\u0085' }], []), /INVALID_PRINTED_OBSERVATION/);
  assert.throws(() => reviewFolios([{ ...validPage, nativeLabel: 'x'.repeat(129) }], []), /INVALID_NATIVE_LABEL/);
  assert.throws(() => reviewFolios([validPage], [{ position: 1, physicalPage: 1, label: '1\u0000' }]), /INVALID_TOC_LABEL/);
  assert.throws(
    () => reviewFolios([validPage], [
      { position: 1, physicalPage: 1, label: '1' },
      { position: 1, physicalPage: 1, label: '1' },
    ]),
    /DUPLICATE_TOC_POSITION/,
  );
  assert.throws(
    () => reviewFolios([{ ...validPage, observationSource: 'ocr' as unknown as FolioPageInput['observationSource'] }], []),
    /INVALID_OBSERVATION_SOURCE/,
  );

  const tooManyPages: FolioPageInput[] = Array.from({ length: 10_001 }, (_, i) => ({
    physicalPage: i + 1,
    nativeLabel: String(i + 1),
    printedObservation: String(i + 1),
    observationSource: 'render',
    expectedHidden: false,
  }));
  assert.throws(() => reviewFolios(tooManyPages, []), /TOO_MANY_PAGES/);

  const tooManyToc: TocRowInput[] = Array.from({ length: 1_001 }, (_, i) => ({
    position: i + 1,
    physicalPage: 1,
    label: '1',
  }));
  assert.throws(() => reviewFolios([validPage], tooManyToc), /TOO_MANY_TOC_ROWS/);
});

test('Handles maximum allowed boundary (10000 pages and 1000 TOC rows) deterministically and fast', () => {
  const maxPages: FolioPageInput[] = Array.from({ length: 10_000 }, (_, i) => {
    const pageNum = i + 1;
    const label = String(pageNum).padStart(5, '0');
    return {
      physicalPage: pageNum,
      nativeLabel: label,
      printedObservation: label,
      observationSource: 'render',
      expectedHidden: false,
    };
  });
  const maxToc: TocRowInput[] = Array.from({ length: 1_000 }, (_, i) => {
    const targetPage = (i + 1) * 10;
    return {
      position: i + 1,
      physicalPage: targetPage,
      label: String(targetPage).padStart(5, '0'),
    };
  });

  const startedAt = performance.now();
  const result = reviewFolios(maxPages, maxToc);
  const elapsedMs = performance.now() - startedAt;

  assert.deepEqual(result.findings, []);
  assert.equal(result.summary.pageCount, 10_000);
  assert.equal(result.summary.tocRowCount, 1_000);
  assert.equal(result.summary.observedPageCount, 10_000);
  assert.ok(elapsedMs < 500, `Expected max-boundary review under 500ms, got ${elapsedMs.toFixed(2)}ms`);
});

test('Rejects sparse arrays, missing own properties, non-boolean expectedHidden, and non-string TOC labels', () => {
  const validPage: FolioPageInput = {
    physicalPage: 1,
    nativeLabel: '1',
    printedObservation: '1',
    observationSource: 'render',
    expectedHidden: false,
  };
  const sparse = new Array<FolioPageInput>(2);
  sparse[0] = validPage;

  assert.throws(() => reviewFolios(sparse, []), /INVALID_PAGE_RECORD/);
  assert.throws(
    () => reviewFolios([{ ...validPage, expectedHidden: 'false' as unknown as boolean }], []),
    /INVALID_EXPECTED_HIDDEN/,
  );
  assert.throws(
    () => reviewFolios([{ physicalPage: 1 } as unknown as FolioPageInput], []),
    /INVALID_NATIVE_LABEL/,
  );
  assert.throws(
    () => reviewFolios([validPage], [{ position: 1, physicalPage: 1, label: null as unknown as string }]),
    /INVALID_TOC_LABEL/,
  );
});

test('TOC row referencing a hidden cover with no observed printed folio reports printed mismatch', () => {
  const pages: readonly FolioPageInput[] = [
    { physicalPage: 1, nativeLabel: 'C1', printedObservation: null, observationSource: 'editor', expectedHidden: true },
  ];
  const toc: readonly TocRowInput[] = [
    { position: 1, physicalPage: 1, label: 'C1' },
  ];

  const result = reviewFolios(pages, toc);
  assert.deepEqual(result.findings, [
    { code: 'TOC_PRINTED_MISMATCH', physicalPage: 1, position: 1 },
  ]);
});

test('Handles prototype-property label strings safely without prototype pollution', () => {
  const pages: readonly FolioPageInput[] = [
    { physicalPage: 1, nativeLabel: '__proto__', printedObservation: '__proto__', observationSource: 'editor', expectedHidden: false },
    { physicalPage: 2, nativeLabel: 'constructor', printedObservation: 'constructor', observationSource: 'render', expectedHidden: false },
    { physicalPage: 3, nativeLabel: '__proto__', printedObservation: '__proto__', observationSource: 'editor', expectedHidden: false },
  ];
  const toc: readonly TocRowInput[] = [
    { position: 1, physicalPage: 2, label: 'constructor' },
  ];

  const result = reviewFolios(pages, toc);
  assert.deepEqual(result.findings, [
    { code: 'AMBIGUOUS_REPEATED_NATIVE_LABEL', physicalPage: 1, position: null },
    { code: 'AMBIGUOUS_REPEATED_PRINTED_LABEL', physicalPage: 1, position: null },
    { code: 'AMBIGUOUS_REPEATED_NATIVE_LABEL', physicalPage: 3, position: null },
    { code: 'AMBIGUOUS_REPEATED_PRINTED_LABEL', physicalPage: 3, position: null },
  ]);
});

test('Distinguishes out-of-range TOC page reference (finding) from invalid TOC page index (rejection)', () => {
  const pages: readonly FolioPageInput[] = [
    { physicalPage: 1, nativeLabel: 'Ek-01', printedObservation: 'Ek-01', observationSource: 'render', expectedHidden: false },
  ];

  const res = reviewFolios(pages, [{ position: 1, physicalPage: 10_001, label: 'Ek-01' }]);
  assert.deepEqual(res.findings, [
    { code: 'TOC_INVALID_REFERENCE', physicalPage: 10_001, position: 1 },
  ]);

  assert.throws(
    () => reviewFolios(pages, [{ position: 1, physicalPage: Number.POSITIVE_INFINITY, label: 'Ek-01' }]),
    /INVALID_TOC_PHYSICAL_PAGE_INDEX/,
  );
  assert.throws(
    () => reviewFolios(pages, [{ position: 1, physicalPage: Number.MAX_SAFE_INTEGER + 1, label: 'Ek-01' }]),
    /INVALID_TOC_PHYSICAL_PAGE_INDEX/,
  );
});

test('Worst-case adversarial load (10000 repeated labels and 1000 shifted TOC rows) completes fast and strictly ordered', () => {
  const pages: FolioPageInput[] = Array.from({ length: 10_000 }, (_, i) => ({
    physicalPage: i + 1,
    nativeLabel: '1',
    printedObservation: '1',
    observationSource: 'render',
    expectedHidden: false,
  }));
  const toc: TocRowInput[] = Array.from({ length: 1_000 }, (_, i) => ({
    position: i + 1,
    physicalPage: i + 1,
    label: '2',
  }));

  const startedAt = performance.now();
  const result = reviewFolios(pages, toc);
  const elapsedMs = performance.now() - startedAt;

  assert.equal(result.findings.length, 22_000);
  assert.equal(result.summary.findingCount, 22_000);
  assert.ok(elapsedMs < 500, `Expected adversarial worst-case under 500ms, got ${elapsedMs.toFixed(2)}ms`);

  for (let i = 1; i < result.findings.length; i += 1) {
    const prev = result.findings[i - 1]!;
    const curr = result.findings[i]!;
    assert.ok(
      prev.physicalPage < curr.physicalPage
      || (prev.physicalPage === curr.physicalPage && (prev.position ?? 0) <= (curr.position ?? 0)),
    );
  }
});
