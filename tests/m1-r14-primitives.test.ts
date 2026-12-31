import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { stageImages, placeOrInspectImages } from '../packages/native-bridge/src/issue-images.ts';
import { NativeComposedInspectionReportSchema } from '../packages/native-bridge/src/r12/native-verification-contracts.ts';
import {
  adjustStoryFit,
  applySelectiveStoryRevision,
  composeMultiArticle,
  exportIdmlFromIndd,
  inspectProofFonts,
  reconcileTimedOutStepArtifacts,
  renderAllProofPagesToPng,
  updateTocAndFolios,
} from '../packages/native-bridge/src/r14/native-composition-primitives.ts';

function buildMinimalTwoPagePdf(): Buffer {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '6 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 20 100 Td (Sayfa 1 Proof) Tj ET\nendstream\nendobj\n',
    '7 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 20 100 Td (Sayfa 2 Proof) Tj ET\nendstream\nendobj\n',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'ascii'));
    out += obj;
  }
  const xrefStart = Buffer.byteLength(out, 'ascii');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(out, 'ascii');
}

function fakeRunner(handler: (params: Record<string, unknown>, stepName: string) => Promise<Record<string, unknown>> | Record<string, unknown>): AppleEventScriptRunner {
  return async (req) => {
    const parsedResult = await handler(req.params, req.stepName);
    return {
      stdout: '',
      resultJson: JSON.stringify(parsedResult),
      parsedResult,
      durationMs: 12,
      paramsPath: path.join(req.runDir, `${req.stepName}-params.json`),
      resultPath: path.join(req.runDir, `${req.stepName}-result.json`),
      bootstrapPath: path.join(req.runDir, `${req.stepName}-bootstrap.jsx`),
      heartbeatPath: path.join(req.runDir, `${req.stepName}-heartbeat.json`),
    };
  };
}

test('M1 R14: exportIdmlFromIndd preserves source SHA-256 and validates canonical IDML export', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m1-exp-')));
  try {
    const srcIndd = path.join(runDir, 'issue-86-ref.indd');
    const dstIdml = path.join(runDir, 'issue-86-ref.idml');
    const srcBytes = Buffer.from('SYNTHETIC-INDD-HEADER-BYTES-FOR-M1');
    await writeFile(srcIndd, srcBytes);
    const idmlBytes = await buildSyntheticIdmlBuffer('three-active-stories');

    const receipt = await exportIdmlFromIndd({
      runDir,
      sourceInddPath: srcIndd,
      destinationIdmlPath: dstIdml,
      runner: fakeRunner(async (params) => {
        assert.equal(params.operation, 'export-idml-from-indd');
        assert.notEqual(params.sourceInddPath, srcIndd);
        await writeFile(String(params.destinationIdmlPath), idmlBytes);
        return {
          ok: true,
          operation: 'export-idml-from-indd',
          documentId: 'doc-86',
          exportedIdmlPath: String(params.destinationIdmlPath),
          pageCount: 2,
          spreadCount: 1,
          storyCount: 3,
          missingFonts: [],
          linkSummary: { total: 0, missing: 0 },
        };
      }),
    });

    assert.equal(receipt.sourceInddSha256, createHash('sha256').update(srcBytes).digest('hex'));
    assert.equal(receipt.exportedIdmlSha256, createHash('sha256').update(idmlBytes).digest('hex'));
    assert.equal(receipt.storyCount, 3);
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('M1 R14: composeMultiArticle, adjustStoryFit, updateTocAndFolios, applySelectiveStoryRevision & fontReconciliation schema', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m1-r14-')));
  try {
    const runner = fakeRunner((params) => {
      if (params.operation === 'compose-multi-article') {
        return {
          ok: true,
          operation: 'compose-multi-article',
          documentId: 101,
          storyChecks: [{
            storyId: 'uStory1',
            isActiveVisible: true,
            storyContext: 'document-active',
            visibleFrameCount: 2,
            frameIds: ['f1', 'f2'],
            checkStatus: 'verified-active',
          }],
          composedArticles: [{ articleId: 'art-1', storyId: 'uStory1', placedBlockCount: 2, paragraphCount: 2, characterCount: 44, overflows: false }],
          pageCount: 4,
          spreadCount: 2,
          createdPageCount: 2,
          createdFrameCount: 2,
          oversetStoryIds: [],
        };
      }
      if (params.operation === 'adjust-story-fit') {
        return {
          ok: true,
          operation: 'adjust-story-fit',
          documentId: 101,
          rolledBack: true,
          rollbackReason: 'REGRESSION_OVERSET_INCREASED',
          adjustments: [{
            adjustmentId: 'adj-1',
            articlePosition: 1,
            strategy: 'tracking',
            appliedValue: '-8',
            attempts: 1,
            oversetBefore: true,
            oversetAfter: true,
            rolledBack: true,
            rollbackReason: 'REGRESSION_OVERSET_INCREASED',
          }],
        };
      }
      if (params.operation === 'update-toc-and-folios') {
        return {
          ok: true,
          operation: 'update-toc-and-folios',
          documentId: 101,
          converged: true,
          iterations: 2,
          maxIterations: 3,
          tocEntriesCount: 2,
          tocEntries: ['Başyazı\t3', 'Dosya\t5'],
          pages: [{ pageIndex: 0, pageNumber: 1, pageLabel: '1', itemCount: 2 }],
          mismatchedFolios: [],
          blankUnexpectedPages: [],
        };
      }
      return {
        ok: true,
        operation: 'apply-selective-story-revision',
        documentId: 101,
        targetStoryId: 'uStory1',
        updatedParagraphIndices: [1],
        preservedParagraphCount: 1,
        paragraphCountAfter: 2,
        overflows: false,
      };
    });

    const composed = await composeMultiArticle({
      runDir,
      targetDocument: { nativeDocumentId: 101, filePath: null },
      articles: [{
        articleId: 'art-1',
        targetStoryId: 'uStory1',
        blocks: [
          { kind: 'paragraph', styleRole: 'heading', text: 'Başyazı Başlığı' },
          { kind: 'paragraph', styleRole: 'poetry', text: 'Birinci dize\nİkinci dize' },
        ],
      }],
      runner,
    });
    assert.equal(composed.createdPageCount, 2);
    assert.equal(composed.storyChecks[0]!.isActiveVisible, true);
    assert.equal(composed.storyChecks[0]!.checkStatus, 'verified-active');

    const fit = await adjustStoryFit({
      runDir,
      targetDocument: { nativeDocumentId: 101, filePath: null },
      targets: [{ storyId: 'uStory1', position: 0 }],
      runner,
    });
    assert.equal(fit.rolledBack, true);
    assert.equal(fit.adjustments[0]!.rolledBack, true);

    const toc = await updateTocAndFolios({
      runDir,
      targetDocument: { nativeDocumentId: 101, filePath: null },
      expectedEntries: [{ label: 'Başyazı' }],
      runner,
    });
    assert.equal(toc.convergence.converged, true);
    assert.equal(toc.tocEntries.length, 2);

    const rev = await applySelectiveStoryRevision({
      runDir,
      targetDocument: { nativeDocumentId: 101, filePath: null },
      targetStoryId: 'uStory1',
      expectedParagraphCount: 2,
      edits: [{ paragraphIndex: 1, expectedCurrentText: 'Eski metin', replacementText: 'Yeni metin' }],
      runner,
    });
    assert.equal(rev.preservedParagraphCount, 1);

    const inspected = NativeComposedInspectionReportSchema.parse({
      ok: true,
      operation: 'inspect-composed-document',
      capturedAt: new Date().toISOString(),
      document: {
        id: '101',
        name: 'synthetic-proof.indd',
        fullName: null,
        filePath: null,
        saved: false,
        modified: true,
        pageCount: 2,
        spreadCount: 1,
        storyCount: 1,
        textFrameCount: 1,
        horizontalUnits: 'POINTS',
        verticalUnits: 'POINTS',
      },
      spreads: [{ id: 'sp1', index: 0, pageIds: ['p1', 'p2'] }],
      pages: [{ id: 'p1', index: 0, name: '1', spreadId: 'sp1', bounds: [0, 0, 842, 595] }],
      textFrames: [],
      stories: [],
      fonts: [],
      fontReconciliation: [
        {
          fontFamily: 'CustomSerif',
          fontStyle: 'Regular',
          fullName: 'CustomSerif-Regular',
          inDocumentFontList: true,
          inCharacterRangeFonts: true,
          documentStatus: 'missing',
          reconciliationStatus: 'missing-from-system',
          affectedStoryIds: ['uStory1'],
        },
        {
          fontFamily: 'Minion Pro',
          fontStyle: 'Regular',
          fullName: 'MinionPro-Regular',
          inDocumentFontList: true,
          inCharacterRangeFonts: true,
          documentStatus: 'installed',
          reconciliationStatus: 'verified-installed',
          affectedStoryIds: ['uStory1'],
        },
      ],
      preflightSummary: {
        hasOverset: false,
        oversetStoryIds: [],
        oversetFrameIds: [],
        hasMissingFonts: true,
        missingFonts: ['CustomSerif-Regular'],
      },
    });
    assert.equal(inspected.fontReconciliation?.[0]?.reconciliationStatus, 'missing-from-system');
    assert.equal(inspected.fontReconciliation?.[1]?.reconciliationStatus, 'verified-installed');
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('M1 R14: issue-images supports >100 items, extended extensions, PPI/crop/caption/credit metadata', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m1-img-')));
  try {
    const imgA = Buffer.from('fake-tif-image-bytes-A');
    const imgB = Buffer.from('fake-eps-image-bytes-B');
    const shaA = createHash('sha256').update(imgA).digest('hex');
    const shaB = createHash('sha256').update(imgB).digest('hex');
    const instructions = Array.from({ length: 105 }, (_, idx) => ({
      frameRef: createHash('sha256').update(`frame-${idx}`).digest('hex'),
      sha256: idx % 2 === 0 ? shaA : shaB,
      ext: (idx % 2 === 0 ? 'tif' : 'eps') as 'tif' | 'eps',
      fit: 'cover' as const,
      pageIndex: idx % 10,
      originalName: `photo-${idx}.${idx % 2 === 0 ? 'tif' : 'eps'}`,
      rect: [10, 10, 110, 110] as [number, number, number, number],
      minimumPpi: 250,
      captionText: `Altyazı ${idx}`,
      creditText: 'Folio Fotoğraf',
    }));
    const assets = new Map<string, Buffer>([[shaA, imgA], [shaB, imgB]]);
    await stageImages(runDir, { instructions, assets });

    const out = await placeOrInspectImages(
      fakeRunner((params) => ({
        ok: true,
        operation: 'issue-images',
        documentId: '202',
        applied: true,
        frames: (params.items as Array<{ frameRef: string; sha256: string; pageIndex: number }>).map((item) => ({
          frameRef: item.frameRef,
          sha256: item.sha256,
          pageIndex: item.pageIndex,
          bounds: [10, 10, 110, 110],
          graphic: [10, 10, 110, 110],
          measuredEffectivePpi: 300,
          cropBounds: { topPt: 0, leftPt: 0, bottomPt: 100, rightPt: 100 },
          captionText: 'Altyazı',
          creditText: 'Folio Fotoğraf',
        })),
      })),
      runDir,
      { nativeDocumentId: '202', filePath: null },
      { instructions, assets },
    );
    assert.equal(out.length, 105);
    assert.equal(out[0]!.measuredEffectivePpi, 300);
    assert.equal(out[104]!.creditText, 'Folio Fotoğraf');
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('M1 R14: renderAllProofPagesToPng, inspectProofFonts & reconcileTimedOutStepArtifacts work cleanly', async () => {
  const workDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m1-pdf-')));
  try {
    const pdfBytes = buildMinimalTwoPagePdf();
    const pdfPath = path.join(workDir, 'proof.pdf');
    const pngDir = path.join(workDir, 'pages');
    const binDir = path.join(workDir, 'poppler-bin');
    const samplePngPath = path.join(workDir, 'sample-proof.png');
    await mkdir(binDir, { recursive: true, mode: 0o700 });
    await writeFile(pdfPath, pdfBytes);
    await writeFile(
      samplePngPath,
      Buffer.from('89504e470d0a1a0a0000000d4948445200000002000000020802000000fdd49a730000000e49444154789c63f80f060c100a0053ba0bf598ac20670000000049454e44ae426082', 'hex'),
    );

    const writeShim = async (name: string, scriptBody: string) => {
      const shimPath = path.join(binDir, name);
      await writeFile(shimPath, `#!/bin/sh\n${scriptBody}\n`, 'utf8');
      await chmod(shimPath, 0o755);
    };
    await writeShim('pdfinfo', 'printf "Pages:          2\\n"');
    await writeShim('pdftotext', 'printf "Sayfa 1 Proof\\fSayfa 2 Proof"');
    await writeShim('pdftoppm', `cat >/dev/null\nexec cat "${samplePngPath}"`);
    await writeShim(
      'pdffonts',
      'cat >/dev/null\nprintf "name                                 type              encoding         emb sub uni object ID\\n"\nprintf "%s\\n" "------------------------------------ ----------------- ---------------- --- --- --- ---------"\nprintf "Helvetica                            Type 1            Standard         no  no  no       5  0\\n"',
    );

    const rendered = await renderAllProofPagesToPng(pdfPath, {
      scale: 960,
      dpi: 72,
      outputDir: pngDir,
      pageLabels: ['i', '1'],
      searchDirs: [binDir],
    });
    assert.equal(rendered.length, 2);
    assert.equal(rendered[0]!.metadata.pageNumber, 1);
    assert.equal(rendered[0]!.metadata.pageLabel, 'i');
    assert.ok(rendered[0]!.metadata.widthPx > 0);
    assert.ok(rendered[1]!.pngPath);
    const writtenPng = await readFile(rendered[0]!.pngPath!);
    assert.equal(writtenPng.subarray(0, 4).toString('hex'), '89504e47');

    const fontsReport = await inspectProofFonts(pdfBytes, undefined, { searchDirs: [binDir] });
    assert.equal(fontsReport.state, 'measured');
    if (fontsReport.state === 'measured') {
      assert.equal(fontsReport.total, 1);
    }

    const stepDir = path.join(workDir, 'step-run');
    await mkdir(stepDir, { recursive: true, mode: 0o700 });
    const emptyTimeout = await reconcileTimedOutStepArtifacts({
      runDir: stepDir,
      stepName: 'export-pdf-proof',
      expectedOutputPaths: [path.join(stepDir, 'missing.pdf')],
    });
    assert.equal(emptyTimeout.status, 'no-output-written');
    assert.equal(emptyTimeout.shouldRetryBlindly, false);

    await writeFile(path.join(stepDir, 'export-pdf-proof-result.json'), JSON.stringify({ ok: true, operation: 'export-pdf-proof' }));
    const completedTimeout = await reconcileTimedOutStepArtifacts({
      runDir: stepDir,
      stepName: 'export-pdf-proof',
      expectedOutputPaths: [pdfPath],
    });
    assert.equal(completedTimeout.status, 'completed-on-disk');
    assert.equal(completedTimeout.outputs[0]!.validStructure, true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
