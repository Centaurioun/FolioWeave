import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import {
  buildDocxContentLedger,
  buildProjectedOverflowBlocksContract,
  compileDocxFidelity,
} from '../packages/docx-core/src/index.ts';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
} from '../packages/story-flow/src/index.ts';
import type { SemanticDocumentContext } from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  DocxPlacementError,
  placeDocxIntoNativeStory,
  validateDirectDocxOverflowPreDispatch,
} from '../packages/native-bridge/src/story-placement-service.ts';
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

test('direct DOCX pre-dispatch and placement accept empty spacer paragraphs with Turkish diacritics, preserve runs, reject version mismatch, and accept legacy layouts', async () => {
  const zip = new JSZip();
  zip.file(
    'word/document.xml',
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
      <w:p/>
      <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>İstanbul’da </w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>Özel Baskı</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:p>
      <w:p><w:r><w:t>Çağdaş yayıncılıkta ğ, ş, ı, İ, ö, ü ve ç eksiksiz taşınır.</w:t></w:r></w:p>
      <w:p/>
    </w:body></w:document>`,
  );
  const docxBuf = await zip.generateAsync({ type: 'nodebuffer' });
  const docxSha256 = createHash('sha256').update(docxBuf).digest('hex');

  const ledger = await buildDocxContentLedger(docxBuf, {
    articleId: 'art-401',
    sourceFileId: `file-${docxSha256.slice(0, 12)}`,
  });
  const contract = buildProjectedOverflowBlocksContract(ledger.blocks);
  assert.equal(contract.rawBlockCount, 5);
  assert.equal(contract.omittedEmptyParagraphCount, 3);
  assert.equal(contract.blocks.length, 2);

  const solveForContract = (withMetadata: boolean) =>
    solveOverflowLayout({
      storyId: '401',
      blocks: contract.flowBlocks,
      initialFrames: [
        {
          frameId: '501',
          pageIndex: 0,
          pageId: 'p1',
          spreadId: 's1',
          widthPt: 400,
          heightPt: 500,
          columnCount: 1,
          columnGutterPt: 0,
        },
      ],
      typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
      planRevision: 1,
      sourceDocumentSha256: docxSha256,
      ...(withMetadata
        ? {
            projectionVersion: contract.projectionVersion,
            omittedEmptyParagraphCount: contract.omittedEmptyParagraphCount,
          }
        : {}),
      policy: {
        allowFrameExpansion: false,
        allowPageExpansion: false,
        maxContinuationFrames: 0,
        maxContinuationPages: 0,
        targetPageBudget: 1,
        templatePageGeometry: {
          pageWidthPt: 595,
          pageHeightPt: 842,
          frameWidthPt: 400,
          frameHeightPt: 500,
          columnCount: 1,
          columnGutterPt: 0,
        },
      },
    });

  const versionedLayout = solveForContract(true);
  const legacyLayout = solveForContract(false);
  const mismatchedLayout = {
    ...versionedLayout,
    binding: { ...versionedLayout.binding, projectionVersion: 'v2' },
  };

  // 1. Pre-dispatch accepts versioned layout with empty spacer paragraphs
  const preDispatchOk = await validateDirectDocxOverflowPreDispatch({
    docxBuffer: docxBuf,
    docxSha256,
    targetStoryId: '401',
    guards: {
      expectedVersion: 1,
      currentPlanVersion: 1,
      expectedDocumentFingerprint: undefined,
      overflowLayout: versionedLayout,
      expectedOverflowPlanRevision: 1,
      expectedOverflowFrameAssignmentsHash: versionedLayout.binding.frameAssignmentsHash,
    },
  });
  assert.equal(preDispatchOk?.ok, true);

  // 2. Pre-dispatch accepts legacy layout (projectionVersion omitted) when hashes match
  const legacyPreDispatchOk = await validateDirectDocxOverflowPreDispatch({
    docxBuffer: docxBuf,
    docxSha256,
    targetStoryId: '401',
    guards: {
      expectedVersion: 1,
      currentPlanVersion: 1,
      expectedDocumentFingerprint: undefined,
      overflowLayout: legacyLayout,
      expectedOverflowPlanRevision: 1,
      expectedOverflowFrameAssignmentsHash: legacyLayout.binding.frameAssignmentsHash,
    },
  });
  assert.equal(legacyPreDispatchOk?.ok, true);

  // 3. Pre-dispatch refuses mismatched projectionVersion fail-closed
  await assert.rejects(
    () =>
      validateDirectDocxOverflowPreDispatch({
        docxBuffer: docxBuf,
        docxSha256,
        targetStoryId: '401',
        guards: {
          expectedVersion: 1,
          currentPlanVersion: 1,
          expectedDocumentFingerprint: undefined,
          overflowLayout: mismatchedLayout,
          expectedOverflowPlanRevision: 1,
          expectedOverflowFrameAssignmentsHash: mismatchedLayout.binding.frameAssignmentsHash,
        },
      }),
    (err: unknown) =>
      err instanceof DocxPlacementError &&
      err.code === 'OVERFLOW_YERLESIM_REDDEDILDI' &&
      err.message.includes('PROJECTION_VERSION_MISMATCH'),
  );

  // 4. Full placeDocxIntoNativeStory succeeds and preserves run formatting per projected block
  const host = createMockExtendScriptHost();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-docx-spacers-'));
  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tempDir, 'spacers-derivative.indd') });
    const opId = 'op-place-spacers-401';
    let dispatchedBlocks: Array<{
      sourceOrder: number;
      text: string;
      runs?: Array<{ text: string; bold: boolean; italic: boolean; underline: boolean }>;
    }> = [];
    const receipt = await placeDocxIntoNativeStory({
      runDir: tempDir,
      docxBuffer: docxBuf,
      docxSha256,
      targetDocument: { nativeDocumentId: doc.id, filePath: doc.fullName.fsName },
      targetStoryId: '401',
      semanticContext: {
        fingerprint: 'fp-spacers',
        activeStoryIds: new Set(['401']),
        orphanStoryIds: new Set(),
        knownFrameIds: new Set(['501']),
        knownArchetypeIds: new Set(),
        approvedOperationIds: new Set([opId]),
      },
      expectedVersion: 1,
      currentPlanVersion: 1,
      operationId: opId,
      overflowLayout: versionedLayout,
      expectedOverflowPlanRevision: 1,
      expectedOverflowFrameAssignmentsHash: versionedLayout.binding.frameAssignmentsHash,
      runner: async (args) => {
        dispatchedBlocks = (args.params.blocks as typeof dispatchedBlocks) ?? [];
        return host.runDispatch(args);
      },
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.textMatchVerified, true);
    assert.equal(receipt.placedBlockCount, 2);
    assert.deepEqual(
      dispatchedBlocks.map((b) => b.sourceOrder),
      [0, 1],
    );
    assert.deepEqual(dispatchedBlocks[0]?.runs, [
      { text: 'İstanbul’da ', bold: true, italic: false, underline: false },
      { text: 'Özel Baskı', bold: false, italic: true, underline: false },
    ]);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
