import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlArchiveSession } from '../packages/idml-core/src/index.ts';
import { stampNativeStoryAnchors } from '../packages/idml-core/src/composer/native-story-anchors.ts';
import { inspectComposedNativeDocument } from '../packages/native-bridge/src/r12/document-lineage-observation.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';

test('anchors an active frame without touching the source archive or story XML', async () => {
  const source = await buildSyntheticIdmlBuffer('minimal-valid');
  const options = { fileId: 'test-layout', fileName: 'source.idml' };
  const original = await inspectIdmlArchiveSession(source, options);
  const active = original.report.stories.find(story => story.isActive)!;
  const result = await stampNativeStoryAnchors(source, [active.storyId]);
  const token = result.anchors.get(active.storyId)!;
  assert.match(token, /^[a-f0-9]{64}$/);
  const patched = await inspectIdmlArchiveSession(result.bytes, options);
  assert.equal(patched.report.status, 'parsed');
  assert.deepEqual(patched.report.stories, original.report.stories);
  const entries = [...patched.entries.values()].filter(entry => entry.buffer.includes(token));
  assert.equal(entries.length, 1);
  assert.ok(entries[0]?.buffer.includes('FolioWeave.NativeStoryAnchor.v1'));
  assert.deepEqual((await stampNativeStoryAnchors(source, [active.storyId])).bytes, result.bytes);
  await assert.rejects(stampNativeStoryAnchors(source, ['missing']), /NATIVE_ANCHOR_INACTIVE_STORY/);
});

function inventoryRunner(changeDocument = false): AppleEventScriptRunner {
  return async ({ params }) => {
    const offset = Number(params.inventoryOffset ?? 0);
    const document = {
      id: changeDocument && offset ? '7' : '42', name: null, fullName: null, filePath: null,
      saved: false, modified: false, pageCount: 9, spreadCount: 0, storyCount: 0,
      textFrameCount: 0, horizontalUnits: null, verticalUnits: null,
    };
    const pages = Array.from({length: Math.min(8, 9 - offset)}, (_, i) => ({
      id: String(offset + i + 1), index: offset + i, name: null, spreadId: null, bounds: null,
    }));
    const parsedResult = {
      ok: true, operation: 'inspect-composed-document', capturedAt: '2026-01-01T00:00:00Z',
      document, spreads: [], pages, textFrames: [], stories: [], fonts: [],
      preflightSummary: { hasOverset: false, oversetStoryIds: [], oversetFrameIds: [], hasMissingFonts: false, missingFonts: [] },
      inventoryPage: {
        offset, nextOffset: offset ? null : 8,
        totals: { spreads: 0, pages: 9, textFrames: 0, stories: 0, fonts: 0, fontReconciliation: 0, graphicMeasurements: 0 },
      },
    };
    return { stdout: '', resultJson: JSON.stringify(parsedResult), parsedResult, durationMs: 1,
      paramsPath: 'params.json', resultPath: 'result.json', bootstrapPath: 'bootstrap.jsx', heartbeatPath: 'heartbeat.json' };
  };
}

test('joins bounded native inventory pages and rejects a changed document', async () => {
  const options = {runDir:'/synthetic',stepName:'inventory',targetDocument:{nativeDocumentId:'42'}};
  const result = await inspectComposedNativeDocument({...options,runner:inventoryRunner()});
  assert.deepEqual(result.pages.map(page=>page.index), [0,1,2,3,4,5,6,7,8]);
  await assert.rejects(inspectComposedNativeDocument({...options,runner:inventoryRunner(true)}), /another document/);
});

test('native verification preserves an authored trailing empty paragraph', async () => {
  const {verifyNativeStoryTextFidelity} = await import('../packages/native-bridge/src/r12/story-identity-verification.ts');
  const expectedBlocks = [{text:'Şiir'}, {text:''}];
  assert.ok(verifyNativeStoryTextFidelity({expectedBlocks,nativeStoryContents:'Şiir\r'}).ok);
  assert.ok(verifyNativeStoryTextFidelity({expectedBlocks,nativeStoryContents:'Şiir\r\r'}).ok);
  assert.throws(() => verifyNativeStoryTextFidelity({expectedBlocks,nativeStoryContents:'Şiir'}), /paragraph count mismatch/);
});
