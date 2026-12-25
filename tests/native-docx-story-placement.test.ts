import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { compileDocxFidelity } from '../packages/docx-core/src/index.ts';
import type { SemanticDocumentContext } from '../packages/contracts/src/native-authority.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  DocxPlacementError,
  placeDocxIntoNativeStory,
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
