import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { stampNativeStoryAnchors } from '../packages/idml-core/src/composer/native-story-anchors.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { imageName, placeOrInspectImages, stageImages } from '../packages/native-bridge/src/issue-images.ts';
import { prepareBindings, storyRef } from '../src/server/agent-layout.ts';
import { buildIssueDraft, proposalBaseline } from '../src/server/agent-proposal-actions.ts';
import { enqueueProposal } from '../src/server/agent-proposal-store.ts';
import { imageTargets, prepareImagePlan } from '../src/server/issue-image-plan.ts';
import { nativeImageFrameAnchors, nativeImageSelection } from '../src/server/native-image-selection.ts';
import { ImageBatch, imageBatch } from '../src/server/production/drafts.ts';
import {
  evaluatePrePlacementImageQc, verifyPostReopenImagePlacements,
  type ImagePlacementCandidate, type PostReopenImageObservation,
} from '../src/server/production/image-placement-qc.ts';
import { applyImageFramePins } from '../src/server/production/neon106/run-adjustment-helpers.ts';
import { observeProposal } from '../src/server/proposal-reconciliation.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const asset = 'a'.repeat(64);
const first = 'b'.repeat(64);
const second = 'c'.repeat(64);
const image: ImagePlacementCandidate = {
  frameRef: first, assetSha256: asset, pageIndex: 1, extension: 'png', fit: 'contain',
  rightsStatus: 'confirmed', measuredEffectivePpi: 320, creditText: 'Fotoğraf', captionText: ' Başlık ',
  cropBounds: { topPt: 0, leftPt: 0, bottomPt: 30, rightPt: 20 },
};
const observation: PostReopenImageObservation = {
  frameRef: first, pageIndex: 1, linkedAssetSha256: asset, linkStatus: 'normal', measuredEffectivePpi: 320,
  observedCreditText: image.creditText, observedCaptionText: image.captionText, cropBounds: image.cropBounds,
};

test('preflight counts distinct placements only and rejects invalid or unmeasured evidence', () => {
  const duplicate = evaluatePrePlacementImageQc([image, image]);
  assert.equal(duplicate.passed, false);
  assert.equal(duplicate.reusedAssets.length, 0);
  assert.equal(duplicate.placements.length, 1);
  for (const change of [
    { measuredEffectivePpi: NaN }, { measuredEffectivePpi: Infinity }, { minimumPpi: NaN },
    { assetSha256: '' }, { frameRef: 'no' }, { pageIndex: -1 },
    { sourceWidthPx: 0, sourceHeightPx: 100, frameWidthPt: 100, frameHeightPt: 100 },
    { rightsStatus: undefined }, { captionText: '   ', requireCaption: true },
  ]) {
    const qc = evaluatePrePlacementImageQc([{ ...image, ...change }]);
    assert.equal(qc.passed, false, JSON.stringify(change));
    assert.equal(qc.placements.length, 0);
  }
});

test('reopen requires exactly one matching frame, page, hash, crop, resolution and attribution', () => {
  const { placements } = evaluatePrePlacementImageQc([image, { ...image, frameRef: second }]);
  const other = { ...observation, frameRef: second };
  const good = verifyPostReopenImagePlacements(placements, [other, observation]);
  assert.equal(good.passed, true);
  assert.deepEqual(good.reusedAssets, [{ assetSha256: asset, frameRefs: [first, second], placementCount: 2 }]);
  for (const changed of [
    { pageIndex: 0 }, { linkedAssetSha256: undefined }, { linkedAssetSha256: 'e'.repeat(64) },
    { measuredEffectivePpi: NaN }, { measuredEffectivePpi: Infinity }, { measuredEffectivePpi: undefined },
    { observedCaptionText: 'Başlık' }, { observedCreditText: undefined }, { cropBounds: undefined },
  ]) {
    const qc = verifyPostReopenImagePlacements(placements, [other, { ...observation, ...changed }]);
    assert.equal(qc.passed, false, JSON.stringify(changed));
    assert.equal(qc.findings[0]?.frameRef, first);
  }
  for (const extra of [observation, { ...observation, frameRef: 'd'.repeat(64) }]) {
    assert.equal(verifyPostReopenImagePlacements(placements, [other, extra, observation]).passed, false);
  }
  assert.equal(verifyPostReopenImagePlacements([placements[0]!, placements[0]!], [observation]).passed, false);
});

async function syntheticIssue(t: test.TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-p34-')));
  const repo = await createLeasedTestProjectRepository(root);
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repo);
    await rm(root, { recursive: true, force: true });
  });
  await repo.ensureInitialized();
  const { projectId } = repo.createProject({ name: 'P34', publicationTitle: 'Synthetic' });
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('turkish-multipage-base'));
  const spread = 'Spreads/Spread_u101.xml';
  const frames = [0, 1].map(i => {
    const x = 80 + 2 * i;
    return '<Rectangle Self="photo-' + i + '" ItemLayer="u_layer_main" ContentType="GraphicType" ' +
      'GeometricBounds="230 ' + x + ' 230.5 ' + (x + 0.5) + '" ItemTransform="1 0 0 1 0 0">' +
      '<Image Self="img-' + i + '"><Link Self="link-' + i + '" LinkResourceURI="file:/synthetic/same.png"/></Image></Rectangle>';
  });
  zip.file(spread, (await zip.file(spread)!.async('string')).replace('</Spread>', frames.join('') + '</Spread>'));
  const layout = await zip.generateAsync({ type: 'nodebuffer' });
  const { file } = await repo.ingestBuffer(projectId, 'layout.idml', layout, false);
  const report = repo.getIdmlReport(file.fileId)!;
  const { file: word } = await repo.ingestBuffer(projectId, 'word.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  const source = { fileId: word.fileId, sourceSha256: word.sha256 };
  const { plan } = buildIssueDraft(repo, {
    kind: 'create_issue', projectId, issueTitle: 'Issue', issueNumber: '1', targetPageBudget: 16,
    manuscripts: [{ ...source, section: 'Section' }],
  });
  repo.saveIssuePlan(plan);
  const selection = { projectId, planId: plan.planId, layoutFileId: file.fileId, layoutSha256: file.sha256 };
  const bound = prepareBindings(repo, {
    ...selection, expectedVersion: plan.version, assignments: [{ ...source, storyRef: storyRef(report, 'u201') }],
  }, true);
  repo.saveIssuePlan(bound.plan);
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000002000000020802000000fdd49a730000000e49444154789c63f80f060c100a0053ba0bf598ac20670000000049454e44ae426082', 'hex');
  const { file: photo } = await repo.ingestBuffer(projectId, 'photo.png', png, false);
  const sources = [...imageTargets(report).keys()].map(frameRef => ({
    position: 1, frameRef, fileId: photo.fileId, sourceSha256: photo.sha256,
    editorial: { rightsStatus: 'confirmed', creditText: ' Fotoğraf ', captionText: 'Açıklama', requireCredit: true },
  }));
  assert.equal(sources.length, 2);
  const input = ImageBatch.parse({ ...selection, expectedVersion: bound.plan.version, sources, minimumPpi: 250 });
  return { root, repo, layout, input };
}

test('a pinned image may be reused across frames, never auto-assigned twice or repinned by digest alone', async t => {
  const { repo, input } = await syntheticIssue(t);
  const [a, b] = input.sources;
  const batch = imageBatch(repo, input);
  assert.equal(batch.unmatched, 0);
  assert.equal(batch.draft?.assignments.length, 2);
  assert.equal(JSON.stringify(batch.rows).includes('Fotoğraf'), false);
  assert.throws(() => imageBatch(repo, { ...input, sources: [a, a] }), /DUPLICATE_FRAME_SELECTION/);
  for (const sources of [[a, { ...b, frameRef: undefined }], [{ ...a, frameRef: undefined }, b], [a, { ...b, fileId: 'alias' }]]) {
    assert.throws(() => imageBatch(repo, { ...input, sources }), /DUPLICATE_IMAGE_REVIEW_REQUIRED/);
  }
  assert.throws(() => applyImageFramePins(input, { pinned: [{ sourceSha256: a.sourceSha256, frameRef: first }] }), /IMAGE_PIN_CONFLICT/);
  const { plan } = prepareImagePlan(repo, batch.draft!);
  assert.deepEqual(plan.plannedImages?.map(row => row.editorial), [a.editorial, b.editorial]);
  repo.saveIssuePlan(plan);
  assert.throws(() => imageBatch(repo, input), /PLAN_UNAVAILABLE/);
});

test('proposal reconciliation binds the exact attribution for each repeated placement', async t => {
  const { root, repo, input } = await syntheticIssue(t);
  const batch = imageBatch(repo, input);
  const action = { kind: 'plan_images' as const, ...batch.draft!, digest: batch.digest! };
  const { requestId } = await enqueueProposal(root, {
    version: 1, requestKey: randomUUID(), created: Date.now(), before: proposalBaseline(repo, action), action,
  }, { mode: 'explicit-unfenced', reason: 'unit-test' });
  const { plan } = prepareImagePlan(repo, batch.draft!);
  repo.saveIssuePlan(plan);
  const matched = await observeProposal(repo, root, requestId);
  assert.ok('matching' in matched && matched.matching === 2);
  const assignment = batch.draft!.assignments[0]!;
  const changed = { ...assignment, editorial: { ...assignment.editorial, creditText: 'Fotoğraf' } };
  const next = prepareImagePlan(repo, { ...batch.draft!, expectedVersion: plan.version, assignments: [changed] });
  repo.saveIssuePlan(next.plan);
  const observed = await observeProposal(repo, root, requestId);
  assert.ok('matching' in observed && observed.matching === 1);
  assert.equal(observed.replayAllowed, false);
});

test('native selection compares measured image evidence to the planned fit and explicit attribution', async t => {
  const { root, repo, layout, input } = await syntheticIssue(t);
  const { plan } = prepareImagePlan(repo, imageBatch(repo, input).draft!);
  const rows = plan.plannedImages!;
  const layoutId = input.layoutFileId;
  const stamped = await stampNativeStoryAnchors(layout, ['u201'], nativeImageFrameAnchors(repo, plan, layoutId));
  const select = (minimumPpi: number) => nativeImageSelection(repo, plan, layoutId, stamped.bytes, { approved: rows, minimumPpi });
  await assert.rejects(select(300), /IMAGE_EFFECTIVE_PPI_TOO_LOW/);
  const images = await select(250);
  assert.equal(images.instructions.length, 2);
  assert.equal(images.assets.size, 1);
  assert.equal(images.instructions[0]!.minimumPpi, 250);
  assert.equal(images.instructions[0]!.creditText, ' Fotoğraf ');
  await stageImages(root, images);
  const observed = images.instructions.map((item, i) => ({
    frameRef: item.frameRef, frameAnchor: item.frameAnchor, sha256: item.sha256, pageIndex: item.pageIndex,
    linkedFilePath: path.join(root, 'Links', imageName(item)), bounds: item.rect, graphic: item.rect,
    nativeFrameId: String(i + 1), nativePageId: '42', measuredEffectivePpi: 288,
    cropBounds: { topPt: 0, leftPt: 0, bottomPt: 0, rightPt: 0 }, creditText: ' Fotoğraf ', captionText: 'Açıklama',
  }));
  const inspect = (change: Record<string, unknown> = {}) => {
    const parsedResult = { ok: true, operation: 'issue-images', applied: false, documentId: '2',
      frames: [{ ...observed[0], ...change }, observed[1]] };
    const runner: AppleEventScriptRunner = async () => ({ parsedResult, stdout: '', resultJson: JSON.stringify(parsedResult),
      paramsPath: '', resultPath: '', bootstrapPath: '', heartbeatPath: '', durationMs: 1 });
    return placeOrInspectImages(runner, root, { nativeDocumentId: 2, filePath: '/synthetic/reopened.indd' }, images, 'inspect');
  };
  assert.equal((await inspect()).length, 2);
  for (const change of [
    { creditText: 'Fotoğraf' }, { captionText: undefined }, { measuredEffectivePpi: 249 }, { cropBounds: undefined },
    { cropBounds: { topPt: 0, leftPt: 4, bottomPt: 0, rightPt: 4 } },
  ]) await assert.rejects(inspect(change), /IMAGE_HOST_SCOPE_CHANGED/);
  for (const editorial of [
    { rightsStatus: 'pending' }, { rightsStatus: 'restricted' }, { requireCredit: true }, { requireCaption: true },
  ] as const) {
    const changed = rows.map(row => ({ ...row, editorial }));
    await assert.rejects(nativeImageSelection(repo, { ...plan, plannedImages: changed }, layoutId, stamped.bytes, { approved: changed, minimumPpi: 250 }),
      /IMAGE_RIGHTS_|IMAGE_CREDIT_|IMAGE_CAPTION_/);
  }
});

test('vector links require explicit frame selection and never claim a raster measurement', async t => {
  const {repo,input}=await syntheticIssue(t);
  const bytes=Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 72 72\n%%EOF\n');
  const {file}=await repo.ingestBuffer(input.projectId,'figure.eps',bytes,false);
  const source={...input.sources[0],fileId:file.fileId,sourceSha256:file.sha256};
  const pinned={...input,sources:[source],maximumEmptyPercent:100};
  assert.equal(imageBatch(repo,{...pinned,maximumEmptyPercent:0}).unmatched,1);
  assert.equal(imageBatch(repo,{...pinned,sources:[{...source,frameRef:undefined}]}).unmatched,1);
  const batch=imageBatch(repo,pinned);
  assert.equal(batch.unmatched,0);
  assert.equal(batch.rows[0].match?.requiresNativeFit,true);
  assert.equal(batch.rows[0].match?.ppi,null);
  assert.equal(batch.rows[0].match?.empty,null);
  assert.ok(batch.draft);
});
