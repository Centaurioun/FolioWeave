import type { z } from 'zod';
import type {
  ProposalAction,
  ProposalReceipt,
} from '../../../../packages/contracts/src/agent-proposals.ts';
import { isIssueCompositionRecordComplete } from '../../../../packages/contracts/src/index.ts';
import {
  fingerprint,
  interruptedRequests,
  loadProposal,
  pendingProposals,
} from '../../agent-proposal-store.ts';
import { loadLayout } from '../../agent-layout.ts';
import { imagePlanState, imageTargets, plannedImageSource } from '../../issue-image-plan.ts';
import { rankIssueTemplates, TemplateComparison } from '../../issue-template-ranking.ts';
import { reviewIssueSources } from '../../issue-source-review.ts';
import { reviewSectionPages } from '../../section-page-review.ts';
import type { ProjectRepository } from '../../repository.ts';
import { contentLedger } from '../content.ts';
import { imageBatch, orderedLayout, styleDraft } from '../drafts.ts';
import { IssueError } from '../issue.ts';
import { manuscriptWindow } from '../manuscripts.ts';
import { PagePolicy, planPages } from '../pages.ts';
import { revisionReuse } from '../revision-reuse.ts';
import { styleConsensus } from '../style-consensus.ts';
import {
  computeStepKey,
  lookupPastStep,
  PROPOSAL_RUN_STEPS,
  type ProposalRunStep,
  type RunSelectionData,
} from './run-storage.ts';
import {
  readNativeStageLedger,
  resolveNextNativeStageFromLedger,
} from './native-run-stages.ts';
import { computeNativeStageDigest } from './native-stage-executor.ts';

export type StepResult =
  | { view: Record<string, unknown>; proposal: null }
  | {
      view: Record<string, unknown>;
      proposal: { action: ProposalAction; key: string; expectedDigest: string };
    };

export type PlanScopeKey = {
  projectId: string;
  planId: string;
  expectedVersion: number;
};

export type LayoutRef = {
  layoutFileId: string;
  layoutSha256: string;
};

export type SelectedLayoutScope = PlanScopeKey & LayoutRef;
type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type LayoutReport = ReturnType<typeof loadLayout>['report'];
type PolicyRules = ReturnType<typeof PagePolicy.parse>;
type RecipeImages = Omit<Parameters<typeof imageBatch>[1], keyof SelectedLayoutScope>;

export function makeStopResult(
  selection: RunSelectionData,
  reason: string,
  details: Record<string, unknown> = {},
): StepResult {
  return {
    view: { ...selection, reason, ...details, readyToPropose: false, publicationApproved: false },
    proposal: null,
  };
}

export function makeOfferResult(
  selection: RunSelectionData,
  action: ProposalAction,
  details: Record<string, unknown>,
): StepResult {
  const key = computeStepKey(selection.runRef, action.kind);
  const expectedDigest = fingerprint([key, action]);
  return {
    view: {
      ...selection,
      ...details,
      stage: action.kind,
      expectedDigest,
      readyToPropose: true,
      requiresPairedEditor: true,
      publicationApproved: false,
    },
    proposal: { action, key, expectedDigest },
  };
}

export async function collectAppliedReceipts(
  root: string,
  selection: RunSelectionData,
): Promise<{ receipts: Map<ProposalRunStep, ProposalReceipt>; stopResult: StepResult | null }> {
  const receipts = new Map<ProposalRunStep, ProposalReceipt>();
  for (const kind of PROPOSAL_RUN_STEPS) {
    const receipt = await lookupPastStep(root, selection, kind);
    if (!receipt) continue;
    if (receipt.state !== 'applied') {
      const reason = receipt.state === 'pending' ? 'await-editor' : 'reconcile-request';
      return {
        receipts,
        stopResult: makeStopResult(selection, reason, { stage: kind, requestId: receipt.requestId, state: receipt.state }),
      };
    }
    if (receipt.projectId !== selection.projectId || !receipt.planId) {
      throw new IssueError('INCOMPLETE_RECEIPT');
    }
    receipts.set(kind, receipt);
  }
  return { receipts, stopResult: null };
}

export async function checkRequestQueues(
  root: string,
  selection: RunSelectionData,
): Promise<StepResult | null> {
  let cursor: string | undefined;
  for (let i = 0; i < 12; i++) {
    const batch = await interruptedRequests(root, selection.projectId, cursor);
    if (batch.items.length) {
      return makeStopResult(selection, 'reconcile-request', { requestId: batch.items[0].requestId });
    }
    if (!batch.nextCursor) break;
    cursor = batch.nextCursor;
    if (i === 11) return makeStopResult(selection, 'inspect-request-history', { cursor });
  }
  const nativeLedger = await readNativeStageLedger(root, selection);
  const blockedStageEntry = Object.entries(nativeLedger?.stages ?? {}).find(
    ([, rec]) => rec && (rec.status === 'running' || rec.status === 'reconciliation-required'),
  );
  if (blockedStageEntry) {
    const [blockedStage, blockedRec] = blockedStageEntry;
    return makeStopResult(selection, 'reconcile-native-stage', {
      stage: blockedStage,
      state: blockedRec!.status,
      errorCode: blockedRec!.errorCode,
      stageReason: blockedRec!.reason,
      readyForNativeStage: false,
      next: 'inspect_native_stages',
    });
  }
  const queue = await pendingProposals(root);
  if (queue.length === 32) return makeStopResult(selection, 'review-pending-queue');
  const pending = queue.filter(
    (r) => 'projectId' in r.proposal.action && r.proposal.action.projectId === selection.projectId,
  );
  if (pending.length) return makeStopResult(selection, 'await-editor', { requestId: pending[0].requestId });
  return null;
}

export function isPlanVersionValid(
  plan: ReturnType<ProjectRepository['getIssuePlan']>,
  key: PlanScopeKey,
  receipts: Map<ProposalRunStep, ProposalReceipt>,
): plan is IssuePlan {
  if (!plan || plan.isSampleData) return false;
  if (plan.projectId !== key.projectId || plan.version !== key.expectedVersion) return false;
  return ![...receipts.values()].some((r) => r.planId !== key.planId);
}

function isCompositionRecordConsistent(
  record: ReturnType<ProjectRepository['getIssueComposition']>,
  key: PlanScopeKey,
  output: ProposalReceipt,
): boolean {
  if (!isIssueCompositionRecordComplete(record) || !record.derivativeSha256) return false;
  if (record.projectId !== key.projectId || record.planId !== key.planId) return false;
  return record.planVersion === key.expectedVersion && record.derivativeSha256 === output.derivativeSha256;
}

export async function buildCompletedOutputStop(ctx: {
  root: string;
  repo: ProjectRepository;
  selection: RunSelectionData;
  key: PlanScopeKey;
  plan: IssuePlan;
  output: ProposalReceipt;
  deferredImagesCount: number;
  automaticLocal?: boolean;
}): Promise<StepResult> {
  const { root, repo, selection, key, plan, output, deferredImagesCount, automaticLocal } = ctx;
  const record = repo.getIssueComposition(output.compositionId!);
  if (!isCompositionRecordConsistent(record, key, output)) {
    return makeStopResult(selection, 'reconcile-output', key);
  }
  const derivativeSha256 = record!.derivativeSha256!;
  const compositionId = record!.compositionId;
  let ledger;
  try {
    ledger = await contentLedger(root, repo, { ...key, compositionId, derivativeSha256, offset: 0 });
  } catch {
    return makeStopResult(selection, 'review-editorial-integrity', {
      ...key,
      compositionId,
      derivativeSha256,
      next: 'get_issue_content_ledger',
    });
  }
  const nativeLedger = await readNativeStageLedger(root, selection, {
    planId: key.planId,
    planVersion: key.expectedVersion,
    compositionId,
    derivativeSha256,
  });
  const nextNativeStage = resolveNextNativeStageFromLedger({
    ledger: nativeLedger,
    requiresThreeWayRevision: plan.derivedFrom?.purpose === 'manuscript-revision',
  });
  const baseDetails = {
    ...key,
    editorial: {
      paragraphs: ledger.paragraphs,
      sourceRuns: ledger.sourceRuns,
      scope: ledger.scope,
      proofOfVisibleText: false,
    },
    deferredImages: deferredImagesCount,
    compositionId,
    derivativeSha256,
    reviewFragment: '#fw-review=' + record!.requestDigest + '.' + derivativeSha256,
    nativeStages: Object.fromEntries(
      Object.entries(nativeLedger?.stages ?? {}).map(([k, v]) => [k, v?.status ?? 'pending']),
    ),
  };
  const blockedStageEntry = Object.entries(nativeLedger?.stages ?? {}).find(
    ([, rec]) => rec && (rec.status === 'running' || rec.status === 'reconciliation-required'),
  );
  if (blockedStageEntry) {
    const [blockedStage, blockedRec] = blockedStageEntry;
    return makeStopResult(selection, 'reconcile-native-stage', {
      ...baseDetails,
      stage: blockedStage,
      state: blockedRec!.status,
      errorCode: blockedRec!.errorCode,
      stageReason: blockedRec!.reason,
      readyForNativeStage: false,
      next: 'inspect_native_stages',
    });
  }
  if (!nextNativeStage) {
    return makeStopResult(selection, 'native-workflow-complete', {
      ...baseDetails,
      readyForNativeStage: false,
      nativeLayoutVerified: Boolean(nativeLedger?.stages.native_proof_render?.status === 'completed'),
      tocConverged: Boolean(nativeLedger?.stages.native_toc_convergence?.tocConvergence?.converged),
      overset: nativeLedger?.stages.native_reflow?.oversetAfter ? 'overset-remaining' : 'measured-clear',
      derivativeInddSha256: nativeLedger?.stages.native_proof_render?.derivativeInddSha256,
      pdfProofSha256: nativeLedger?.stages.native_proof_render?.pdfProofSha256,
    });
  }
  const expectedDigest = computeNativeStageDigest({
    selection,
    plan,
    compositionId,
    derivativeSha256,
    stage: nextNativeStage,
    ledger: nativeLedger,
  });
  if (automaticLocal) {
    return makeStopResult(selection, 'native-stage-ready', {
      ...baseDetails,
      stage: nextNativeStage,
      expectedDigest,
      readyToPropose: true,
      readyForNativeStage: true,
      requiresPairedEditor: false,
      automaticLocal: true,
      nativeLayoutVerified: false,
      overset: 'not-measured',
    });
  }
  return makeStopResult(selection, 'paired-editor-native-review', {
    ...baseDetails,
    stage: nextNativeStage,
    nextStage: nextNativeStage,
    expectedDigest,
    readyForNativeStage: true,
    requiresPairedEditor: true,
    nativeLayoutVerified: false,
    overset: 'not-measured',
  });
}

function isManuscriptItemBlocked(
  item: { requiresSourceReview?: boolean; templateReview?: { spacers: number } | null },
  typography?: { spacerParagraphRef?: string },
): boolean {
  if (!item.requiresSourceReview) return false;
  if (!item.templateReview || !typography) return true;
  return item.templateReview.spacers > 0 && !typography.spacerParagraphRef;
}

export async function reviewPendingManuscripts(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  selection: RunSelectionData;
  key: PlanScopeKey;
  typography?: { spacerParagraphRef?: string };
}): Promise<StepResult | null> {
  const { repo, plan, selection, key, typography } = ctx;
  let snapshot: string | undefined;
  const held: number[] = [];
  const pending: number[] = [];
  const reviewed: number[] = [];
  let firstBlockedOffset = 0;

  for (let offset = 0; offset < plan.articles.length; offset += 4) {
    const window = await manuscriptWindow(repo, plan, offset, snapshot);
    snapshot = window.snapshot;
    const blocked = window.items.filter((a) => isManuscriptItemBlocked(a, typography));
    if (blocked.length && !pending.length) firstBlockedOffset = offset;
    held.push(...window.items.filter(row => row.editorHold).map(row => row.position));
    pending.push(...blocked.map(row => row.position));
    reviewed.push(...window.items.filter(row => !blocked.includes(row)).map(row => row.position));
  }
  // Finish independent checks without dropping held articles from the issue.
  if (!pending.length) return null;
  return makeStopResult(selection, 'review-sources', {
    ...key,
    next: 'review_issue_manuscripts',
    positions: pending.slice(0, 4),
    offset: firstBlockedOffset,
    expectedSnapshot: snapshot,
    heldForEditor: held.slice(0, 20),
    heldCount: held.length,
    pendingCount: pending.length,
    reviewedCount: reviewed.length,
    trackedChangesPolicy: 'hold-for-editor',
  });
}

export function checkPlanAndSourceReadiness(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  selection: RunSelectionData;
  key: PlanScopeKey;
  rules: PolicyRules;
}): StepResult | null {
  const { repo, plan, selection, key, rules } = ctx;
  const hasExistingComposition = repo
    .listIssueCompositions(key.projectId)
    .some((r) => 'planId' in r && r.planId === key.planId && r.planVersion === key.expectedVersion);
  if (plan.status === 'processing' || hasExistingComposition) {
    return makeStopResult(selection, 'inspect-existing-output', key);
  }
  const schedule = planPages(plan, rules);
  if (!schedule.complete) {
    return makeStopResult(selection, 'review-page-schedule', { ...key, conflicts: schedule.conflicts.slice(0, 8) });
  }
  const rows = reviewIssueSources(repo, plan);
  const hasCriticalFinding = rows.some((r) =>
    r.findings.some((f) => f === 'partial_import' || f === 'missing_or_changed_manuscript'),
  );
  if (hasCriticalFinding) return makeStopResult(selection, 'review-sources', key);
  return null;
}

function isApprovedLayoutConsistent(
  action: ProposalAction,
  planId: string,
  layout: LayoutRef | undefined,
  references: Array<{ fileId: string; sourceSha256: string }> | undefined,
): action is Extract<ProposalAction, { kind: 'bind_stories' }> {
  if (action.kind !== 'bind_stories' || action.planId !== planId) return false;
  if (layout) {
    return layout.layoutFileId === action.layoutFileId && layout.layoutSha256 === action.layoutSha256;
  }
  return Boolean(
    references?.some((r) => r.fileId === action.layoutFileId && r.sourceSha256 === action.layoutSha256),
  );
}

function pickUniqueBestTemplate(
  repo: ProjectRepository,
  key: PlanScopeKey,
  references: NonNullable<z.infer<typeof TemplateComparison>['references']>,
): LayoutRef | null {
  const result = rankIssueTemplates(repo, TemplateComparison.parse({ ...key, references }));
  const viable = result.items.filter(
    (row) => 'fileId' in row && !row.conflicts && !row.exceedsBudget && !row.unpaired,
  );
  const best = viable[0];
  if (!best || !('fileId' in best)) return null;
  const tied = viable
    .slice(1)
    .some((r) => 'fileId' in r && r.sharedSignals === best.sharedSignals && r.pageDistance === best.pageDistance);
  if (tied) return null;
  return { layoutFileId: best.fileId, layoutSha256: best.layoutSha256 };
}

export async function resolveRunLayout(ctx: {
  root: string;
  repo: ProjectRepository;
  selection: RunSelectionData;
  key: PlanScopeKey;
  binding: ProposalReceipt | undefined;
  recipeLayout: LayoutRef | undefined;
  references: z.infer<typeof TemplateComparison>['references'] | undefined;
}): Promise<{ layout: LayoutRef | null; stopResult: StepResult | null }> {
  const { root, repo, selection, key, binding, references } = ctx;
  let layout = ctx.recipeLayout;
  if (binding) {
    const { action } = await loadProposal(root, binding.requestId);
    if (!isApprovedLayoutConsistent(action, key.planId, layout, references)) {
      return { layout: null, stopResult: makeStopResult(selection, 'review-approved-layout', key) };
    }
    layout = { layoutFileId: action.layoutFileId, layoutSha256: action.layoutSha256 };
  }
  if (!layout && references) {
    layout = pickUniqueBestTemplate(repo, key, references) ?? undefined;
  }
  if (!layout) return { layout: null, stopResult: makeStopResult(selection, 'choose-template', key) };
  return { layout, stopResult: null };
}

function hasFixedStartMismatch(
  plan: IssuePlan,
  report: LayoutReport,
  fixedStarts: PolicyRules['fixedStarts'],
): boolean {
  const docPages = report.spreads.filter((s) => s.spreadType === 'document-spread').flatMap((s) => s.pages);
  return fixedStarts.some((pin) => {
    const item = plan.articles.find((a) => a.position === pin.position);
    const ids = new Set(
      report.textFrames
        .filter((f) => f.parentStoryId === item?.targetStoryId && f.isVisible)
        .map((f) => f.pageId),
    );
    return docPages.findIndex((p) => ids.has(p.pageId)) + 1 !== pin.page;
  });
}

function needsRevisionReuse(plan: IssuePlan, report: LayoutReport): boolean {
  if (plan.derivedFrom?.purpose !== 'manuscript-revision') return false;
  if (plan.articles.some((a) => a.bindingStatus === 'inferred')) return true;
  return Boolean(plan.plannedImages?.some((image) => !imagePlanState(plan, report, image)));
}

function tryRevisionReuseStep(ctx: {
  repo: ProjectRepository;
  selection: RunSelectionData;
  selected: SelectedLayoutScope;
  receipts: Map<ProposalRunStep, ProposalReceipt>;
  hasRecipeImages: boolean;
}): StepResult {
  const { repo, selection, selected, receipts, hasRecipeImages } = ctx;
  const reuse = revisionReuse(repo, selected);
  const proposal = reuse.proposal;
  const blocked = !proposal || receipts.has(proposal.kind) || (hasRecipeImages && proposal.kind === 'plan_images');
  if (blocked) return makeStopResult(selection, 'review-revision-manually', selected);
  return makeOfferResult(selection, proposal, {
    ...selected,
    review: 'preview_revision_reuse',
    assignments: proposal.assignments.length,
    changedArticles: reuse.rows.length,
    priorNativeApprovalCarried: false,
  });
}

export function tryBindingOrRevisionStep(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  report: LayoutReport;
  selection: RunSelectionData;
  selected: SelectedLayoutScope;
  receipts: Map<ProposalRunStep, ProposalReceipt>;
  rules: PolicyRules;
  excludedStories: string[];
  hasRecipeImages: boolean;
}): StepResult | null {
  const { repo, plan, report, selection, selected, receipts, rules, excludedStories, hasRecipeImages } = ctx;
  if (needsRevisionReuse(plan, report)) {
    return tryRevisionReuseStep({ repo, selection, selected, receipts, hasRecipeImages });
  }
  if (!plan.articles.some((a) => a.bindingStatus !== 'confirmed')) return null;
  if (receipts.has('bind_stories') || plan.articles.some((a) => a.bindingStatus === 'inferred')) {
    return makeStopResult(selection, 'confirm-bindings', selected);
  }
  const result = orderedLayout(repo, {
    ...selected,
    fixedStarts: rules.fixedStarts,
    reservedPages: rules.reservedPages,
    excludedStories,
  });
  if (!result.draft) {
    return makeStopResult(selection, 'assign-stories', {
      ...selected,
      unmatched: result.unmatched,
      conflicts: result.conflicts,
    });
  }
  return makeOfferResult(selection, { kind: 'bind_stories', ...result.draft }, {
    ...selected,
    assignments: result.draft.assignments.length,
    evidence: 'heuristic-unmeasured',
    review: 'preview_ordered_bindings',
  });
}

function hasSectionPageIssues(pages: ReturnType<typeof reviewSectionPages>): boolean {
  if (pages.collisions.length > 0 || pages.unassigned.length > 0) return true;
  return pages.checks.some((c) => c.findings.length > 0);
}

function offerRecipeImageBatch(
  repo: ProjectRepository,
  selection: RunSelectionData,
  selected: SelectedLayoutScope,
  recipeImages: RecipeImages,
): StepResult {
  const result = imageBatch(repo, { ...selected, ...recipeImages });
  if (!result.draft || !result.digest) {
    return makeStopResult(selection, 'review-images', {
      ...selected,
      unmatched: result.unmatched,
      items: result.rows.filter((r) => !r.match).slice(0, 8),
      next: 'list_image_replacement_options',
      adjust: 'preview_issue_adjustment',
    });
  }
  return makeOfferResult(selection, { kind: 'plan_images', ...result.draft, digest: result.digest }, {
    ...selected,
    images: result.rows.length,
    review: 'preview_issue_images',
  });
}

function isPlannedImageInvalid(
  repo: ProjectRepository,
  plan: IssuePlan,
  report: LayoutReport,
  frames: ReturnType<typeof imageTargets>,
  image: NonNullable<IssuePlan['plannedImages']>[number],
): boolean {
  const article = imagePlanState(plan, report, image);
  if (!article || !frames.has(image.frameRef)) return true;
  return repo.getArticle(article.articleId)?.sourceSha256 !== image.manuscriptSha256;
}

function verifyPlannedImages(
  repo: ProjectRepository,
  plan: IssuePlan,
  report: LayoutReport,
  selection: RunSelectionData,
  selected: SelectedLayoutScope,
): StepResult | null {
  const frames = imageTargets(report);
  for (const image of plan.plannedImages ?? []) {
    if (isPlannedImageInvalid(repo, plan, report, frames, image)) {
      return makeStopResult(selection, 'review-images', selected);
    }
    plannedImageSource(repo, plan.projectId, image.fileId, image.sourceSha256);
  }
  return null;
}

export function checkConfirmedLayoutAndImages(ctx: {
  repo: ProjectRepository;
  plan: IssuePlan;
  report: LayoutReport;
  selection: RunSelectionData;
  selected: SelectedLayoutScope;
  receipts: Map<ProposalRunStep, ProposalReceipt>;
  rules: PolicyRules;
  recipeImages: RecipeImages | undefined;
}): StepResult | null {
  const { repo, plan, report, selection, selected, receipts, rules, recipeImages } = ctx;
  const pages = reviewSectionPages(plan, report.fileId, report, rules.reservedPages);
  if (hasSectionPageIssues(pages)) {
    return makeStopResult(selection, 'review-frame-pages', selected);
  }
  if (hasFixedStartMismatch(plan, report, rules.fixedStarts)) {
    return makeStopResult(selection, 'review-fixed-starts', selected);
  }
  if (recipeImages && !receipts.has('plan_images')) {
    return offerRecipeImageBatch(repo, selection, selected, recipeImages);
  }
  return verifyPlannedImages(repo, plan, report, selection, selected);
}

export async function finalizeComposeOffer(ctx: {
  root: string;
  repo: ProjectRepository;
  selection: RunSelectionData;
  selected: SelectedLayoutScope;
  expectedStyleProfile?:string;
  styleHistoryInput: Parameters<typeof styleConsensus>[3] | undefined;
  recipeOverrides: Parameters<typeof styleConsensus>[4];
}): Promise<StepResult> {
  const { root, repo, selection, selected, styleHistoryInput, recipeOverrides } = ctx;
  const history = styleHistoryInput
    ? await styleConsensus(root, repo, selected, styleHistoryInput, recipeOverrides)
    : null;
  if(ctx.expectedStyleProfile && history?.profile?.digest!==ctx.expectedStyleProfile) {
    return makeStopResult(selection,'review-style-profile',{...selected,next:'preview_issue_style_history'});
  }
  if (history && !history.overrides) {
    return makeStopResult(selection, 'review-style-conflicts', {
      ...selected,
      conflicts: history.unresolved.slice(0, 8),
      total: history.unresolved.length,
      next: 'preview_issue_style_history',
    });
  }
  const prepared = await styleDraft(
    repo,
    { ...selected, overrides: history?.overrides ?? recipeOverrides },
    computeStepKey(selection.runRef, 'compose_idml'),
  );
  if (!prepared.prepared) {
    return makeStopResult(selection, 'review-word-transfer', {
      ...selected,
      exceptions: prepared.unresolved.slice(0, 10),
      missingEmphasis: prepared.missingEmphasis,
    });
  }
  const { draft, digest, review } = prepared.prepared;
  return makeOfferResult(selection, { kind: 'compose_idml', ...draft, digest }, {
    ...selected,
    articles: review.targets.length,
    fromPreviousIssues: history?.items.filter((row) => row.reason === 'consistent-history').length ?? 0,
    mappings: review.mappings.length,
    requiresTypographyConsent: Boolean(review.typography),
    templateRemainders: review.remainders,
    nativeLayoutVerified: false,
  });
}
