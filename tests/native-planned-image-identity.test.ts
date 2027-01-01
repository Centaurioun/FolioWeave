import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import JSZip from 'jszip';
import type { VersionedIssuePlan } from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlArchiveSession } from '../packages/idml-core/src/index.ts';
import { stampNativeStoryAnchors } from '../packages/idml-core/src/composer/native-story-anchors.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import {
  imageName, imagePlacementDigest, placeOrInspectImages, stageImages, type ImageInstruction,
} from '../packages/native-bridge/src/issue-images.ts';
import { imageTargets } from '../src/server/issue-image-plan.ts';
import { nativeImageFrameAnchors, nativeImageSelection } from '../src/server/native-image-selection.ts';
import type { ProjectRepository } from '../src/server/repository.ts';
import { evaluateNativeImageAndLinkQc } from '../src/server/production/neon106/native-stage-document.ts';
import type { NativeStageContext } from '../src/server/production/neon106/native-stage-executor.ts';

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const spreadPath = 'Spreads/Spread_u101.xml';
const label = 'FolioWeave.NativeImageAnchor.v1';

async function fixture() {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('minimal-valid'));
  const xml = await zip.file(spreadPath)!.async('string');
  zip.file(spreadPath, xml.replace('kent_hafizasi_portre.tif', 'original.jpg'));
  const layout = await zip.generateAsync({type: 'nodebuffer'});
  const {report} = await inspectIdmlArchiveSession(layout, {fileId: 'layout', fileName: 'layout.idml'});
  const [frameRef, frame] = [...imageTargets(report)][0]!;
  const word = await buildSyntheticDocxBuffer('plain-article');
  const image = Buffer.from('89504e470d0a1a0a00', 'hex');
  const sources = new Map([['layout', layout], ['word', word], ['image', image]]);
  const repo = {
    getIdmlReport: () => report,
    getArticle: () => ({sourceFileId: 'word', sourceSha256: digest(word)}),
    getFileBuffer: (fileId: string) => sources.get(fileId),
    getFile: (fileId: string) => ({
      fileId, sanitizedName: 'sample.png', projectId: 'project', status: 'parsed', kind: fileId === 'layout' ? 'idml' : fileId === 'word' ? 'docx' : 'image',
      sha256: digest(sources.get(fileId)!), sizeBytes: sources.get(fileId)!.length, mimeType: 'image/png',
    }),
  } as unknown as ProjectRepository;
  const row = {
    articleId: 'article', manuscriptSha256: digest(word), layoutFileId: 'layout', layoutSha256: report.sha256,
    storyId: 'u201', frameRef, fileId: 'image', sourceSha256: digest(image), fit: 'cover', placement: 'planned-only',
  } as const;
  const plan = {
    planId: 'plan', projectId: 'project', version: 3, plannedImages: [row],
    articles: [{articleId: 'article', bindingStatus: 'confirmed', targetStoryId: 'u201', targetIssueFileId: 'layout'}],
  } as VersionedIssuePlan;
  const anchors = nativeImageFrameAnchors(repo, plan, 'layout');
  const anchored = await stampNativeStoryAnchors(layout, ['u201'], anchors);
  const images = await nativeImageSelection(repo, plan, 'layout', anchored.bytes, [row]);
  return { layout, repo, row, plan, frame, anchors, anchored, images, sources };
}

test('the selected IDML rectangle carries its plan-bound identity into the derivative only', async () => {
  const { layout, repo, row, plan, frame, anchors, anchored, images, sources } = await fixture();
  const token = anchors.get(frame.frameId);
  const reader = async (bytes: Buffer) => (await JSZip.loadAsync(bytes)).file(spreadPath)!.async('string');
  assert.ok(token && (await reader(anchored.bytes)).includes('Key="' + label + '" Value="' + token + '"'));
  assert.equal((await reader(layout)).includes(label), false);
  assert.equal(images.instructions[0]!.frameAnchor, token);
  assert.equal(images.instructions[0]!.articleId, 'article');
  assert.deepEqual(images.instructions, JSON.parse(JSON.stringify(images.instructions)),
    'absent editorial fields must be omitted from the strict Adobe dispatch payload');
  assert.deepEqual(images.instructions[0]!.rect, [220, 56, 760, 540]);
  assert.notEqual(nativeImageFrameAnchors(repo, {...plan, version: 4}, 'layout').get(frame.frameId), token);
  await assert.rejects(stampNativeStoryAnchors(anchored.bytes, [], anchors), /RESERVED_NATIVE_IMAGE_ANCHOR_PRESENT/);
  await assert.rejects(nativeImageSelection(repo, plan, 'layout', anchored.bytes, [{...row, fit: 'contain'}]), /IMAGE_TARGET_CHANGED/);
  const reordered = await JSZip.loadAsync(anchored.bytes);
  const spread = await reader(anchored.bytes);
  reordered.file(spreadPath, spread.replace(/(<Page Self="p12"[^>]*\/>)(\s*)(<Page Self="p13"[^>]*\/>)/, '$3$2$1'));
  const moved = await reordered.generateAsync({type: 'nodebuffer'});
  await assert.rejects(nativeImageSelection(repo, plan, 'layout', moved, [row]), /IMAGE_PAGE_CHANGED/);
  sources.set('layout', Buffer.from('stale layout'));
  assert.throws(() => nativeImageFrameAnchors(repo, plan, 'layout'), /IMAGE_LAYOUT_CHANGED/);
});

async function simulatedHost(item: ImageInstruction) {
  const script = await readFile(new URL('../tools/native-inspector/extendscript/folioweave-host-runtime.jsx', import.meta.url), 'utf8');
  const imageScript = await readFile(new URL('../tools/native-inspector/extendscript/folioweave-issue-images.jsx', import.meta.url), 'utf8');
  const writes: string[] = [];
  const link = {
    name: item.originalName, filePath: '/source/' + item.originalName, status: 'normal', isValid: true,
    relink(file: {fsName: string}) {
      writes.push('relink');
      this.filePath = file.fsName;
      this.name = basename(file.fsName);
    },
  };
  const graphic = {
    itemLink: link, geometricBounds: item.rect, absoluteRotationAngle: 0, absoluteShearAngle: 0,
    absoluteHorizontalScale: 100, absoluteVerticalScale: 100, effectivePpi: [312, 300],
  };
  const page = { id: 12, documentOffset: 0, bounds: [0, 0, 842, 595], rectangles: [] as unknown[] };
  const frame = {
    id: 91, parentPage: page, geometricBounds: item.rect, allGraphics: [graphic], visible: true, itemLayer: {visible: true},
    absoluteRotationAngle: 0, absoluteShearAngle: 0, fit: () => writes.push('fit'),
    extractLabel: (key: string) => key === label ? item.frameAnchor! : '',
  };
  const decoy = {...frame, id: 90, extractLabel: (_key: string) => ''};
  page.rectangles.push(decoy, frame);
  const document = {
    id: 42, isValid: true, modified: true, saved: false, fullName: '', pages: [page], rectangles: page.rectangles,
  };
  const app = {modalState: false, documents: {length: 1, item: () => document}, scriptPreferences: {measurementUnit: 'mm'}};
  const context = {
    __FW_IMAGES_PATH: '/synthetic/folioweave-issue-images.jsx',
    $: { global: {}, evalFile(file: { fsName: string }) {
      assert.equal(file.fsName, context.__FW_IMAGES_PATH);
      runInNewContext(imageScript, context);
    } },
    app, MeasurementUnits: {POINTS: 'pt'}, LinkStatus: {NORMAL: 'normal', LINK_OUT_OF_DATE: 'changed'},
    FitOptions: {FILL_PROPORTIONALLY: 1, CENTER_CONTENT: 2},
    File: class { exists = true; parent: {fsName: string}; constructor(public fsName: string) { this.parent = {fsName: dirname(fsName)}; } },
    Folder: class { exists = true; name = 'Links'; constructor(public fsName: string) {} },
  };
  const invoke = runInNewContext(script.replace('return main();', 'return dispatchHostOperation;'), context);
  const runner: AppleEventScriptRunner = async ({params}) => {
    const parsedResult = invoke('issue-images', params, null);
    return { parsedResult, stdout: '', resultJson: JSON.stringify(parsedResult), durationMs: 1,
      paramsPath: '', resultPath: '', bootstrapPath: '', heartbeatPath: '' };
  };
  return {runner, writes, document, page, frame, decoy, link, app};
}

test('actual JSX rechecks the same frame and file after reflow and reopen without placing or fitting again', async t => {
  const {images} = await fixture();
  const item = images.instructions[0]!;
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fw-images-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  await stageImages(dir, images);
  const {runner, writes, document, page, frame, decoy, link, app} = await simulatedHost(item);
  const target = {nativeDocumentId: 42, filePath: null};
  const placed = await placeOrInspectImages(runner, dir, target, images, 'place');
  assert.equal(placed[0]!.nativeFrameId, '91');
  assert.equal(placed[0]!.nativePageId, '12');
  const expected = imagePlacementDigest(placed);
  const reflow = () => placeOrInspectImages(runner, dir, target, images, 'inspect');
  assert.equal(imagePlacementDigest(await reflow()), expected);
  decoy.extractLabel = frame.extractLabel;
  await assert.rejects(reflow(), /image-anchor-ambiguous/);
  decoy.extractLabel = () => '';
  page.documentOffset++;
  await assert.rejects(reflow(), /image-row-invalid/);
  page.documentOffset--;
  frame.id++;
  assert.notEqual(imagePlacementDigest(await reflow()), expected);
  frame.id--;
  document.saved = true;
  document.modified = false;
  document.id = 67;
  document.fullName = join(dir, 'reopened.indd');
  const reopen = () => placeOrInspectImages(runner, dir, {nativeDocumentId: 67, filePath: document.fullName}, images, 'inspect');
  assert.equal(imagePlacementDigest(await reopen()), expected);
  page.id++;
  assert.notEqual(imagePlacementDigest(await reopen()), expected);
  page.id--;
  link.filePath = join('/untrusted/Links', imageName(item));
  await assert.rejects(reopen(), /image-placement-changed/);
  assert.deepEqual(writes, ['relink', 'fit', 'fit']);
  assert.equal(app.scriptPreferences.measurementUnit, 'mm');
});

test('JSX checks only requested XMP bindings, preserving whitespace and the complete caption', async t => {
  const {images} = await fixture();
  const item = images.instructions[0]!;
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fw-image-xmp-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  await stageImages(dir, images);
  const host = await simulatedHost(item);
  const target = {nativeDocumentId: 42, filePath: null};
  const metadata = {author: ' Kredi ', description: 'A'.repeat(512) + ' İstanbul'};
  Object.assign(host.link, {linkXmp: metadata});
  const [unrequested] = await placeOrInspectImages(host.runner, dir, target, images, 'place');
  assert.equal(unrequested.creditText, undefined);
  assert.equal(unrequested.captionText, undefined);
  item.creditText = metadata.author;
  item.captionText = metadata.description;
  const inspect = () => placeOrInspectImages(host.runner, dir, target, images, 'inspect');
  const [verified] = await inspect();
  assert.equal(verified.creditText, ' Kredi ');
  assert.equal(verified.captionText, metadata.description);
  metadata.author = 'Kredi';
  await assert.rejects(inspect(), /image-credit-mismatch/);
  metadata.author = ' Kredi ';
  metadata.description = metadata.description.slice(0, 512);
  await assert.rejects(inspect(), /image-caption-mismatch/);
  assert.deepEqual(host.writes, ['relink', 'fit', 'fit']);
});

test('the bridge refuses incomplete host evidence, geometry drift and a staged file changed during inspection', async t => {
  const {images} = await fixture();
  const item = images.instructions[0]!;
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fw-image-proof-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  await stageImages(dir, images);
  const path = join(dir, 'Links', imageName(item));
  const host = await simulatedHost(item);
  const target = {nativeDocumentId: 42, filePath: null};
  await placeOrInspectImages(host.runner, dir, target, images, 'place');
  for (const change of [{measuredEffectivePpi: undefined}, {nativeFrameId: undefined}, {frameAnchor: 'f'.repeat(64)}, {linkedFilePath: '/other'},
    {bounds: [219, 56, 760, 540]}, {graphic: [222, 56, 758, 540]}, {pageIndex: 1}]) {
    const runner: AppleEventScriptRunner = async input => {
      const response = await host.runner(input);
      Object.assign(response.parsedResult.frames[0], change);
      return response;
    };
    await assert.rejects(placeOrInspectImages(runner, dir, target, images, 'inspect'), /IMAGE_HOST_SCOPE_CHANGED/);
  }
  const runner: AppleEventScriptRunner = async input => {
    const response = await host.runner(input);
    await chmod(path, 0o600);
    await writeFile(path, 'substituted bytes');
    return response;
  };
  await assert.rejects(placeOrInspectImages(runner, dir, target, images, 'inspect'), /IMAGE_BYTES_CHANGED/);
});

test('planned raster QC requires normal links and measured PPI, while vector graphics and opted-in font warnings are allowed', async () => {
  const {repo, plan} = await fixture();
  const target = {nativeDocumentId: '42', filePath: null};
  const check = async (normal: number, ppi: number | null, allowFonts = true) => {
    const parsedResult = {
      ok: true, operation: 'inspect-composed-document', capturedAt: '2026-01-01T00:00:00Z',
      document: {
        id: target.nativeDocumentId, name: null, fullName: null, filePath: null, saved: false, modified: true,
        pageCount: 1, spreadCount: 0, storyCount: 0, textFrameCount: 0, horizontalUnits: null, verticalUnits: null,
      },
      spreads: [], pages: [], textFrames: [], stories: [], fonts: [],
      preflightSummary: {hasOverset: false, oversetStoryIds: [], oversetFrameIds: [], hasMissingFonts: true, missingFonts: ['Draft']},
      linkSummary: {total: normal, normal, embedded: 0, modified: 0, missing: 0, unknown: 0},
      graphicMeasurements: [
        {pageId: '12', bounds: null, effectivePpi: ppi === null ? null : [ppi, ppi]},
        {pageId: '12', bounds: null, mediaKind:'placed-artwork', effectivePpi: null},
      ],
    };
    const runner: AppleEventScriptRunner = async () => ({ parsedResult, stdout: '', resultJson: JSON.stringify(parsedResult),
      durationMs: 1, paramsPath: '', resultPath: '', bootstrapPath: '', heartbeatPath: '' });
    const ctx = {repo, plan, runner, runDir: '/synthetic'} as NativeStageContext;
    return evaluateNativeImageAndLinkQc(ctx, target, 300, allowFonts);
  };
  assert.equal((await check(0, 300)).errorCode, 'NATIVE_IMAGE_QC_FAILED');
  assert.equal((await check(2, null)).errorCode, 'NATIVE_IMAGE_QC_FAILED');
  assert.equal((await check(2, 299)).errorCode, 'NATIVE_IMAGE_QC_FAILED');
  assert.equal((await check(2, 300, false)).errorCode, 'NATIVE_FONT_VERIFICATION_FAILED');
  const passed = await check(2, 300);
  assert.equal(passed.status, 'completed');
  assert.ok(passed.imageQc.warnings.some(w => w.startsWith('ARTWORK_INTERNAL_PPI_UNVERIFIED:page=')));
  assert.ok(passed.imageQc.warnings.some(w => w.startsWith('FONT_STATUS:')));
});

test('only identical legacy staging rows deduplicate, conflicting rows and duplicate dispatches fail before any write', async t => {
  const {images} = await fixture();
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fw-legacy-images-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const planned = images.instructions[0]!;
  const {frameAnchor: _label, ...legacy} = planned;
  const repeated = (a: ImageInstruction, b: ImageInstruction) => ({...images, instructions: [a, b]});
  await assert.rejects(stageImages(dir, repeated(planned, planned)), /IMAGE_SELECTION_CHANGED/);
  await assert.rejects(stageImages(dir, repeated(legacy, {...legacy, fit: 'contain'})), /IMAGE_SELECTION_CHANGED/);
  const duplicates = repeated(legacy, {...legacy});
  await stageImages(dir, duplicates);
  const runner: AppleEventScriptRunner = async () => assert.fail('duplicate dispatch reached host');
  await assert.rejects(placeOrInspectImages(runner, dir, {nativeDocumentId: 42, filePath: null}, duplicates, 'place'),
    /IMAGE_SELECTION_CHANGED/);
  // Retrying stageImages in the same runDir is now idempotent and preserves the verified read-only file.
  await stageImages(dir, duplicates);
});
