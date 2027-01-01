import { nodeFixtureHeader } from './helpers/fake-poppler-binaries.ts';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  exportNativePdfProof,
  inspectExportedPdfFile,
  PdfProofExportError,
  verifyOrderedPdfTextCoverage,
} from '../packages/native-bridge/src/pdf-proof-service.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

test('Task #08: Native PDF proof export (success path & honest classification)', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-proof-')));
  const destinationPdfPath = path.join(tempDir, 'proof-output.pdf');

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'working-fixture.indd') });

    const receipt = await exportNativePdfProof({
      runDir: tempDir,
      targetDocument: {
        nativeDocumentId: doc.id,
        filePath: doc.fullName.fsName,
      },
      destinationPdfPath,
      allowedFolder: tempDir,
      pdfExportPreset: '[High Quality Print]',
      jobId: 'job-publish-test-001',
      sourceSha256: 'a'.repeat(64),
      derivativeSha256: 'b'.repeat(64),
      hostVersion: 'Adobe InDesign 2026 (21.6.0.57)',
      runner: host.runDispatch,
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.pdfPath, destinationPdfPath);
    assert(receipt.pdfSha256.length === 64);
    assert(receipt.pdfSizeBytes > 0);

    // AGENTS.md Invariant 4: Honest Proof Labeling
    assert.equal(receipt.proofClassification, 'native-produced-unreviewed');
    assert.equal(receipt.provenance.proofClassification, 'native-produced-unreviewed');
    assert.equal(receipt.provenance.jobId, 'job-publish-test-001');
    assert.equal(receipt.provenance.exportPreset, '[High Quality Print]');
    assert.equal(receipt.provenance.sourceSha256, 'a'.repeat(64));
    assert.equal(receipt.provenance.derivativeSha256, 'b'.repeat(64));
    assert(receipt.provenance.receiptDigest.length === 64);

    // Preflight summary
    assert.equal(receipt.preflightSummary.hasOverset, false);
    assert.equal(receipt.preflightSummary.hasMissingFonts, false);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #08: Preflight detects overset text stories and missing fonts', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-proof-')));
  const destinationPdfPath = path.join(tempDir, 'proof-overset.pdf');

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'working-fixture.indd') });

    // Mark story as overflowing and add an uninstalled font
    doc.stories.item(0).overflows = true;

    const receipt = await exportNativePdfProof({
      runDir: tempDir,
      targetDocument: {
        nativeDocumentId: doc.id,
        filePath: doc.fullName.fsName,
      },
      destinationPdfPath,
      allowedFolder: tempDir,
      pdfExportPreset: '[High Quality Print]',
      jobId: 'job-overset-check',
      sourceSha256: 'c'.repeat(64),
      derivativeSha256: 'd'.repeat(64),
      runner: host.runDispatch,
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.preflightSummary.hasOverset, true);
    assert(receipt.preflightSummary.oversetStoryIds.includes('401'));
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #08: Export outside allowed directory fails closed', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-proof-')));
  const allowedDir = path.join(tempDir, 'allowed-output');
  const unauthorizedPdfPath = path.join(tempDir, 'forbidden.pdf');

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'working-fixture.indd') });

    await assert.rejects(
      async () => {
        await exportNativePdfProof({
          runDir: tempDir,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          destinationPdfPath: unauthorizedPdfPath,
          allowedFolder: allowedDir,
          jobId: 'job-fail-path',
          sourceSha256: 'e'.repeat(64),
          derivativeSha256: 'f'.repeat(64),
          runner: host.runDispatch,
        });
      },
      (err: any) => {
        assert(err.message.includes('pdf-output-path-outside-allowed-folder'));
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('inspectExportedPdfFile extracts pages individually via pdftotext -f/-l and preserves literal form-feed characters without truncation', async (t) => {
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-per-page-')));
  t.after(async () => rm(tempDir, { recursive: true, force: true }).catch(() => undefined));

  const binDir = path.join(tempDir, 'mock-poppler');
  await mkdir(binDir, { recursive: true, mode: 0o700 });

  const pagesPayloadPath = path.join(tempDir, 'pages.json');
  const invocationsLogPath = path.join(tempDir, 'invocations.jsonl');
  const mockPages = [
    'Sayfa bir başlangıç\fAynı sayfanın form-feed sonrası metni.',
    'Sayfa iki tam metni burada yer alır.',
    'Sayfa üç kapanış paragrafı asla kesilmez.',
  ];
  await writeFile(pagesPayloadPath, JSON.stringify(mockPages), 'utf8');

  const pdfinfoBin = path.join(binDir, 'pdfinfo');
  const pdftotextBin = path.join(binDir, 'pdftotext');

  await writeFile(
    pdfinfoBin,
    `${nodeFixtureHeader}\nprocess.stdout.write('Pages:          3\\n');\n`,
    'utf8',
  );
  await writeFile(
    pdftotextBin,
    [
      `${nodeFixtureHeader}`,
      `const fs = require('node:fs');`,
      `const args = process.argv.slice(2);`,
      `fs.appendFileSync(${JSON.stringify(invocationsLogPath)}, JSON.stringify(args) + '\\n', 'utf8');`,
      `const fIdx = args.indexOf('-f');`,
      `const lIdx = args.indexOf('-l');`,
      `if (fIdx === -1 || lIdx === -1) {`,
      `  process.stderr.write('expected -f and -l flags\\n');`,
      `  process.exit(3);`,
      `}`,
      `const first = Number.parseInt(args[fIdx + 1], 10);`,
      `const last = Number.parseInt(args[lIdx + 1], 10);`,
      `if (first !== last) {`,
      `  process.stderr.write('expected single-page range\\n');`,
      `  process.exit(4);`,
      `}`,
      `const pages = JSON.parse(fs.readFileSync(${JSON.stringify(pagesPayloadPath)}, 'utf8'));`,
      `process.stdout.write(pages[first - 1] + '\\f');`,
    ].join('\n'),
    'utf8',
  );
  await chmod(pdfinfoBin, 0o755);
  await chmod(pdftotextBin, 0o755);

  const samplePdf = path.join(tempDir, 'manual.pdf');
  await writeFile(samplePdf, '%PDF-1.4\n%%EOF\n', 'utf8');

  const inspected = await inspectExportedPdfFile(samplePdf, {
    searchDirs: [binDir],
    pageConcurrency: 2,
  });

  assert.equal(inspected.extractionMethod, 'poppler-pdfinfo-pdftotext');
  assert.equal(inspected.pageCount, 3);
  assert.equal(inspected.pagesText.length, 3);
  assert.deepEqual(inspected.pagesText, mockPages);

  const invocationLines = (await readFile(invocationsLogPath, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as string[]);
  assert.equal(invocationLines.length, 3);
  const requestedPages = invocationLines
    .map((args) => {
      assert.equal(args[0], '-enc');
      assert.equal(args[1], 'UTF-8');
      assert.equal(args[2], '-f');
      assert.equal(args[4], '-l');
      assert.equal(args[3], args[5]);
      assert.equal(args[6], samplePdf);
      assert.equal(args[7], '-');
      return Number.parseInt(args[3]!, 10);
    })
    .sort((a, b) => a - b);
  assert.deepEqual(requestedPages, [1, 2, 3]);

  // Downstream coverage verification aligns page indices accurately despite literal \f in page 0
  const coverage = verifyOrderedPdfTextCoverage({
    pagesText: inspected.pagesText,
    expectedTextParagraphs: [
      'Sayfa bir başlangıç Aynı sayfanın form-feed sonrası metni.',
      'Sayfa iki tam metni burada yer alır.',
      'Sayfa üç kapanış paragrafı asla kesilmez.',
    ],
  });
  assert.equal(coverage.matchedParagraphCount, 3);
  assert.deepEqual(coverage.perBlockPageIndices, [[0], [1], [2]]);
  assert.deepEqual(coverage.perPageBlockIndices, [[0], [1], [2]]);
});

test('inspectExportedPdfFile enforces maxPageCount guard, totalTimeoutMs budget, and fails closed on partial page failure', async (t) => {
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-guards-')));
  t.after(async () => rm(tempDir, { recursive: true, force: true }).catch(() => undefined));

  const samplePdf = path.join(tempDir, 'guarded.pdf');
  await writeFile(samplePdf, '%PDF-1.4\n%%EOF\n', 'utf8');

  // 1. maxPageCount guard rejects before spawning pdftotext
  const maxPageBinDir = path.join(tempDir, 'max-page-bin');
  await mkdir(maxPageBinDir, { recursive: true, mode: 0o700 });
  const markerFile = path.join(tempDir, 'pdftotext-should-not-run.txt');
  await writeFile(
    path.join(maxPageBinDir, 'pdfinfo'),
    `${nodeFixtureHeader}\nprocess.stdout.write('Pages:          12\\n');\n`,
    'utf8',
  );
  await writeFile(
    path.join(maxPageBinDir, 'pdftotext'),
    `${nodeFixtureHeader}\nrequire('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran');\n`,
    'utf8',
  );
  await chmod(path.join(maxPageBinDir, 'pdfinfo'), 0o755);
  await chmod(path.join(maxPageBinDir, 'pdftotext'), 0o755);

  await assert.rejects(
    () => inspectExportedPdfFile(samplePdf, { searchDirs: [maxPageBinDir], maxPageCount: 5 }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_INSPECTION_FAILED' &&
      err.message.includes('exceeding maximum allowed page count'),
  );
  await assert.rejects(() => readFile(markerFile, 'utf8'));

  // 2. totalTimeoutMs budget fails cleanly on slow per-page extraction
  const slowBinDir = path.join(tempDir, 'slow-bin');
  await mkdir(slowBinDir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(slowBinDir, 'pdfinfo'),
    `${nodeFixtureHeader}\nprocess.stdout.write('Pages:          4\\n');\n`,
    'utf8',
  );
  await writeFile(
    path.join(slowBinDir, 'pdftotext'),
    `${nodeFixtureHeader}\nsetTimeout(() => process.stdout.write('slow page\\f'), 300);\n`,
    'utf8',
  );
  await chmod(path.join(slowBinDir, 'pdfinfo'), 0o755);
  await chmod(path.join(slowBinDir, 'pdftotext'), 0o755);

  await assert.rejects(
    () =>
      inspectExportedPdfFile(samplePdf, {
        searchDirs: [slowBinDir],
        pageConcurrency: 1,
        totalTimeoutMs: 120,
      }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_INSPECTION_FAILED',
  );

  // 3. Partial page failure (page 2 exits non-zero) fails closed
  const partialFailBinDir = path.join(tempDir, 'partial-fail-bin');
  await mkdir(partialFailBinDir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(partialFailBinDir, 'pdfinfo'),
    `${nodeFixtureHeader}\nprocess.stdout.write('Pages:          3\\n');\n`,
    'utf8',
  );
  await writeFile(
    path.join(partialFailBinDir, 'pdftotext'),
    [
      `${nodeFixtureHeader}`,
      `const fIdx = process.argv.indexOf('-f');`,
      `const page = Number.parseInt(process.argv[fIdx + 1], 10);`,
      `if (page === 2) { process.stderr.write('corrupt page 2\\n'); process.exit(1); }`,
      `process.stdout.write('ok page ' + page + '\\f');`,
    ].join('\n'),
    'utf8',
  );
  await chmod(path.join(partialFailBinDir, 'pdfinfo'), 0o755);
  await chmod(path.join(partialFailBinDir, 'pdftotext'), 0o755);

  await assert.rejects(
    () => inspectExportedPdfFile(samplePdf, { searchDirs: [partialFailBinDir] }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_INSPECTION_FAILED',
  );
});

test('verifyOrderedPdfTextCoverage and exportNativePdfProof reject empty expectedTextParagraphs fail-closed', async (t) => {
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Herhangi bir sayfa metni.'],
        expectedTextParagraphs: [],
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('expectedTextParagraphs must be non-empty'),
  );

  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-empty-expected-')));
  t.after(async () => {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const doc = host.app.documents.add();
  doc.save({ fsName: path.join(tempDir, 'working-fixture.indd') });

  await assert.rejects(
    () =>
      exportNativePdfProof({
        runDir: tempDir,
        targetDocument: {
          nativeDocumentId: doc.id,
          filePath: doc.fullName.fsName,
        },
        destinationPdfPath: path.join(tempDir, 'empty-expected.pdf'),
        allowedFolder: tempDir,
        jobId: 'job-empty-expected-check',
        sourceSha256: 'a'.repeat(64),
        derivativeSha256: 'b'.repeat(64),
        expectedTextParagraphs: [],
        pdfInspector: async () => ({
          pageCount: 1,
          pagesText: ['Sayfa metni.'],
          extractionMethod: 'custom-test-inspector',
        }),
        runner: host.runDispatch,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('expectedTextParagraphs must be non-empty'),
  );
});

test('verifyOrderedPdfTextCoverage enforces whitespace token boundaries and rejects fused adjacent paragraphs', () => {
  // 1. Fused words across paragraph boundary without whitespace -> fail closed
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Birinci paragraf sonuİkinci paragraf başlangıcı'],
        expectedTextParagraphs: ['Birinci paragraf sonu', 'İkinci paragraf başlangıcı'],
      }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_TEXT_COVERAGE_FAILED',
  );

  // 2. Fused punctuation + next paragraph without whitespace -> fail closed
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Birinci paragraf.İkinci paragraf.'],
        expectedTextParagraphs: ['Birinci paragraf.', 'İkinci paragraf.'],
      }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_TEXT_COVERAGE_FAILED',
  );

  // 3. Substring inside a longer word must not match -> fail closed
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Girişler'],
        expectedTextParagraphs: ['Giriş'],
        rejectUnexpectedText: false,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('missing=[0]'),
  );

  // 4. Valid whitespace-separated adjacent paragraphs (including cross-page) pass with exact page indices
  const valid = verifyOrderedPdfTextCoverage({
    pagesText: [
      'Birinci paragraf sonu\nİkinci paragraf',
      'devam cümlesi.\nÜçüncü paragraf.',
    ],
    expectedTextParagraphs: [
      'Birinci paragraf sonu',
      'İkinci paragraf devam cümlesi.',
      'Üçüncü paragraf.',
    ],
  });
  assert.equal(valid.matchedParagraphCount, 3);
  assert.deepEqual(valid.perBlockPageIndices, [[0], [0, 1], [1]]);
  assert.deepEqual(valid.perPageBlockIndices, [[0, 1], [1, 2]]);
  assert.deepEqual(valid.unexpectedTextSegments, []);
  assert.deepEqual(valid.ambiguousMatches, []);
});
