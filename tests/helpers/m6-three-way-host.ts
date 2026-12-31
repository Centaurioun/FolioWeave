import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { parseDocxBuffer } from '../../packages/docx-core/src/index.ts';
import { buildSyntheticDocxBuffer } from '../../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../../packages/native-bridge/src/appleevent-runner.ts';
import type { NativeImages } from '../../packages/native-bridge/src/issue-images.ts';
import type { NativeComposedInspectionReport } from '../../packages/native-bridge/src/r12/native-verification-contracts.ts';
import { compileArticleForComposition } from '../../src/server/compiled-manuscript-composition.ts';

export async function compileRawDocxBody(bodyXml: string, articleId = 'art-1') {
  const zip = await JSZip.loadAsync(await buildSyntheticDocxBuffer('simple-article'));
  zip.file(
    'word/document.xml',
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`,
  );
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const article = await parseDocxBuffer(bytes, {
    fileName: `${articleId}.docx`,
    articleId,
    sourceFileId: `${articleId}-file`,
  });
  return compileArticleForComposition({ article, sourceDocxBytes: bytes });
}

export async function compileSyntheticDocx(paragraphs: readonly string[], articleId = 'art-1') {
  const body = paragraphs
    .map((text) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`)
    .join('');
  return compileRawDocxBody(body, articleId);
}

export interface HostBaselineParagraph {
  readonly text: string;
  readonly styleName: string | null;
  readonly fontName: string | null;
  readonly pointSize: number | null;
  readonly leading: number | null;
}

export interface HostSimulationOptions {
  readonly baselineParagraphs: readonly HostBaselineParagraph[];
  readonly uniformTracking?: number | null;
  readonly causeOversetOnRevision?: boolean;
  readonly causeTocOverset?: boolean;
  readonly failBaselineInspection?: boolean;
  readonly failFitWithRollback?: boolean;
  readonly tocConverges?: boolean;
  readonly tocMismatchedFolios?: ReadonlyArray<{
    readonly label: string;
    readonly expectedPage: string;
    readonly actualPage: string | null;
  }>;
  readonly missingLinksAfterRevision?: number;
  readonly imagePpiAfterRevision?: number;
  readonly mutateUntouchedTrackingAfterRevision?: boolean;
  readonly mutateUntouchedFrameBoundsAfterRevision?: boolean;
  readonly mutateUntouchedParagraphTextAfterRevision?: boolean;
  readonly includeOrphanStory?: boolean;
  readonly includeHiddenStory?: boolean;
  readonly stagedImages?: NativeImages;
}

interface MutableHostState {
  readonly opts: HostSimulationOptions;
  readonly paragraphs: Array<HostBaselineParagraph & { index: number; text: string }>;
  openDocs: Array<{ id: number; filePath: string }>;
  nextDocId: number;
  targetTracking: number;
  targetOverset: boolean;
  tocOverset: boolean;
  frameBounds: [number, number, number, number];
  untouchedBounds: [number, number, number, number];
  untouchedTracking: number;
  missingLinks: number;
  currentPpi: number;
  tocCalls: number;
  savedDestinations: string[];
}

function buildStoriesSnapshot(state: MutableHostState): NativeComposedInspectionReport['stories'] {
  const contents = state.paragraphs.map((p) => p.text).join('\r');
  const stories: NativeComposedInspectionReport['stories'] = [
    {
      id: 'story-main',
      index: 0,
      name: 'Ana Metin',
      context: 'document-active',
      frameIds: ['frame-1'],
      containerFrameIds: ['frame-1'],
      overset: state.targetOverset,
      uniformTracking: state.targetTracking,
      characterCount: contents.length,
      paragraphCount: state.paragraphs.length,
      paragraphs: state.paragraphs.map((p, idx) => ({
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
      uniformTracking: state.untouchedTracking,
      characterCount: 16,
      paragraphCount: 1,
      paragraphs: [
        { index: 0, styleName: 'Kutu', fontName: 'Minion Pro', pointSize: 9, leading: 11, textLength: 17 },
      ],
      contents: 'Sabit kenar notu',
    },
  ];
  if (state.opts.includeOrphanStory) {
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
  if (state.opts.includeHiddenStory) {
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
  }
  return stories;
}

function buildTextFramesSnapshot(state: MutableHostState, totalChars: number): NativeComposedInspectionReport['textFrames'] {
  const totalLines = state.paragraphs.reduce((sum, p) => sum + Math.max(1, Math.ceil(p.text.length / 40)), 0);
  const frames: NativeComposedInspectionReport['textFrames'] = [
    {
      id: 'frame-1',
      name: 'MainFrame',
      storyId: 'story-main',
      pageId: 'p1',
      spreadId: 'sp1',
      bounds: state.frameBounds,
      visible: true,
      previousFrameId: null,
      nextFrameId: null,
      overset: state.targetOverset,
      lineCount: totalLines,
      columnCount: 2,
      characterCount: totalChars,
      contentsPreview: state.paragraphs.map((p) => p.text).join('\r').slice(0, 40),
    },
    {
      id: 'frame-2',
      name: 'SidebarFrame',
      storyId: 'story-sidebar',
      pageId: 'p2',
      spreadId: 'sp1',
      bounds: state.untouchedBounds,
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
  if (state.opts.includeHiddenStory) {
    frames.push({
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
  return frames;
}

function buildReport(state: MutableHostState, docId: number, filePath: string): NativeComposedInspectionReport {
  const stories = buildStoriesSnapshot(state);
  const textFrames = buildTextFramesSnapshot(state, stories[0]!.characterCount ?? 0);
  const oversetStoryIds = [...(state.targetOverset ? ['story-main'] : []), ...(state.tocOverset ? ['story-toc'] : [])];
  const graphicMeasurements = state.opts.stagedImages
    ? state.opts.stagedImages.instructions.map((img) => ({
        pageId: 'p1',
        bounds: img.rect,
        effectivePpi: [state.currentPpi, state.currentPpi] as [number, number],
      }))
    : [{ pageId: 'p1', bounds: [100, 100, 300, 300] as [number, number, number, number], effectivePpi: [state.currentPpi, state.currentPpi] as [number, number] }];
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
    spreads: [{ id: 'sp1', index: 0, pageIds: ['p1', 'p2'] }, { id: 'sp2', index: 1, pageIds: ['p3', 'p4'] }],
    pages: [
      { id: 'p1', index: 0, name: '1', spreadId: 'sp1', bounds: [0, 0, 792, 612] },
      { id: 'p2', index: 1, name: '2', spreadId: 'sp1', bounds: [0, 612, 792, 1224] },
    ],
    textFrames,
    stories,
    fonts: [{ name: 'Minion Pro', fontFamily: 'Minion Pro', postScriptName: 'MinionPro-Regular', status: 'installed', rawStatus: 'INSTALLED' }],
    graphicMeasurements,
    linkSummary: { total: 1, normal: state.missingLinks > 0 ? 0 : 1, embedded: 0, missing: state.missingLinks, modified: 0, unknown: 0 },
    preflightSummary: {
      hasOverset: oversetStoryIds.length > 0,
      oversetStoryIds,
      oversetFrameIds: state.targetOverset ? ['frame-1'] : [],
      hasMissingFonts: false,
      missingFonts: [],
    },
  };
}

function handleOpenDoc(state: MutableHostState, params: Record<string, unknown>) {
  const filePath = String(params.filePath);
  const docId = ++state.nextDocId;
  state.openDocs = [{ id: docId, filePath }];
  return { ok: true, operation: 'open-target-document', documentId: docId, filePath, saved: true, modified: false };
}

function handleCloseDoc(state: MutableHostState) {
  const closedId = state.openDocs[0]?.id ?? null;
  state.openDocs = [];
  return {
    ok: true,
    operation: 'close-target-document',
    closedDocumentId: closedId ? String(closedId) : null,
    remainingDocumentCount: 0,
  };
}

function handleInspectDoc(state: MutableHostState) {
  if (state.opts.failBaselineInspection) throw new Error('SYNTHETIC_INSPECT_FAILURE');
  const active = state.openDocs[0];
  assert.ok(active, 'expected open working document');
  return buildReport(state, active.id, active.filePath) as unknown as Record<string, unknown>;
}

function handleSelectiveRevision(state: MutableHostState, params: Record<string, unknown>) {
  const active = state.openDocs[0]!;
  const edits = params.edits as Array<{ paragraphIndex: number; expectedCurrentText: string; replacementText: string }>;
  const updatedIndices: number[] = [];
  for (const ed of edits) {
    assert.equal(state.paragraphs[ed.paragraphIndex]!.text, ed.expectedCurrentText);
    state.paragraphs[ed.paragraphIndex]!.text = ed.replacementText;
    updatedIndices.push(ed.paragraphIndex);
  }
  if (state.opts.causeOversetOnRevision) state.targetOverset = true;
  if (state.opts.missingLinksAfterRevision !== undefined) state.missingLinks = state.opts.missingLinksAfterRevision;
  if (state.opts.mutateUntouchedTrackingAfterRevision) state.untouchedTracking = -15;
  if (state.opts.mutateUntouchedFrameBoundsAfterRevision) state.untouchedBounds = [40, 540, 720, 900];
  if (state.opts.mutateUntouchedParagraphTextAfterRevision && state.paragraphs[0]) {
    state.paragraphs[0].text = 'SESSIZCE BOZULDU';
  }
  return {
    ok: true,
    operation: 'apply-selective-story-revision',
    documentId: active.id,
    targetStoryId: String(params.targetStoryId),
    updatedParagraphIndices: updatedIndices,
    preservedParagraphCount: state.paragraphs.length - updatedIndices.length,
    paragraphCountAfter: state.paragraphs.length,
    overflows: state.targetOverset,
  };
}

function handleAdjustFit(state: MutableHostState) {
  const active = state.openDocs[0]!;
  if (state.opts.failFitWithRollback) {
    return {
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
  }
  state.targetTracking = -10;
  state.targetOverset = false;
  return {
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

function handleIssueImages(state: MutableHostState, params: Record<string, unknown>) {
  const active = state.openDocs[0]!;
  const items = params.items as Array<{ frameRef: string; sha256: string; pageIndex: number; rect: number[] }>;
  return {
    ok: true,
    operation: 'issue-images',
    documentId: active.id,
    applied: Boolean(params.apply),
    frames: items.map((item) => ({
      frameRef: item.frameRef,
      sha256: item.sha256,
      pageIndex: item.pageIndex,
      bounds: item.rect,
      graphic: item.rect,
      measuredEffectivePpi: state.currentPpi,
    })),
  };
}

function handleUpdateToc(state: MutableHostState) {
  const active = state.openDocs[0]!;
  state.tocCalls += 1;
  if (state.opts.causeTocOverset) state.tocOverset = true;
  const converged = state.opts.tocConverges ?? true;
  return {
    ok: true,
    operation: 'update-toc-and-folios',
    documentId: active.id,
    converged,
    iterations: converged ? 2 : 3,
    maxIterations: 3,
    tocEntriesCount: 1,
    tocEntries: ['Ana Makale\t1'],
    pages: [{ pageIndex: 0, pageNumber: 1, pageLabel: '1', itemCount: 2 }],
    mismatchedFolios: state.opts.tocMismatchedFolios ?? [],
    blankUnexpectedPages: [],
  };
}

async function handleSaveDerivative(state: MutableHostState, params: Record<string, unknown>) {
  const dest = String(params.destinationPath);
  const srcBytes = await readFile(String(params.expectedPath));
  const suffix = `|REVISION:${state.paragraphs.map((p) => p.text).join('/')}`;
  await writeFile(dest, Buffer.concat([srcBytes, Buffer.from(suffix)]));
  state.savedDestinations.push(dest);
  state.openDocs = [{ id: state.openDocs[0]!.id, filePath: dest }];
  return { ok: true, operation: 'save-indd-derivative', documentId: state.openDocs[0]!.id, destinationPath: dest, saved: true, modified: false };
}

type OpHandler = (state: MutableHostState, params: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;

const HOST_HANDLERS: Record<string, OpHandler> = {
  'open-target-document': handleOpenDoc,
  'close-target-document': handleCloseDoc,
  'inspect-composed-document': handleInspectDoc,
  'apply-selective-story-revision': handleSelectiveRevision,
  'adjust-story-fit': handleAdjustFit,
  'issue-images': handleIssueImages,
  'update-toc-and-folios': handleUpdateToc,
  'save-indd-derivative': handleSaveDerivative,
};

export function createStatefulNativeHostRunner(opts: HostSimulationOptions) {
  const log: Array<{ operation: string; stepName: string; params: Record<string, unknown> }> = [];
  const state: MutableHostState = {
    opts,
    paragraphs: opts.baselineParagraphs.map((p, index) => ({ ...p, index })),
    openDocs: [],
    nextDocId: 400,
    targetTracking: opts.uniformTracking ?? -5,
    targetOverset: false,
    tocOverset: false,
    frameBounds: [36, 36, 720, 520],
    untouchedBounds: [36, 540, 720, 900],
    untouchedTracking: 0,
    missingLinks: 0,
    currentPpi: opts.imagePpiAfterRevision ?? 300,
    tocCalls: 0,
    savedDestinations: [],
  };

  const runner: AppleEventScriptRunner = async (req) => {
    const op = String(req.params.operation);
    log.push({ operation: op, stepName: req.stepName, params: req.params });
    const handler = HOST_HANDLERS[op];
    if (!handler) throw new Error(`Unexpected operation: ${op}`);
    const parsedResult = await handler(state, req.params);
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

  return {
    runner,
    log,
    getOpenDocCount: () => state.openDocs.length,
    getTocCalls: () => state.tocCalls,
    getSavedDestinations: () => state.savedDestinations,
  };
}
