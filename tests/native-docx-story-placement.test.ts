import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import {
  buildDocxContentLedger,
  compileDocxFidelity,
  projectDocxLedgerParagraphs,
} from '../packages/docx-core/src/index.ts';
import type { SemanticDocumentContext } from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  buildPlacementGuardFields,
  DocxPlacementError,
  placeDocxIntoNativeStory,
  validateDirectDocxOverflowPreDispatch,
} from '../packages/native-bridge/src/story-placement-service.ts';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
} from '../packages/story-flow/src/index.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

test('Task #06: Native DOCX placement into authorized Story (success path)', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-docx-placement-'));

  try {
    // 1. Create a fixture document in mock host
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'sample-derivative.indd') });

    // 2. Build synthetic DOCX buffer
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const docxSha256 = createHash('sha256').update(docxBuf).digest('hex');

    // 3. Define semantic context with active story 401 and authentic approved operation
    const opId = 'op-place-docx-401';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-target-doc-1234',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set([opId]),
    };

    // 4. Place DOCX into story 401
    const receipt = await placeDocxIntoNativeStory({
      runDir: tempDir,
      docxBuffer: docxBuf,
      docxSha256,
      targetDocument: {
        nativeDocumentId: doc.id,
        filePath: doc.fullName.fsName,
      },
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      operationId: opId,
      runner: host.runDispatch,
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.targetStoryId, '401');
    assert.equal(receipt.textMatchVerified, true);
    assert(receipt.placedBlockCount > 0);
    assert(receipt.placedCharacterCount > 0);
    assert.equal(receipt.docxSha256, docxSha256);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #06: Orphan Story (uc29) is strictly rejected before placement', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-docx-placement-'));

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'sample-derivative.indd') });

    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const docxSha256 = createHash('sha256').update(docxBuf).digest('hex');

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-target-doc-1234',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

    await assert.rejects(
      async () => {
        await placeDocxIntoNativeStory({
          runDir: tempDir,
          docxBuffer: docxBuf,
          docxSha256,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          targetStoryId: 'uc29', // Orphan story!
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          runner: host.runDispatch,
        });
      },
      (err: any) => {
        assert(err.message.includes('YETIM_OYKU_HEDEFLENDI'));
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #06: MasterSpread-only Story is strictly rejected', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-docx-placement-'));

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'sample-derivative.indd') });

    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const docxSha256 = createHash('sha256').update(docxBuf).digest('hex');

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-target-doc-1234',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      masterOnlyStoryIds: new Set(['u_master_folio']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

    await assert.rejects(
      async () => {
        await placeDocxIntoNativeStory({
          runDir: tempDir,
          docxBuffer: docxBuf,
          docxSha256,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          targetStoryId: 'u_master_folio', // Master spread story
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          runner: host.runDispatch,
        });
      },
      (err: any) => {
        assert(err.message.includes('MASTER_SPREAD_OYKUSU_HEDEFLENDI'));
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #06: Plan expectedVersion conflict fails closed', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-docx-placement-'));

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'sample-derivative.indd') });

    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const docxSha256 = createHash('sha256').update(docxBuf).digest('hex');

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-target-doc-1234',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

    await assert.rejects(
      async () => {
        await placeDocxIntoNativeStory({
          runDir: tempDir,
          docxBuffer: docxBuf,
          docxSha256,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          targetStoryId: '401',
          semanticContext,
          expectedVersion: 1, // Stale!
          currentPlanVersion: 2, // New plan version
          runner: host.runDispatch,
        });
      },
      (err: any) => {
        assert(err instanceof DocxPlacementError);
        assert.equal(err.code, 'SURUM_CAKISMASI');
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #06: Document fingerprint mismatch fails closed', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-docx-placement-'));

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'sample-derivative.indd') });

    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const docxSha256 = createHash('sha256').update(docxBuf).digest('hex');

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-original-1111',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

    await assert.rejects(
      async () => {
        await placeDocxIntoNativeStory({
          runDir: tempDir,
          docxBuffer: docxBuf,
          docxSha256,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          targetStoryId: '401',
          expectedDocumentFingerprint: 'fp-original-1111',
          semanticContext: {
            ...semanticContext,
            fingerprint: 'fp-mutated-2222', // Mismatch with operation fingerprint
          },
          expectedVersion: 1,
          currentPlanVersion: 1,
          operationId: 'op-1',
          runner: host.runDispatch,
        });
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #06: Post-placement text mismatch detects prose corruption', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-docx-placement-'));

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'sample-derivative.indd') });

    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const docxSha256 = createHash('sha256').update(docxBuf).digest('hex');

    const opId = 'op-place-docx-corrupt';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-target-doc-1234',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set([opId]),
    };

    // Wrap runner with corrupted text output
    const corruptingRunner = async (input: any) => {
      const out = await host.runDispatch(input);
      return {
        ...out,
        parsedResult: {
          ...out.parsedResult,
          storyContents: 'Corrupted or truncated text by rogue script.',
        },
      };
    };

    await assert.rejects(
      async () => {
        await placeDocxIntoNativeStory({
          runDir: tempDir,
          docxBuffer: docxBuf,
          docxSha256,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          targetStoryId: '401',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          operationId: opId,
          runner: corruptingRunner,
        });
      },
      (err: any) => {
        assert(err instanceof DocxPlacementError);
        assert.equal(err.code, 'METIN_UYUSMAZLIGI');
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Task #06: Unapproved operation is strictly rejected with ONAY_GEREKLI', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-docx-placement-'));

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'sample-derivative.indd') });

    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const docxSha256 = createHash('sha256').update(docxBuf).digest('hex');

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-target-doc-1234',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(), // Empty! No approval!
    };

    await assert.rejects(
      async () => {
        await placeDocxIntoNativeStory({
          runDir: tempDir,
          docxBuffer: docxBuf,
          docxSha256,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          targetStoryId: '401',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          operationId: 'unapproved-op-xyz',
          runner: host.runDispatch,
        });
      },
      (err: any) => {
        assert(err instanceof DocxPlacementError);
        assert.equal(err.code, 'ONAY_GEREKLI');
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});


test('integrated compiler retains a table between Unicode paragraphs and native placement refuses before dispatch', async () => {
  const zip = new JSZip();
  zip.file('word/document.xml', `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
    <w:p><w:r><w:t>Önce 🌿</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Tablo İı</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p><w:r><w:t>Sonra 🪶</w:t></w:r></w:p>
  </w:body></w:document>`);
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const sourceHash = createHash('sha256').update(bytes).digest('hex');
  const result = await compileDocxFidelity(bytes);
  assert.deepEqual(result.ir.blocks.map((block) => block.kind), ['paragraph', 'table', 'paragraph']);
  assert.equal(result.ir.source.sha256, sourceHash);
  assert.notEqual(result.placementPlan.placementEligibility, 'eligible');
  assert.equal(result.placementPlan.tablePlans.length, 1);
  assert.deepEqual(result.placementPlan.placementBlocks.map((block) => block.text), ['Önce 🌿', 'Sonra 🪶']);
  let dispatches = 0;
  await assert.rejects(placeDocxIntoNativeStory({
    runDir: tmpdir(), docxBuffer: bytes, docxSha256: sourceHash,
    targetDocument: { nativeDocumentId: 1, filePath: path.join(tmpdir(), 'synthetic-table-refusal.indd') },
    targetStoryId: '401', expectedVersion: 1, currentPlanVersion: 1, operationId: 'op-table-refusal',
    semanticContext: { fingerprint: 'synthetic-target', activeStoryIds: new Set(['401']), orphanStoryIds: new Set(),
      knownFrameIds: new Set(), knownArchetypeIds: new Set(), approvedOperationIds: new Set(['op-table-refusal']) },
    runner: async () => { dispatches++; throw new Error('dispatch must never occur'); },
  }), /DESTEKLENMEYEN_ICERIK|ICERIK_KAYBI/);
  assert.equal(dispatches, 0);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sourceHash);
});

test('direct DOCX overflow pre-dispatch and placement succeed on Turkish manuscript with leading, interleaved, and trailing empty spacer paragraphs while preserving run formatting and fail-closed guards', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-docx-spacer-placement-'));

  const buildDocx = async (bodyInnerXml: string): Promise<Buffer> => {
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
    );
    zip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    );
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
  <w:body>
    ${bodyInnerXml}
    <w:sectPr/>
  </w:body>
</w:document>`,
    );
    return zip.generateAsync({ type: 'nodebuffer' });
  };

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'spacer-derivative.indd') });

    const docxBuf = await buildDocx(`
      <w:p/>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Çağdaş İstanbul: Boş Paragraf Testi</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:p>
      <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t xml:space="preserve">Türkçe karakterler (ç, ğ, ı, İ, ö, ş, ü) ile </w:t></w:r><w:r><w:rPr><w:b/><w:i/><w:u w:val="single"/></w:rPr><w:t>vurgulu ifade</w:t></w:r><w:r><w:t xml:space="preserve"> korunmalıdır.</w:t></w:r></w:p>
      <w:p/>
      <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Son paragraf: Şehir arşivi öğleden sonra açılır.</w:t></w:r></w:p>
      <w:p/>
    `);
    const docxSha256 = createHash('sha256').update(docxBuf).digest('hex');

    const ledger = await buildDocxContentLedger(docxBuf, {
      articleId: 'art-401',
      sourceFileId: `file-${docxSha256.slice(0, 12)}`,
    });
    const projection = projectDocxLedgerParagraphs(ledger.blocks);
    assert.equal(ledger.blocks.length, 7);
    assert.equal(projection.omittedEmptyParagraphCount, 4);
    assert.equal(projection.blocks.length, 3);

    const pageBounds = { top: 0, left: 0, bottom: 841.89, right: 595.28 };
    const overflowLayout = solveOverflowLayout({
      storyId: '401',
      blocks: projection.flowBlocks,
      initialFrames: [
        {
          frameId: '501',
          pageIndex: 0,
          pageId: 'p1',
          spreadId: 's1',
          widthPt: 483,
          heightPt: 720,
          columnCount: 1,
          columnGutterPt: 0,
          topPt: 56,
          leftPt: 56,
          pageBoundsPt: pageBounds,
        },
      ],
      typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      existingTotalPageCount: 1,
      pageBoundsPt: pageBounds,
      planRevision: 1,
      sourceDocumentSha256: docxSha256,
      policy: {
        allowFrameExpansion: false,
        allowPageExpansion: false,
        maxContinuationFrames: 0,
        maxContinuationPages: 0,
        targetPageBudget: 1,
        templatePageGeometry: {
          pageWidthPt: 595.28,
          pageHeightPt: 841.89,
          frameWidthPt: 483,
          frameHeightPt: 720,
          columnCount: 1,
          columnGutterPt: 0,
        },
      },
    });
    assert.equal(overflowLayout.status, 'fit');
    assert.equal(overflowLayout.hasOverset, false);

    // 1. validateDirectDocxOverflowPreDispatch succeeds
    const preflight = await validateDirectDocxOverflowPreDispatch({
      docxBuffer: docxBuf,
      docxSha256,
      targetStoryId: '401',
      guards: buildPlacementGuardFields({
        expectedVersion: 1,
        currentPlanVersion: 1,
        overflowLayout,
        expectedOverflowPlanRevision: 1,
        expectedOverflowFrameAssignmentsHash: overflowLayout.binding.frameAssignmentsHash,
      }),
    });
    assert.ok(preflight);
    assert.equal(preflight.ok, true);
    assert.equal(preflight.status, 'eligible');
    assert.equal(preflight.hasOverset, false);

    // 2. placeDocxIntoNativeStory succeeds with contiguous sourceOrder and preserved run formatting
    const opId = 'op-place-docx-spacer-401';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-spacer-doc-1234',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set([opId]),
    };

    let dispatchedBlocks: Array<Record<string, any>> = [];
    const spyingRunner: typeof host.runDispatch = async (input) => {
      if (input.stepName === 'place-docx-target-story' && Array.isArray(input.params.blocks)) {
        dispatchedBlocks = input.params.blocks as Array<Record<string, any>>;
      }
      return host.runDispatch(input);
    };

    const receipt = await placeDocxIntoNativeStory({
      runDir: tempDir,
      docxBuffer: docxBuf,
      docxSha256,
      targetDocument: {
        nativeDocumentId: doc.id,
        filePath: doc.fullName.fsName,
      },
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      operationId: opId,
      overflowLayout,
      expectedOverflowPlanRevision: 1,
      expectedOverflowFrameAssignmentsHash: overflowLayout.binding.frameAssignmentsHash,
      runner: spyingRunner,
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.placedBlockCount, 3);
    assert.equal(receipt.textMatchVerified, true);
    assert.deepEqual(
      dispatchedBlocks.map((b) => b.sourceOrder),
      [0, 1, 2],
    );
    assert.deepEqual(
      dispatchedBlocks.map((b) => b.text),
      projection.blocks.map((b) => b.text),
    );
    const formattedRun = dispatchedBlocks[1]?.runs?.find((r: any) => r.text === 'vurgulu ifade');
    assert.deepEqual(formattedRun, {
      text: 'vurgulu ifade',
      bold: true,
      italic: true,
      underline: true,
    });

    // 3. Real text tampering fails closed with OVERFLOW_YERLESIM_REDDEDILDI (SOURCE_TEXT_HASH_MISMATCH)
    const tamperedDocx = await buildDocx(`
      <w:p/>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Çağdaş İstanbul: DEĞİŞTİRİLDİ</w:t></w:r></w:p>
      <w:p/>
      <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Türkçe karakterler (ç, ğ, ı, İ, ö, ş, ü) ile vurgulu ifade korunmalıdır.</w:t></w:r></w:p>
      <w:p/>
      <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr><w:r><w:t>Son paragraf: Şehir arşivi öğleden sonra açılır.</w:t></w:r></w:p>
      <w:p/>
    `);
    await assert.rejects(
      () =>
        validateDirectDocxOverflowPreDispatch({
          docxBuffer: tamperedDocx,
          docxSha256,
          targetStoryId: '401',
          guards: buildPlacementGuardFields({
            expectedVersion: 1,
            currentPlanVersion: 1,
            overflowLayout,
            expectedOverflowPlanRevision: 1,
          }),
        }),
      (err: unknown) =>
        err instanceof DocxPlacementError &&
        err.code === 'OVERFLOW_YERLESIM_REDDEDILDI' &&
        err.message.includes('SOURCE_TEXT_HASH_MISMATCH'),
    );

    // 4. Empty-only manuscript fails closed with BOS_METIN
    const emptyOnlyDocx = await buildDocx('<w:p/><w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:p>');
    const emptySha = createHash('sha256').update(emptyOnlyDocx).digest('hex');
    await assert.rejects(
      () =>
        placeDocxIntoNativeStory({
          runDir: tempDir,
          docxBuffer: emptyOnlyDocx,
          docxSha256: emptySha,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: doc.fullName.fsName,
          },
          targetStoryId: '401',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          operationId: opId,
          runner: host.runDispatch,
        }),
      (err: unknown) => err instanceof DocxPlacementError && err.code === 'BOS_METIN',
    );

    // 5. Unsupported oMath construct fails closed with DESTEKLENMEYEN_ICERIK
    const mathDocx = await buildDocx('<w:p/><w:p><m:oMath><m:r><m:t>x+y=z</m:t></m:r></m:oMath></w:p>');
    const mathSha = createHash('sha256').update(mathDocx).digest('hex');
    await assert.rejects(
      () =>
        validateDirectDocxOverflowPreDispatch({
          docxBuffer: mathDocx,
          docxSha256: mathSha,
          targetStoryId: '401',
          guards: buildPlacementGuardFields({
            expectedVersion: 1,
            currentPlanVersion: 1,
            overflowLayout,
            expectedOverflowPlanRevision: 1,
          }),
        }),
      (err: unknown) => err instanceof DocxPlacementError && err.code === 'DESTEKLENMEYEN_ICERIK',
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
