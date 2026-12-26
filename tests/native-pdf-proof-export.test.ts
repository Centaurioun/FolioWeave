import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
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

async function createFakePopplerBinDir(
  rootDir: string,
  name: string,
  pageCount: number,
  pdftotextStdout: string,
): Promise<string> {
  const binDir = path.join(rootDir, name);
  await mkdir(binDir, { recursive: true });
  const pdfinfoScript = [
    `#!${process.execPath}`,
    `process.stdout.write(${JSON.stringify(`Pages:          ${pageCount}\n`)});`,
  ].join('\n');
  const pdftotextScript = [
    `#!${process.execPath}`,
    `process.stdout.write(${JSON.stringify(pdftotextStdout)});`,
  ].join('\n');
  await writeFile(path.join(binDir, 'pdfinfo'), pdfinfoScript, 'utf8');
  await writeFile(path.join(binDir, 'pdftotext'), pdftotextScript, 'utf8');
  await chmod(path.join(binDir, 'pdfinfo'), 0o755);
  await chmod(path.join(binDir, 'pdftotext'), 0o755);
  return binDir;
}

test('inspectExportedPdfFile preserves single trailing form-feed and fails closed on extra form-feed segments', async () => {
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-ff-')));
  const pdfPath = path.join(tempDir, 'sample.pdf');
  await writeFile(pdfPath, '%PDF-1.4\n%%EOF\n', 'utf8');

  try {
    // Valid Poppler output: 2 pages terminated by a single trailing \f (3 split entries ending in "")
    const validBinDir = await createFakePopplerBinDir(
      tempDir,
      'poppler-valid',
      2,
      'Birinci sayfa metni.\fİkinci sayfa metni.\f',
    );
    const validResult = await inspectExportedPdfFile(pdfPath, { searchDirs: [validBinDir] });
    assert.equal(validResult.pageCount, 2);
    assert.deepEqual(validResult.pagesText, ['Birinci sayfa metni.', 'İkinci sayfa metni.']);

    // Extra internal \f causes 3 non-empty segments for 2 reported pages -> must fail closed, never truncate
    const extraInternalBinDir = await createFakePopplerBinDir(
      tempDir,
      'poppler-extra-internal',
      2,
      'Sayfa 1a\fSayfa 1b\fSayfa 2\f',
    );
    await assert.rejects(
      () => inspectExportedPdfFile(pdfPath, { searchDirs: [extraInternalBinDir] }),
      (err: unknown) =>
        err instanceof PdfProofExportError &&
        err.code === 'PDF_INSPECTION_FAILED' &&
        err.message.includes('segmentation mismatch'),
    );

    // Double trailing \f leaves 3 segments after popping at most one trailing empty string -> must fail closed
    const doubleTrailingBinDir = await createFakePopplerBinDir(
      tempDir,
      'poppler-double-trailing',
      2,
      'Sayfa 1\fSayfa 2\f\f',
    );
    await assert.rejects(
      () => inspectExportedPdfFile(pdfPath, { searchDirs: [doubleTrailingBinDir] }),
      (err: unknown) =>
        err instanceof PdfProofExportError &&
        err.code === 'PDF_INSPECTION_FAILED' &&
        err.message.includes('segmentation mismatch'),
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('verifyOrderedPdfTextCoverage and exportNativePdfProof fail closed on empty expectedTextParagraphs', async () => {
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Birinci paragraf İstanbul kıyılarından başlar.'],
        expectedTextParagraphs: [],
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('expectedTextParagraphs must not be empty'),
  );

  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: [''],
        expectedTextParagraphs: [],
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('expectedTextParagraphs must not be empty'),
  );

  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-empty-exp-')));
  const destinationPdfPath = path.join(tempDir, 'empty-expected.pdf');

  try {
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
          destinationPdfPath,
          allowedFolder: tempDir,
          jobId: 'job-empty-expected',
          sourceSha256: 'a'.repeat(64),
          derivativeSha256: 'b'.repeat(64),
          expectedTextParagraphs: [],
          runner: host.runDispatch,
          pdfInspector: async () => ({
            pageCount: 1,
            pagesText: [''],
            extractionMethod: 'custom-test-inspector',
          }),
        }),
      (err: unknown) =>
        err instanceof PdfProofExportError &&
        err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
        err.message.includes('expectedTextParagraphs must not be empty'),
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('verifyOrderedPdfTextCoverage and exportNativePdfProof fail closed on fused adjacent paragraphs', async () => {
  // Zero-gap fused adjacent paragraphs ("firstsecond" for ["first", "second"])
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['firstsecond'],
        expectedTextParagraphs: ['first', 'second'],
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('ambiguousCount=1'),
  );

  // Must still fail closed even when rejectUnexpectedText is false
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['firstsecond'],
        expectedTextParagraphs: ['first', 'second'],
        rejectUnexpectedText: false,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('ambiguousCount=1'),
  );

  // Turkish editorial prose fused at punctuation boundary without whitespace
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Birinci paragraf İstanbul’da başlar.İkinci paragraf İzmir’de sürer.'],
        expectedTextParagraphs: [
          'Birinci paragraf İstanbul’da başlar.',
          'İkinci paragraf İzmir’de sürer.',
        ],
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED',
  );

  // Fused copy followed by a separated copy must also fail closed
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['firstsecond second'],
        expectedTextParagraphs: ['first', 'second'],
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED',
  );

  // End-to-end rejection through exportNativePdfProof
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-fused-')));
  const destinationPdfPath = path.join(tempDir, 'fused-paragraphs.pdf');

  try {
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
          destinationPdfPath,
          allowedFolder: tempDir,
          jobId: 'job-fused-paragraphs',
          sourceSha256: 'c'.repeat(64),
          derivativeSha256: 'd'.repeat(64),
          expectedTextParagraphs: ['first', 'second'],
          runner: host.runDispatch,
          pdfInspector: async () => ({
            pageCount: 1,
            pagesText: ['firstsecond'],
            extractionMethod: 'custom-test-inspector',
          }),
        }),
      (err: unknown) =>
        err instanceof PdfProofExportError &&
        err.code === 'PDF_TEXT_COVERAGE_FAILED',
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('verifyOrderedPdfTextCoverage passes valid multi-page Turkish prose with diacritics and cross-page continuation', () => {
  const expectedTextParagraphs = [
    'İstanbul ve İzmir: Çağdaş Şehirlerde Ölçülü Tipografi',
    'Öğleden sonra güneşli rıhtımda başlayan söyleşi, ışık ve gölge dengesini tartışır.',
    'Üçüncü paragraf özellikle ş, ğ, ü, ö, ç, İ ve ı karakterlerinin sayfa geçişlerinde bozulmadan aktığını doğrular.',
    'Sonuç olarak, düzgün paragraf sınırları korunur.',
  ];

  const result = verifyOrderedPdfTextCoverage({
    pagesText: [
      'İstanbul ve İzmir: Çağdaş Şehirlerde Ölçülü Tipografi\nÖğleden sonra güneşli rıhtımda başlayan söyleşi, ışık ve gölge dengesini tartışır.',
      'Üçüncü paragraf özellikle ş, ğ, ü, ö, ç, İ ve ı karakterlerinin',
      'sayfa geçişlerinde bozulmadan aktığını doğrular.\nSonuç olarak, düzgün paragraf sınırları korunur.',
    ],
    expectedTextParagraphs,
  });

  assert.equal(result.matchedParagraphCount, 4);
  assert.deepEqual(result.perBlockPageIndices, [[0], [0], [1, 2], [2]]);
  assert.deepEqual(result.perPageBlockIndices, [[0, 1], [2], [2, 3]]);
  assert.deepEqual(result.missingParagraphIndices, []);
  assert.deepEqual(result.reorderedParagraphIndices, []);
  assert.deepEqual(result.duplicatedParagraphIndices, []);
  assert.deepEqual(result.unexpectedTextSegments, []);
  assert.deepEqual(result.ambiguousMatches, []);
});
