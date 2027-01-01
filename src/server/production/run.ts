import { localDraftWriterRunning } from '../agent-proposal-store.ts';
import { isExplicitAutoLocalMode } from '../mcp/standalone-auto-writer.ts';
import { StyleHistory, ReusableStyleProfile } from './style-consensus.ts';
import path from 'node:path';
import { z } from 'zod';
import {
  IssueDraft,
  LayoutSelection,
  ProposalHash,
  ProposalId,
  type ProposalReceipt,
} from '../../../packages/contracts/src/agent-proposals.ts';
import { fingerprint, lifetime, loadProposal } from '../agent-proposal-store.ts';
import { buildIssueDraft } from '../agent-proposal-actions.ts';
import { loadLayout, sourceForPlan } from '../agent-layout.ts';
import { TemplateComparison } from '../issue-template-ranking.ts';
import type { ProjectRepository } from '../repository.ts';
import { assertWriterFenceToken, type WriterFenceToken } from '../writer-authority.ts';
import { IssueError, IssueKey } from './issue.ts';
import { ImageBatch, AutomaticStyles } from './drafts.ts';
import { plannedImageSource } from '../issue-image-plan.ts';
import { checkNativeWordLayoutSources, resolveNativeWordLayout } from './neon106/native-word-layout.ts';
import { NativeWordStyleReview } from './neon106/native-word-styles.ts';
import { resolveFixedPageAssets } from './fixed-page-assets.ts';
import { PagePolicy, planPages } from './pages.ts';
import {
  lookupPastStep,
  NATIVE_RUN_STEPS,
  PROPOSAL_RUN_STEPS,
  readSavedRecipeFile,
  recipeDirectory,
  RUN_STEPS,
  writeRecipeAtomically,
  type PastStepReceipt,
  type ProposalRunStep,
  type RunStep,
} from './neon106/run-storage.ts';
import { readNativeStageLedger } from './neon106/native-run-stages.ts';
export { advanceNativeStage } from './neon106/native-stage-executor.ts';
export {
  inspectNativeImageQc,
  inspectNativeStages,
  inspectNativeTocAndFolios,
  inspectThreeWayRevision,
} from './neon106/native-stage-inspector.ts';
import {
  buildCompletedOutputStop,
  buildNativeStageStop,
  checkConfirmedLayoutAndImages,
  checkPlanAndSourceReadiness,
  checkRequestQueues,
  collectAppliedReceipts,
  finalizeComposeOffer,
  isPlanVersionValid,
  makeOfferResult,
  makeStopResult,
  resolveRunLayout,
  reviewPendingManuscripts,
  tryBindingOrRevisionStep,
  type LayoutRef,
  type PlanScopeKey,
  type StepResult,
} from './neon106/run-step-helpers.ts';
import {
  applyImageFramePins,
  applyLayoutChange,
  assertAdjustmentPlanReady,
  assertNoActiveNativeStage,
  classifyReceiptResolution,
  replayAdjustmentHistory,
  validateCompletedDelivery,
  type ReplayedRunState,
} from './neon106/run-adjustment-helpers.ts';

const template = LayoutSelection.pick({ layoutFileId: true, layoutSha256: true });
export const Recipe = z.object({
  requestKey: z.string().uuid(),
  parentRunRef: ProposalHash.optional(),
  intake: z.object({
    receipts: z.array(ProposalHash).min(1).max(10),
    digest: ProposalHash,
    deferredImages: z
      .array(z.object({ sourceSha256: ProposalHash, reason: z.enum(['reference-only', 'alternate', 'not-for-this-issue']) }).strict())
      .max(400),
  }).strict().optional(),
  source: z.discriminatedUnion('kind', [
    IssueKey.extend({ kind: z.literal('existing') }),
    IssueDraft.extend({ kind: z.literal('new') }),
  ]),
  layout: template.optional(),
  references: TemplateComparison.shape.references.optional(),
  policy: PagePolicy.optional(),
  nativeWordStructures: z.literal(true).optional(),
  allowDraftFontWarnings: z.literal(true).optional(),
  excludedStories: z.array(ProposalHash).max(200).default([]),
  images: ImageBatch.pick({ sources: true, allowedFrames: true, minimumPpi: true, maximumEmptyPercent: true }).optional(),
  styleHistory: StyleHistory.optional(),
  styleProfile: ReusableStyleProfile.optional(),
  overrides: AutomaticStyles.shape.overrides,
}).strict();
type RecipeData = z.infer<typeof Recipe>;
const Saved = z.object({ format: z.literal(1), recipe: Recipe, created: z.number().int().positive() }).strict();
export const RunSelection = z.object({ projectId: ProposalId, runRef: ProposalHash }).strict();
type Selection = z.infer<typeof RunSelection>;
type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type PolicyRules = ReturnType<typeof PagePolicy.parse>;

export async function savedRecipe(root: string, selection: Selection) {
  return readSavedRecipeFile(root, selection, Saved);
}

function validateNewRecipeSource(ctx: {
  repo: ProjectRepository;
  projectId: string;
  source: Extract<RecipeData['source'], { kind: 'new' }>;
  images: RecipeData['images'];
}): void {
  const { repo, projectId, source, images } = ctx;
  const { plan } = buildIssueDraft(repo, { ...source, kind: 'create_issue' });
  if (images?.sources.some((s) => s.position > plan.articles.length)) {
    throw new IssueError('IMAGE_POSITION_UNAVAILABLE');
  }
  const duplicateNumber = repo.getProjectOverview(projectId)?.issuePlans.some(other => other.issueNumber === source.issueNumber);
  if (duplicateNumber || repo.getIssuePlan(plan.planId)) throw new IssueError('USE_EXISTING_PLAN');
  for (const item of plan.articles) sourceForPlan(repo, projectId, item.articleId);
}

function validateExistingRecipeSource(ctx: {
  repo: ProjectRepository;
  projectId: string;
  source: Extract<RecipeData['source'], { kind: 'existing' }>;
}): void {
  const { repo, projectId, source } = ctx;
  const plan = repo.getIssuePlan(source.planId);
  if (!plan || plan.isSampleData) throw new IssueError('STALE_PLAN_VERSION');
  if (plan.projectId !== projectId || plan.version !== source.expectedVersion) {
    throw new IssueError('STALE_PLAN_VERSION');
  }
}

function validateRecipeSource(ctx: { repo: ProjectRepository; projectId: string; recipe: RecipeData }): void {
  const { repo, projectId, recipe } = ctx;
  if (recipe.source.kind === 'new') {
    validateNewRecipeSource({ repo, projectId, source: recipe.source, images: recipe.images });
    return;
  }
  validateExistingRecipeSource({ repo, projectId, source: recipe.source });
}

async function hasExistingSavedRecipe(ctx: { root: string; selection: Selection }): Promise<boolean> {
  try {
    await savedRecipe(ctx.root, ctx.selection);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

function assertPinnedStyleProfile(recipe: RecipeData) {
  if (!recipe.styleProfile) return;
  if (recipe.styleHistory || recipe.overrides) throw new IssueError('REVIEW_STYLE_PROFILE');
  if (recipe.layout?.layoutSha256 !== recipe.styleProfile.layoutSha256) throw new IssueError('REVIEW_STYLE_PROFILE');
}

function assertSaveRecipePreconditions(ctx: { repo: ProjectRepository; recipe: RecipeData }): string {
  const { repo, recipe } = ctx;
  const projectId = recipe.source.projectId;
  if (repo.getProject(projectId)?.isSampleData !== false) throw new IssueError('REAL_PROJECT_REQUIRED');
  assertPinnedStyleProfile(recipe);
  if (!recipe.layout && !recipe.references) throw new IssueError('LAYOUT_OR_REFERENCES_REQUIRED');
  return projectId;
}

function verifyPlannedRecipeImages(ctx: {
  repo: ProjectRepository;
  projectId: string;
  images: RecipeData['images'];
}): void {
  const { repo, projectId, images } = ctx;
  for (const image of images?.sources ?? []) {
    plannedImageSource(repo, projectId, image.fileId, image.sourceSha256);
  }
}

// The immutable recipe is a cursor, never an approval. Live plan versions and proposal receipts determine progress.
export async function saveRecipe(
  root: string,
  repo: ProjectRepository,
  recipe: RecipeData,
  options?: { fenceToken?: WriterFenceToken },
) {
  assertWriterFenceToken(options?.fenceToken);
  const projectId = assertSaveRecipePreconditions({ repo, recipe });
  if (recipe.policy?.fixedPageAssets?.length) resolveFixedPageAssets(repo, projectId, recipe.policy);
  const runRef = fingerprint(recipe);
  const folder = await recipeDirectory(root);
  const name = path.join(folder, runRef + '.json');
  if (await hasExistingSavedRecipe({ root, selection: { projectId, runRef } })) {
    return { projectId, runRef, existing: true };
  }
  validateRecipeSource({ repo, projectId, recipe });
  verifyPlannedRecipeImages({ repo, projectId, images: recipe.images });
  const bytes = Buffer.from(JSON.stringify({ format: 1, recipe, created: Date.now() }));
  await writeRecipeAtomically(folder, name, bytes, options);
  await savedRecipe(root, { projectId, runRef });
  return { projectId, runRef, existing: false };
}

function tryOfferNewIssue(
  repo: ProjectRepository,
  recipe: RecipeData,
  selection: Selection,
  creation: ProposalReceipt | undefined,
): StepResult | null {
  if (recipe.source.kind !== 'new' || creation) return null;
  const action = { ...recipe.source, kind: 'create_issue' as const };
  const draft = buildIssueDraft(repo, action);
  if (repo.getIssuePlan(draft.plan.planId)) return makeStopResult(selection, 'existing-issue-requires-selection');
  return makeOfferResult(selection, action, {
    articles: draft.plan.articles.length,
    minPages: draft.minPages,
    maxPages: draft.maxPages,
  });
}

function resolvePlanVersion(ctx: { recipe: RecipeData; receipts: Map<ProposalRunStep, ProposalReceipt> }): number {
  const { recipe, receipts } = ctx;
  return (
    receipts.get('plan_images')?.planVersion ??
    receipts.get('bind_stories')?.planVersion ??
    (recipe.source.kind === 'existing' ? recipe.source.expectedVersion : 1)
  );
}

function resolvePlanKeyAndRecord(ctx: {
  repo: ProjectRepository;
  recipe: RecipeData;
  selection: Selection;
  receipts: Map<ProposalRunStep, ProposalReceipt>;
}): { key: PlanScopeKey; plan: IssuePlan; stopResult: null } | { key: null; plan: null; stopResult: StepResult } {
  const { repo, recipe, selection, receipts } = ctx;
  const creation = receipts.get('create_issue');
  const planId = recipe.source.kind === 'existing' ? recipe.source.planId : creation?.planId;
  if (!planId) throw new IssueError('PLAN_REQUIRED');
  const version = resolvePlanVersion({ recipe, receipts });
  const key: PlanScopeKey = { projectId: selection.projectId, planId, expectedVersion: version };
  const plan = repo.getIssuePlan(planId);
  if (!isPlanVersionValid(plan, key, receipts)) {
    return { key: null, plan: null, stopResult: makeStopResult(selection, 'review-new-plan-version', { planId }) };
  }
  return { key, plan, stopResult: null };
}

async function checkPreLayoutReadiness(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  selection: Selection;
  key: PlanScopeKey;
  recipe: RecipeData;
  receipts: Map<ProposalRunStep, ProposalReceipt>;
  rules: PolicyRules;
}): Promise<StepResult | null> {
  const { repo, plan, selection, key, recipe, receipts, rules } = ctx;
  if (recipe.nativeWordStructures) {
    const finding = await checkNativeWordLayoutSources(repo, plan);
    if (finding) return makeStopResult(selection, 'review-word-transfer', {
      ...key, ...finding, next: 'inspect_word_objects',
    });
  }
  const readinessStop = checkPlanAndSourceReadiness({
    repo, plan, selection, key, rules, nativeSourcesVerified: recipe.nativeWordStructures,
  });
  if (readinessStop) return readinessStop;
  if (recipe.nativeWordStructures) return null;
  if (receipts.has('bind_stories') || receipts.has('plan_images')) return null;
  return reviewPendingManuscripts({
    repo,
    plan,
    selection,
    key,
    typography: recipe.overrides?.templateTypography,
  });
}

type LayoutRunContext = {
  root: string;
  repo: ProjectRepository;
  plan: IssuePlan;
  selection: Selection;
  key: PlanScopeKey;
  recipe: RecipeData;
  receipts: Map<ProposalRunStep, ProposalReceipt>;
  rules: PolicyRules;
  automaticLocal: boolean;
};

function styleReviewStop(selection: Selection, selected: PlanScopeKey & LayoutRef, error: NativeWordStyleReview) {
  const profile = error.reason === 'profile-changed';
  const history = profile || error.reason === 'unresolved-history';
  return makeStopResult(selection, profile ? 'review-style-profile' : 'review-style-conflicts', {
    ...selected, conflicts: [{ reason: error.reason, sourceRef: error.sourceRef, position: error.position }],
    next: history ? 'preview_issue_style_history' : 'inspect_manuscript_styles',
    nativeLayoutVerified: false,
  });
}

async function boundWordStep(ctx: LayoutRunContext, selected: PlanScopeKey & LayoutRef): Promise<StepResult> {
  const { root, repo, plan, selection, key, recipe, automaticLocal } = ctx;
  try {
    const layout = await resolveNativeWordLayout(root, repo, selection, plan);
    if (!layout || layout.idmlSourceFileId !== selected.layoutFileId) throw new IssueError('NATIVE_WORD_LAYOUT_BINDING_REQUIRED');
    return buildNativeStageStop({
      root, selection, key, plan, automaticLocal,
      compositionId: layout.compositionId,
      derivativeSha256: layout.derivativeSha256,
      details: {
        ...selected,
        inputKind: layout.inputKind,
        styleProfileDigest: layout.styles.profileDigest,
        deferredImages: recipe.intake?.deferredImages.length ?? 0,
      },
    });
  } catch (error) {
    if (!(error instanceof NativeWordStyleReview)) throw error;
    return styleReviewStop(selection, selected, error);
  }
}

async function advanceWithLayout(ctx: LayoutRunContext): Promise<StepResult> {
  const { root, repo, plan, selection, key, recipe, receipts, rules } = ctx;
  const { layout, stopResult: layoutStop } = await resolveRunLayout({
    root,
    repo,
    selection,
    key,
    binding: receipts.get('bind_stories'),
    recipeLayout: recipe.layout,
    references: recipe.references,
  });
  if (layoutStop || !layout) return layoutStop!;

  const selected = { ...key, ...layout };
  const { report } = loadLayout(repo, selected);
  const exceedsPages =
    report.counts.pages > plan.targetPageBudget ||
    rules.reservedPages.some((p) => p > report.counts.pages);
  if (exceedsPages) {
    return makeStopResult(selection, 'review-template-pages', selected);
  }

  const bindingResult = tryBindingOrRevisionStep({
    repo,
    plan,
    report,
    selection,
    selected,
    receipts,
    rules,
    excludedStories: recipe.excludedStories,
    hasRecipeImages: Boolean(recipe.images),
  });
  if (bindingResult) return bindingResult;

  const layoutAndImageResult = checkConfirmedLayoutAndImages({
    repo,
    plan,
    report,
    selection,
    selected,
    receipts,
    rules,
    recipeImages: recipe.images,
  });
  if (layoutAndImageResult) return layoutAndImageResult;

  return offerPreparedLayout(ctx, selected);
}

function offerPreparedLayout(ctx: LayoutRunContext, selected: PlanScopeKey & LayoutRef) {
  const { recipe, root, repo, selection } = ctx;
  if (recipe.nativeWordStructures) return boundWordStep(ctx, selected);

  return finalizeComposeOffer({
    root,
    repo,
    selection,
    selected,
    styleHistoryInput: recipe.styleProfile?.history ?? recipe.styleHistory,
    expectedStyleProfile:recipe.styleProfile?.digest,
    recipeOverrides: recipe.overrides,
  });
}

async function collectPreStepState(ctx: {
  root: string;
  repo: ProjectRepository;
  selection: Selection;
  recipe: RecipeData;
}) {
  const { root, repo, selection, recipe } = ctx;
  const { receipts, stopResult: receiptStop } = await collectAppliedReceipts(root, selection);
  if (receiptStop) return { receipts, stopResult: receiptStop };

  const queueStop = await checkRequestQueues(root, selection);
  if (queueStop) return { receipts, stopResult: queueStop };

  const createOffer = tryOfferNewIssue(repo, recipe, selection, receipts.get('create_issue'));
  if (createOffer) return { receipts, stopResult: createOffer };

  return { receipts, stopResult: null };
}

async function advanceResolvedPlan(ctx: {
  root: string;
  repo: ProjectRepository;
  selection: Selection;
  recipe: RecipeData;
  receipts: Map<ProposalRunStep, ProposalReceipt>;
  key: PlanScopeKey;
  plan: IssuePlan;
  automaticLocal: boolean;
}): Promise<StepResult> {
  const { root, repo, selection, recipe, receipts, key, plan, automaticLocal } = ctx;
  const output = receipts.get('compose_idml');
  if (output?.compositionId) {
    return buildCompletedOutputStop({
      root,
      repo,
      selection,
      key,
      plan,
      output,
      deferredImagesCount: recipe.intake?.deferredImages.length ?? 0,
      automaticLocal,
    });
  }

  const rules = recipe.policy ?? PagePolicy.parse({});
  const readinessStop = await checkPreLayoutReadiness({ repo, plan, selection, key, recipe, receipts, rules });
  if (readinessStop) return readinessStop;

  return advanceWithLayout({ root, repo, plan, selection, key, recipe, receipts, rules, automaticLocal });
}

export async function nextRunStep(
  root: string,
  repo: ProjectRepository,
  selection: Selection,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
) {
  const automaticLocal = (await localDraftWriterRunning(root)) || isExplicitAutoLocalMode(env);
  const step = await computeRunStep(root, repo, selection, automaticLocal);
  if (step.proposal && automaticLocal) {
    step.view.requiresPairedEditor = false;
    step.view.automaticLocal = true;
  }
  return step;
}

async function computeRunStep(
  root: string,
  repo: ProjectRepository,
  selection: Selection,
  automaticLocal: boolean,
) {
  const recipe = await savedRecipe(root, selection);
  if (repo.getProject(selection.projectId)?.isSampleData !== false) throw new IssueError('REAL_PROJECT_REQUIRED');

  const preStep = await collectPreStepState({ root, repo, selection, recipe });
  if (preStep.stopResult) return preStep.stopResult;

  const resolved = resolvePlanKeyAndRecord({ repo, recipe, selection, receipts: preStep.receipts });
  if (resolved.stopResult) return resolved.stopResult;

  return advanceResolvedPlan({
    root,
    repo,
    selection,
    recipe,
    receipts: preStep.receipts,
    key: resolved.key,
    plan: resolved.plan,
    automaticLocal,
  });
}

async function collectRecipeRefs(ctx: { root: string; after?: string }): Promise<string[]> {
  const { root, after } = ctx;
  const { opendir } = await import('node:fs/promises');
  const dir = await opendir(await recipeDirectory(root));
  const refs: string[] = [];
  for await (const entry of dir) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    const ref = entry.name.slice(0, 64);
    if (after && ref <= after) continue;
    refs.push(ref);
    if (refs.length > 32) {
      refs.sort();
      refs.pop();
    }
  }
  return refs.sort();
}

async function readRunSummary(ctx: { root: string; selection: Selection }) {
  const { root, selection } = ctx;
  try {
    const r = await savedRecipe(root, selection);
    const sourceMeta = r.source.kind === 'new' ? { untrustedNumber: r.source.issueNumber } : { planId: r.source.planId };
    return {
      runRef: selection.runRef,
      source: r.source.kind,
      ...sourceMeta,
      referenceCount: r.references?.length ?? 0,
      images: r.images?.sources.length ?? 0,
    };
  } catch {
    /* No cross-publication data from inaccessible, corrupt or unrelated recipes. */
    return null;
  }
}

export async function listRuns(root: string, projectId: string, after?: string) {
  const refs = await collectRecipeRefs({ root, after });
  const rows = [];
  for (const runRef of refs) {
    const summary = await readRunSummary({ root, selection: { projectId, runRef } });
    if (summary) rows.push(summary);
  }
  return { items: rows, nextCursor: refs.length === 32 ? refs.at(-1) : null };
}

export const RunAdjustment = RunSelection.extend({
  requestKey: z.string().uuid(),
  planId: IssueKey.shape.planId,
  expectedVersion: IssueKey.shape.expectedVersion,
  changes: z.object({
    layout: template.optional(),
    policy: PagePolicy.optional(),
    excludedStories: Recipe.shape.excludedStories.optional(),
    styleHistory: StyleHistory.nullable().optional(),
    styleProfile:ReusableStyleProfile.nullable().optional(),
    overrides: Recipe.shape.overrides,
    imageFrames: z.object({
      allowedFrames: ImageBatch.shape.allowedFrames,
      pinned: z.array(z.object({ sourceSha256: ProposalHash, frameRef: ProposalHash }).strict()).max(40).default([]),
    }).strict().optional(),
    imageLimits: ImageBatch.pick({ minimumPpi: true, maximumEmptyPercent: true }).optional(),
  }).strict(),
});
type AdjustmentChanges = z.infer<typeof RunAdjustment>['changes'];

function applyAdjustmentChanges(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  source: { kind: 'existing'; projectId: string; planId: string; expectedVersion: number };
  replayed: ReplayedRunState<RecipeData['images']>;
  changes: AdjustmentChanges;
}): { layout: LayoutRef | undefined; images: RecipeData['images'] } {
  const { repo, plan, source, replayed, changes } = ctx;
  const layout = changes.layout ? applyLayoutChange(repo, plan, source, changes.layout) : replayed.layout;
  let images = changes.imageFrames ? applyImageFramePins(replayed.images, changes.imageFrames) : replayed.images;
  if (changes.imageLimits) {
    if (!images) throw new IssueError('NO_PENDING_IMAGES');
    images = { ...images, ...changes.imageLimits };
  }
  return { layout, images };
}

function buildAdjustedRecipe(ctx: {
  original: RecipeData;
  runRef: string;
  requestKey: string;
  source: { kind: 'existing'; projectId: string; planId: string; expectedVersion: number };
  layout: LayoutRef | undefined;
  images: RecipeData['images'];
  policy: RecipeData['policy'];
  changes: AdjustmentChanges;
}): RecipeData {
  const { original, runRef, requestKey, source, layout, images, policy, changes } = ctx;
  const styleProfile=changes.styleProfile===null?undefined:changes.styleProfile??original.styleProfile;
  const styleHistory = changes.styleHistory === null ? undefined : changes.styleHistory ?? original.styleHistory;
  return Recipe.parse({
    ...original,
    parentRunRef: runRef,
    requestKey,
    source,
    layout,
    images,
    policy,
    styleHistory,
    styleProfile,
    overrides: changes.overrides ?? original.overrides,
    excludedStories: changes.excludedStories ?? original.excludedStories,
  });
}

// An amendment is a new immutable recipe. It neither edits the plan nor acknowledges an uncertain write.
export async function previewAdjustment(root: string, repo: ProjectRepository, input: z.infer<typeof RunAdjustment>) {
  const { projectId, runRef, planId, expectedVersion, changes, requestKey } = input;
  const selection = { projectId, runRef };
  const original = await savedRecipe(root, selection);
  if (requestKey === original.requestKey) throw new IssueError('NEW_REQUEST_KEY_REQUIRED');
  await assertNoActiveNativeStage(root, selection);

  const prior = original.source;
  const replayed = await replayAdjustmentHistory({
    root,
    selection,
    planId,
    initial: {
      base: prior.kind === 'existing' ? prior.planId : undefined,
      version: prior.kind === 'existing' ? prior.expectedVersion : 1,
      layout: original.layout,
      images: original.images,
    },
  });

  const plan = await assertAdjustmentPlanReady({
    root,
    repo,
    projectId,
    planId,
    expectedVersion,
    replayedBase: replayed.base,
    replayedVersion: replayed.version,
  });
  const source = { kind: 'existing' as const, projectId, planId, expectedVersion };
  const { layout, images } = applyAdjustmentChanges({ repo, plan, source, replayed, changes });
  const policy = changes.policy ?? original.policy;
  const schedule = planPages(plan, policy ?? PagePolicy.parse({}));
  const recipe = buildAdjustedRecipe({ original, runRef, requestKey, source, layout, images, policy, changes });
  const digest = fingerprint([recipe, plan, replayed.history]);
  return {
    recipe,
    view: {
      projectId,
      planId,
      expectedVersion,
      parentRunRef: runRef,
      expectedDigest: digest,
      history: replayed.history,
      pendingImages: images?.sources.length ?? 0,
      changedFields: Object.keys(changes),
      conflicts: schedule.conflicts.slice(0, 8),
      scheduleComplete: schedule.complete,
      priorRecipePreserved: true,
      approvalTransferred: false,
      proposalSubmitted: false,
    },
  };
}

function isAppliedComposeReceipt(
  output: PastStepReceipt | null,
  selection: Selection,
): output is ProposalReceipt & {
  state: 'applied';
  compositionId: string;
  planId: string;
  planVersion: number;
  derivativeSha256: string;
} {
  if (output?.state !== 'applied' || output.projectId !== selection.projectId) return false;
  return Boolean(output.compositionId && output.planId && output.planVersion && output.derivativeSha256);
}

export async function completedRun(root: string, repo: ProjectRepository, selection: Selection) {
  const recipe = await savedRecipe(root, selection);
  const output = await lookupPastStep(root, selection, 'compose_idml');
  if (!isAppliedComposeReceipt(output, selection)) {
    throw new IssueError('APPLIED_COMPOSITION_REQUIRED');
  }

  const { action } = await loadProposal(root, output.requestId);
  const plan = validateCompletedDelivery({
    action,
    output,
    plan: repo.getIssuePlan(output.planId),
    record: repo.getIssueComposition(output.compositionId),
    projectId: selection.projectId,
  });
  return {
    plan,
    policy: recipe.policy ?? PagePolicy.parse({}),
    deferredImages: recipe.intake?.deferredImages.length ?? 0,
    minimumPpi: recipe.images?.minimumPpi ?? 300,
    selection: {
      projectId: plan.projectId,
      planId: plan.planId,
      expectedVersion: plan.version,
      compositionId: output.compositionId,
      derivativeSha256: output.derivativeSha256,
    },
  };
}

function formatHistoryItem(ctx: {
  stage: RunStep;
  created: number;
  receipt: PastStepReceipt;
  action: Awaited<ReturnType<typeof loadProposal>>['action'];
  resolution: ReturnType<typeof classifyReceiptResolution>;
}) {
  const { stage, created, receipt, action, resolution } = ctx;
  return {
    stage,
    created,
    requestId: receipt.requestId,
    state: receipt.state,
    resolution,
    expiresAt: receipt.state === 'pending' ? created + lifetime : undefined,
    beforeVersion: 'expectedVersion' in action ? action.expectedVersion : undefined,
    planId: 'planId' in receipt ? receipt.planId : undefined,
    afterVersion: 'planVersion' in receipt ? receipt.planVersion : undefined,
    compositionId: 'compositionId' in receipt ? receipt.compositionId : undefined,
  };
}

async function buildHistoryItem(ctx: { root: string; selection: Selection; stage: ProposalRunStep }) {
  const { root, selection, stage } = ctx;
  const receipt = await lookupPastStep(root, selection, stage);
  if (!receipt) return null;
  const { created, action } = await loadProposal(root, receipt.requestId);
  if (action.kind !== stage) throw new IssueError('REQUEST_SCOPE_CHANGED');
  const resolution = classifyReceiptResolution(receipt.state);
  const item = formatHistoryItem({ stage, created, receipt, action, resolution });
  return { item, blocked: resolution !== 'recorded' };
}

// History remains available even if the active plan has moved on or a document was relocated.
export async function runHistory(root: string, selection: Selection) {
  const recipe = await savedRecipe(root, selection);
  const items: Array<Record<string, unknown>> = [];
  let blocked = false;
  for (const stage of PROPOSAL_RUN_STEPS) {
    const entry = await buildHistoryItem({ root, selection, stage });
    if (!entry) continue;
    if (entry.blocked) blocked = true;
    items.push(entry.item);
  }
  const native = await nativeHistory(root, selection);
  items.push(...native.items);
  blocked ||= native.blocked;
  return {
    ...selection,
    parentRunRef: recipe.parentRunRef,
    supportedSteps: [...RUN_STEPS],
    items,
    blocked,
    next: blocked ? 'inspect-request-outcome' : 'resume_issue_run',
    historyOnly: true,
    publicationApproved: false,
  };
}

async function nativeHistory(root: string, selection: Selection) {
  const items: Array<Record<string, unknown>> = [];
  let blocked = false;
  const nativeLedger = await readNativeStageLedger(root, selection);
  if (nativeLedger) {
    for (const stage of NATIVE_RUN_STEPS) {
      const rec = nativeLedger.stages[stage];
      if (!rec) continue;
      const isBlocked = ['running', 'reconciliation-required', 'failed'].includes(rec.status);
      if (isBlocked) blocked = true;
      items.push({
        stage,
        created: Date.parse(rec.updatedAt) || 0,
        state: rec.status,
        resolution: isBlocked ? 'reconcile-native-stage' : 'recorded',
        planId: nativeLedger.planId,
        afterVersion: nativeLedger.planVersion,
        compositionId: nativeLedger.compositionId,
        documentId: rec.documentId,
        derivativeInddSha256: rec.derivativeInddSha256,
        pdfProofSha256: rec.pdfProofSha256,
        errorCode: rec.errorCode,
        reason: rec.reason,
      });
    }
  }
  return { items, blocked };
}
