import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { NativeTocAndFolioConvergenceSchema } from '../packages/contracts/src/r14/native-composition-delivery.ts';
import { updateTocAndFolios } from '../packages/native-bridge/src/r14/native-composition-primitives.ts';

const runtime = readFileSync('tools/native-inspector/extendscript/folioweave-host-runtime.jsx', 'utf8');
const operations = readFileSync('tools/native-inspector/extendscript/folioweave-r14-operations.jsx', 'utf8');
const target = { label: 'Ön Söz', expectedPage: 'ii', pageIndex: 1 };
const requested = { tocStoryId: '7', expectedEntries: [target] };

function host(lines: string[], visible = true) {
  const story = {
    id: 7, isValid: true, overflows: false,
    textContainers: [{ id: 21, visible, parentPage: { parent: {} } }],
    paragraphs: { length: lines.length, item: (index: number) => ({ contents: lines[index] }) },
  };
  const doc = {
    id: 55,
    stories: { length: 1, item: () => story, itemByID: (id: number) => id === 7 ? story : null },
    pages: { length: 2, item: (index: number) => ({ name: ['i', 'ii'][index], allPageItems: [{}] }) },
    recompose() {},
  };
  return dispatchFor(doc);
}

function dispatchFor(doc: object) {
  const rt = runInNewContext(runtime.replace('return main();',
    'return { isArray: isArray, isSafeInt: isSafeInt, isNothing: isNothing, numericId: numericId, boundedText: boundedText, boundedTextSafe: boundedTextSafe };'
  ), {}, { timeout: 1000 });
  Object.assign(rt, {
    isoNow: () => '2026-12-01T00:00:00.000Z', writeHeartbeat() {},
    getModalState: () => false, findExactTargetDocument: () => doc,
  });
  runInNewContext(operations, { $: { global: { __fwRuntime: rt } }, app: { documents: [doc] } }, { timeout: 1000 });
  return (params: object) => rt.dispatchR14('update-toc-and-folios', params);
}

function articleHost() {
  const pages = ['i', 'ii', 'A-7'].map((name, documentOffset) => ({
    id: 30 + documentOffset, isValid: true, parent: {}, name, documentOffset, allPageItems: [{}],
  }));
  function article(id: number, pageIndex: number) {
    const frame = {
      id: id + 100, isValid: true, visible: true, itemLayer: { visible: true },
      parentStory: { id }, parentPage: pages[pageIndex],
    };
    const point = { isValid: true, index: 0, parentTextFrames: [frame] };
    const story = {
      id, isValid: true, textContainers: [{ ...frame, id: id + 200, parentPage: pages[0] }, frame],
      insertionPoints: { item(index: number) { assert.equal(index, 0); return point; } },
      set contents(_text: string) { assert.fail('article measurement cannot edit the story'); },
    };
    return { story, frame, point };
  }
  const first = article(12, 2), second = article(5, 1);
  const stories = [second.story, first.story];
  const calls = { toc: 0, references: 0, recompose: 0 };
  const doc = {
    id: 55,
    stories: {
      length: stories.length, item: (index: number) => stories[index],
      itemByID: (id: number) => stories.find(story => story.id === id),
    },
    pages: { length: pages.length, item: (index: number) => pages[index] },
    tocStyles: { itemByName: () => ({ isValid: true }) },
    crossReferenceSources: { length: 1, everyItem: () => ({ update() { calls.references++; } }) },
    createTOC() { calls.toc++; },
    recompose() { calls.recompose++; },
  };
  const dispatch = dispatchFor(doc);
  const measure = (params: object = {}) => dispatch({
    tocStyleName: 'Magazine', articleStoryIds: ['12', '5'], ...params,
  });
  return { measure, dispatch, doc, pages, first, second, calls };
}

const starts = [
  { storyId: '12', pageIndex: 2, pageLabel: 'A-7' },
  { storyId: '5', pageIndex: 1, pageLabel: 'ii' },
];

test('TOC reads first insertion points in composition order and preserves existing update passes', () => {
  const { measure, calls } = articleHost();
  const report = measure();
  assert.deepEqual(structuredClone(report.articleStarts), starts);
  assert.equal(report.converged, true);
  assert.equal(report.tocContentVerified, false);
  assert.deepEqual(calls, { toc: 2, references: 2, recompose: 2 });
});

test('TOC requires consecutive stable story starts even when page labels and item counts are unchanged', () => {
  const { doc, first, pages, measure } = articleHost();
  let passes = 0;
  doc.recompose = () => { first.frame.parentPage = pages[++passes === 1 ? 2 : 1]; };
  const report = measure();
  assert.equal(report.iterations, 3);
  assert.equal(report.layoutConverged, true);
  assert.equal(report.articleStarts[0].pageIndex, 1);
  assert.equal(report.articleStarts[0].pageLabel, 'ii');
  doc.recompose = () => { first.frame.parentPage = pages[1 + (++passes % 2)]; };
  const moving = measure();
  assert.equal(moving.layoutConverged, false);
  assert.equal(moving.converged, false);
});

test('TOC rejects ambiguous or noncanonical article requests before any host update', () => {
  const { measure, calls } = articleHost();
  for (const articleStoryIds of [null, '12', [], ['12', '12'], [12], ['012'], ['1e1'], ['-1'],
    ['9007199254740992'], Array.from({ length: 501 }, (_, i) => String(i + 1))]) {
    assert.throws(() => measure({ articleStoryIds }), /toc-invalid-article/);
  }
  assert.throws(() => measure({ articleStoryIds: ['12', '99'] }), /toc-article/);
  assert.deepEqual(calls, { toc: 0, references: 0, recompose: 0 });
});

test('TOC refuses inactive, ambiguous or unbound starts without falling back to another frame', () => {
  const { measure, first, second, pages, calls } = articleHost();
  const { frame, point, story } = second;
  point.parentTextFrames = [];
  assert.throws(() => measure(), /toc-article/);
  point.parentTextFrames = [frame, first.frame];
  assert.throws(() => measure(), /toc-article/);
  point.parentTextFrames = [first.frame];
  assert.throws(() => measure(), /toc-article/);
  point.parentTextFrames = [frame];
  frame.visible = false;
  assert.throws(() => measure(), /toc-article/);
  frame.visible = true;
  frame.itemLayer.visible = false;
  assert.throws(() => measure(), /toc-article/);
  frame.itemLayer.visible = true;
  for (const patch of [{ id: 91 }, { name: 'i' }, { documentOffset: 3 }, { documentOffset: -1 },
    { isValid: false }, { parent: { constructor: { name: 'MasterSpread' } } }]) {
    frame.parentPage = { ...pages[1], ...patch };
    assert.throws(() => measure(), /toc-article/);
  }
  frame.parentPage = pages[1];
  story.textContainers = [];
  assert.throws(() => measure(), /toc-article/);
  assert.deepEqual(calls, { toc: 0, references: 0, recompose: 0 });
});

test('TOC invalidates the measurement if a story start disappears during recomposition', () => {
  const { measure, first, doc } = articleHost();
  doc.recompose = () => { first.point.parentTextFrames = []; };
  assert.throws(() => measure(), /toc-article/);
});

test('TOC waits for stable printed folios even if article offsets stay fixed', () => {
  const { measure, pages, doc } = articleHost();
  let pass = 0;
  doc.recompose = () => { pages[2].name = ++pass === 1 ? 'A-7' : 'A-8'; };
  const report = measure();
  assert.equal(report.iterations, 3);
  assert.equal(report.articleStarts[0].pageLabel, 'A-8');
});

type Request = Pick<Parameters<typeof updateTocAndFolios>[0], 'expectedEntries' | 'tocStoryId' | 'articleStoryIds'>;
function run(lines: string[], request: Request, overrides: object = {}) {
  const dispatch = request.articleStoryIds ? articleHost().dispatch : host(lines);
  return updateTocAndFolios({
    runDir: '/synthetic', targetDocument: { nativeDocumentId: 55 }, ...request,
    runner: async ({ params }) => {
      const parsedResult = { ...dispatch(params), ...overrides };
      return {
        parsedResult, resultJson: JSON.stringify(parsedResult), durationMs: 1, stdout: '',
        paramsPath: '', resultPath: '', bootstrapPath: '', heartbeatPath: '',
      };
    },
  });
}

test('TOC bridge binds measured story starts to the ordered request and document folios', async () => {
  const request = { articleStoryIds: ['12', '5'] };
  const { convergence } = await run([], request);
  assert.deepEqual(NativeTocAndFolioConvergenceSchema.parse(convergence).articleStarts, starts);
  await assert.rejects(run([], request, { articleStarts: undefined }), /ARTICLE_START_COUNT_MISMATCH/);
  await assert.rejects(run([], request, { articleStarts: [...starts].reverse() }), /ARTICLE_START_IDENTITY_MISMATCH/);
  const wrongLabel = [{ ...starts[0], pageLabel: '3' }, starts[1]];
  await assert.rejects(run([], request, { articleStarts: wrongLabel }), /ARTICLE_START_IDENTITY_MISMATCH/);
});

test('TOC labels without a bound story measure only layout and count zero observed entries', async () => {
  const result = await run([], { expectedEntries: [{ label: 'Ön Söz' }] });
  const report = NativeTocAndFolioConvergenceSchema.parse(result.convergence);
  assert.equal(report.layoutConverged, true);
  assert.equal(report.tocContentVerified, false);
  assert.equal(report.tocEntriesCount, 0);
  assert.equal(result.tocEntries.length, 0);
});

test('TOC needs two matching observations to establish layout convergence', () => {
  const snapshot = host([])({ maxIterations: 1 });
  assert.equal(snapshot.layoutConverged, false);
  assert.equal(snapshot.converged, false);
});

test('TOC verifies an exact label and folio from a visible story against the indexed page', async () => {
  const { convergence } = await run(['Ön Söz\tii\r', '\r'], requested);
  assert.equal(convergence.layoutConverged, true);
  assert.equal(convergence.tocContentVerified, true);
  assert.equal(convergence.converged, true);
  assert.equal(convergence.tocEntriesCount, 1);
});

test('TOC refuses to substitute document page labels or an index for absent or ambiguous story content', async () => {
  for (const [lines, params] of [
    [[], { expectedEntries: [target] }],
    [[], { expectedEntries: [{ label: target.label, expectedPage: target.expectedPage }] }],
    [[], requested],
    [['Ön Söz Ek\tii'], requested],
    [['Ön Söz\tii', 'Ön Söz\ti'], requested],
    [['Ön Söz\tii'], { ...requested, expectedEntries: [{ ...target, pageIndex: 0 }] }],
    [['Ön Söz\tii'], { ...requested, expectedEntries: [{ ...target, pageIndex: 9 }] }],
  ] as const) {
    const { convergence } = await run([...lines], params);
    assert.equal(convergence.layoutConverged, true);
    assert.equal(convergence.converged, false);
    assert.equal(convergence.tocContentVerified, false);
    assert.equal(convergence.mismatchedFolios.length, 1);
  }
});

test('TOC reports the actual wrong printed folio even when the planned page index is correct', async () => {
  const { convergence } = await run(['Ön Söz\ti'], requested);
  assert.equal(convergence.converged, false);
  assert.deepEqual(convergence.mismatchedFolios, [{ label: 'Ön Söz', expectedPage: 'ii', actualPage: 'i' }]);
});

test('TOC rejects an explicitly requested inactive or missing story', () => {
  assert.throws(() => host(['Ön Söz\tii'], false)(requested), /toc-story-not-active/);
  assert.throws(() => host(['Ön Söz\tii'])({ ...requested, tocStoryId: '8' }), /toc-story-not-active/);
});

test('TOC rejects incomplete target sets and never reuses one line for multiple expectations', () => {
  const dispatch = host(['Ön Söz\tii']);
  assert.throws(() => dispatch({ ...requested, expectedEntries: [target, { label: 'Dosya' }] }), /toc-incomplete-targets/);
  assert.throws(() => dispatch({ ...requested, expectedEntries: [target, target] }), /toc-ambiguous-label/);
});

test('TOC bridge rejects conflicting counts and wrong document identity', async () => {
  await assert.rejects(run(['Ön Söz\tii'], requested, { tocEntriesCount: 9 }), /TOC_ENTRY_COUNT_MISMATCH/);
  await assert.rejects(run(['Ön Söz\tii'], requested, { documentId: 99 }), /TOC_DOCUMENT_MISMATCH/);
});

test('TOC bridge cannot promote an older layout-only response to verified content', async () => {
  const { convergence } = await run(['Ön Söz\tii'], requested, { tocContentVerified: undefined, layoutConverged: undefined });
  assert.equal(convergence.converged, false);
  assert.equal(convergence.tocContentVerified, undefined);
  await assert.rejects(run([], {}, { tocContentVerified: true }), /TOC_CONTENT_EVIDENCE_MISMATCH/);
});
