import path from 'node:path';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import {
  isIssueCompositionRecordComplete,
  validateStoryTarget,
  type IssueCompositionRecordV2,
  type NativeStoryTargetCheck,
  type SemanticDocumentContext,
} from '../../../../packages/contracts/src/index.ts';
import { createOsascriptAppleEventRunner, type AppleEventScriptRunner } from '../../../../packages/native-bridge/src/appleevent-runner.ts';
import { placeOrInspectImages, stageImages } from '../../../../packages/native-bridge/src/issue-images.ts';
import { nativeImageSelection } from '../../native-image-selection.ts';
import { evaluateLiveNativeBridgeStatus } from '../../../../packages/native-bridge/src/live-bridge-status.ts';
import {
  adjustStoryFit,
  type ComposeMultiArticleBlockInput,
  composeMultiArticle,
  exportNativePdfProof,
  inspectProofFonts,
  renderAllProofPagesToPng,
  saveAndVerifyReopenInddDerivative,
  updateTocAndFolios,
  verifyReopenedArticleStories,
} from '../../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { fingerprint } from '../../agent-proposal-store.ts';
import { compileArticleForComposition } from '../../compiled-manuscript-composition.ts';
import { inspectAuthorityStorage } from '../../execution-authority-files.ts';
import { loadNativeApprovalKey } from '../../native-approval-key.ts';
import type { ProjectRepository } from '../../repository.ts';
import { tryAcquireProjectWriterLease } from '../../writer-authority.ts';
import { isExplicitAutoLocalMode } from '../../mcp/standalone-auto-writer.ts';
import { IssueError } from '../issue.ts';
import { projectNativeWordStructures } from '../native-word-structures.ts';
import { resolveNativeWordLayout } from './native-word-layout.ts';
import { applyOrVerifyFixedPageAssets, resolveFixedPageAssets, stageFixedPageAssets } from '../fixed-page-assets.ts';
import { retouchedLayout } from '../retouched-layout.ts';
import {
  createEmptyNativeStageLedger,
  readNativeStageLedger,
  resolveNextNativeStageFromLedger,
  resolvePlanIdFromSavedRecipe,
  writeNativeStageLedger,
  type NativeStageLedger,
  type NativeStageRecord,
} from './native-run-stages.ts';
import {
  evaluateNativeImageAndLinkQc,
  executeAllSelectiveRevisions,
  resolveOrOpenComposeTargetDocument,
  resolveTargetDocumentForStage,
} from './native-stage-document.ts';
import { lookupPastStep, type NativeRunStep, type RunSelectionData } from './run-storage.ts';

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type IdmlReport = NonNullable<ReturnType<ProjectRepository['getIdmlReport']>>;
type BoundWordLayout = NonNullable<Awaited<ReturnType<typeof resolveNativeWordLayout>>>;
type StructuralComposition = IssueCompositionRecordV2 & { derivativeSha256: string; inputKind?: never };
type CompositionRecord = StructuralComposition | BoundWordLayout;

export interface NativeStageExecutionOptions {
  readonly expectedDigest?: string;
  readonly stage?: NativeRunStep;
  readonly allowLaunch?: boolean;
  readonly runner?: AppleEventScriptRunner;
  readonly nativeDocumentId?: number | string;
  readonly nativeDocumentPath?: string | null;
  readonly retouchedLayoutFileId?: string;
  readonly retouchedLayoutSha256?: string;
  readonly minimumPpi?: number;
  readonly popplerSearchDirs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface NativeStageContext {
  readonly root: string;
  readonly repo: ProjectRepository;
  readonly selection: RunSelectionData;
  readonly plan: IssuePlan;
  readonly composition: CompositionRecord;
  readonly ledger: NativeStageLedger;
  readonly runDir: string;
  readonly runner: AppleEventScriptRunner;
  readonly options: NativeStageExecutionOptions;
}

export function computeNativeStageDigest(params: {
  selection: RunSelectionData;
  plan: IssuePlan;
  compositionId: string;
  derivativeSha256: string;
  stage: NativeRunStep;
  ledger: NativeStageLedger | null;
}): string {
  return fingerprint([
    'native-stage-v1',
    params.selection,
    params.plan.planId,
    params.plan.version,
    params.compositionId,
    params.derivativeSha256,
    params.stage,
    params.ledger?.stages ?? {},
  ]);
}

function makeStageDigest(ctx: NativeStageContext, stage: NativeRunStep): string {
  return computeNativeStageDigest({
    selection: ctx.selection,
    plan: ctx.plan,
    compositionId: ctx.composition.compositionId,
    derivativeSha256: ctx.composition.derivativeSha256,
    stage,
    ledger: ctx.ledger,
  });
}

function buildSemanticValidationContext(
  report: IdmlReport,
  sourceSha256: string,
  archetypes: ReadonlySet<string>,
): SemanticDocumentContext {
  const byContext = (ctxName: string) =>
    new Set(report.stories.filter((s) => s.storyContext === ctxName).map((s) => s.storyId));
  const resolvedFieldSnapshot = new Map<string, string | number | boolean | null>([
    ['document.fingerprint', report.documentFingerprint],
    ['document.sha256', sourceSha256],
  ]);
  for (const story of report.stories) {
    resolvedFieldSnapshot.set(`story:${story.storyId}.active`, story.isActive);
    resolvedFieldSnapshot.set(`story:${story.storyId}.storyContext`, story.storyContext);
    resolvedFieldSnapshot.set(`story:${story.storyId}.editSafety`, story.editSafety);
  }
  for (const frame of report.textFrames) {
    resolvedFieldSnapshot.set(`frame:${frame.frameId}.parentStoryId`, frame.parentStoryId);
  }
  return {
    fingerprint: report.documentFingerprint,
    sourceSha256,
    activeStoryIds: new Set(report.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: byContext('orphan'),
    masterOnlyStoryIds: byContext('master-spread-only'),
    hiddenStoryIds: byContext('hidden-only'),
    unsupportedStoryIds: new Set(report.stories.filter((s) => s.editSafety === 'unsupported-read-only').map((s) => s.storyId)),
    knownFrameIds: new Set(report.textFrames.filter((f) => f.isVisible).map((f) => f.frameId)),
    knownArchetypeIds: archetypes,
    approvedOperationIds: new Set<string>(),
    resolvedFieldSnapshot,
  };
}

function storyCheckStatus(story: unknown, active: boolean): NativeStoryTargetCheck['checkStatus'] {
  if (active) return 'verified-active';
  return story ? 'rejected-orphan' : 'rejected-missing';
}

function checkSingleArticleStory(
  article: IssuePlan['articles'][number],
  report: IdmlReport,
  ctx: SemanticDocumentContext,
): NativeStoryTargetCheck {
  const storyId = article.targetStoryId ?? 'missing';
  const story = report.stories.find((s) => s.storyId === storyId);
  const frameIds = story?.referencedByFrameIds ?? [];
  const activeFrameId = story?.isActive ? frameIds[0] : undefined;
  const targetOk = Boolean(activeFrameId);
  if (activeFrameId) {
    const bindingState =
      ['confirmed', 'inferred'].includes(article.bindingStatus)
        ? article.bindingStatus
        : undefined;
    validateStoryTarget(
      {
        schemaVersion: '1.0.0',
        operationId: `check-${article.position}`,
        documentFingerprint: report.documentFingerprint,
        operation: 'replace_story_content',
        target: { storyId, frameId: frameIds[0] },
        sourceArticleId: article.articleId,
        bindingState: bindingState as 'confirmed' | 'inferred' | undefined,
        preconditions: [],
        preserve: [],
        requiresApproval: false,
      },
      ctx,
    );
  }
  return {
    storyId,
    isActiveVisible: targetOk,
    storyContext: targetOk ? 'document-active' : story?.storyContext ?? 'unknown',
    visibleFrameCount: frameIds.length,
    frameIds: frameIds.slice(0, 512),
    checkStatus: storyCheckStatus(story, targetOk),
  };
}

function buildStoryChecksFromReport(
  repo: ProjectRepository,
  plan: IssuePlan,
  layoutFileId: string,
): NativeStoryTargetCheck[] {
  const report = repo.getIdmlReport(layoutFileId);
  const file = repo.getFile(layoutFileId);
  if (!report || !file) return [];
  const archetypes = new Set(repo.getProjectArchetypes(plan.projectId).map((a) => a.archetypeId));
  const ctx = buildSemanticValidationContext(report, file.sha256, archetypes);
  return plan.articles.map((article) => checkSingleArticleStory(article, report, ctx));
}

async function resolveStageRunner(ctx: {
  root: string;
  options: NativeStageExecutionOptions;
}): Promise<AppleEventScriptRunner> {
  if (ctx.options.runner) return ctx.options.runner;
  const env = ctx.options.env ?? process.env;
  const automaticLocal = isExplicitAutoLocalMode(env);
  const authorityPresent = inspectAuthorityStorage(path.join(ctx.root, 'execution-authority-v1')) === 'present';
  const approvalKey = await loadNativeApprovalKey({ dataRoot: ctx.root });
  const status = await evaluateLiveNativeBridgeStatus(
    ctx.options,
    {
      automaticLocal,
      localPairingEnabled: true,
      sessionAuthenticated: automaticLocal,
      executionAuthorityProvisioned: authorityPresent,
      approvalKeyConfigured: Boolean(approvalKey),
    },
    { probe: Boolean(ctx.options.allowLaunch), allowLaunch: Boolean(ctx.options.allowLaunch) },
  );
  if (!status.nativeMutationEnabled || !status.probe.selectedAppName) {
    throw new IssueError('NATIVE_HOST_UNAVAILABLE');
  }
  return createOsascriptAppleEventRunner({ appName: status.probe.selectedAppName });
}

function compileSingleArticlePayload(
  repo: ProjectRepository,
  item: IssuePlan['articles'][number],
  requireNativeProjection: boolean,
) {
  const article = repo.getArticle(item.articleId);
  const file = article ? repo.getFile(article.sourceFileId) : undefined;
  const bytes = file ? repo.getFileBuffer(file.fileId) : undefined;
  if (!article || !bytes || !item.targetStoryId) {
    throw new IssueError('NATIVE_ARTICLE_SOURCE_MISSING');
  }
  const targetStoryId = item.targetStoryId;
  return compileArticleForComposition({ article, sourceDocxBytes: bytes }).then(async (artifact) => {
    if (requireNativeProjection || artifact.coverage.requiresReview) {
      const blocks = await projectNativeWordStructures(bytes, artifact);
      return { articleId: item.articleId, targetStoryId, blocks };
    }
    const blocks = artifact.compilation.ir.blocks.map<ComposeMultiArticleBlockInput>((block) => {
      if (block.kind !== 'paragraph' || block.classification === 'unsupported') {
        throw new IssueError('NATIVE_ARTICLE_CONTENT_REQUIRES_REVIEW');
      }
      return {
        kind: 'paragraph' as const,
        text: block.text,
        ...(block.styleName ? { styleName: block.styleName } : {}),
      };
    });
    return { articleId: item.articleId, targetStoryId, blocks };
  });
}

async function compileComposeArticlePayloads(ctx: NativeStageContext) {
  const sorted = [...ctx.plan.articles].sort((a, b) => a.position - b.position);
  return Promise.all(sorted.map((item) => compileSingleArticlePayload(ctx.repo, item, ctx.composition.inputKind === 'bound-template')));
}

async function resolveAutomaticPlannedImages(ctx: NativeStageContext, layoutPath: string | null) {
  const rows = ctx.plan.plannedImages ?? [];
  if (rows.length === 0) return null;
  if (!isExplicitAutoLocalMode(ctx.options.env ?? process.env)) {
    throw new IssueError('NATIVE_IMAGE_PLACEMENT_REQUIRES_AUTO_LOCAL');
  }
  if (ctx.options.nativeDocumentId !== undefined || !layoutPath || !layoutPath.startsWith(ctx.runDir + path.sep)) {
    throw new IssueError('NATIVE_IMAGE_DERIVATIVE_REQUIRED');
  }
  return nativeImageSelection(ctx.repo, ctx.plan, ctx.composition.idmlSourceFileId, await readFile(layoutPath), rows);
}

async function runNativeComposeStage(ctx: NativeStageContext): Promise<NativeStageRecord> {
  const storyChecks = buildStoryChecksFromReport(ctx.repo, ctx.plan, ctx.composition.idmlSourceFileId);
  if (storyChecks.some((c) => c.checkStatus !== 'verified-active')) {
    throw new IssueError('NATIVE_STORY_TARGET_INVALID');
  }
  const articles = await compileComposeArticlePayloads(ctx);
  const targetDocument = await resolveOrOpenComposeTargetDocument(ctx, articles.map(a => a.targetStoryId));
  const images = await resolveAutomaticPlannedImages(ctx, targetDocument.filePath);
  if (images) {
    await stageImages(ctx.runDir, images);
    await placeOrInspectImages(ctx.runner, ctx.runDir, {
      nativeDocumentId: targetDocument.nativeDocumentId,
      filePath: null,
    }, images);
  }
  const receipt = await composeMultiArticle({
    runDir: ctx.runDir,
    targetDocument,
    allowContinuationPages: true,
    maxContinuationPages: 8,
    preserveMatchingStoryFormatting: true,
    articles: articles.map(article => {
      const targetStoryAnchor = targetDocument.storyAnchors?.get(article.targetStoryId);
      return targetStoryAnchor ? { ...article, targetStoryAnchor } : article;
    }),
    runner: ctx.runner,
  });
  return {
    stage: 'native_compose',
    status: 'completed',
    updatedAt: new Date().toISOString(),
    digest: makeStageDigest(ctx, 'native_compose'),
    documentId: receipt.documentId,
    ...(targetDocument.filePath ? { workingDocumentPath: targetDocument.filePath } : {}),
    pageCount: receipt.pageCount,
    storyChecks: [...receipt.storyChecks],
    oversetStoryIds: [...receipt.oversetStoryIds],
  };
}

async function runNativeReflowStage(ctx: NativeStageContext): Promise<NativeStageRecord> {
  const targetDocument = await resolveTargetDocumentForStage(ctx);
  const articles = [...ctx.plan.articles].sort((a, b) => a.position - b.position);
  const checks = ctx.ledger.stages.native_compose?.storyChecks ?? [];
  if (checks.length !== articles.length || checks.some(check => check.checkStatus !== 'verified-active')) {
    throw new IssueError('NATIVE_STORY_MAPPING_UNAVAILABLE');
  }
  const targets = articles.map((article, index) => ({
    storyId: checks[index]!.storyId,
    position: article.position,
  }));
  const result = await adjustStoryFit({
    runDir: ctx.runDir,
    targetDocument,
    targets,
    maxTrackingReduction: 10,
    maxLeadingReductionPt: 1.5,
    runner: ctx.runner,
  });
  return {
    stage: 'native_reflow',
    status: result.rolledBack ? 'rolled-back' : 'completed',
    updatedAt: new Date().toISOString(),
    digest: makeStageDigest(ctx, 'native_reflow'),
    documentId: result.documentId,
    reflowAdjustments: [...result.adjustments],
    rolledBack: result.rolledBack,
    oversetAfter: result.adjustments.some((adj) => adj.oversetAfter),
    ...(result.rollbackReason ? { reason: result.rollbackReason } : {}),
  };
}

async function fixedPagesForNativeRun(ctx: NativeStageContext) {
  const { savedRecipe } = await import('../run.ts');
  const recipe = await savedRecipe(ctx.root, ctx.selection);
  if (!recipe.policy?.fixedPageAssets?.length) return null;
  if (!isExplicitAutoLocalMode(ctx.options.env ?? process.env) || ctx.options.nativeDocumentId !== undefined) {
    throw new IssueError('FIXED_PAGE_AUTOMATIC_DERIVATIVE_REQUIRED');
  }
  return stageFixedPageAssets(ctx.runDir, resolveFixedPageAssets(ctx.repo, ctx.plan.projectId, recipe.policy));
}

async function allowDraftFontWarnings(ctx: NativeStageContext) {
  const { savedRecipe } = await import('../run.ts');
  const recipe = await savedRecipe(ctx.root, ctx.selection);
  return recipe.allowDraftFontWarnings === true;
}

async function runNativeImageQcStage(ctx: NativeStageContext): Promise<NativeStageRecord> {
  const minimumPpi = ctx.options.minimumPpi ?? 300;
  const targetDocument = await resolveTargetDocumentForStage(ctx);
  const fixedPages = await fixedPagesForNativeRun(ctx);
  if (fixedPages) {
    await applyOrVerifyFixedPageAssets({
      runDir: ctx.runDir, staged: fixedPages, target: { id: targetDocument.nativeDocumentId, filePath: null },
      apply: true, runner: ctx.runner,
    });
  }
  const evaluation = await evaluateNativeImageAndLinkQc(ctx, targetDocument, minimumPpi, await allowDraftFontWarnings(ctx));
  return {
    stage: 'native_image_qc',
    status: evaluation.status,
    updatedAt: new Date().toISOString(),
    digest: makeStageDigest(ctx, 'native_image_qc'),
    documentId: targetDocument.nativeDocumentId,
    fontReconciliation: evaluation.fontReconciliation,
    imageQc: evaluation.imageQc,
    ...(evaluation.errorCode ? { errorCode: evaluation.errorCode } : {}),
    ...(evaluation.reason ? { reason: evaluation.reason } : {}),
  };
}

async function runNativeTocConvergenceStage(ctx: NativeStageContext): Promise<NativeStageRecord> {
  const targetDocument = await resolveTargetDocumentForStage(ctx);
  const expectedEntries = ctx.plan.articles.map((item) => ({
    label: ctx.repo.getArticle(item.articleId)?.title ?? `Article ${item.position}`,
  }));
  const toc = await updateTocAndFolios({
    runDir: ctx.runDir,
    targetDocument,
    maxIterations: 3,
    expectedEntries,
    runner: ctx.runner,
  });
  return {
    stage: 'native_toc_convergence',
    status: toc.convergence.converged ? 'completed' : 'failed',
    updatedAt: new Date().toISOString(),
    digest: makeStageDigest(ctx, 'native_toc_convergence'),
    documentId: toc.documentId,
    tocConvergence: {
      converged: toc.convergence.converged,
      iterations: toc.convergence.iterations,
      maxIterations: toc.convergence.maxIterations,
      tocEntriesCount: toc.convergence.tocEntriesCount,
      mismatchedFolios: [...toc.convergence.mismatchedFolios],
      blankUnexpectedPages: [...toc.convergence.blankUnexpectedPages],
    },
  };
}

function evaluateProofVerificationFailure(
  fontSummary: Awaited<ReturnType<typeof inspectProofFonts>>,
  renderedPageCount: number,
  allowFontWarnings: boolean,
): { errorCode: string; reason: string } | null {
  if (renderedPageCount === 0) {
    return {
      errorCode: 'PROOF_ZERO_PAGES_RENDERED',
      reason: 'Proof rendering yielded zero PNG pages.',
    };
  }
  if (allowFontWarnings) return null;
  if (fontSummary.state === 'unavailable') {
    return {
      errorCode: 'PROOF_FONT_INSPECTION_UNAVAILABLE',
      reason: 'Proof PDF font inspection was unavailable or rejected the exported PDF.',
    };
  }
  if (fontSummary.notEmbedded > 0) {
    return {
      errorCode: 'PROOF_UNEMBEDDED_FONTS',
      reason: `Proof PDF contains ${fontSummary.notEmbedded} non-embedded font(s).`,
    };
  }
  return null;
}

function mapReopenedVerificationTargets(
  ctx: NativeStageContext,
  articles: Awaited<ReturnType<typeof compileComposeArticlePayloads>>,
) {
  const checks = ctx.ledger.stages.native_compose?.storyChecks ?? [];
  if (checks.length !== articles.length) throw new IssueError('NATIVE_STORY_MAPPING_UNAVAILABLE');
  return articles.map((article, index) => {
    const check = checks[index];
    if (!check?.storyId || check.checkStatus !== 'verified-active') throw new IssueError('NATIVE_STORY_MAPPING_UNAVAILABLE');
    return { ...article, targetStoryId: check.storyId };
  });
}

async function runNativeProofRenderStage(ctx: NativeStageContext): Promise<NativeStageRecord> {
  const targetDocument = await resolveTargetDocumentForStage(ctx);
  const docId = Number(targetDocument.nativeDocumentId);
  if (!Number.isSafeInteger(docId) || docId <= 0) {
    throw new IssueError('NATIVE_TARGET_DOCUMENT_INVALID');
  }
  const articles = await compileComposeArticlePayloads(ctx);
  const expectedTextParagraphs = articles.flatMap(({ blocks }) => blocks.flatMap(block =>
    block.kind === 'table' ? (block.rows ?? []).flat() : [block.text ?? '']));
  const expectedFootnoteParagraphs = articles.flatMap(({ blocks }) => blocks.flatMap(block =>
    (block.footnotes ?? []).map(note => note.text)));
  const expectedTextBoxParagraphGroups = articles.flatMap(({ blocks }) => blocks.flatMap(block =>
    (block.textBoxes ?? []).map(box => box.paragraphs)));
  if (!expectedTextParagraphs.some(text => text.trim())) {
    throw new IssueError('NATIVE_PROOF_SOURCE_TEXT_MISSING');
  }
  const inddPath = path.join(ctx.runDir, `derivative-${ctx.selection.runRef.slice(0, 12)}.indd`);
  const pdfPath = path.join(ctx.runDir, `proof-${ctx.selection.runRef.slice(0, 12)}.pdf`);
  const indd = await saveAndVerifyReopenInddDerivative({
    runDir: ctx.runDir,
    targetDocument: { nativeDocumentId: docId, filePath: targetDocument.filePath },
    allowUnsavedTarget: targetDocument.filePath === null || targetDocument.filePath.endsWith('.idml'),
    destinationInddPath: inddPath,
    sourceFilesToProtect: [],
    runner: ctx.runner,
  });
  const activeDocId = indd.reopenedNativeDocumentId ?? docId;
  await verifyReopenedArticleStories({
    runDir: ctx.runDir,
    targetDocument: { nativeDocumentId: activeDocId, filePath: indd.derivativeInddPath },
    articles: mapReopenedVerificationTargets(ctx, articles),
    runner: ctx.runner,
  });
  const fixedPages = await fixedPagesForNativeRun(ctx);
  if (fixedPages) {
    await applyOrVerifyFixedPageAssets({
      runDir: ctx.runDir, staged: fixedPages, target: { id: activeDocId, filePath: indd.derivativeInddPath },
      apply: false, runner: ctx.runner,
    });
  }
  const images = await resolveAutomaticPlannedImages(ctx, ctx.ledger.stages.native_compose?.workingDocumentPath ?? null);
  if (images) {
    await placeOrInspectImages(ctx.runner, ctx.runDir, {
      nativeDocumentId: activeDocId,
      filePath: indd.derivativeInddPath,
    }, images);
  }
  const pdf = await exportNativePdfProof({
    runDir: ctx.runDir,
    targetDocument: { nativeDocumentId: activeDocId, filePath: indd.derivativeInddPath },
    destinationPdfPath: pdfPath,
    allowedFolder: ctx.runDir,
    jobId: ctx.composition.jobId,
    sourceSha256: ctx.composition.idmlSourceSha256,
    derivativeSha256: indd.derivativeSha256,
    expectedTextParagraphs,
    ...(expectedTextBoxParagraphGroups.length ? { expectedTextBoxParagraphGroups } : {}),
    ...(expectedFootnoteParagraphs.length ? {
      expectedFootnoteParagraphs,
      inlineFootnoteAnchors: articles.flatMap(({ blocks }) => blocks.flatMap(block =>
        block.footnotes?.length ? [{ text: block.text ?? '', anchorsUtf16: block.footnotes.map(note => note.anchorUtf16) }] : [])),
    } : {}),
    // The article sequence is authoritative here. Folios, captions and other page
    // furniture may also appear in the proof.
    rejectUnexpectedText: false,
    ...(ctx.options.popplerSearchDirs ? { popplerSearchDirs: ctx.options.popplerSearchDirs } : {}),
    runner: ctx.runner,
  });
  const pdfBytes = await readFile(pdf.pdfPath);
  const searchOpts = ctx.options.popplerSearchDirs ? { searchDirs: ctx.options.popplerSearchDirs } : undefined;
  const fontSummary = await inspectProofFonts(pdfBytes, undefined, searchOpts);
  const pngPages = await renderAllProofPagesToPng(pdf.pdfPath, {
    outputDir: path.join(ctx.runDir, `proof-pages-${Date.now()}`),
    dpi: 150,
    ...(searchOpts ?? {}),
  });
  const verificationFailure = evaluateProofVerificationFailure(fontSummary, pngPages.length, await allowDraftFontWarnings(ctx));
  return {
    stage: 'native_proof_render',
    status: verificationFailure ? 'failed' : 'completed',
    updatedAt: new Date().toISOString(),
    digest: makeStageDigest(ctx, 'native_proof_render'),
    documentId: String(activeDocId),
    workingDocumentPath: indd.derivativeInddPath,
    derivativeInddPath: indd.derivativeInddPath,
    derivativeInddSha256: indd.derivativeSha256,
    reopenVerified: indd.reopenVerified,
    pdfProofPath: pdf.pdfPath,
    pdfProofSha256: pdf.pdfSha256,
    pdfFontSummary: fontSummary,
    pageCount: pdf.pageCount ?? pdf.pdfInspection?.pageCount,
    proofPages: pngPages.map((p) => p.metadata),
    ...(verificationFailure ? verificationFailure : {}),
  };
}

function buildSkippedThreeWayRecord(ctx: NativeStageContext): NativeStageRecord {
  return {
    stage: 'three_way_revision',
    status: 'skipped',
    updatedAt: new Date().toISOString(),
    digest: makeStageDigest(ctx, 'three_way_revision'),
    threeWayRevision: {
      applicable: false,
      editedBlocks: 0,
      preservedRetouches: 0,
      conflicts: 0,
      remeasuredOverset: false,
      notes: ['Not a revision plan; 3-way revision stage skipped.'],
    },
  };
}

async function runThreeWayRevisionStage(ctx: NativeStageContext): Promise<NativeStageRecord> {
  if (ctx.plan.derivedFrom?.purpose !== 'manuscript-revision') {
    return buildSkippedThreeWayRecord(ctx);
  }
  const { retouchedLayoutFileId, retouchedLayoutSha256 } = ctx.options;
  if (!retouchedLayoutFileId || !retouchedLayoutSha256) {
    throw new IssueError('DISTINCT_RETOUCHED_LAYOUT_REQUIRED');
  }
  const preview = await retouchedLayout(
    ctx.repo,
    {
      projectId: ctx.selection.projectId,
      planId: ctx.plan.planId,
      expectedVersion: ctx.plan.version,
      layoutFileId: retouchedLayoutFileId,
      layoutSha256: retouchedLayoutSha256,
    },
    true,
  );
  if (preview.kind !== 'preview' || preview.edits.length === 0) {
    throw new IssueError('NO_TEXT_EDITS');
  }
  const targetDocument = await resolveTargetDocumentForStage(ctx);
  const applied = await executeAllSelectiveRevisions(ctx, targetDocument, preview.edits);
  return {
    stage: 'three_way_revision',
    status: 'completed',
    updatedAt: new Date().toISOString(),
    digest: makeStageDigest(ctx, 'three_way_revision'),
    documentId: applied.documentId,
    workingDocumentPath: applied.revisedInddPath,
    derivativeInddPath: applied.revisedInddPath,
    derivativeInddSha256: applied.revisedInddSha256,
    reopenVerified: applied.reopenVerified,
    threeWayRevision: {
      applicable: true,
      editedBlocks: applied.editedBlocks,
      preservedRetouches: preview.preserved.length,
      conflicts: 0,
      revisedInddSha256: applied.revisedInddSha256,
      remeasuredOverset: applied.remeasuredOverset,
      notes: ['All three-way selective story revisions verified and saved to reopened INDD derivative.'],
    },
  };
}

const STAGE_HANDLERS: Readonly<Record<NativeRunStep, (ctx: NativeStageContext) => Promise<NativeStageRecord>>> = {
  native_compose: runNativeComposeStage,
  native_reflow: runNativeReflowStage,
  native_image_qc: runNativeImageQcStage,
  native_toc_convergence: runNativeTocConvergenceStage,
  native_proof_render: runNativeProofRenderStage,
  three_way_revision: runThreeWayRevisionStage,
};

async function ensurePrivateRunDir(root: string, runRef: string): Promise<string> {
  const canonicalRoot = await realpath(root);
  const dir = path.join(canonicalRoot, '.local', 'artifacts', 'publishing', `run-${runRef.slice(0, 16)}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await stat(dir);
  if ((info.mode & 0o077) !== 0) throw new IssueError('RUN_DIR_NOT_PRIVATE');
  return dir;
}

function resolveCompositionForRun(repo: ProjectRepository, plan: IssuePlan): CompositionRecord {
  const records = repo.listIssueCompositions(plan.projectId).filter(
    (r): r is StructuralComposition =>
      isIssueCompositionRecordComplete(r) &&
      r.planId === plan.planId &&
      r.planVersion === plan.version &&
      Boolean(r.derivativeSha256),
  );
  const record = records.at(-1);
  if (!record) throw new IssueError('APPLIED_COMPOSITION_REQUIRED');
  return record;
}

async function resolvePlanIdForRun(
  root: string,
  selection: RunSelectionData,
): Promise<string> {
  const existingPlanId = await resolvePlanIdFromSavedRecipe(root, selection);
  if (existingPlanId) return existingPlanId;
  const creation = await lookupPastStep(root, selection, 'create_issue');
  if (creation && 'planId' in creation && creation.planId) return creation.planId;
  throw new IssueError('PLAN_REQUIRED');
}

async function resolvePlanForNativeRun(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
): Promise<IssuePlan> {
  const planId = await resolvePlanIdForRun(root, selection);
  const plan = repo.getIssuePlan(planId);
  if (!plan || plan.isSampleData || plan.projectId !== selection.projectId) {
    throw new IssueError('PLAN_REQUIRED');
  }
  return plan;
}

async function loadOrInitLedger(params: {
  root: string;
  selection: RunSelectionData;
  plan: IssuePlan;
  composition: CompositionRecord;
}): Promise<NativeStageLedger> {
  const existing = await readNativeStageLedger(params.root, params.selection, {
    planId: params.plan.planId,
    planVersion: params.plan.version,
    compositionId: params.composition.compositionId,
    derivativeSha256: params.composition.derivativeSha256,
  });
  return existing ?? createEmptyNativeStageLedger({
    projectId: params.selection.projectId,
    runRef: params.selection.runRef,
    planId: params.plan.planId,
    planVersion: params.plan.version,
    compositionId: params.composition.compositionId,
    derivativeSha256: params.composition.derivativeSha256,
  });
}

function isStageBlockedByInFlightState(record: NativeStageRecord | undefined): boolean {
  if (!record) return false;
  return record.status === 'running' || record.status === 'reconciliation-required';
}

function selectTargetStageAndVerifyDigest(params: {
  selection: RunSelectionData;
  plan: IssuePlan;
  composition: CompositionRecord;
  ledger: NativeStageLedger;
  options: NativeStageExecutionOptions;
  requiresThreeWay: boolean;
}): { nextStage: NativeRunStep; currentDigest: string } {
  const { selection, plan, composition, ledger, options, requiresThreeWay } = params;
  const nextStage = options.stage ?? resolveNextNativeStageFromLedger({ ledger, requiresThreeWayRevision: requiresThreeWay });
  if (!nextStage) throw new IssueError('ALL_NATIVE_STAGES_COMPLETED');
  if (isStageBlockedByInFlightState(ledger.stages[nextStage])) {
    throw new IssueError('RECONCILE_NATIVE_STAGE_FIRST');
  }
  const currentDigest = computeNativeStageDigest({
    selection,
    plan,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
    stage: nextStage,
    ledger,
  });
  if (options.expectedDigest && options.expectedDigest !== currentDigest) {
    throw new IssueError('STEP_CHANGED_RESUME_FIRST');
  }
  return { nextStage, currentDigest };
}

function extractFailureDetails(error: unknown): { errorCode: string; reason: string } {
  const reason = error instanceof Error ? error.message : String(error);
  const explicitCode =
    error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : error instanceof IssueError
        ? error.message
        : 'NATIVE_STAGE_EXECUTION_FAILED';
  return {
    errorCode: explicitCode.slice(0, 128),
    reason: reason.slice(0, 256),
  };
}

async function runStageWithRunningAndReconciliationGuards(params: {
  root: string;
  repo: ProjectRepository;
  selection: RunSelectionData;
  plan: IssuePlan;
  composition: CompositionRecord;
  ledger: NativeStageLedger;
  nextStage: NativeRunStep;
  currentDigest: string;
  runDir: string;
  runner: AppleEventScriptRunner;
  options: NativeStageExecutionOptions;
}): Promise<NativeStageRecord> {
  const { root, ledger, nextStage, currentDigest } = params;
  const runningAt = new Date().toISOString();
  const runningLedger = await writeNativeStageLedger(root, {
    ...ledger,
    updatedAt: runningAt,
    stages: {
      ...ledger.stages,
      [nextStage]: { stage: nextStage, status: 'running', updatedAt: runningAt, digest: currentDigest },
    },
  });
  try {
    return await STAGE_HANDLERS[nextStage]({
      root,
      repo: params.repo,
      selection: params.selection,
      plan: params.plan,
      composition: params.composition,
      ledger: runningLedger,
      runDir: params.runDir,
      runner: params.runner,
      options: params.options,
    });
  } catch (error) {
    const failedAt = new Date().toISOString();
    const { errorCode, reason } = extractFailureDetails(error);
    const knownDocId = runningLedger.stages.native_compose?.documentId;
    await writeNativeStageLedger(root, {
      ...runningLedger,
      updatedAt: failedAt,
      stages: {
        ...runningLedger.stages,
        [nextStage]: {
          stage: nextStage,
          status: 'reconciliation-required',
          updatedAt: failedAt,
          digest: currentDigest,
          ...(knownDocId ? { documentId: knownDocId } : {}),
          errorCode,
          reason,
        },
      },
    });
    throw error;
  }
}

export async function advanceNativeStage(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
  options: NativeStageExecutionOptions = {},
): Promise<{ ledger: NativeStageLedger; stage: NativeRunStep; record: NativeStageRecord; nextStage: NativeRunStep | null }> {
  const lease = await tryAcquireProjectWriterLease(root, { createRoot: false });
  if (!lease.acquired) throw new IssueError('WORKSPACE_WRITER_BUSY');
  try {
    const plan = await resolvePlanForNativeRun(root, repo, selection);
    const boundLayout = await resolveNativeWordLayout(root, repo, selection, plan);
    if (boundLayout && (!isExplicitAutoLocalMode(options.env ?? process.env) || options.nativeDocumentId !== undefined)) {
      throw new IssueError('NATIVE_WORD_LAYOUT_AUTOMATIC_DERIVATIVE_REQUIRED');
    }
    const composition = boundLayout ?? resolveCompositionForRun(repo, plan);
    const ledger = await loadOrInitLedger({ root, selection, plan, composition });
    const requiresThreeWay = plan.derivedFrom?.purpose === 'manuscript-revision';
    const { nextStage, currentDigest } = selectTargetStageAndVerifyDigest({
      selection,
      plan,
      composition,
      ledger,
      options,
      requiresThreeWay,
    });
    const runner = await resolveStageRunner({ root, options });
    const runDir = await ensurePrivateRunDir(root, selection.runRef);
    const record = await runStageWithRunningAndReconciliationGuards({
      root,
      repo,
      selection,
      plan,
      composition,
      ledger,
      nextStage,
      currentDigest,
      runDir,
      runner,
      options,
    });
    const saved = await writeNativeStageLedger(root, {
      ...ledger,
      updatedAt: new Date().toISOString(),
      stages: { ...ledger.stages, [nextStage]: record },
    });
    return {
      ledger: saved,
      stage: nextStage,
      record,
      nextStage: resolveNextNativeStageFromLedger({ ledger: saved, requiresThreeWayRevision: requiresThreeWay }),
    };
  } finally {
    await lease.lease.release();
  }
}
