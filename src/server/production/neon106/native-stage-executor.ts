import { proofParagraphs } from '../word-proof.ts';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  validateStoryTarget,
  type NativeStoryTargetCheck,
  type SemanticDocumentContext,
} from '../../../../packages/contracts/src/index.ts';
import { createOsascriptAppleEventRunner, verifyAndHashRegularFile, type AppleEventScriptRunner } from '../../../../packages/native-bridge/src/appleevent-runner.ts';
import { imagePlacementDigest, placeOrInspectImages, stageImages } from '../../../../packages/native-bridge/src/issue-images.ts';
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
  verifyReopenedArticleStories,
} from '../../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { compileArticleForComposition } from '../../compiled-manuscript-composition.ts';
import { inspectAuthorityStorage } from '../../execution-authority-files.ts';
import { loadNativeApprovalKey } from '../../native-approval-key.ts';
import { ProjectRepository } from '../../repository.ts';
import { assertWriterFenceToken, getLeaseWriterFenceToken, tryAcquireProjectWriterLease } from '../../writer-authority.ts';
import { isExplicitAutoLocalMode } from '../../mcp/standalone-auto-writer.ts';
import { IssueError } from '../issue.ts';
import { projectNativeWordStructures } from '../native-word-structures.ts';
import { resolveNativeWordStyles } from './native-word-layout.ts';
import { inspectDraftLinks } from '../native-draft-links.ts';
import { applyOrVerifyFixedPageAssets, resolveFixedPageAssets, stageFixedPageAssets } from '../fixed-page-assets.ts';
import { reservedContentsStoryId } from '../native-contents-target.ts';
import { runNativeContentsStage, verifyReopenedContents } from '../native-contents.ts';
import { mergeRevisionArticle } from '../revision-native-structures.ts';
import { nativeRevisionInput } from '../retouched-layout.ts';
import {
  computeNativeStageDigest,
  ensurePrivateRunDir,
  readNativeRunLedger,
  resolveNativeRun,
  type NativeRunCompositionRecord,
} from './native-run-resolution.ts';
import {
  createEmptyNativeStageLedger,
  resolveNextNativeStageFromLedger,
  writeNativeStageLedger,
  type NativeStageLedger,
  type NativeStageRecord,
} from './native-run-stages.ts';
import { runNativeStageInDaemonCoordinator } from './native-stage-daemon-worker.ts';
import {
  collectCanonicalSourceFilesToProtect,
  evaluateNativeImageAndLinkQc,
  executeAllSelectiveRevisions,
  resolveOrOpenComposeTargetDocument,
  resolveTargetDocumentForStage,
} from './native-stage-document.ts';
import { guardStageDispatch } from './native-stage-dispatch.ts';
import { nativeStageBlockReason } from './native-stage-preconditions.ts';
import { type NativeRunStep, type RunSelectionData } from './run-storage.ts';
import type { DurableHostLockHandle } from '../../../../packages/native-bridge/src/host-lock.ts';

export { computeNativeStageDigest, ensurePrivateRunDir, readNativeRunLedger, resolveNativeRun };

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type IdmlReport = NonNullable<ReturnType<ProjectRepository['getIdmlReport']>>;
type CompositionRecord = NativeRunCompositionRecord;

export interface NativeStageExecutionOptions {
  readonly expectedDigest?: string;
  readonly stage?: NativeRunStep;
  readonly allowLaunch?: boolean;
  readonly runner?: AppleEventScriptRunner;
  readonly syntheticHostLockPath?: string;
  readonly nativeDocumentId?: number | string;
  readonly nativeDocumentPath?: string | null;
  readonly retouchedLayoutFileId?: string;
  readonly retouchedLayoutSha256?: string;
  readonly minimumPpi?: number;
  readonly popplerSearchDirs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  readonly actorId?: string;
  readonly hostLockPath?: string;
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

export async function resolveStageRunner(ctx: {
  continuing?: boolean;
  root: string;
  options: NativeStageExecutionOptions;
}): Promise<{runner: AppleEventScriptRunner; hostIdentity: string}> {
  if (ctx.options.runner) return { runner: ctx.options.runner, hostIdentity: 'synthetic-runner' };
  const env = ctx.options.env ?? process.env;
  const automaticLocal = isExplicitAutoLocalMode(env);
  const authorityPresent = inspectAuthorityStorage(path.join(ctx.root, 'execution-authority-v1')) === 'present';
  const approvalKey = await loadNativeApprovalKey({ dataRoot: ctx.root });
  if (!automaticLocal || !authorityPresent || !approvalKey) throw new IssueError('NATIVE_HOST_UNAVAILABLE');
  const status = await evaluateLiveNativeBridgeStatus(
    ctx.options,
    {
      automaticLocal,
      localPairingEnabled: true,
      sessionAuthenticated: automaticLocal,
      executionAuthorityProvisioned: authorityPresent,
      approvalKeyConfigured: Boolean(approvalKey),
    },
    { probe: true, allowLaunch: Boolean(ctx.options.allowLaunch) },
  );
  if (!status.nativeMutationEnabled || !status.probe.selectedAppName) {
    throw new IssueError('NATIVE_HOST_UNAVAILABLE');
  }
  if (status.probe.busy && (!ctx.continuing || status.probe.openDocumentCount !== 1)) throw new IssueError('NATIVE_HOST_BUSY');
  const hostIdentity = status.probe.selectedAppName;
  return { runner: createOsascriptAppleEventRunner({ appName: hostIdentity }), hostIdentity };
}

function compileSingleArticlePayload(
  ctx: NativeStageContext,
  item: IssuePlan['articles'][number],
) {
  const { repo, composition } = ctx;
  const article = repo.getArticle(item.articleId);
  const file = article ? repo.getFile(article.sourceFileId) : undefined;
  const bytes = file ? repo.getFileBuffer(file.fileId) : undefined;
  if (!article || !bytes || !item.targetStoryId) {
    throw new IssueError('NATIVE_ARTICLE_SOURCE_MISSING');
  }
  const targetStoryId = item.targetStoryId;
  return compileArticleForComposition({ article, sourceDocxBytes: bytes }).then(async (artifact) => {
    if (composition.inputKind === 'bound-template') {
      const source = await projectNativeWordStructures(bytes, artifact, { templateTypography: true });
      const blocks = await resolveNativeWordStyles(
        ctx, item.articleId, source, composition,
      );
      return { articleId: item.articleId, targetStoryId, blocks, requireExactParagraphStyles: true };
    }
    if (artifact.coverage.requiresReview) {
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
  const articles = [];
  for (const item of sorted) articles.push(await compileSingleArticlePayload(ctx, item));
  return articles;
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
  const { savedRecipe } = await import('../run.ts');
  const recipe = await savedRecipe(ctx.root, ctx.selection);
  const minimumPpi = Math.max(ctx.options.minimumPpi ?? 300, recipe.images?.minimumPpi ?? 0);
  return nativeImageSelection(ctx.repo, ctx.plan, ctx.composition.idmlSourceFileId, await readFile(layoutPath), { approved: rows, minimumPpi });
}

async function runNativeComposeStage(ctx: NativeStageContext): Promise<NativeStageRecord> {
  const storyChecks = buildStoryChecksFromReport(ctx.repo, ctx.plan, ctx.composition.idmlSourceFileId);
  if (storyChecks.some((c) => c.checkStatus !== 'verified-active')) {
    throw new IssueError('NATIVE_STORY_TARGET_INVALID');
  }
  const articles = await compileComposeArticlePayloads(ctx);
  const contentsStoryId = reservedContentsStoryId(ctx);
  const targets = articles.map(a => a.targetStoryId);
  if (contentsStoryId) targets.push(contentsStoryId);
  const targetDocument = await resolveOrOpenComposeTargetDocument(ctx, targets);
  const images = await resolveAutomaticPlannedImages(ctx, targetDocument.filePath);
  let imagePlacementSha256: string | undefined;
  if (images) {
    await stageImages(ctx.runDir, images);
    const placed = await placeOrInspectImages(ctx.runner, ctx.runDir, {
      nativeDocumentId: targetDocument.nativeDocumentId,
      filePath: null,
    }, images, 'place');
    imagePlacementSha256 = imagePlacementDigest(placed);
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
    ...(imagePlacementSha256 ? { imagePlacementSha256 } : {}),
    storyChecks: [...receipt.storyChecks],
    oversetStoryIds: [...receipt.oversetStoryIds],
  };
}

async function verifyPlannedImages(ctx: NativeStageContext, nativeDocumentId: string | number, filePath: string | null) {
  const compose = ctx.ledger.stages.native_compose;
  const images = await resolveAutomaticPlannedImages(ctx, compose?.workingDocumentPath ?? null);
  if (!images && !compose?.imagePlacementSha256) return;
  if (!images || !compose?.imagePlacementSha256) throw new IssueError('NATIVE_IMAGE_PLACEMENT_UNVERIFIED');
  const observed = await placeOrInspectImages(ctx.runner, ctx.runDir, { nativeDocumentId, filePath }, images, 'inspect');
  if (imagePlacementDigest(observed) !== compose.imagePlacementSha256) {
    throw new IssueError('NATIVE_IMAGE_PLACEMENT_CHANGED');
  }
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
  await verifyPlannedImages(ctx, targetDocument.nativeDocumentId, null);
  return {
    stage: 'native_reflow',
    status: result.rolledBack ? 'rolled-back' : 'completed',
    updatedAt: new Date().toISOString(),
    digest: makeStageDigest(ctx, 'native_reflow'),
    documentId: result.documentId,
    reflowAdjustments: [...result.adjustments],
    rolledBack: result.rolledBack,
    oversetAfter: result.rolledBack ? ctx.ledger.stages.native_compose?.oversetStoryIds?.some(Boolean)
      : result.adjustments.some((adj) => adj.oversetAfter),
    ...(result.rollbackReason ? { reason: result.rollbackReason } : {}),
  };
}

async function fixedPagesForNativeRun(ctx: NativeStageContext, mode: 'stage' | 'verify') {
  const { savedRecipe } = await import('../run.ts');
  const recipe = await savedRecipe(ctx.root, ctx.selection);
  if (!recipe.policy?.fixedPageAssets?.length) return null;
  if (!isExplicitAutoLocalMode(ctx.options.env ?? process.env) || ctx.options.nativeDocumentId !== undefined) {
    throw new IssueError('FIXED_PAGE_AUTOMATIC_DERIVATIVE_REQUIRED');
  }
  const physicalPages = ctx.ledger.stages.native_compose?.pageCount;
  if (!physicalPages) throw new IssueError('NATIVE_PAGE_COUNT_UNAVAILABLE');
  const assets = resolveFixedPageAssets(ctx.repo, ctx.plan.projectId, recipe.policy);
  const staged = await stageFixedPageAssets(ctx.runDir, assets, mode);
  return { staged, physicalPages };
}

async function allowDraftFontWarnings(ctx: NativeStageContext) {
  const { savedRecipe } = await import('../run.ts');
  const recipe = await savedRecipe(ctx.root, ctx.selection);
  return recipe.allowDraftFontWarnings === true;
}

async function runNativeImageQcStage(ctx: NativeStageContext): Promise<NativeStageRecord> {
  const { savedRecipe } = await import('../run.ts');
  const recipe = await savedRecipe(ctx.root, ctx.selection);
  const minimumPpi = Math.max(ctx.options.minimumPpi ?? 300, recipe.images?.minimumPpi ?? 0);
  const targetDocument = await resolveTargetDocumentForStage(ctx);
  const fixedPages = await fixedPagesForNativeRun(ctx, 'stage');
  if (fixedPages) {
    await applyOrVerifyFixedPageAssets({
      runDir: ctx.runDir, ...fixedPages, target: { id: targetDocument.nativeDocumentId, filePath: null },
      apply: true, runner: ctx.runner,
    });
  }
  const evaluation = await evaluateNativeImageAndLinkQc(
    ctx, targetDocument, minimumPpi, await allowDraftFontWarnings(ctx),
    { fixedPagePlacements: fixedPages?.staged.fixedPageAssets.length },
  );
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
  const checks = ctx.ledger.stages.native_compose?.storyChecks ?? [];
  if (!checks.length || checks.length !== ctx.plan.articles.length || checks.some(c => c.checkStatus !== 'verified-active')) {
    throw new IssueError('NATIVE_STORY_MAPPING_UNAVAILABLE');
  }
  const toc = await runNativeContentsStage(ctx, targetDocument, checks.map(c => c.storyId));
  return {
    stage: 'native_toc_convergence',
    status: toc.convergence.converged ? 'completed' : 'failed',
    updatedAt: new Date().toISOString(),
    digest: makeStageDigest(ctx, 'native_toc_convergence'),
    documentId: toc.documentId,
    tocConvergence: {
      converged: toc.convergence.converged,
      articleStarts: toc.convergence.articleStarts,
      layoutConverged: toc.convergence.layoutConverged ?? toc.convergence.converged,
      tocContentVerified: toc.convergence.tocContentVerified === true,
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

async function runNativeProofRenderStage(
  ctx: NativeStageContext,
  revisionArticles?: Awaited<ReturnType<typeof compileComposeArticlePayloads>>,
  tocSummary = ctx.ledger.stages.native_toc_convergence?.tocConvergence,
): Promise<NativeStageRecord> {
  const targetDocument = await resolveTargetDocumentForStage(ctx);
  const docId = Number(targetDocument.nativeDocumentId);
  if (!Number.isSafeInteger(docId) || docId <= 0) {
    throw new IssueError('NATIVE_TARGET_DOCUMENT_INVALID');
  }
  const articles = revisionArticles ?? await compileComposeArticlePayloads(ctx);
  const expectedTextParagraphs = articles.flatMap(({ blocks }) => blocks.flatMap(proofParagraphs)).filter(text => text.trim());
  const notes = articles.flatMap(({ blocks }) => blocks.flatMap(block => block.footnotes ?? []));
  const expectedFootnoteParagraphs = notes.filter(n => !n.kind).map(n => n.text);
  const expectedEndnoteParagraphs = notes.filter(n => n.kind === 'endnote').map(n => n.text);
  const expectedTextBoxParagraphGroups = articles.flatMap(({ blocks }) => blocks.flatMap(block =>
    (block.textBoxes ?? []).map(box => box.paragraphs.filter(text => text.trim())))).filter(group => group.length);
  if (!expectedTextParagraphs.some(text => text.trim())) {
    throw new IssueError('NATIVE_PROOF_SOURCE_TEXT_MISSING');
  }
  const attempt = ctx.selection.runRef.slice(0, 12) + '-' + randomUUID();
  const inddPath = path.join(ctx.runDir, `${revisionArticles ? 'revised' : 'derivative'}-${attempt}.indd`);
  const pdfPath = path.join(ctx.runDir, `proof-${attempt}.pdf`);
  const sourceFilesToProtect = await collectCanonicalSourceFilesToProtect(
    ctx,
    inddPath,
    targetDocument.filePath,
  );
  const indd = await saveAndVerifyReopenInddDerivative({
    runDir: ctx.runDir,
    targetDocument: { nativeDocumentId: docId, filePath: targetDocument.filePath },
    allowUnsavedTarget: targetDocument.filePath === null || targetDocument.filePath.endsWith('.idml'),
    destinationInddPath: inddPath,
    sourceFilesToProtect,
    runner: ctx.runner,
  });
  const activeDocId = indd.reopenedNativeDocumentId ?? docId;
  await verifyReopenedArticleStories({
    runDir: ctx.runDir,
    targetDocument: { nativeDocumentId: activeDocId, filePath: indd.derivativeInddPath },
    articles: mapReopenedVerificationTargets(ctx, articles),
    runner: ctx.runner,
  });
  const reopenedContents = await verifyReopenedContents(ctx, { nativeDocumentId: activeDocId, filePath: indd.derivativeInddPath }, tocSummary);
  const fixedPages = await fixedPagesForNativeRun(ctx, 'verify');
  if (fixedPages) {
    await applyOrVerifyFixedPageAssets({
      runDir: ctx.runDir, ...fixedPages, target: { id: activeDocId, filePath: indd.derivativeInddPath },
      apply: false, runner: ctx.runner,
    });
  }
  await verifyPlannedImages(ctx, activeDocId, indd.derivativeInddPath);
  const allowFontWarnings = await allowDraftFontWarnings(ctx);
  const quality = await evaluateNativeImageAndLinkQc(
    ctx, { nativeDocumentId: String(activeDocId), filePath: indd.derivativeInddPath },
    Math.max(ctx.options.minimumPpi ?? 0, ctx.ledger.stages.native_image_qc?.imageQc?.minimumPpi ?? 300),
    allowFontWarnings, { fixedPagePlacements: fixedPages?.staged.fixedPageAssets.length, reopened: true },
  );
  const pdf = await exportNativePdfProof({
    runDir: ctx.runDir,
    targetDocument: { nativeDocumentId: activeDocId, filePath: indd.derivativeInddPath },
    destinationPdfPath: pdfPath,
    prepareRevision: !revisionArticles && ctx.plan.derivedFrom?.purpose === 'manuscript-revision',
    allowedFolder: ctx.runDir,
    jobId: ctx.composition.jobId,
    sourceSha256: ctx.composition.idmlSourceSha256,
    derivativeSha256: indd.derivativeSha256,
    expectedTextParagraphs,
    ...(reopenedContents ? { reopenedContents } : {}),
    ...(expectedTextBoxParagraphGroups.length ? { expectedTextBoxParagraphGroups } : {}),
    ...(notes.length ? {
      expectedEndnoteParagraphs,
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
  if (fixedPages && (pdf.pageCount ?? pdf.pdfInspection?.pageCount) !== ctx.ledger.stages.native_compose?.pageCount) {
    throw new IssueError('NATIVE_FIXED_PAGE_COUNT_CHANGED');
  }
  const pdfBytes = await readFile(pdf.pdfPath);
  const searchOpts = ctx.options.popplerSearchDirs ? { searchDirs: ctx.options.popplerSearchDirs } : undefined;
  const fontSummary = await inspectProofFonts(pdfBytes, undefined, searchOpts);
  const pngPages = await renderAllProofPagesToPng(pdf.pdfPath, {
    outputDir: path.join(ctx.runDir, `proof-pages-${attempt}`),
    dpi: 150,
    ...(searchOpts ?? {}),
  });
  const expectedPages = pdf.pageCount ?? pdf.pdfInspection?.pageCount;
  if (pngPages.length && pngPages.length !== expectedPages) throw new IssueError('PROOF_PAGE_COUNT_MISMATCH');
  const verificationFailure = evaluateProofVerificationFailure(fontSummary, pngPages.length, allowFontWarnings);
  const inventory = await inspectDraftLinks(ctx, fixedPages?.staged.fixedPageAssets ?? []);
  return {
    stage: 'native_proof_render',
    draftLinksSha256: inventory.digest,
    status: verificationFailure ? 'failed' : quality.status,
    imageQc: quality.imageQc,
    fontReconciliation: quality.fontReconciliation,
    ...(quality.errorCode ? { errorCode: quality.errorCode, reason: quality.reason } : {}),
    updatedAt: new Date().toISOString(),
    digest: makeStageDigest(ctx, 'native_proof_render'),
    documentId: pdf.continuationDocumentId ?? String(activeDocId),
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
  const preview = await nativeRevisionInput(
    ctx.repo,
    {
      projectId: ctx.selection.projectId,
      planId: ctx.plan.planId,
      expectedVersion: ctx.plan.version,
      layoutFileId: retouchedLayoutFileId,
      layoutSha256: retouchedLayoutSha256,
    },
  );
  const positions = ctx.plan.articles.map(article => article.position).sort((a, b) => a - b);
  const articles = (await compileComposeArticlePayloads(ctx)).map((article, index) => {
    const expected = preview.expectedByPosition.get(positions[index]);
    if (!expected) return article;
    return mergeRevisionArticle(article, expected);
  });
  const targetDocument = await resolveTargetDocumentForStage(ctx);
  const editedBlocks = await executeAllSelectiveRevisions(ctx, targetDocument, preview.edits, {
    expectedByPosition: preview.expectedByPosition, articles,
  });
  const toc = await runNativeTocConvergenceStage(ctx);
  if (toc.documentId !== targetDocument.nativeDocumentId || !toc.tocConvergence?.converged) {
    throw new IssueError('NATIVE_REVISION_TOC_UNVERIFIED');
  }
  // Reuse the complete save/reopen, live article, placement and PDF checks.
  // The previous proof remains a separate historical record in the ledger.
  const proof = await runNativeProofRenderStage(ctx, articles, toc.tocConvergence);
  if (!proof.documentId || !proof.derivativeInddPath || proof.proofPages?.length !== proof.pageCount) {
    throw new IssueError('NATIVE_REVISION_PROOF_INCOMPLETE');
  }
  return {
    ...proof,
    stage: 'three_way_revision',
    status: proof.status === 'completed' ? 'completed' : 'reconciliation-required',
    digest: makeStageDigest(ctx, 'three_way_revision'),
    tocConvergence: toc.tocConvergence,
    oversetAfter: false,
    threeWayRevision: {
      applicable: true,
      retouchedLayoutFileId,
      retouchedLayoutSha256,
      editedBlocks,
      preservedRetouches: preview.preserved.length,
      conflicts: 0,
      revisedInddSha256: proof.derivativeInddSha256,
      remeasuredOverset: true,
      notes: ['Selective revisions checked against the merged text after reopening the revised INDD.'],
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

function hasInFlightStage(ledger: NativeStageLedger) {
  return Object.values(ledger.stages).some(record =>
    record?.status === 'running' || record?.status === 'reconciliation-required');
}

function nextRequestedStage(ledger: NativeStageLedger, requiresThreeWayRevision: boolean, requested?: NativeRunStep) {
  if (hasInFlightStage(ledger)) throw new IssueError('RECONCILE_NATIVE_STAGE_FIRST');
  const pending = resolveNextNativeStageFromLedger({ ledger, requiresThreeWayRevision });
  if (pending) {
    if (requested && requested !== pending) throw new IssueError('STEP_CHANGED_RESUME_FIRST');
    return pending;
  }
  if (requested !== 'three_way_revision' || requiresThreeWayRevision) throw new IssueError('ALL_NATIVE_STAGES_COMPLETED');
  if (ledger.stages.three_way_revision) throw new IssueError('ALL_NATIVE_STAGES_COMPLETED');
  return requested;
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
  const nextStage = nextRequestedStage(ledger, requiresThreeWay, options.stage);
  if (nextStage === 'three_way_revision' && requiresThreeWay) {
    if (!options.retouchedLayoutFileId || !options.retouchedLayoutSha256) {
      throw new IssueError('DISTINCT_RETOUCHED_LAYOUT_REQUIRED');
    }
  }
  const currentDigest = computeNativeStageDigest({
    selection,
    plan,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
    stage: nextStage,
    ledger,
  });
  const requireDigest = !options.runner || options.expectedDigest !== undefined;
  if (requireDigest && options.expectedDigest !== currentDigest) throw new IssueError('STEP_CHANGED_RESUME_FIRST');
  return { nextStage, currentDigest };
}

async function validateReopenedProof(proof: NativeStageRecord) {
  if (!proof.derivativeInddPath || !proof.derivativeInddSha256) throw new IssueError('NATIVE_TARGET_DOCUMENT_CHANGED');
  const current = await verifyAndHashRegularFile(proof.derivativeInddPath);
  if (current.sha256 !== proof.derivativeInddSha256 || current.canonicalPath !== proof.derivativeInddPath) {
    throw new IssueError('NATIVE_TARGET_DOCUMENT_CHANGED');
  }
}

function extractStageFailureDetails(error: unknown): { errorCode: string; reason: string } {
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

function priorProofTarget(ledger: NativeStageLedger, stage: NativeRunStep) {
  const proof = ledger.stages.native_proof_render;
  if (stage !== 'native_proof_render' || !proof?.reopenVerified) return {};
  return {
    workingDocumentPath: proof.workingDocumentPath,
    derivativeInddPath: proof.derivativeInddPath,
    derivativeInddSha256: proof.derivativeInddSha256,
    reopenVerified: true,
  };
}

function assertStageDocument(result: NativeStageRecord, ledger: NativeStageLedger) {
  if (['native_compose', 'native_proof_render', 'three_way_revision'].includes(result.stage)) return;
  if (result.documentId !== ledger.stages.native_compose?.documentId) throw new IssueError('NATIVE_TARGET_DOCUMENT_CHANGED');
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
  executionRunId: string;
  jobId: string;
  hostIdentity: string;
  lock: DurableHostLockHandle;
}): Promise<{ record: NativeStageRecord } | { refusal: unknown }> {
  const { root, ledger, nextStage, currentDigest, executionRunId, jobId, hostIdentity, lock } = params;
  const runningAt = new Date().toISOString();
  const running: NativeStageRecord = {
    stage: nextStage,
    status: 'running',
    updatedAt: runningAt,
    digest: currentDigest,
    executionRunId,
    jobId,
    hostIdentity,
    documentId: ledger.stages.native_proof_render?.documentId ?? ledger.stages.native_compose?.documentId,
    ...priorProofTarget(ledger, nextStage),
  };
  const runningLedger = await writeNativeStageLedger(root, {
    ...ledger,
    updatedAt: runningAt,
    stages: { ...ledger.stages, [nextStage]: running },
  });
  const { runner, readRefused } = guardStageDispatch({ runner: params.runner }, running, lock);
  try {
    const result = await STAGE_HANDLERS[nextStage]({
      root,
      repo: params.repo,
      selection: params.selection,
      plan: params.plan,
      composition: params.composition,
      ledger: runningLedger,
      runDir: params.runDir,
      runner,
      options: params.options,
    });
    assertStageDocument(result, ledger);
    return {
      record: {
        ...result,
        executionRunId,
        jobId,
        hostIdentity,
      },
    };
  } catch (error) {
    const retryable = lock.state === 'reserved' || readRefused(error);
    const failedAt = new Date().toISOString();
    await writeNativeStageLedger(root, {
      ...runningLedger,
      updatedAt: failedAt,
      stages: {
        ...runningLedger.stages,
        [nextStage]: {
          ...running,
          status: retryable ? 'failed' : 'reconciliation-required',
          updatedAt: failedAt,
          ...extractStageFailureDetails(error),
        },
      },
    });
    if (retryable) return { refusal: error };
    throw error;
  }
}

async function assertContinuationTarget(ledger: NativeStageLedger, options: NativeStageExecutionOptions) {
  const proof = ledger.stages.native_proof_render;
  const target = proof?.reopenVerified ? proof : ledger.stages.native_compose;
  if (!target?.documentId) throw new IssueError('NATIVE_TARGET_DOCUMENT_CHANGED');
  const expectedPath = target.derivativeInddPath ?? target.workingDocumentPath ?? null;
  if (String(options.nativeDocumentId ?? target.documentId) !== target.documentId) {
    throw new IssueError('NATIVE_TARGET_DOCUMENT_CHANGED');
  }
  if (options.nativeDocumentPath !== undefined && options.nativeDocumentPath !== expectedPath) {
    throw new IssueError('NATIVE_TARGET_DOCUMENT_CHANGED');
  }
  if (proof?.reopenVerified) await validateReopenedProof(proof);
}

function assertNativeInput(composition: CompositionRecord | null, options: NativeStageExecutionOptions): asserts composition is CompositionRecord {
  if (!composition) throw new IssueError('APPLIED_COMPOSITION_REQUIRED');
  if (composition.inputKind !== 'bound-template') return;
  const external = options.nativeDocumentId !== undefined || options.nativeDocumentPath !== undefined;
  if (external || !isExplicitAutoLocalMode(options.env ?? process.env)) {
    throw new IssueError('NATIVE_WORD_LAYOUT_AUTOMATIC_DERIVATIVE_REQUIRED');
  }
}

async function openStageRunner(
  root: string,
  options: NativeStageExecutionOptions,
  ledger: NativeStageLedger,
  stage: NativeRunStep,
) {
  const continuing = stage !== 'native_compose';
  if (continuing) await assertContinuationTarget(ledger, options);
  const host = await resolveStageRunner({ root, options, continuing });
  if (continuing && ledger.stages.native_compose?.hostIdentity !== host.hostIdentity) {
    throw new IssueError('NATIVE_HOST_IDENTITY_CHANGED');
  }
  return host;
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
    // The caller's read snapshot can predate acquisition of the writer lease.
    if (!options.runner) {
      repo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
      await repo.ensureInitialized();
    }
    const { plan, composition, ledger: existing } = await resolveNativeRun(root, repo, selection);
    assertNativeInput(composition, options);
    const ledger = existing ?? createEmptyNativeStageLedger({
      ...selection,
      planId: plan.planId,
      planVersion: plan.version,
      compositionId: composition.compositionId,
      derivativeSha256: composition.derivativeSha256,
    });
    const requiresThreeWay = plan.derivedFrom?.purpose === 'manuscript-revision';
    const { nextStage, currentDigest } = selectTargetStageAndVerifyDigest({
      selection, plan, composition, ledger, options, requiresThreeWay,
    });
    const reason = await nativeStageBlockReason(root, repo, selection, nextStage, currentDigest);
    // A non-revision run can record the optional skip only once resume reports completion.
    const skipRevision = nextStage === 'three_way_revision' && !requiresThreeWay && reason === 'native-workflow-complete';
    if (reason !== null && !skipRevision) throw new IssueError('STEP_CHANGED_RESUME_FIRST');
    const runDir = await ensurePrivateRunDir(root, selection.runRef);
    const { runner, hostIdentity } = await openStageRunner(root, options, ledger, nextStage);
    const fence = getLeaseWriterFenceToken(lease.lease);
    const fencedRunner: AppleEventScriptRunner = async request => {
      assertWriterFenceToken(fence);
      const result = await runner(request);
      assertWriterFenceToken(fence);
      return result;
    };
    assertWriterFenceToken(fence);
    const coordinated = await runNativeStageInDaemonCoordinator({
      root, repo, selection, actorId: options.actorId, stage: nextStage, expectedDigest: currentDigest,
      planId: plan.planId, planVersion: plan.version, compositionId: composition.compositionId,
      derivativeSha256: composition.derivativeSha256,
      idmlSourceFileId: composition.idmlSourceFileId, idmlSourceSha256: composition.idmlSourceSha256,
      derivativeArtifactId: 'derivativeArtifactId' in composition ? composition.derivativeArtifactId : undefined,
      runDir, hostIdentity, hostLockPath: options.hostLockPath ?? options.syntheticHostLockPath, fenceToken: fence,
      executeStage: ({ executionRunId, jobId, hostIdentity: activeHostIdentity, lock }) =>
        runStageWithRunningAndReconciliationGuards({
          root, repo, selection, plan, composition, ledger, nextStage, currentDigest, runDir,
          runner: fencedRunner, options, executionRunId, jobId, hostIdentity: activeHostIdentity, lock,
        }),
      writeTerminalLedger: (record) => writeNativeStageLedger(root, {
        ...ledger, updatedAt: record.updatedAt, stages: { ...ledger.stages, [nextStage]: record },
      }),
    });
    return {
      ledger: coordinated.ledger,
      stage: nextStage,
      record: coordinated.record,
      nextStage: resolveNextNativeStageFromLedger({ ledger: coordinated.ledger, requiresThreeWayRevision: requiresThreeWay }),
    };
  } finally {
    await lease.lease.release();
  }
}
