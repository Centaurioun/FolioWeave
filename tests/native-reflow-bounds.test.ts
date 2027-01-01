import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { validateAndSerializeParams } from '../packages/native-bridge/src/r04/param-validation.ts';
import { MAX_IPC_RESULT_BYTES } from '../packages/native-bridge/src/r04/runner-types.ts';
import { adjustStoryFit } from '../packages/native-bridge/src/r14/native-composition-primitives.ts';
import {
  runBoundedNativeReflowLoop,
  type NativeLayoutQualityMetrics,
  type ReflowObservationSnapshot,
  type RunBoundedReflowInput,
} from '../src/server/production/native-reflow-loop.ts';

const runtime = readFileSync('tools/native-inspector/extendscript/folioweave-host-runtime.jsx', 'utf8');
const operations = readFileSync('tools/native-inspector/extendscript/folioweave-r14-operations.jsx', 'utf8');

function runnerFor(dispatch: (params: Record<string, unknown>) => Record<string, unknown>): AppleEventScriptRunner {
  return async ({ params }) => {
    const parsedResult = dispatch(JSON.parse(validateAndSerializeParams(params)));
    const resultJson = JSON.stringify(parsedResult);
    assert.ok(Buffer.byteLength(resultJson, 'utf8') <= MAX_IPC_RESULT_BYTES);
    return {
      parsedResult, resultJson, durationMs: 1, stdout: '',
      bootstrapPath: '', heartbeatPath: '', paramsPath: '', resultPath: '',
    };
  };
}

function fitFixture(count: number) {
  const stories = Array.from({ length: count }, (_, i) => {
    const text = { tracking: 0 };
    const para = { leading: 14, pointSize: 12 };
    return {
      id: i + 1, isValid: true, contents: '  Satır ' + i + '\r\rİkinci  ', overflows: true,
      textContainers: [{ id: 201 + i, visible: true, locked: false, itemLayer: { visible: true, locked: false }, parentPage: { parent: {} } }],
      texts: [text], textStyleRanges: [text], paragraphs: { length: 1, item: () => para },
      fits: () => text.tracking <= -5,
    };
  });
  const activity = { calls: 0, recompositions: 0 };
  const doc = {
    id: 55, isValid: true, saved: false, pages: { length: 3 },
    stories: { length: count, item: (i: number) => stories[i], itemByID: (id: number) => stories[id - 1] },
    recompose() {
      activity.recompositions++;
      for (const story of stories) story.overflows = !story.fits();
    },
  };
  const prefs = { measurementUnit: 'original' };
  const rt = runInNewContext(runtime.replace('return main();',
    'return { isArray, isSafeInt, isNothing, numericId, isFiniteNum, safeNum, readCollection, readUniformTracking, roundBounds };'
  ), {}, { timeout: 1000 });
  Object.assign(rt, {
    isoNow: () => '2026-12-29T12:00:00Z', writeHeartbeat() {},
    getModalState: () => false, findExactTargetDocument: () => doc,
  });
  runInNewContext(operations, {
    $: { global: { __fwRuntime: rt } },
    app: { documents: [doc], scriptPreferences: prefs }, MeasurementUnits: { POINTS: 'pt' },
  }, { timeout: 1000 });
  const dispatch = (params: Record<string, unknown>) => {
    activity.calls++;
    return rt.dispatchR14('adjust-story-fit', params);
  };
  const targets = stories.map(({ id }) => ({ storyId: String(id), position: id }));
  const input = { runDir: '/synthetic', targetDocument: { nativeDocumentId: '55' }, targets, runner: runnerFor(dispatch) };
  return { input, dispatch, activity, doc, stories, prefs };
}

for (const count of [64, 65, 100]) {
  test('R14 fits ' + count + ' stories in one reversible operation', async () => {
    const { input, activity, stories, prefs } = fitFixture(count);
    const original = stories.map(story => story.contents);
    const result = await adjustStoryFit(input);
    assert.equal(result.rolledBack, false);
    assert.equal(activity.calls, 1);
    assert.deepEqual(result.adjustments.map(item => item.articlePosition), input.targets.map(t => t.position));
    assert.ok(stories.every(story => !story.overflows && story.texts[0]!.tracking === -5));
    assert.deepEqual(stories.map(story => story.contents), original);
    assert.equal(prefs.measurementUnit, 'original');
  });
}

test('R14 refuses empty, oversized and duplicate fit scopes before dispatch and in JSX', async () => {
  const { input, dispatch, activity } = fitFixture(101);
  for (const targets of [[], input.targets, [input.targets[0]!, input.targets[0]!]]) {
    const before = activity.calls;
    await assert.rejects(adjustStoryFit({ ...input, targets }), /ADJUST_STORY_FIT_SCOPE_INVALID/);
    assert.equal(activity.calls, before);
    assert.throws(() => dispatch({ expectedNativeDocumentId: 55, targets }), /adjust-fit-scope-invalid/);
  }
  assert.equal(activity.recompositions, 0);
});

test('R14 never turns negative or nonfinite fit limits into a default edit', async () => {
  const { input, dispatch, activity } = fitFixture(1);
  for (const limits of [
    { maxTrackingReduction: -1 }, { maxTrackingReduction: 0.5 },
    { maxLeadingReductionPt: Number.NaN }, { maxFrameHeightIncreasePt: -1 },
  ]) {
    const before = activity.calls;
    await assert.rejects(adjustStoryFit({ ...input, ...limits }), /ADJUST_STORY_FIT_LIMIT_INVALID/);
    assert.equal(activity.calls, before);
    assert.throws(() => dispatch({ expectedNativeDocumentId: 55, targets: input.targets, ...limits }), /adjust-fit-limit-invalid/);
  }
  assert.equal(activity.recompositions, 0);
});

test('R14 rolls back all 100 when the last story cannot fit', async () => {
  const { input, activity, stories, prefs } = fitFixture(100);
  stories[99]!.fits = () => false;
  const result = await adjustStoryFit({ ...input, maxLeadingReductionPt: 1 });
  assert.equal(result.rolledBack, true);
  assert.match(result.rollbackReason!, /adjust-fit-limit-reached:100/);
  assert.deepEqual(result.adjustments, []);
  assert.equal(activity.calls, 1);
  assert.ok(stories.every(story => story.overflows && story.texts[0]!.tracking === 0 && story.paragraphs.item().leading === 14));
  assert.equal(prefs.measurementUnit, 'original');
});

test('R14 undoes failed tracking before accepting leading and checks all targets after recompose', async () => {
  const { input, stories } = fitFixture(2);
  const [first, last] = [stories[0]!, stories[1]!];
  first.fits = () => first.paragraphs.item().leading === 13.5;
  const result = await adjustStoryFit({ ...input, maxLeadingReductionPt: 0.5 });
  assert.deepEqual(result.adjustments.map(a => a.strategy), ['leading', 'tracking']);
  assert.equal(first.texts[0]!.tracking, 0);
  assert.equal(last.texts[0]!.tracking, -5);
});

test('R14 rejects a late cross-story overset or page-count change even if all local fits succeeded', async () => {
  for (const mode of ['overset', 'pages']) {
    const { doc, stories, input } = fitFixture(2);
    const recompose = doc.recompose;
    doc.recompose = () => {
      recompose();
      const lastFit = !stories[1]!.overflows;
      if (mode === 'overset' && lastFit) stories[0]!.overflows = true;
      if (mode === 'pages') doc.pages.length = lastFit ? 4 : 3;
    };
    const result = await adjustStoryFit(input);
    assert.equal(result.rolledBack, true);
    assert.deepEqual(result.adjustments, []);
    assert.ok(stories.every(story => story.overflows && story.texts[0]!.tracking === 0));
    assert.equal(doc.pages.length, 3);
  }
});

test('R14 checks active frames and known overflow for the complete scope before editing', async () => {
  for (const failure of ['hidden', 'unknown']) {
    const { stories, activity, input } = fitFixture(65);
    if (failure === 'hidden') stories[64]!.textContainers[0]!.itemLayer.visible = false;
    else Object.assign(stories[64]!, { overflows: null });
    await assert.rejects(adjustStoryFit(input), /adjust-fit-(story-inactive|overset-unmeasured)/);
    assert.equal(activity.recompositions, 0);
    assert.ok(stories.every(story => story.texts[0]!.tracking === 0));
  }
});

test('R14 refuses to certify rollback if editorial content has changed', async () => {
  const { doc, stories, prefs, input } = fitFixture(2);
  const recompose = doc.recompose;
  doc.recompose = () => {
    recompose();
    if (!stories[1]!.overflows) stories[0]!.contents = 'Changed';
  };
  await assert.rejects(adjustStoryFit(input), /adjust-fit-text-mutated/);
  assert.ok(stories.every(story => story.texts[0]!.tracking === 0));
  assert.equal(prefs.measurementUnit, 'original');
});

const source = { storyId: '1', articlePosition: 1, paragraphs: ['Başlık', '  Gövde'], headingParagraphIndices: [0] };
const checkpoint = { path: '/synthetic/base.indd', sizeBytes: 101, sha256: 'a'.repeat(64), qualityScore: -15 };
function snapshot(metrics: Partial<NativeLayoutQualityMetrics>, pageCount = 3): ReflowObservationSnapshot {
  return {
    stories: [{ ...source, frameIds: ['201'] }], pageCount,
    metrics: {
      oversetStoryIds: [], widowOrphanCount: 0, keepRuleViolationCount: 0, columnImbalanceCount: 0,
      singleLineFrameCount: 0, ...metrics,
    },
  };
}

function loopInput(
  inspectSnapshot: RunBoundedReflowInput['driver']['inspectSnapshot'],
  runner: AppleEventScriptRunner = async () => assert.fail('unexpected write'),
): RunBoundedReflowInput {
  return {
    expectedStories: [source], runDir: '/synthetic', targetDocument: { nativeDocumentId: '55' }, initialCheckpoint: checkpoint,
    runner, driver: { inspectSnapshot },
  };
}

test('reflow sends authoritative frame order, headings and counts to the actual paragraph-flow handler', async () => {
  const prefs = { textColumnCount: 2, verticalBalanceColumns: false };
  const paragraphs = [{ keepWithNext: 0, lines: [] }, { keepWithNext: 0, lines: ['Body'] }];
  const story = {
    id: 1, contents: source.paragraphs.join('\r'), overflows: false,
    textContainers: [{ id: 201, locked: false, visible: true, itemLayer: { locked: false, visible: true }, textFramePreferences: prefs }],
    paragraphs: { length: 2, item: (i: number) => paragraphs[i] },
  };
  const doc = { id: 55, isValid: true, saved: false, stories: [story], recompose() {} };
  const documents = Object.assign([doc], { item: () => doc });
  const dispatch = runInNewContext(runtime.replace('return main();', 'return handleParagraphFlow;'),
    { app: { modalState: false, documents } }, { timeout: 1000 });
  const input = loopInput(async () => snapshot({
    columnImbalanceCount: prefs.verticalBalanceColumns ? 0 : 1,
    keepRuleViolationCount: paragraphs[0]!.keepWithNext ? 0 : 1,
  }), runnerFor(dispatch));
  const result = await runBoundedNativeReflowLoop(input);
  assert.equal(result.rolledBack, false);
  assert.equal(result.finalQualityScore, 0);
  assert.equal(prefs.verticalBalanceColumns, true);
  assert.equal(paragraphs[0]!.keepWithNext, 1);
  assert.equal(story.contents, source.paragraphs.join('\r'));
});

test('reflow refuses unrelated overset, duplicate observations or missing frame measurements before a write', async () => {
  const baseline = snapshot({ widowOrphanCount: 1 });
  await assert.rejects(runBoundedNativeReflowLoop(loopInput(async () => snapshot({ oversetStoryIds: ['2'] }))),
    /NATIVE_REFLOW_OVERSET_SCOPE_INVALID/);
  await assert.rejects(runBoundedNativeReflowLoop(loopInput(async () => ({ ...baseline, stories: [source, source] }))),
    /EDITORIAL_STORY_DUPLICATE/);
  await assert.rejects(runBoundedNativeReflowLoop(loopInput(async () => ({ ...baseline, stories: [source] }))),
    /NATIVE_REFLOW_FRAME_IDS_REQUIRED/);
  await assert.rejects(runBoundedNativeReflowLoop(loopInput(async () => snapshot({ widowOrphanCount: -1 }))),
    /NATIVE_REFLOW_MEASUREMENT_INVALID/);
});

test('reflow checks the fit before paragraph edits and rejects new overset despite a better aggregate score', async () => {
  const { input, activity } = fitFixture(1);
  const events: string[] = [];
  const initial = snapshot({ oversetStoryIds: ['1'], widowOrphanCount: 6 });
  const first = snapshot({ widowOrphanCount: 6 });
  const last = snapshot({ oversetStoryIds: ['1'] });
  const result = await runBoundedNativeReflowLoop({
    ...loopInput(async () => initial, input.runner),
    driver: {
      inspectSnapshot: async round => {
        events.push('inspect-' + round);
        return [initial, first, last][round]!;
      },
      adjustParagraphFlowStep: async () => {
        events.push('flow');
        return { documentId: '55', rolledBack: false, keeps: 6, balanced: 0 };
      },
      saveCheckpoint: async (label, qualityScore) => ({ ...checkpoint, path: label, qualityScore }),
      rollbackToCheckpoint: async cp => { events.push('restore-' + cp.path); },
    },
  });
  assert.deepEqual(events, ['inspect-0', 'inspect-1', 'flow', 'inspect-2', 'restore-verified-r1']);
  assert.equal(activity.calls, 1);
  assert.equal(result.rolledBack, true);
  assert.equal(result.rollbackReason, 'NATIVE_REFLOW_OVERSET_UNRESOLVED');
  assert.deepEqual(result.adjustments.map(a => [a.strategy, a.rolledBack]), [['tracking', false], ['keep-options', true]]);
  assert.deepEqual(result.finalMetrics, first.metrics);
});

test('reflow uses the saved derivative measurements when a later page drift invalidates unsaved gains', async () => {
  const { input } = fitFixture(1);
  const initial = snapshot({ oversetStoryIds: ['1'], widowOrphanCount: 1 });
  const measured = [initial, snapshot({ widowOrphanCount: 1 }), snapshot({}, 4)];
  const outcome = await runBoundedNativeReflowLoop({
    ...loopInput(async () => initial, input.runner),
    driver: {
      inspectSnapshot: async round => measured[round]!,
      adjustParagraphFlowStep: async () => ({ documentId: '55', rolledBack: false, keeps: 1, balanced: 0 }),
    },
  });
  assert.equal(outcome.rollbackReason, 'NATIVE_REFLOW_PAGE_COUNT_CHANGED');
  assert.equal(outcome.lastVerifiedDerivative, checkpoint);
  assert.deepEqual(outcome.finalMetrics, initial.metrics);
  assert.equal(outcome.finalQualityScore, -125);
  assert.ok(outcome.adjustments.every(a => a.rolledBack));
});

test('reflow refuses missing and foreign paragraph-flow receipts and never retries unknown dispatch outcomes', async () => {
  const inspect = async () => snapshot({ columnImbalanceCount: 1 });
  await assert.rejects(runBoundedNativeReflowLoop(loopInput(inspect, runnerFor(() => ({})))), { name: 'ZodError' });
  await assert.rejects(runBoundedNativeReflowLoop(loopInput(inspect, runnerFor(() => ({
    ok: true, operation: 'paragraph-flow', documentId: '56', balanced: 1, keeps: 0, rolledBack: false,
  })))), /FLOW_DOCUMENT_CHANGED/);
  let calls = 0;
  await assert.rejects(runBoundedNativeReflowLoop(loopInput(inspect, async () => {
    calls++;
    throw new Error('RUNNER_TIMEOUT_UNKNOWN_OUTCOME');
  })), /RUNNER_TIMEOUT_UNKNOWN_OUTCOME/);
  assert.equal(calls, 1);
});
