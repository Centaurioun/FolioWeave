import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stageImages, type NativeImages } from '../packages/native-bridge/src/issue-images.ts';
import {
  applyNativeThreeWayStoryRevision,
  planNativeThreeWayRevision,
} from '../src/server/production/retouched-layout.ts';
import type { ThreeWaySourceBlock } from '../src/server/production/revision-alignment.ts';
import {
  compileSyntheticDocx,
  createStatefulNativeHostRunner,
  type HostSimulationOptions,
} from './helpers/m6-three-way-host.ts';

function buildStagedTestImages(): NativeImages {
  const imgBytes = Buffer.from('synthetic-image-bytes');
  const imgSha = createHash('sha256').update(imgBytes).digest('hex');
  return {
    instructions: [{
      frameRef: createHash('sha256').update('img-1').digest('hex'),
      sha256: imgSha,
      ext: 'png',
      fit: 'cover',
      pageIndex: 0,
      originalName: 'kapak.png',
      rect: [50, 50, 250, 250],
      minimumPpi: 250,
    }],
    assets: new Map([[imgSha, imgBytes]]),
  };
}

test('M6 P38/V12: native 3-way revision applies selective edits, re-measures flow/images/TOC/overset, and saves derivative', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m6-apply-')));
  try {
    const srcIndd = path.join(runDir, 'retouched-v1.indd');
    const dstIndd = path.join(runDir, 'revised-v2.indd');
    const srcBytes = Buffer.from('RETOUCHED-INDD-V1');
    await writeFile(srcIndd, srcBytes);
    const srcSha = createHash('sha256').update(srcBytes).digest('hex');
    const stagedImages = buildStagedTestImages();
    await stageImages(runDir, stagedImages);

    const original = await compileSyntheticDocx(['Başlık', 'Değişecek paragraf.', 'Tasarımcının rötuşladığı paragraf.']);
    const revised = await compileSyntheticDocx(['Başlık', 'Güncellenmiş paragraf metni.', 'Tasarımcının rötuşladığı paragraf.']);
    const host = createStatefulNativeHostRunner({
      baselineParagraphs: [
        { text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 },
        { text: 'Değişecek paragraf.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13 },
        { text: 'Tasarımcının rötuşladığı kısım!', styleName: 'GovdeDar', fontName: 'Minion Pro', pointSize: 9.5, leading: 12 },
      ],
      uniformTracking: 0,
      causeOversetOnRevision: true,
      stagedImages,
    });

    const receipt = await applyNativeThreeWayStoryRevision({
      runDir,
      sourceInddPath: srcIndd,
      destinationInddPath: dstIndd,
      runner: host.runner,
      stories: [{ articleId: 'art-1', targetStoryId: 'story-main', original, revised }],
      allowBoundedFit: true,
      maxTrackingReduction: 10,
      stagedImages,
      minimumImagePpi: 250,
      updateToc: true,
      tocStyleName: 'Icindekiler',
      confirmRevision: async (c) => {
        assert.equal(c.reMeasurement.toc.converged, true);
        assert.equal(c.reMeasurement.overset.newOversetStoryIds.length, 0);
        assert.equal(c.reMeasurement.flow.untouchedStoriesGeometryPreserved, true);
        return { approved: true };
      },
    });

    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.applied, true);
    assert.equal(receipt.reconciliations[0]!.updatedParagraphCount, 1);
    assert.equal(receipt.reconciliations[0]!.preservedParagraphCount, 2);
    assert.equal(receipt.fitResult?.rolledBack, false);
    assert.equal(receipt.tocResult?.convergence.converged, true);
    assert.equal(receipt.reMeasurement?.images.mode, 'staged-image-inspection');
    assert.ok(receipt.derivativeReceipt?.reopenVerified);
    assert.equal(host.getOpenDocCount(), 0);
    assert.equal(createHash('sha256').update(await readFile(srcIndd)).digest('hex'), srcSha);
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('M6 P38/V12: holds dual-edited conflicts & blocks orphan uc29 story without touching source INDD', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m6-hold-')));
  try {
    const srcIndd = path.join(runDir, 'retouched.indd');
    const dstIndd = path.join(runDir, 'should-not-exist.indd');
    const srcBytes = Buffer.from('IMMUTABLE-SOURCE');
    await writeFile(srcIndd, srcBytes);
    const srcSha = createHash('sha256').update(srcBytes).digest('hex');

    const original: ThreeWaySourceBlock[] = [{ sourceBlockId: 'b1', orderIndex: 0, kind: 'paragraph', text: 'Özgün metin' }];
    const revised: ThreeWaySourceBlock[] = [{ sourceBlockId: 'b1', orderIndex: 0, kind: 'paragraph', text: 'Word güncelledi' }];
    const host = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'InDesign da değiştirdi', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13 }],
      includeOrphanStory: true,
    });

    const held = await applyNativeThreeWayStoryRevision({
      runDir,
      sourceInddPath: srcIndd,
      destinationInddPath: dstIndd,
      runner: host.runner,
      stories: [{ articleId: 'art-1', targetStoryId: 'story-main', original, revised }],
    });
    assert.equal(held.status, 'held-for-review');
    assert.equal(held.applied, false);
    assert.equal(held.sourceInddSha256, srcSha);
    assert.equal(host.log.some((e) => e.operation === 'apply-selective-story-revision'), false);
    assert.equal(host.getOpenDocCount(), 0);
    await assert.rejects(lstat(dstIndd));

    assert.throws(
      () => planNativeThreeWayRevision({ report: held.baselineReport, stories: [{ articleId: 'art-orphan', targetStoryId: 'uc29', original, revised }] }),
      /NATIVE_TARGET_STORY_NOT_ACTIVE:uc29/,
    );
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

type RollbackScenario = {
  readonly name: string;
  readonly hostOpts: Partial<HostSimulationOptions>;
  readonly expectedErr: RegExp;
  readonly extra?: Record<string, unknown>;
};

const ROLLBACK_SCENARIOS: readonly RollbackScenario[] = [
  { name: 'overset-regression', hostOpts: { causeOversetOnRevision: true }, expectedErr: /M6_OVERSET_REGRESSION:story-main/ },
  { name: 'fit-rolled-back', hostOpts: { causeOversetOnRevision: true, failFitWithRollback: true }, expectedErr: /M6_FIT_ROLLED_BACK/, extra: { allowBoundedFit: true } },
  { name: 'toc-not-converged', hostOpts: { tocConverges: false }, expectedErr: /M6_TOC_NOT_CONVERGED/, extra: { updateToc: true } },
  { name: 'toc-mismatched-folios', hostOpts: { tocMismatchedFolios: [{ label: 'Ana Makale', expectedPage: '3', actualPage: '5' }] }, expectedErr: /M6_TOC_NOT_CONVERGED/, extra: { updateToc: true } },
  { name: 'missing-links-regression', hostOpts: { missingLinksAfterRevision: 2 }, expectedErr: /M6_MISSING_LINKS_REGRESSION:0->2/ },
  { name: 'image-ppi-regression', hostOpts: { imagePpiAfterRevision: 120 }, expectedErr: /M6_IMAGE_PPI_REGRESSION:1/, extra: { minimumImagePpi: 250 } },
  { name: 'untouched-geometry-drift', hostOpts: { mutateUntouchedFrameBoundsAfterRevision: true }, expectedErr: /M6_GEOMETRY_OR_TRACKING_DRIFT:story-sidebar/ },
  { name: 'untouched-tracking-drift', hostOpts: { mutateUntouchedTrackingAfterRevision: true }, expectedErr: /M6_GEOMETRY_OR_TRACKING_DRIFT:story-sidebar/ },
  { name: 'untouched-text-mutated', hostOpts: { mutateUntouchedParagraphTextAfterRevision: true }, expectedErr: /M6_RECONCILIATION_FAILED:UNTOUCHED_TEXT_MUTATED/ },
  { name: 'editor-rejection', hostOpts: {}, expectedErr: /M6_EDITOR_REJECTED:Sayfa dengesi beğenilmedi/, extra: { confirmRevision: async () => ({ approved: false, reason: 'Sayfa dengesi beğenilmedi' }) } },
];

async function runSingleRollbackScenario(params: {
  runDir: string;
  srcIndd: string;
  srcSha: string;
  priorIndd: string;
  priorSha: string;
  sc: RollbackScenario;
}) {
  const { runDir, srcIndd, srcSha, priorIndd, priorSha, sc } = params;
  const dstIndd = path.join(runDir, `failed-${sc.name}.indd`);
  const original: ThreeWaySourceBlock[] = [
    { sourceBlockId: 'b1', orderIndex: 0, kind: 'paragraph', text: 'Sabit başlık', styleName: 'Baslik' },
    { sourceBlockId: 'b2', orderIndex: 1, kind: 'paragraph', text: 'Eski gövde', styleName: 'Govde' },
  ];
  const revised: ThreeWaySourceBlock[] = [
    { sourceBlockId: 'b1', orderIndex: 0, kind: 'paragraph', text: 'Sabit başlık', styleName: 'Baslik' },
    { sourceBlockId: 'b2', orderIndex: 1, kind: 'paragraph', text: 'Çok uzun yeni gövde metni', styleName: 'Govde' },
  ];
  const host = createStatefulNativeHostRunner({
    baselineParagraphs: [
      { text: 'Sabit başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 },
      { text: 'Eski gövde', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13 },
    ],
    ...sc.hostOpts,
  });
  const receipt = await applyNativeThreeWayStoryRevision({
    runDir,
    sourceInddPath: srcIndd,
    destinationInddPath: dstIndd,
    priorVerifiedDerivative: { filePath: priorIndd, sha256: priorSha },
    runner: host.runner,
    stories: [{ articleId: 'art-1', targetStoryId: 'story-main', original, revised }],
    ...(sc.extra ?? {}),
  });

  assert.equal(receipt.status, 'rolled-back', sc.name);
  assert.equal(receipt.rolledBack, true, sc.name);
  assert.equal(receipt.applied, false, sc.name);
  assert.match(receipt.rollbackReason ?? '', sc.expectedErr, sc.name);
  assert.deepEqual(receipt.rolledBackTo, { filePath: priorIndd, sha256: priorSha }, sc.name);
  assert.equal(receipt.sourceInddSha256, srcSha, sc.name);
  assert.equal(host.getOpenDocCount(), 0, sc.name);
  assert.equal(host.getSavedDestinations().length, 0, sc.name);
  await assert.rejects(lstat(dstIndd));
  assert.equal(createHash('sha256').update(await readFile(priorIndd)).digest('hex'), priorSha);
  assert.equal(createHash('sha256').update(await readFile(srcIndd)).digest('hex'), srcSha);
}

test('M6 P38/V12: clean rollback to prior verified version on overset/TOC/image/geometry failures and editor rejection', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m6-rollback-')));
  try {
    const priorIndd = path.join(runDir, 'verified-v1.indd');
    const srcIndd = path.join(runDir, 'retouched-v1b.indd');
    await writeFile(priorIndd, Buffer.from('PRIOR-VERIFIED-DERIVATIVE-V1'));
    await writeFile(srcIndd, Buffer.from('SOURCE-INDD-V1B'));
    const priorSha = createHash('sha256').update(await readFile(priorIndd)).digest('hex');
    const srcSha = createHash('sha256').update(await readFile(srcIndd)).digest('hex');

    for (const sc of ROLLBACK_SCENARIOS) {
      await runSingleRollbackScenario({ runDir, srcIndd, srcSha, priorIndd, priorSha, sc });
    }
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('M6 P38/V12: apply-non-conflicting-only applies safe edits while leaving dual-edited & structural blocks intact', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m6-partial-')));
  try {
    const srcIndd = path.join(runDir, 'retouched.indd');
    const dstIndd = path.join(runDir, 'partial-rev.indd');
    await writeFile(srcIndd, Buffer.from('PARTIAL-SOURCE'));

    const original: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Başlık' },
      { sourceBlockId: 'b1', orderIndex: 1, kind: 'paragraph', text: 'Eski güvenli cümle' },
      { sourceBlockId: 'b2', orderIndex: 2, kind: 'paragraph', text: 'Çakışacak paragraf' },
      { sourceBlockId: 'b3', orderIndex: 3, kind: 'paragraph', text: 'Silinecek ama rötuşlu' },
    ];
    const revised: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Başlık' },
      { sourceBlockId: 'b1', orderIndex: 1, kind: 'paragraph', text: 'Yeni güvenli cümle' },
      { sourceBlockId: 'b2', orderIndex: 2, kind: 'paragraph', text: 'Word tarafı değişti' },
    ];
    const host = createStatefulNativeHostRunner({
      baselineParagraphs: [
        { text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 },
        { text: 'Eski güvenli cümle', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13 },
        { text: 'Tasarımcı tarafı değişti', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13 },
        { text: 'Rötuşlu son cümle', styleName: 'Spot', fontName: 'Minion Pro', pointSize: 11, leading: 14 },
      ],
    });

    const receipt = await applyNativeThreeWayStoryRevision({
      runDir,
      sourceInddPath: srcIndd,
      destinationInddPath: dstIndd,
      runner: host.runner,
      stories: [{ articleId: 'art-1', targetStoryId: 'story-main', original, revised }],
      conflictPolicy: 'apply-non-conflicting-only',
      structuralPolicy: 'apply-in-place-and-hold-structural',
    });

    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.storyPlans[0]!.merge.heldConflicts.length, 2);
    assert.equal(receipt.reconciliations[0]!.updatedParagraphCount, 1);
    assert.equal(receipt.reconciliations[0]!.preservedParagraphCount, 3);
    const savedText = (await readFile(dstIndd)).toString('utf8');
    assert.match(savedText, /Yeni güvenli cümle/);
    assert.match(savedText, /Tasarımcı tarafı değişti/);
    assert.match(savedText, /Rötuşlu son cümle/);
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('M6 review fix #2 & #3: early failures clean up working doc & temp file; verifyReopen: false skips reopen', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m6-cleanup-')));
  try {
    const srcIndd = path.join(runDir, 'retouched.indd');
    const dstIndd = path.join(runDir, 'out.indd');
    await writeFile(srcIndd, Buffer.from('CLEANUP-SOURCE'));
    const srcSha = createHash('sha256').update(await readFile(srcIndd)).digest('hex');

    const orig: ThreeWaySourceBlock[] = [{ sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Başlık' }];
    const edited: ThreeWaySourceBlock[] = [{ sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Yeni Başlık' }];

    const orphanHost = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 }],
      includeOrphanStory: true,
    });
    await assert.rejects(
      applyNativeThreeWayStoryRevision({ runDir, sourceInddPath: srcIndd, destinationInddPath: dstIndd, runner: orphanHost.runner, stories: [{ articleId: 'art-uc29', targetStoryId: 'uc29', original: orig, revised: edited }] }),
      /NATIVE_TARGET_STORY_NOT_ACTIVE:uc29/,
    );
    assert.equal(orphanHost.getOpenDocCount(), 0);
    assert.equal((await readdir(runDir)).filter((n) => n.startsWith('m6-working-')).length, 0);

    const hiddenHost = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 }],
      includeHiddenStory: true,
    });
    await assert.rejects(
      applyNativeThreeWayStoryRevision({ runDir, sourceInddPath: srcIndd, destinationInddPath: dstIndd, runner: hiddenHost.runner, stories: [{ articleId: 'art-hidden', targetStoryId: 'story-hidden', original: orig, revised: orig }] }),
      /NATIVE_TARGET_STORY_NOT_ACTIVE:story-hidden/,
    );
    assert.equal(hiddenHost.getOpenDocCount(), 0);
    assert.equal((await readdir(runDir)).filter((n) => n.startsWith('m6-working-')).length, 0);

    const inspectFailHost = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 }],
      failBaselineInspection: true,
    });
    await assert.rejects(
      applyNativeThreeWayStoryRevision({ runDir, sourceInddPath: srcIndd, destinationInddPath: dstIndd, runner: inspectFailHost.runner, stories: [{ articleId: 'art-1', targetStoryId: 'story-main', original: orig, revised: edited }] }),
      /SYNTHETIC_INSPECT_FAILURE/,
    );
    assert.equal(inspectFailHost.getOpenDocCount(), 0);
    assert.equal((await readdir(runDir)).filter((n) => n.startsWith('m6-working-')).length, 0);

    const noReopenHost = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 }],
    });
    const receipt = await applyNativeThreeWayStoryRevision({
      runDir, sourceInddPath: srcIndd, destinationInddPath: dstIndd, runner: noReopenHost.runner,
      stories: [{ articleId: 'art-1', targetStoryId: 'story-main', original: orig, revised: edited }], verifyReopen: false,
    });
    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.derivativeReceipt?.reopenVerified, false);
    assert.equal(noReopenHost.log.some((e) => e.stepName === 'reopen-indd-derivative'), false);
    assert.equal(createHash('sha256').update(await readFile(srcIndd)).digest('hex'), srcSha);
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('M6 review fix #4: tocStoryId overset regression outside storyPlans triggers clean rollback', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m6-toc-overset-')));
  try {
    const srcIndd = path.join(runDir, 'retouched.indd');
    const dstIndd = path.join(runDir, 'toc-overset-fail.indd');
    await writeFile(srcIndd, Buffer.from('TOC-SOURCE'));

    const orig: ThreeWaySourceBlock[] = [{ sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Eski başlık' }];
    const rev: ThreeWaySourceBlock[] = [{ sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Çok uzun yeni başlık' }];
    const host = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'Eski başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 }],
      causeTocOverset: true,
    });
    const receipt = await applyNativeThreeWayStoryRevision({
      runDir, sourceInddPath: srcIndd, destinationInddPath: dstIndd, runner: host.runner,
      stories: [{ articleId: 'art-1', targetStoryId: 'story-main', original: orig, revised: rev }], updateToc: true, tocStoryId: 'story-toc',
    });

    assert.equal(receipt.status, 'rolled-back');
    assert.equal(receipt.rolledBack, true);
    assert.match(receipt.rollbackReason ?? '', /M6_OVERSET_REGRESSION:story-toc/);
    assert.equal(host.getOpenDocCount(), 0);
    await assert.rejects(lstat(dstIndd));
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});
