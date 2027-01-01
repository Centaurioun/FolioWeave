import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateRunnerPreflight } from '../packages/native-bridge/src/r04/param-validation.ts';
import { stageRunnerIpcArtifacts } from '../packages/native-bridge/src/r04/subprocess-lifecycle.ts';
import { updateTocAndFolios } from '../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { tocDispatch } from './helpers/native-toc-jsx.ts';

const marker = '[[FOLIOWEAVE_CONTENTS]]';
const binding = { tocStoryAnchor: 'a'.repeat(64), articleTitles: ['Öykü', 'Şiir'], articleStoryIds: ['12', '5'] };
const reopened = { verifyOnly: true, allowUnsaved: false, targetDocument: { nativeDocumentId: 55, filePath: '/synthetic/output.indd' } };

function collection<T>(values: T[]) {
  return { get length() { return values.length; }, item: (i: number) => values[i]! };
}

function host() {
  const pages = ['i', 'ii', 'A-7'].map((name, documentOffset) => ({
    id: 30 + documentOffset, isValid: true, parent: {}, name, documentOffset, allPageItems: [{}],
  }));
  function frame(id: number, index: number, token = '') {
    return {
      id: id + 100, isValid: true, visible: true, itemLayer: { visible: true },
      parentStory: { id }, parentPage: pages[index]!,
      extractLabel: (key: string) => key === 'FolioWeave.NativeStoryAnchor.v1' ? token : '',
    };
  }
  function story(id: number, container: ReturnType<typeof frame>) {
    return {
      id, isValid: true, overflows: false, textContainers: [container],
      insertionPoints: { item: () => ({ index: 0, isValid: true, parentTextFrames: [container] }) },
    };
  }
  const first = frame(12, 2), second = frame(5, 1), target = frame(7, 0, binding.tocStoryAnchor);
  const controls = { text: marker, writes: 0, xrefs: 0, recompositions: 0 };
  const toc = {
    ...story(7, target),
    get contents() { return controls.text; },
    set contents(value: string) { controls.writes++; controls.text = value; },
    get paragraphs() { return collection(controls.text.split('\r').map(contents => ({ contents }))); },
  };
  const articles = [first, second].map(f => ({
    ...story(f.parentStory.id, f),
    get contents() { return 'Editorial prose'; },
    set contents(_: string) { assert.fail('must not edit articles'); },
  }));
  const frames = [first, second, target], stories = [toc, ...articles];
  const doc = {
    id: 55, saved: true, modified: false, textFrames: collection(frames),
    stories: Object.assign(collection(stories), { itemByID: (id: number) => stories.find(s => s.id === id) }),
    pages: collection(pages),
    crossReferenceSources: { length: 1, everyItem: () => ({ update() { controls.xrefs++; } }) },
    recompose() { controls.recompositions++; },
  };
  const dispatch = tocDispatch(doc);
  const run = (patch: object = {}, overrides: object = {}) => updateTocAndFolios({
    runDir: '/synthetic', targetDocument: { nativeDocumentId: 55 }, ...binding, ...patch,
    runner: async ({ params }) => {
      const parsedResult = { ...dispatch(params), ...overrides };
      return {
        parsedResult, resultJson: JSON.stringify(parsedResult), durationMs: 1, stdout: '',
        paramsPath: '', resultPath: '', bootstrapPath: '', heartbeatPath: '',
      };
    },
  });
  return { run, dispatch, doc, first, target, toc, controls, frames, stories, pages };
}

test('TOC requires both verified companions from the host directory and refuses a missing bootstrap path', async t => {
  const runDir = await realpath(await mkdtemp(join(tmpdir(), 'fw-toc-bootstrap-')));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const runtime = join(runDir, 'folioweave-host-runtime.jsx');
  const companion = join(runDir, 'folioweave-issue-contents.jsx');
  const r14 = join(runDir, 'folioweave-r14-operations.jsx');
  await writeFile(runtime, '// synthetic', { mode: 0o600 });
  const check = (operation: string) => validateRunnerPreflight({
    rawAppName: 'synthetic', rawHostRuntimeJsxPath: runtime, rawAllowedScriptRoot: runDir,
    rawExecutablePath: process.execPath, rawAllowedBinaries: [process.execPath], skipDefaultBinaryDiskCheck: true,
    maxStdoutBytes: 1024, maxStderrBytes: 1024, durableLock: undefined,
  }, { runDir, stepName: operation, params: { operation } }, undefined);
  assert.equal((await check('preflight-host')).verifiedTocJsx, undefined);
  await assert.rejects(check('update-toc-and-folios'), { code: 'RUNNER_INVALID_PATH' });
  await writeFile(companion, '// synthetic', { mode: 0o600 });
  await assert.rejects(check('update-toc-and-folios'), { code: 'RUNNER_INVALID_PATH' });
  await writeFile(r14, '// synthetic', { mode: 0o600 });
  const verified = await check('update-toc-and-folios');
  assert.equal(verified.verifiedTocJsx?.canonicalPath, companion);
  assert.equal(verified.verifiedR14Jsx?.canonicalPath, r14);
  const staged = await stageRunnerIpcArtifacts(verified);
  assert.ok((await readFile(staged.bootstrapPath, 'utf8')).includes('var __FW_TOC_PATH = ' + JSON.stringify(companion) + ';'));
  assert.throws(() => tocDispatch({}, null)(binding), /toc-module-unavailable/);
});

test('reserved TOC writes physical-order rows, repeats on changed folios and verifies reopened contents without editing', async () => {
  const { run, doc, controls, pages } = host();
  doc.recompose = () => { if (++controls.recompositions === 1) pages[2]!.name = 'A-8'; };
  const result = await run();
  assert.deepEqual(result.tocEntries, ['Şiir\tii', 'Öykü\tA-8']);
  assert.deepEqual(result.convergence.articleStarts?.map(s => s.storyId), ['12', '5']);
  assert.equal(result.convergence.converged, true);
  assert.equal(result.convergence.tocContentVerified, true);
  assert.equal(result.convergence.iterations, 3);
  assert.deepEqual(controls, { text: 'Şiir\tii\rÖykü\tA-8', writes: 2, xrefs: 3, recompositions: 3 });
  const before = { ...controls };
  assert.equal((await run(reopened)).convergence.converged, true);
  assert.deepEqual(controls, before);
  pages[2]!.name = 'A-9';
  await assert.rejects(run(reopened), /toc-content-mismatch/);
  assert.deepEqual(controls, before);
  const revised = await run({ previousTocEntries: result.tocEntries });
  assert.equal(revised.convergence.converged, true);
  assert.equal(controls.text, 'Şiir\tii\rÖykü\tA-9');
  assert.equal(controls.writes, 3);
});

test('reserved TOC requires exact previous rows, a unique active marker and a dedicated article-free anchor', async () => {
  for (const patch of [
    ({ controls }: ReturnType<typeof host>) => { controls.text += '\r'; },
    ({ frames, target }: ReturnType<typeof host>) => { frames.push({ ...target }); },
    ({ target }: ReturnType<typeof host>) => { target.visible = false; },
    ({ target }: ReturnType<typeof host>) => { target.parentStory.id = 12; },
    ({ stories, toc }: ReturnType<typeof host>) => { stories.push({ ...toc, id: 99 }); },
    ({ pages }: ReturnType<typeof host>) => { pages[0]!.name = 'ii'; },
  ]) {
    const h = host();
    patch(h);
    await assert.rejects(h.run(), /toc-|native-story-anchor/);
    assert.equal(h.controls.writes + h.controls.xrefs + h.controls.recompositions, 0);
  }
  const { controls, run } = host();
  const initial = await run();
  controls.text += '\rEski sayı\t13';
  await assert.rejects(run(reopened), /toc-content-mismatch/);
  await assert.rejects(run({ previousTocEntries: initial.tocEntries }), /toc-.*mismatch/);
  assert.equal(controls.writes, 1);
});

test('reserved TOC fails closed on a changed anchor, overflow, failed cross-reference or dirty reopen', async () => {
  const moved = host();
  moved.doc.recompose = () => { moved.target.parentStory.id = 99; };
  await assert.rejects(moved.run(), /toc-/);
  const overflow = host();
  overflow.doc.recompose = () => { overflow.toc.overflows = true; };
  await assert.rejects(overflow.run(), /toc-.*overset/);
  const broken = host();
  broken.doc.crossReferenceSources.everyItem = () => ({ update() { throw new Error('broken'); } });
  await assert.rejects(broken.run(), /toc-cross-reference/);
  const dirty = host();
  await dirty.run();
  dirty.doc.modified = true;
  await assert.rejects(dirty.run(reopened), /toc-.*saved/);
});

test('reserved TOC refuses unsafe or ambiguous bindings before dispatch and at the JSX boundary', async () => {
  for (const patch of [
    { articleTitles: ['Şiir', 'Şiir'] }, { articleTitles: ['Ek\rEski', 'Düz'] }, { articleTitles: ['Düz'] },
    { articleTitles: ['Ek\t8', 'Düz'] }, { articleTitles: ['Öykü', ' Şiir'] }, { articleStoryIds: ['12', '12'] },
    { tocStoryAnchor: 'bogus' }, { tocStoryId: '7' }, { expectedEntries: [] }, { verifyOnly: 'false' },
    { previousTocEntries: ['stale'] }, { verifyOnly: true },
  ]) {
    const { run, dispatch, controls } = host();
    await assert.rejects(run(patch), /TOC_/);
    assert.throws(() => dispatch({ ...binding, ...patch }), /toc-|native-story-anchor/);
    assert.equal(controls.writes + controls.xrefs + controls.recompositions, 0);
  }
});

test('reserved TOC reports bounded nonconvergence and independently checks host claims', async () => {
  const { run, doc, pages } = host();
  doc.recompose = () => { pages[2]!.name = pages[2]!.name === 'A-7' ? 'A-8' : 'A-7'; };
  const moving = await run({ maxIterations: 5 });
  assert.equal(moving.convergence.iterations, 5);
  assert.equal(moving.convergence.converged, false);
  assert.equal(moving.convergence.tocContentVerified, false);
  assert.equal(moving.convergence.mismatchedFolios.length, 1);
  for (const overrides of [
    { tocEntries: ['Şiir\tii', 'Öykü\tA-9'] }, { tocEntries: ['Şiir\tii', 'Şiir\tii'] },
    { tocEntries: ['Öykü\tA-7', 'Şiir\tii'] }, { tocStoryAnchor: 'b'.repeat(64) },
    { iterations: 1 }, { layoutConverged: false }, { tocContentVerified: false },
  ]) await assert.rejects(host().run({}, overrides), /TOC_.*MISMATCH/);
});
