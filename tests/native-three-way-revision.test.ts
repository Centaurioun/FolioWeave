import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { executeAllSelectiveRevisions } from '../src/server/production/neon106/native-stage-document.ts';
import type { NativeStageContext } from '../src/server/production/neon106/native-stage-executor.ts';
import { createMockNativeRunner } from './helpers/m7-native-mock.ts';

const target = { nativeDocumentId: '42', filePath: '/synthetic/proof.indd' };
const edits = [1, 2].map(position => ({
  position, paragraph: 1, before: 3, after: 3, previousText: 'old', revisedText: 'new',
}));
const merged = new Map([[1, ['new', 'kept']], [2, ['new', 'kept']]]);

type RevisionFault = 'receipt' | 'post' | 'hidden' | 'dirty' | 'post-unsaved' | 'post-path' | 'post-id';

function revisionFixture(secondText: string | null, fault?: RevisionFault) {
  const writes: string[] = [];
  const live = ['old\rkept', secondText];
  let modified = false;
  const base = createMockNativeRunner();
  const runner: AppleEventScriptRunner = async request => {
    const { params } = request;
    assert.equal(params.expectedNativeDocumentId, target.nativeDocumentId);
    assert.equal(params.expectedPath, target.filePath);
    if (params.operation === 'apply-selective-story-revision') {
      assert.equal(params.allowUnsaved, false);
      const id = String(params.targetStoryId);
      writes.push(id);
      live[Number(id) - 11] = fault === 'post' ? 'newer\rkept' : 'new\rkept';
      modified = true;
      return {
        ...(await base({ ...request, params: { operation: 'close-target-document' } })),
        parsedResult: {
          ok: true, operation: params.operation, documentId: '42', targetStoryId: id,
          paragraphCountAfter: 2, preservedParagraphCount: 1, overflows: false,
          updatedParagraphIndices: [fault === 'receipt' ? 1 : 0],
        },
      };
    }
    assert.equal(params.operation, 'inspect-composed-document');
    const post = request.stepName === 'three-way-post-inspect';
    if (!post || !modified) assert.equal(params.allowUnsaved, false);
    // Mirror the JSX host guard. Editing a saved document sets modified until the next save.
    if (modified && !params.allowUnsaved) throw new Error('exact-saved-unmodified-document-identity-required');
    const result = await base(request);
    const data = result.parsedResult;
    const template = (data.stories as Record<string, unknown>[])[0];
    const frame = (data.textFrames as Record<string, unknown>[])[0];
    return {
      ...result,
      parsedResult: {
        ...data,
        document: {
          ...(data.document as object), modified: modified || fault === 'dirty', storyCount: 2, textFrameCount: 2,
          ...(post && fault === 'post-unsaved' ? { saved: false } : {}),
          ...(post && fault === 'post-path' ? { filePath: '/synthetic/other.indd' } : {}),
          ...(post && fault === 'post-id' ? { id: '43' } : {}),
        },
        stories: live.map((contents, i) => ({
          ...template, id: String(11 + i), index: i, contents, frameIds: [String(21 + i)], containerFrameIds: [String(21 + i)],
        })),
        textFrames: live.map((_, i) => ({
          ...frame, id: String(21 + i), storyId: String(11 + i), visible: !(i === 1 && fault === 'hidden'),
        })),
      },
    };
  };
  const storyChecks = ['11', '12'].map(storyId => ({ storyId, checkStatus: 'verified-active', isActiveVisible: true }));
  const ctx = {
    plan: { articles: [{ position: 2, targetStoryId: 'idml-2' }, { position: 1, targetStoryId: 'idml-1' }] },
    ledger: { stages: { native_compose: { storyChecks } } }, runner, runDir: '/synthetic',
  } as unknown as NativeStageContext;
  return {
    writes,
    simulateSave() { modified = false; },
    execute: () => executeAllSelectiveRevisions(ctx, target, edits, merged),
  };
}

test('selective revision checks every live paragraph and frame before changing the first article', async () => {
  for (const fixture of [
    revisionFixture(null), revisionFixture('older\rkept'), revisionFixture('old\rlost retouch'),
    revisionFixture('old\rkept', 'hidden'), revisionFixture('old\rkept', 'dirty'),
  ]) {
    await assert.rejects(fixture.execute, /NATIVE_REVISION_|NATIVE_TARGET_DOCUMENT_CHANGED/);
    assert.deepEqual(fixture.writes, []);
  }
});

test('selective revision uses native story IDs and leaves already applied paragraphs untouched', async () => {
  const { writes, execute, simulateSave } = revisionFixture('new\rkept');
  assert.equal(await execute(), 1);
  await assert.rejects(execute, /exact-saved-unmodified-document-identity-required/);
  simulateSave();
  assert.equal(await execute(), 0);
  assert.deepEqual(writes, ['11']);
});

test('revision accepts pending writes only on the same saved document during post-inspection', async () => {
  const revision = revisionFixture('old\rkept');
  assert.equal(await revision.execute(), 2);
  assert.deepEqual(revision.writes, ['11', '12']);
  for (const fault of ['post-unsaved', 'post-path', 'post-id'] as const) {
    const fixture = revisionFixture('old\rkept', fault);
    await assert.rejects(fixture.execute, fault === 'post-id'
      ? /Native inventory belongs to another document/ : /NATIVE_TARGET_DOCUMENT_CHANGED/);
    assert.deepEqual(fixture.writes, ['11', '12']);
  }
});

test('selective revision rejects a mismatched receipt and a substring-only postcondition', async () => {
  const receipt = revisionFixture('old\rkept', 'receipt');
  await assert.rejects(receipt.execute, /NATIVE_REVISION_RECEIPT_MISMATCH/);
  assert.deepEqual(receipt.writes, ['11']);
  const post = revisionFixture('old\rkept', 'post');
  await assert.rejects(post.execute, /NATIVE_REVISION_POST_VERIFY_FAILED/);
});
