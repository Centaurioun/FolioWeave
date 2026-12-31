import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import JSZip from 'jszip';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { stageImages, type NativeImages } from '../packages/native-bridge/src/issue-images.ts';
import type { NativeComposedInspectionReport } from '../packages/native-bridge/src/r12/native-verification-contracts.ts';
import { compileArticleForComposition } from '../src/server/compiled-manuscript-composition.ts';
import {
  buildThreeWaySourceBlocks,
  extractRetouchedParagraphsFromIdml,
  extractRetouchedParagraphsFromNativeStory,
  reconcileThreeWayStoryRevision,
} from '../src/server/editorial-reconciliation.ts';
import {
  applyNativeThreeWayStoryRevision,
  planNativeThreeWayRevision,
} from '../src/server/production/retouched-layout.ts';
import {
  computeThreeWayEditorialMerge,
  type ThreeWayRetouchedParagraph,
  type ThreeWaySourceBlock,
} from '../src/server/production/revision-alignment.ts';

async function compileRawDocxBody(bodyXml: string, articleId = 'art-1') {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  zip.file(
    'word/document.xml',
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`,
  );
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(bytes, { fileName: `${articleId}.docx`, articleId, sourceFileId: `${articleId}-file` });
  return compileArticleForComposition({ article, sourceDocxBytes: bytes });
}

async function compileSyntheticDocx(paragraphs: readonly string[], articleId = 'art-1') {
  const body = paragraphs
    .map((text) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`)
    .join('');
  return compileRawDocxBody(body, articleId);
}

interface HostSimulationOptions {
  readonly baselineParagraphs: ReadonlyArray<{
    readonly text: string;
    readonly styleName: string | null;
    readonly fontName: string | null;
    readonly pointSize: number | null;
    readonly leading: number | null;
  }>;
  readonly uniformTracking?: number | null;
  readonly causeOversetOnRevision?: boolean;
  readonly causeTocOverset?: boolean;
  readonly failBaselineInspection?: boolean;
  readonly failFitWithRollback?: boolean;
  readonly tocConverges?: boolean;
  readonly tocMismatchedFolios?: ReadonlyArray<{ readonly label: string; readonly expectedPage: string; readonly actualPage: string | null }>;
  readonly missingLinksAfterRevision?: number;
  readonly imagePpiAfterRevision?: number;
  readonly mutateUntouchedTrackingAfterRevision?: boolean;
  readonly mutateUntouchedFrameBoundsAfterRevision?: boolean;
  readonly mutateUntouchedParagraphTextAfterRevision?: boolean;
  readonly includeOrphanStory?: boolean;
  readonly includeHiddenStory?: boolean;
  readonly stagedImages?: NativeImages;
}

function createStatefulNativeHostRunner(opts: HostSimulationOptions) {
  const log: Array<{ operation: string; stepName: string; params: Record<string, unknown> }> = [];
  let openDocs: Array<{ id: number; filePath: string }> = [];
  let nextDocId = 400;
  const paragraphs = opts.baselineParagraphs.map((p, index) => ({ ...p, index }));
  let targetTracking = opts.uniformTracking ?? -5;
  let targetOverset = false;
  let frameBounds: [number, number, number, number] = [36, 36, 720, 520];
  let untouchedBounds: [number, number, number, number] = [36, 540, 720, 900];
  let untouchedTracking = 0;
  let missingLinks = 0;
  let currentPpi = opts.imagePpiAfterRevision ?? 300;
  let tocCalls = 0;
  let tocOverset = false;
  let savedDestinations: string[] = [];

  const buildReport = (docId: number, filePath: string): NativeComposedInspectionReport => {
    const contents = paragraphs.map((p) => p.text).join('\r');
    const totalChars = contents.length;
    const totalLines = paragraphs.reduce((sum, p) => sum + Math.max(1, Math.ceil(p.text.length / 40)), 0);
    const stories: NativeComposedInspectionReport['stories'] = [
      {
        id: 'story-main',
        index: 0,
        name: 'Ana Metin',
        context: 'document-active',
        frameIds: ['frame-1'],
        containerFrameIds: ['frame-1'],
        overset: targetOverset,
        uniformTracking: targetTracking,
        characterCount: totalChars,
        paragraphCount: paragraphs.length,
        paragraphs: paragraphs.map((p, idx) => ({
          index: idx,
          styleName: p.styleName,
          fontName: p.fontName,
          pointSize: p.pointSize,
          leading: p.leading,
          textLength: p.text.length + 1,
        })),
        contents,
      },
      {
        id: 'story-sidebar',
        index: 1,
        name: 'Kenar Notu',
        context: 'document-active',
        frameIds: ['frame-2'],
        containerFrameIds: ['frame-2'],
        overset: false,
        uniformTracking: untouchedTracking,
        characterCount: 16,
        paragraphCount: 1,
        paragraphs: [
          { index: 0, styleName: 'Kutu', fontName: 'Minion Pro', pointSize: 9, leading: 11, textLength: 17 },
        ],
        contents: 'Sabit kenar notu',
      },
    ];
    if (opts.includeOrphanStory) {
      stories.push({
        id: 'uc29',
        index: stories.length,
        name: 'Orphan',
        context: 'orphan-or-unplaced',
        frameIds: [],
        containerFrameIds: [],
        overset: false,
        uniformTracking: 0,
        characterCount: 6,
        paragraphCount: 1,
        paragraphs: [{ index: 0, styleName: 'Body', fontName: 'Minion Pro', pointSize: 10, leading: 12, textLength: 7 }],
        contents: 'Orphan',
      });
    }
    const textFrames: NativeComposedInspectionReport['textFrames'] = [
      {
        id: 'frame-1',
        name: 'MainFrame',
        storyId: 'story-main',
        pageId: 'p1',
        spreadId: 'sp1',
        bounds: frameBounds,
        visible: true,
        previousFrameId: null,
        nextFrameId: null,
        overset: targetOverset,
        lineCount: totalLines,
        columnCount: 2,
        characterCount: totalChars,
        contentsPreview: contents.slice(0, 40),
      },
      {
        id: 'frame-2',
        name: 'SidebarFrame',
        storyId: 'story-sidebar',
        pageId: 'p2',
        spreadId: 'sp1',
        bounds: untouchedBounds,
        visible: true,
        previousFrameId: null,
        nextFrameId: null,
        overset: false,
        lineCount: 2,
        columnCount: 1,
        characterCount: 16,
        contentsPreview: 'Sabit kenar notu',
      },
    ];
    if (opts.includeHiddenStory) {
      stories.push({
        id: 'story-hidden',
        index: stories.length,
        name: 'Gizli',
        context: 'document-active',
        frameIds: ['frame-hidden'],
        containerFrameIds: ['frame-hidden'],
        overset: false,
        uniformTracking: 0,
        characterCount: 5,
        paragraphCount: 1,
        paragraphs: [{ index: 0, styleName: 'Body', fontName: 'Minion Pro', pointSize: 10, leading: 12, textLength: 6 }],
        contents: 'Gizli',
      });
      textFrames.push({
        id: 'frame-hidden',
        name: 'HiddenFrame',
        storyId: 'story-hidden',
        pageId: 'p2',
        spreadId: 'sp1',
        bounds: [10, 10, 100, 100],
        visible: false,
        previousFrameId: null,
        nextFrameId: null,
        overset: false,
        lineCount: 1,
        columnCount: 1,
        characterCount: 5,
        contentsPreview: 'Gizli',
      });
    }
    const oversetStoryIds = [...(targetOverset ? ['story-main'] : []), ...(tocOverset ? ['story-toc'] : [])];
    return {
      ok: true,
      operation: 'inspect-composed-document',
      recomposed: true,
      capturedAt: new Date().toISOString(),
      document: {
        id: String(docId),
        name: path.basename(filePath),
        fullName: filePath,
        filePath,
        saved: true,
        modified: true,
        pageCount: 4,
        spreadCount: 2,
        storyCount: stories.length,
        textFrameCount: textFrames.length,
        horizontalUnits: 'POINTS',
        verticalUnits: 'POINTS',
      },
      spreads: [
        { id: 'sp1', index: 0, pageIds: ['p1', 'p2'] },
        { id: 'sp2', index: 1, pageIds: ['p3', 'p4'] },
      ],
      pages: [
        { id: 'p1', index: 0, name: '1', spreadId: 'sp1', bounds: [0, 0, 792, 612] },
        { id: 'p2', index: 1, name: '2', spreadId: 'sp1', bounds: [0, 612, 792, 1224] },
      ],
      textFrames,
      stories,
      fonts: [{ name: 'Minion Pro', fontFamily: 'Minion Pro', postScriptName: 'MinionPro-Regular', status: 'installed', rawStatus: 'INSTALLED' }],
      graphicMeasurements: opts.stagedImages
        ? opts.stagedImages.instructions.map((img) => ({
            pageId: 'p1',
            bounds: img.rect,
            effectivePpi: [currentPpi, currentPpi] as [number, number],
          }))
        : [{ pageId: 'p1', bounds: [100, 100, 300, 300], effectivePpi: [currentPpi, currentPpi] }],
      linkSummary: { total: 1, normal: missingLinks > 0 ? 0 : 1, embedded: 0, missing: missingLinks, modified: 0, unknown: 0 },
      preflightSummary: {
        hasOverset: oversetStoryIds.length > 0,
        oversetStoryIds,
        oversetFrameIds: targetOverset ? ['frame-1'] : [],
        hasMissingFonts: false,
        missingFonts: [],
      },
    };
  };

  const runner: AppleEventScriptRunner = async (req) => {
    const op = String(req.params.operation);
    log.push({ operation: op, stepName: req.stepName, params: req.params });
    let parsedResult: Record<string, unknown>;

    if (op === 'open-target-document') {
      const fp = String(req.params.filePath);
      const docId = ++nextDocId;
      openDocs = [{ id: docId, filePath: fp }];
      parsedResult = { ok: true, operation: op, documentId: docId, filePath: fp, saved: true, modified: false };
    } else if (op === 'close-target-document') {
      const closedId = openDocs[0]?.id ?? null;
      openDocs = [];
      parsedResult = { ok: true, operation: op, closedDocumentId: closedId ? String(closedId) : null, remainingDocumentCount: 0 };
    } else if (op === 'inspect-composed-document') {
      if (opts.failBaselineInspection) throw new Error('SYNTHETIC_INSPECT_FAILURE');
      const active = openDocs[0];
      assert.ok(active, 'expected open working document');
      parsedResult = buildReport(active.id, active.filePath) as unknown as Record<string, unknown>;
    } else if (op === 'apply-selective-story-revision') {
      const active = openDocs[0]!;
      const edits = req.params.edits as Array<{ paragraphIndex: number; expectedCurrentText: string; replacementText: string }>;
      const updatedIndices: number[] = [];
      for (const ed of edits) {
        assert.equal(paragraphs[ed.paragraphIndex]!.text, ed.expectedCurrentText);
        paragraphs[ed.paragraphIndex]!.text = ed.replacementText;
        updatedIndices.push(ed.paragraphIndex);
      }
      if (opts.causeOversetOnRevision) targetOverset = true;
      if (opts.missingLinksAfterRevision !== undefined) missingLinks = opts.missingLinksAfterRevision;
      if (opts.mutateUntouchedTrackingAfterRevision) untouchedTracking = -15;
      if (opts.mutateUntouchedFrameBoundsAfterRevision) untouchedBounds = [40, 540, 720, 900];
      if (opts.mutateUntouchedParagraphTextAfterRevision && paragraphs[0]) {
        paragraphs[0].text = 'SESSIZCE BOZULDU';
      }
      parsedResult = {
        ok: true,
        operation: 'apply-selective-story-revision',
        documentId: active.id,
        targetStoryId: String(req.params.targetStoryId),
        updatedParagraphIndices: updatedIndices,
        preservedParagraphCount: paragraphs.length - updatedIndices.length,
        paragraphCountAfter: paragraphs.length,
        overflows: targetOverset,
      };
    } else if (op === 'adjust-story-fit') {
      const active = openDocs[0]!;
      if (opts.failFitWithRollback) {
        parsedResult = {
          ok: true,
          operation: 'adjust-story-fit',
          documentId: active.id,
          rolledBack: true,
          rollbackReason: 'REGRESSION_OVERSET_UNRESOLVED',
          adjustments: [{
            adjustmentId: 'adj-1',
            articlePosition: 1,
            strategy: 'tracking',
            appliedValue: '-10',
            attempts: 2,
            oversetBefore: true,
            oversetAfter: true,
            rolledBack: true,
            rollbackReason: 'REGRESSION_OVERSET_UNRESOLVED',
          }],
        };
      } else {
        targetTracking = -10;
        targetOverset = false;
        parsedResult = {
          ok: true,
          operation: 'adjust-story-fit',
          documentId: active.id,
          rolledBack: false,
          adjustments: [{
            adjustmentId: 'adj-1',
            articlePosition: 1,
            strategy: 'tracking',
            appliedValue: '-10',
            attempts: 1,
            oversetBefore: true,
            oversetAfter: false,
            rolledBack: false,
          }],
        };
      }
    } else if (op === 'issue-images') {
      const active = openDocs[0]!;
      const items = req.params.items as Array<{ frameRef: string; sha256: string; pageIndex: number; rect: number[] }>;
      parsedResult = {
        ok: true,
        operation: 'issue-images',
        documentId: active.id,
        applied: Boolean(req.params.apply),
        frames: items.map((item) => ({
          frameRef: item.frameRef,
          sha256: item.sha256,
          pageIndex: item.pageIndex,
          bounds: item.rect,
          graphic: item.rect,
          measuredEffectivePpi: currentPpi,
        })),
      };
    } else if (op === 'update-toc-and-folios') {
      const active = openDocs[0]!;
      tocCalls += 1;
      if (opts.causeTocOverset) tocOverset = true;
      const converged = opts.tocConverges ?? true;
      const mismatchedFolios = opts.tocMismatchedFolios ?? [];
      parsedResult = {
        ok: true,
        operation: 'update-toc-and-folios',
        documentId: active.id,
        converged,
        iterations: converged ? 2 : 3,
        maxIterations: 3,
        tocEntriesCount: 1,
        tocEntries: ['Ana Makale\t1'],
        pages: [{ pageIndex: 0, pageNumber: 1, pageLabel: '1', itemCount: 2 }],
        mismatchedFolios,
        blankUnexpectedPages: [],
      };
    } else if (op === 'save-indd-derivative') {
      const dest = String(req.params.destinationPath);
      const src = String(req.params.expectedPath);
      const srcBytes = await readFile(src);
      await writeFile(dest, Buffer.concat([srcBytes, Buffer.from(`|REVISION:${paragraphs.map((p) => p.text).join('/')}`)]));
      savedDestinations.push(dest);
      openDocs = [{ id: openDocs[0]!.id, filePath: dest }];
      parsedResult = { ok: true, operation: op, documentId: openDocs[0]!.id, destinationPath: dest, saved: true, modified: false };
    } else {
      throw new Error(`Unexpected operation: ${op}`);
    }

    return {
      stdout: '',
      resultJson: JSON.stringify(parsedResult),
      parsedResult,
      durationMs: 5,
      paramsPath: path.join(req.runDir, `${req.stepName}-params.json`),
      resultPath: path.join(req.runDir, `${req.stepName}-result.json`),
      bootstrapPath: path.join(req.runDir, `${req.stepName}-bootstrap.jsx`),
      heartbeatPath: path.join(req.runDir, `${req.stepName}-heartbeat.json`),
    };
  };

  return { runner, log, getOpenDocCount: () => openDocs.length, getTocCalls: () => tocCalls, getSavedDestinations: () => savedDestinations };
}

test('M6 P38/V12: 3-way merge preserves unchanged blocks, layout retouches, and isolates dual-edited conflicts', async () => {
  const originalDocx = await compileSyntheticDocx([
    'Başlık: Şehir ve Bellek',
    'Birinci paragraf özgün metindir.',
    'İkinci paragraf tasarımcı tarafından rötuşlanacak.',
    'Üçüncü paragraf hem Word hem InDesign tarafında değişecek.',
  ]);
  const revisedDocx = await compileSyntheticDocx([
    'Başlık: Şehir ve Bellek', // unchanged
    'Birinci paragraf editör tarafından güncellendi.', // word-only-edit
    'İkinci paragraf tasarımcı tarafından rötuşlanacak.', // unchanged in Word
    'Üçüncü paragraf Word tarafında yeniden yazıldı.', // dual-edited-conflict
  ]);

  const originalBlocks = buildThreeWaySourceBlocks(originalDocx);
  const revisedBlocks = buildThreeWaySourceBlocks(revisedDocx);

  const baselineLayout: ThreeWayRetouchedParagraph[] = [
    { paragraphIndex: 0, text: 'Başlık: Şehir ve Bellek', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22, tracking: 0 },
    { paragraphIndex: 1, text: 'Birinci paragraf özgün metindir.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 },
    { paragraphIndex: 2, text: 'İkinci paragraf tasarımcı tarafından rötuşlanacak.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 },
    { paragraphIndex: 3, text: 'Üçüncü paragraf hem Word hem InDesign tarafında değişecek.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 },
  ];
  // Designer inserted a pull-quote at index 1, tightened style/tracking on block 2, and manually retouched block 3
  const retouchedLayoutParagraphs: ThreeWayRetouchedParagraph[] = [
    { paragraphIndex: 0, text: 'Başlık: Şehir ve Bellek', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22, tracking: -5 }, // style/tracking retouch
    { paragraphIndex: 1, text: 'Ara Alıntı: Mimarinin Sesi', styleName: 'Spot', fontName: 'Minion Pro', pointSize: 12, leading: 15, tracking: 0 }, // layout inserted
    { paragraphIndex: 2, text: 'Birinci paragraf özgün metindir.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 }, // untouched
    { paragraphIndex: 3, text: 'İkinci paragraf tasarımcı eliyle kısaltıldı.', styleName: 'GovdeDar', fontName: 'Minion Pro', pointSize: 9.5, leading: 12, tracking: -5 }, // layout-only-retouch
    { paragraphIndex: 4, text: 'Üçüncü paragraf mizanpajda elle düzeltildi.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, tracking: 0 }, // dual-edited-conflict
  ];

  const heldMerge = computeThreeWayEditorialMerge({
    original: originalBlocks,
    revised: revisedBlocks,
    retouched: retouchedLayoutParagraphs,
    baseline: baselineLayout,
    conflictPolicy: 'hold-all-on-conflict',
    includeExcerpts: true,
  });

  assert.equal(heldMerge.counts.layoutOnlyRetouch, 2); // Heading tracking retouch + block 2 text/style retouch
  assert.equal(heldMerge.counts.wordOnlyEdit, 1);
  assert.equal(heldMerge.counts.dualEditedConflict, 1);
  assert.deepEqual(heldMerge.layoutInsertedParagraphIndices, [1]);
  assert.equal(heldMerge.canApplySelectiveRevision, false);
  assert.equal(heldMerge.heldConflicts.length, 1);
  assert.equal(heldMerge.heldConflicts[0]!.originalText, 'Üçüncü paragraf hem Word hem InDesign tarafında değişecek.');
  assert.equal(heldMerge.heldConflicts[0]!.revisedText, 'Üçüncü paragraf Word tarafında yeniden yazıldı.');
  assert.equal(heldMerge.heldConflicts[0]!.retouchedText, 'Üçüncü paragraf mizanpajda elle düzeltildi.');
  // Shifted paragraph index accounts for layout-inserted pull-quote at index 1
  assert.equal(heldMerge.selectiveEdits.length, 1);
  assert.equal(heldMerge.selectiveEdits[0]!.paragraphIndex, 2);
  assert.equal(heldMerge.selectiveEdits[0]!.replacementText, 'Birinci paragraf editör tarafından güncellendi.');

  // Non-conflicting-only mode emits selective edit for block 1 while isolating dual-edited block 3
  const partialMerge = computeThreeWayEditorialMerge({
    original: originalBlocks,
    revised: revisedBlocks,
    retouched: retouchedLayoutParagraphs,
    baseline: baselineLayout,
    conflictPolicy: 'apply-non-conflicting-only',
  });
  assert.equal(partialMerge.canApplySelectiveRevision, true);
  assert.equal(partialMerge.heldConflicts.length, 1);
  assert.deepEqual(partialMerge.selectiveEdits.map((e) => e.paragraphIndex), [2]);

  // Explicit resolution accepts keep-layout or accept-word deterministically
  const resolvedKeep = computeThreeWayEditorialMerge({
    original: originalBlocks,
    revised: revisedBlocks,
    retouched: retouchedLayoutParagraphs,
    baseline: baselineLayout,
    resolutions: { [originalBlocks[3]!.sourceBlockId]: 'keep-layout' },
  });
  assert.equal(resolvedKeep.canApplySelectiveRevision, true);
  assert.equal(resolvedKeep.heldConflicts.length, 0);
});

test('M6 P38/V12: ExtendScript handleApplySelectiveStoryRevision VM contract preserves untouched paragraphs & styles', async () => {
  const r14Js = await readFile('tools/native-inspector/extendscript/folioweave-r14-operations.jsx', 'utf8');
  const para0 = { contents: 'Başlık\r', appliedParagraphStyle: { name: 'Baslik' } };
  const para1 = { contents: 'Eski cümle.\r', appliedParagraphStyle: { name: 'Govde' } };
  const para2 = { contents: 'Tasarımcı rötuşu.', appliedParagraphStyle: { name: 'GovdeDar' } };
  const paras = [para0, para1, para2];
  const story = {
    id: 77,
    overflows: false,
    paragraphs: { length: paras.length, item: (idx: number) => paras[idx]! },
    textContainers: [{ id: 12, visible: true, locked: false, itemLayer: { visible: true, locked: false } }],
  };
  const doc = {
    id: 501,
    saved: true,
    fullName: '/tmp/work.indd',
    stories: [story],
    paragraphStyles: { length: 3, itemByName: () => null },
    recompose() {},
  };
  const rt: Record<string, unknown> = {
    isArray: Array.isArray,
    isSafeInt: Number.isSafeInteger,
    numericId: String,
    isoNow: () => '2026-12-31T00:00:00Z',
    getModalState: () => false,
    findExactTargetDocument: () => doc,
    writeHeartbeat: () => undefined,
    withLiteralText: (_d: unknown, fn: () => void) => fn(),
  };
  const runtimeWrapper = `var $ = { global: { __fwRuntime: rt } };\n${r14Js}\nrt.dispatchR14;`;
  const dispatchR14 = runInNewContext(
    runtimeWrapper,
    { app: { documents: [doc] }, rt },
    { timeout: 1000 },
  ) as (op: string, params: Record<string, unknown>, hb: string) => Record<string, unknown>;

  // Inject evaluateStoryActiveVisibleCheck helper onto rt scope via patched function call
  const r14WithActive = `
    var $ = { global: { __fwRuntime: rt } };
    function evaluateStoryActiveVisibleCheck(_doc, id) {
      return id === '77' ? { story: doc.stories[0], check: { checkStatus: 'verified-active' } } : { story: null, check: { checkStatus: 'orphan' } };
    }
    function resolveNamedStyle() { return null; }
    ${r14Js.replace('(function (rt) {', '(function (rt) { var evaluateStoryActiveVisibleCheck = this.evaluateStoryActiveVisibleCheck; var resolveNamedStyle = this.resolveNamedStyle;')}
    rt.dispatchR14;
  `;
  const execR14 = runInNewContext(
    r14WithActive,
    {
      app: { documents: [doc] },
      doc,
      rt,
      evaluateStoryActiveVisibleCheck: (_d: unknown, id: string) =>
        id === '77'
          ? { story, check: { checkStatus: 'verified-active' } }
          : { story: null, check: { checkStatus: 'orphan-or-unplaced' } },
      resolveNamedStyle: () => null,
    },
    { timeout: 1000 },
  ) as (op: string, params: Record<string, unknown>, hb: string) => Record<string, unknown>;

  assert.ok(typeof dispatchR14 === 'function' || typeof execR14 === 'function');
  const res = execR14('apply-selective-story-revision', {
    expectedNativeDocumentId: 501,
    expectedPath: '/tmp/work.indd',
    allowUnsaved: false,
    targetStoryId: '77',
    expectedParagraphCount: 3,
    edits: [{ paragraphIndex: 1, expectedCurrentText: 'Eski cümle.', replacementText: 'Yeni cümle.' }],
  }, '/tmp/hb.json');

  assert.equal(res.ok, true);
  assert.deepEqual(Array.from(res.updatedParagraphIndices as number[]), [1]);
  assert.equal(res.preservedParagraphCount, 2);
  assert.equal(para0.contents, 'Başlık\r');
  assert.equal(para1.contents, 'Yeni cümle.\r');
  assert.equal(para2.contents, 'Tasarımcı rötuşu.');
  assert.equal(para2.appliedParagraphStyle.name, 'GovdeDar');

  // Orphan story uc29 guard
  assert.throws(
    () =>
      execR14('apply-selective-story-revision', {
        expectedNativeDocumentId: 501,
        expectedPath: '/tmp/work.indd',
        allowUnsaved: false,
        targetStoryId: 'uc29',
        expectedParagraphCount: 3,
        edits: [{ paragraphIndex: 1, expectedCurrentText: 'Eski cümle.', replacementText: 'Yeni cümle.' }],
      }, '/tmp/hb.json'),
    /target-story-not-active-visible:uc29/,
  );
});

test('M6 P38/V12: native 3-way revision applies selective edits, re-measures flow/images/TOC/overset, and saves derivative', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m6-apply-')));
  try {
    const srcIndd = path.join(runDir, 'retouched-v1.indd');
    const dstIndd = path.join(runDir, 'revised-v2.indd');
    const srcBytes = Buffer.from('RETOUCHED-INDD-V1');
    await writeFile(srcIndd, srcBytes);
    const srcSha = createHash('sha256').update(srcBytes).digest('hex');

    const imgBytes = Buffer.from('synthetic-image-bytes');
    const imgSha = createHash('sha256').update(imgBytes).digest('hex');
    const stagedImages: NativeImages = {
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
    await stageImages(runDir, stagedImages);

    const original = await compileSyntheticDocx([
      'Başlık',
      'Değişecek paragraf.',
      'Tasarımcının rötuşladığı paragraf.',
    ]);
    const revised = await compileSyntheticDocx([
      'Başlık',
      'Güncellenmiş paragraf metni.',
      'Tasarımcının rötuşladığı paragraf.',
    ]);

    const host = createStatefulNativeHostRunner({
      baselineParagraphs: [
        { text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 },
        { text: 'Değişecek paragraf.', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13 },
        { text: 'Tasarımcının rötuşladığı kısım!', styleName: 'GovdeDar', fontName: 'Minion Pro', pointSize: 9.5, leading: 12 },
      ],
      uniformTracking: 0,
      causeOversetOnRevision: true, // triggers bounded fit re-measurement
      failFitWithRollback: false,
      tocConverges: true,
      imagePpiAfterRevision: 300,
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
      confirmRevision: async (candidate) => {
        assert.equal(candidate.reMeasurement.toc.converged, true);
        assert.equal(candidate.reMeasurement.overset.newOversetStoryIds.length, 0);
        assert.equal(candidate.reMeasurement.flow.untouchedStoriesGeometryPreserved, true);
        return { approved: true };
      },
    });

    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.applied, true);
    assert.equal(receipt.rolledBack, false);
    assert.equal(receipt.sourceInddSha256, srcSha);
    assert.equal(receipt.sourceUnchanged, true);
    assert.equal(receipt.reconciliations[0]!.ok, true);
    assert.equal(receipt.reconciliations[0]!.updatedParagraphCount, 1);
    assert.equal(receipt.reconciliations[0]!.preservedParagraphCount, 2);
    assert.equal(receipt.fitResult?.rolledBack, false);
    assert.equal(receipt.tocResult?.convergence.converged, true);
    assert.equal(receipt.reMeasurement?.images.mode, 'staged-image-inspection');
    assert.equal(receipt.reMeasurement?.images.belowMinimumPpiCount, 0);
    assert.equal(receipt.reMeasurement?.flow.untouchedStoriesGeometryPreserved, true);
    assert.ok(receipt.derivativeReceipt?.reopenVerified);
    assert.equal(host.getOpenDocCount(), 0);
    // Original source INDD remains completely intact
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

    const original: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b1', orderIndex: 0, kind: 'paragraph', text: 'Özgün metin', styleName: 'Govde' },
    ];
    const revised: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b1', orderIndex: 0, kind: 'paragraph', text: 'Word güncelledi', styleName: 'Govde' },
    ];
    const host = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'InDesign da değiştirdi', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13 }],
      includeOrphanStory: true,
    });

    // Dual-edited conflict -> held-for-review, zero edits dispatched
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
    assert.equal(host.log.some((entry) => entry.operation === 'apply-selective-story-revision'), false);
    assert.equal(host.getOpenDocCount(), 0);
    await assert.rejects(lstat(dstIndd));

    // Orphan uc29 guard
    assert.throws(
      () =>
        planNativeThreeWayRevision({
          report: held.baselineReport,
          stories: [{ articleId: 'art-orphan', targetStoryId: 'uc29', original, revised }],
        }),
      /NATIVE_TARGET_STORY_NOT_ACTIVE:uc29/,
    );
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('M6 P38/V12: clean rollback to prior verified version on overset/TOC/image/geometry failures and editor rejection', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m6-rollback-')));
  try {
    const priorIndd = path.join(runDir, 'verified-v1.indd');
    const srcIndd = path.join(runDir, 'retouched-v1b.indd');
    const priorBytes = Buffer.from('PRIOR-VERIFIED-DERIVATIVE-V1');
    const srcBytes = Buffer.from('SOURCE-INDD-V1B');
    await writeFile(priorIndd, priorBytes);
    await writeFile(srcIndd, srcBytes);
    const priorSha = createHash('sha256').update(priorBytes).digest('hex');
    const srcSha = createHash('sha256').update(srcBytes).digest('hex');

    const original: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b1', orderIndex: 0, kind: 'paragraph', text: 'Sabit başlık', styleName: 'Baslik' },
      { sourceBlockId: 'b2', orderIndex: 1, kind: 'paragraph', text: 'Eski gövde', styleName: 'Govde' },
    ];
    const revised: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b1', orderIndex: 0, kind: 'paragraph', text: 'Sabit başlık', styleName: 'Baslik' },
      { sourceBlockId: 'b2', orderIndex: 1, kind: 'paragraph', text: 'Çok uzun yeni gövde metni', styleName: 'Govde' },
    ];
    const baseParas = [
      { text: 'Sabit başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 },
      { text: 'Eski gövde', styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13 },
    ];

    const scenarios: Array<{ name: string; hostOpts: Partial<HostSimulationOptions>; expectedErr: RegExp; extra?: Record<string, unknown> }> = [
      {
        name: 'overset-regression',
        hostOpts: { causeOversetOnRevision: true },
        expectedErr: /M6_OVERSET_REGRESSION:story-main/,
      },
      {
        name: 'fit-rolled-back',
        hostOpts: { causeOversetOnRevision: true, failFitWithRollback: true },
        expectedErr: /M6_FIT_ROLLED_BACK/,
        extra: { allowBoundedFit: true },
      },
      {
        name: 'toc-not-converged',
        hostOpts: { tocConverges: false },
        expectedErr: /M6_TOC_NOT_CONVERGED/,
        extra: { updateToc: true },
      },
      {
        name: 'toc-mismatched-folios',
        hostOpts: { tocMismatchedFolios: [{ label: 'Ana Makale', expectedPage: '3', actualPage: '5' }] },
        expectedErr: /M6_TOC_NOT_CONVERGED/,
        extra: { updateToc: true },
      },
      {
        name: 'missing-links-regression',
        hostOpts: { missingLinksAfterRevision: 2 },
        expectedErr: /M6_MISSING_LINKS_REGRESSION:0->2/,
      },
      {
        name: 'image-ppi-regression',
        hostOpts: { imagePpiAfterRevision: 120 },
        expectedErr: /M6_IMAGE_PPI_REGRESSION:1/,
        extra: { minimumImagePpi: 250 },
      },
      {
        name: 'untouched-geometry-drift',
        hostOpts: { mutateUntouchedFrameBoundsAfterRevision: true },
        expectedErr: /M6_GEOMETRY_OR_TRACKING_DRIFT:story-sidebar/,
      },
      {
        name: 'untouched-tracking-drift',
        hostOpts: { mutateUntouchedTrackingAfterRevision: true },
        expectedErr: /M6_GEOMETRY_OR_TRACKING_DRIFT:story-sidebar/,
      },
      {
        name: 'untouched-text-mutated',
        hostOpts: { mutateUntouchedParagraphTextAfterRevision: true },
        expectedErr: /M6_RECONCILIATION_FAILED:UNTOUCHED_TEXT_MUTATED/,
      },
      {
        name: 'editor-rejection',
        hostOpts: {},
        expectedErr: /M6_EDITOR_REJECTED:Sayfa dengesi beğenilmedi/,
        extra: { confirmRevision: async () => ({ approved: false, reason: 'Sayfa dengesi beğenilmedi' }) },
      },
    ];

    for (const sc of scenarios) {
      const dstIndd = path.join(runDir, `failed-${sc.name}.indd`);
      const host = createStatefulNativeHostRunner({ baselineParagraphs: baseParas, ...sc.hostOpts });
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
      assert.equal(receipt.sourceUnchanged, true, sc.name);
      assert.equal(host.getOpenDocCount(), 0, sc.name);
      assert.equal(host.getSavedDestinations().length, 0, sc.name);
      await assert.rejects(lstat(dstIndd));
      assert.equal(createHash('sha256').update(await readFile(priorIndd)).digest('hex'), priorSha);
      assert.equal(createHash('sha256').update(await readFile(srcIndd)).digest('hex'), srcSha);
    }
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test('M6 P38/V12: IDML story extraction & native reconciliation catch unexpected mutations', () => {
  const storyXml =
    '<Story Self="s1">' +
    '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik"><CharacterStyleRange><Content>Başlık</Content><Br/></CharacterStyleRange></ParagraphStyleRange>' +
    '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Govde"><CharacterStyleRange><Content>İlk metin</Content><Br/></CharacterStyleRange></ParagraphStyleRange>' +
    '<ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Alinti"><CharacterStyleRange><Content>Rötuşlu alıntı</Content></CharacterStyleRange></ParagraphStyleRange>' +
    '</Story>';
  const idmlParas = extractRetouchedParagraphsFromIdml(storyXml);
  assert.equal(idmlParas.length, 3);
  assert.equal(idmlParas[2]!.styleName, 'Alinti');

  const nativeParas = extractRetouchedParagraphsFromNativeStory({
    id: 'story-1',
    context: 'document-active',
    containerFrameIds: ['f1'],
    uniformTracking: -5,
    paragraphCount: 3,
    contents: 'Başlık\rİlk metin\rRötuşlu alıntı',
    paragraphs: [
      { index: 0, styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22, textLength: 7 },
      { index: 1, styleName: 'Govde', fontName: 'Minion Pro', pointSize: 10, leading: 13, textLength: 10 },
      { index: 2, styleName: 'Alinti', fontName: 'Minion Pro', pointSize: 11, leading: 14, textLength: 15 },
    ],
  });
  assert.equal(nativeParas[2]!.tracking, -5);

  const orig: ThreeWaySourceBlock[] = [
    { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Başlık' },
    { sourceBlockId: 'b1', orderIndex: 1, kind: 'paragraph', text: 'İlk metin' },
    { sourceBlockId: 'b2', orderIndex: 2, kind: 'paragraph', text: 'Eski alıntı' },
  ];
  const rev: ThreeWaySourceBlock[] = [
    { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Başlık' },
    { sourceBlockId: 'b1', orderIndex: 1, kind: 'paragraph', text: 'Güncel metin' },
    { sourceBlockId: 'b2', orderIndex: 2, kind: 'paragraph', text: 'Eski alıntı' },
  ];
  const merge = computeThreeWayEditorialMerge({ original: orig, revised: rev, retouched: nativeParas });
  assert.equal(merge.canApplySelectiveRevision, true);

  // Verify style drift on untouched retouched paragraph is caught
  const mutatedAfter = nativeParas.map((p, idx) =>
    idx === 1 ? { ...p, text: 'Güncel metin' } : idx === 2 ? { ...p, tracking: 0 } : p,
  );
  const badReport = reconcileThreeWayStoryRevision({
    targetStoryId: 'story-1',
    merge,
    beforeParagraphs: nativeParas,
    afterParagraphs: mutatedAfter,
  });
  assert.equal(badReport.ok, false);
  assert.equal(badReport.violations[0]!.code, 'UNTOUCHED_STYLE_MUTATED');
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
    assert.equal(receipt.applied, true);
    assert.equal(receipt.storyPlans[0]!.merge.heldConflicts.length, 2); // b2 dual edit + b3 deleted-in-word-but-retouched-in-layout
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

test('M6 review fix #1: formatting boundary shifts, mixed-inline-format runs, formattingHints, and property constructs require review', async () => {
  // Case 1a: Shifted inline formatting boundary with identical text & collapsed style sequence
  const shiftOrig = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:r><w:t xml:space="preserve">Birinci </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>kelime</w:t></w:r></w:p>'),
  );
  const shiftRev = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:r><w:t>Bir</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">inci kelime</w:t></w:r></w:p>'),
  );
  assert.equal(shiftOrig[0]!.plainEditable, false);
  assert.equal(shiftRev[0]!.plainEditable, false);
  const shiftMerge = computeThreeWayEditorialMerge({
    original: shiftOrig,
    revised: shiftRev,
    retouched: [{ paragraphIndex: 0, text: 'Birinci kelime' }],
  });
  assert.equal(shiftMerge.blocks[0]!.wordTextChanged, false);
  assert.equal(shiftMerge.blocks[0]!.wordFormatChanged, true);
  assert.equal(shiftMerge.blocks[0]!.classification, 'word-only-edit');
  assert.equal(shiftMerge.blocks[0]!.requiresHumanResolution, true);
  assert.equal(shiftMerge.canApplySelectiveRevision, false);

  // Case 1b: Mixed-inline-format paragraph text edit is NOT plainEditable (never flattened by apply-selective-story-revision)
  const mixedOrig = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:r><w:t xml:space="preserve">Normal </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>kalın</w:t></w:r></w:p>'),
  );
  const mixedRev = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:r><w:t xml:space="preserve">Yeni </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>kalın</w:t></w:r></w:p>'),
  );
  const mixedMerge = computeThreeWayEditorialMerge({
    original: mixedOrig,
    revised: mixedRev,
    retouched: [{ paragraphIndex: 0, text: 'Normal kalın' }],
  });
  assert.equal(mixedMerge.blocks[0]!.classification, 'word-only-edit');
  assert.equal(mixedMerge.blocks[0]!.eligibleForSelectiveUpdate, false);
  assert.equal(mixedMerge.blocks[0]!.requiresHumanResolution, true);
  assert.equal(mixedMerge.canApplySelectiveRevision, false);

  // Case 1c: formattingHints & paragraph-property / run-property constructs trigger wordFormatChanged; benign _GoBack bookmark stays clean
  const hintOrig = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:pPr><w:ind w:left="240"/></w:pPr><w:r><w:rPr><w:smallCaps/></w:rPr><w:t>Sabit</w:t></w:r></w:p>'),
  );
  const hintChanged = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:pPr><w:ind w:left="240"/></w:pPr><w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>Sabit</w:t></w:r></w:p>'),
  );
  const propChanged = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:pPr><w:ind w:left="240"/><w:keepNext/></w:pPr><w:r><w:rPr><w:smallCaps/></w:rPr><w:t>Sabit</w:t></w:r></w:p>'),
  );
  const benignOrig = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:r><w:t>Sabit</w:t></w:r></w:p>'),
  );
  const benignRev = buildThreeWaySourceBlocks(
    await compileRawDocxBody('<w:p><w:bookmarkStart w:id="1" w:name="_GoBack"/><w:bookmarkEnd w:id="1"/><w:r><w:t>Güncel</w:t></w:r></w:p>'),
  );

  assert.equal(
    computeThreeWayEditorialMerge({ original: hintOrig, revised: hintChanged, retouched: [{ paragraphIndex: 0, text: 'Sabit' }] }).blocks[0]!.wordFormatChanged,
    true,
  );
  assert.equal(
    computeThreeWayEditorialMerge({ original: hintOrig, revised: propChanged, retouched: [{ paragraphIndex: 0, text: 'Sabit' }] }).blocks[0]!.wordFormatChanged,
    true,
  );
  assert.equal(
    computeThreeWayEditorialMerge({ original: benignOrig, revised: benignRev, retouched: [{ paragraphIndex: 0, text: 'Sabit' }] }).blocks[0]!.wordFormatChanged,
    false,
  );
});

test('M6 review fix #2 & #3: early failure (uc29, hidden-only frame, inspect error) cleans up working doc & temp file; verifyReopen wired', async () => {
  const runDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m6-cleanup-')));
  try {
    const srcIndd = path.join(runDir, 'retouched.indd');
    const dstIndd = path.join(runDir, 'out.indd');
    const srcBytes = Buffer.from('CLEANUP-SOURCE');
    await writeFile(srcIndd, srcBytes);
    const srcSha = createHash('sha256').update(srcBytes).digest('hex');

    const original: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Başlık' },
    ];
    const sameRevised: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Başlık' },
    ];
    const editedRevised: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Yeni Başlık' },
    ];

    // 1. Orphan uc29 through applyNativeThreeWayStoryRevision -> throws, closes doc, deletes m6-working-*
    const orphanHost = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 }],
      includeOrphanStory: true,
    });
    await assert.rejects(
      applyNativeThreeWayStoryRevision({
        runDir,
        sourceInddPath: srcIndd,
        destinationInddPath: dstIndd,
        runner: orphanHost.runner,
        stories: [{ articleId: 'art-uc29', targetStoryId: 'uc29', original, revised: editedRevised }],
      }),
      /NATIVE_TARGET_STORY_NOT_ACTIVE:uc29/,
    );
    assert.equal(orphanHost.getOpenDocCount(), 0);
    assert.ok(orphanHost.log.some((e) => e.operation === 'close-target-document'));
    assert.equal((await readdir(runDir)).filter((n) => n.startsWith('m6-working-')).length, 0);

    // 2. Hidden-only frame story even with totalSelectiveEdits === 0 -> throws, closes doc, deletes temp file
    const hiddenHost = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 }],
      includeHiddenStory: true,
    });
    await assert.rejects(
      applyNativeThreeWayStoryRevision({
        runDir,
        sourceInddPath: srcIndd,
        destinationInddPath: dstIndd,
        runner: hiddenHost.runner,
        stories: [{ articleId: 'art-hidden', targetStoryId: 'story-hidden', original, revised: sameRevised }],
      }),
      /NATIVE_TARGET_STORY_NOT_ACTIVE:story-hidden/,
    );
    assert.equal(hiddenHost.getOpenDocCount(), 0);
    assert.equal((await readdir(runDir)).filter((n) => n.startsWith('m6-working-')).length, 0);

    // 3. inspectNativeDocument failure inside prepareWorkingInddSession -> closes doc, deletes temp file
    const inspectFailHost = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 }],
      failBaselineInspection: true,
    });
    await assert.rejects(
      applyNativeThreeWayStoryRevision({
        runDir,
        sourceInddPath: srcIndd,
        destinationInddPath: dstIndd,
        runner: inspectFailHost.runner,
        stories: [{ articleId: 'art-1', targetStoryId: 'story-main', original, revised: editedRevised }],
      }),
      /SYNTHETIC_INSPECT_FAILURE/,
    );
    assert.equal(inspectFailHost.getOpenDocCount(), 0);
    assert.equal((await readdir(runDir)).filter((n) => n.startsWith('m6-working-')).length, 0);

    // 4. verifyReopen: false skips reopen-indd-derivative while still producing & closing cleanly
    const noReopenHost = createStatefulNativeHostRunner({
      baselineParagraphs: [{ text: 'Başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 }],
    });
    const receipt = await applyNativeThreeWayStoryRevision({
      runDir,
      sourceInddPath: srcIndd,
      destinationInddPath: dstIndd,
      runner: noReopenHost.runner,
      stories: [{ articleId: 'art-1', targetStoryId: 'story-main', original, revised: editedRevised }],
      verifyReopen: false,
    });
    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.derivativeReceipt?.reopenVerified, false);
    assert.equal(noReopenHost.log.some((e) => e.stepName === 'reopen-indd-derivative'), false);
    assert.equal(noReopenHost.getOpenDocCount(), 0);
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

    const original: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Eski başlık' },
    ];
    const revised: ThreeWaySourceBlock[] = [
      { sourceBlockId: 'b0', orderIndex: 0, kind: 'paragraph', text: 'Çok uzun yeni başlık' },
    ];
    const host = createStatefulNativeHostRunner({
      baselineParagraphs: [
        { text: 'Eski başlık', styleName: 'Baslik', fontName: 'Minion Pro', pointSize: 18, leading: 22 },
      ],
      causeTocOverset: true,
    });
    const receipt = await applyNativeThreeWayStoryRevision({
      runDir,
      sourceInddPath: srcIndd,
      destinationInddPath: dstIndd,
      runner: host.runner,
      stories: [{ articleId: 'art-1', targetStoryId: 'story-main', original, revised }],
      updateToc: true,
      tocStoryId: 'story-toc',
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
