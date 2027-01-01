import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { buildSyntheticIdmlBuffer, buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { stampNativeStoryAnchors } from '../packages/idml-core/src/composer/native-story-anchors.ts';
import { runNativeContentsStage, verifyReopenedContents } from '../src/server/production/native-contents.ts';
import { isContentsPlaceholder, reservedContentsAnchor, reservedContentsStoryId } from '../src/server/production/native-contents-target.ts';
import type { NativeStageContext } from '../src/server/production/neon106/native-stage-executor.ts';

const marker = '[[FOLIOWEAVE_CONTENTS]]';
const document = { nativeDocumentId: '55', filePath: '/synthetic/working.idml' };
const reopened = { nativeDocumentId: '65', filePath: '/synthetic/saved.indd' };
const ids = ['15', '23'];
const titles = ['İstanbul’dan', 'Kıyı ve Işık'];
const rows = ['Kıyı ve Işık\tii', 'İstanbul’dan\tA-4'];
const pages = ['i', 'ii', 'A-4'].map((pageLabel, pageIndex) =>
  ({ pageLabel, pageIndex, pageNumber: pageIndex + 1, itemCount: 1 }));
const starts = [
  { storyId: '15', pageIndex: 2, pageLabel: 'A-4' },
  { storyId: '23', pageIndex: 1, pageLabel: 'ii' },
];

async function fixture(withMarker = true) {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('three-active-stories'));
  const slot = 'Stories/Story_batch_c.xml';
  if (withMarker) {
    const original = await zip.file(slot)!.async('string');
    zip.file(slot, original.replace('Existing active story C.', marker));
  }
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const report = await inspectIdmlBuffer(bytes, { fileName: 'synthetic.idml', fileId: 'layout' });
  const source = await buildSyntheticDocxBuffer('plain-article');
  const sourceSha256 = createHash('sha256').update(source).digest('hex');
  const plan = {
    projectId: 'project', planId: 'plan', version: 1,
    articles: ['batch_a', 'batch_b'].map((targetStoryId, i) => ({
      articleId: String(i), position: i + 1, bindingStatus: 'confirmed', targetStoryId,
    })).reverse(),
  };
  const articleTitles = [...titles];
  const repo = {
    getIdmlReport: () => report,
    getIssuePlan: () => plan,
    getArticle: (id: string) => ({ articleId: id, sourceFileId: id, title: articleTitles[Number(id)], sourceSha256 }),
    getFile: (id: string) => ({
      fileId: id, kind: 'docx', projectId: 'project', status: 'parsed', sha256: sourceSha256, sizeBytes: source.length,
    }),
    getFileBuffer: () => source,
  };
  const requests: Record<string, unknown>[] = [];
  const overrides: Record<string, unknown> = {};
  const runner: NativeStageContext['runner'] = async ({ params }) => {
    requests.push(params);
    const tocEntries = withMarker ? rows : [];
    const parsedResult = {
      ok: true, operation: 'update-toc-and-folios', documentId: params.expectedNativeDocumentId,
      articleStarts: starts, pages, tocEntries, tocEntriesCount: tocEntries.length,
      iterations: 2, maxIterations: params.maxIterations, converged: true, layoutConverged: true,
      tocContentVerified: withMarker, tocStoryAnchor: params.tocStoryAnchor, verifyOnly: params.verifyOnly,
      ...(withMarker && { tocStoryId: '33', tocPageIndex: 0 }), ...overrides,
    };
    return {
      parsedResult, resultJson: JSON.stringify(parsedResult), durationMs: 1, stdout: '',
      paramsPath: '', resultPath: '', bootstrapPath: '', heartbeatPath: '',
    };
  };
  const storyChecks = ids.map(storyId => ({
    storyId, checkStatus: 'verified-active', storyContext: 'document-active', isActiveVisible: true, visibleFrameCount: 1,
  }));
  const ctx = {
    plan, repo, runner, runDir: '/synthetic',
    composition: { idmlSourceFileId: 'layout', idmlSourceSha256: report.sha256, derivativeSha256: report.sha256 },
    ledger: { stages: { native_compose: { storyChecks } } },
  } as unknown as NativeStageContext;
  return { bytes, ctx, plan, report, articleTitles, requests, overrides };
}

test('dedicated IDML placeholder resolves to the same derivative anchor stamped on the exact visible frame', async () => {
  const { ctx, bytes, report } = await fixture();
  const story = report.stories.find(isContentsPlaceholder)!;
  assert.equal(story.storyId, 'batch_c');
  assert.equal(reservedContentsStoryId(ctx), 'batch_c');
  const { anchors } = await stampNativeStoryAnchors(bytes, ['batch_a', 'batch_b', 'batch_c']);
  assert.equal(reservedContentsAnchor(ctx), anchors.get('batch_c'));
  assert.equal(isContentsPlaceholder({ ...story, characterCount: marker.length + 1 }), false);
  assert.equal(isContentsPlaceholder({ ...story, paragraphCount: 2 }), false);
});

test('no reserved Story runs layout-only and never dispatches a contents write or claims rows', async () => {
  const { ctx, requests } = await fixture(false);
  const result = await runNativeContentsStage(ctx, document, ids);
  assert.equal(result.convergence.tocContentVerified, false);
  assert.equal(result.convergence.tocEntriesCount, 0);
  assert.equal(requests[0].tocStoryAnchor, undefined);
  assert.equal(requests[0].articleTitles, undefined);
  await verifyReopenedContents(ctx, reopened, result.convergence);
  assert.equal(requests.length, 1);
});

test('duplicate, orphan, assigned and nonvisible contents slots stop before native dispatch', async () => {
  const { ctx, plan, report, requests } = await fixture();
  const story = report.stories.find(isContentsPlaceholder)!;
  const frame = report.textFrames.find(frame => frame.parentStoryId === story.storyId)!;
  const blocked = () => assert.rejects(runNativeContentsStage(ctx, document, ids), /NATIVE_CONTENTS_TARGET_INVALID/);
  const orphan = report.stories.find(story => story.storyId === 'uc29')!;
  report.stories.push({ ...story, storyId: 'duplicate' });
  await blocked();
  report.stories.pop();
  Object.assign(orphan, { sampleExcerpt: marker, characterCount: marker.length });
  story.sampleExcerpt = 'unused';
  await blocked();
  orphan.sampleExcerpt = 'unused';
  story.sampleExcerpt = marker;
  frame.isVisible = false;
  await blocked();
  frame.isVisible = true;
  plan.articles[0].targetStoryId = story.storyId;
  await blocked();
  assert.equal(requests.length, 0);
});

test('article titles follow native composition order and rows follow measured physical order on write, reopen and revision', async () => {
  const { ctx, requests } = await fixture();
  const result = await runNativeContentsStage(ctx, document, ids);
  assert.deepEqual(requests[0].articleTitles, titles);
  assert.equal(requests[0].maxIterations, 5);
  assert.deepEqual(result.tocEntries, rows);
  assert.equal(result.convergence.tocContentVerified, true);
  await verifyReopenedContents(ctx, reopened, result.convergence);
  assert.equal(requests[1].verifyOnly, true);
  assert.equal(requests[1].allowUnsaved, false);
  assert.equal(requests[1].expectedPath, reopened.filePath);
  assert.equal(requests[1].tocStoryAnchor, requests[0].tocStoryAnchor);
  Object.assign(ctx.ledger.stages, {
    native_toc_convergence: { status: 'completed', tocConvergence: result.convergence },
    three_way_revision: { status: 'running' },
  });
  await runNativeContentsStage(ctx, reopened, ids);
  assert.deepEqual(requests[2].previousTocEntries, rows);
});

test('full exact row verification catches stale, extra, duplicate and changed title or folio observations', async () => {
  const { ctx, overrides } = await fixture();
  for (const candidate of [['Eski\tii', rows[1]], [...rows, 'Eski\ti'], [rows[0], rows[0]], [...rows].reverse(),
    [rows[0]], [rows[0], 'İstanbul’dan\t3']]) {
    Object.assign(overrides, { tocEntries: candidate, tocEntriesCount: candidate.length });
    await assert.rejects(runNativeContentsStage(ctx, document, ids), /TOC_CONTENT_EVIDENCE_MISMATCH|NATIVE_CONTENTS/);
  }
});

test('reopen rejects a consistent newly measured TOC when it has shifted from the approved write', async () => {
  const { ctx, overrides } = await fixture();
  const result = await runNativeContentsStage(ctx, document, ids);
  Object.assign(overrides, {
    articleStarts: [starts[0], { storyId: '23', pageIndex: 0, pageLabel: 'i' }],
    tocEntries: ['Kıyı ve Işık\ti', rows[1]],
  });
  await assert.rejects(verifyReopenedContents(ctx, reopened, result.convergence), /NATIVE_CONTENTS_START_CHANGED/);
});

test('duplicate or unrepresentable titles and stale native mapping never trigger host work', async () => {
  const { ctx, articleTitles, requests } = await fixture();
  await assert.rejects(runNativeContentsStage(ctx, document, [...ids].reverse()), /NATIVE_STORY_MAPPING_UNAVAILABLE/);
  for (const badTitle of [titles[0], 'Kıyı\tIşık', ' Başlık', 'A'.repeat(161)]) {
    articleTitles[1] = badTitle;
    await assert.rejects(runNativeContentsStage(ctx, document, ids), /NATIVE_CONTENTS_TITLE_REVIEW/);
  }
  assert.equal(requests.length, 0);
});

test('a bound-template revision uses the original title in the first proof and replaces only its own verified rows', async () => {
  const { ctx, plan, articleTitles, requests, overrides } = await fixture();
  const base = structuredClone(plan);
  base.planId = 'original-plan';
  base.articles[1].articleId = '2';
  articleTitles.push('Özgün Başlık');
  const originalRows = [rows[0], 'Özgün Başlık\tA-4'];
  const originalSha256 = ctx.repo.getArticle('2')!.sourceSha256;
  Object.assign(plan, { derivedFrom: {
    planId: base.planId, version: base.version, purpose: 'manuscript-revision',
    changes: [{ position: 1, originalSha256, replacementSha256: ctx.repo.getArticle('0')!.sourceSha256 }],
  } });
  Object.assign(ctx.repo, { getIssuePlan: (id: string) => id === plan.planId ? plan : base });
  Object.assign(ctx.composition, {
    inputKind: 'bound-template', styles: { revisionBaseline: new Map([['0', [{ text: articleTitles[2] }]]]) },
  });
  Object.assign(overrides, { tocEntries: originalRows });
  const first = await runNativeContentsStage(ctx, document, ids);
  assert.deepEqual(requests[0].articleTitles, [articleTitles[2], titles[1]]);
  await verifyReopenedContents(ctx, reopened, first.convergence);
  assert.deepEqual(requests[1].articleTitles, requests[0].articleTitles);
  Object.assign(ctx.ledger.stages, {
    native_toc_convergence: { status: 'completed', tocConvergence: first.convergence },
    three_way_revision: { status: 'running' },
  });
  Object.assign(overrides, { tocEntries: rows });
  const revised = await runNativeContentsStage(ctx, reopened, ids);
  assert.deepEqual(requests[2].articleTitles, titles);
  assert.deepEqual(requests[2].previousTocEntries, originalRows);
  await verifyReopenedContents(ctx, reopened, revised.convergence);
  assert.deepEqual(requests[3].articleTitles, titles);
  assert.equal(requests[3].previousTocEntries, undefined);
});
