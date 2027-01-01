import { z } from 'zod';
import { IssueDraft, ProposalHash } from '../../../../packages/contracts/src/agent-proposals.ts';
import { sourceForPlan } from '../../agent-layout.ts';
import { buildIssueDraft } from '../../agent-proposal-actions.ts';
import { fingerprint, loadProposal, proposalStatus } from '../../agent-proposal-store.ts';
import { IssueError } from '../../production/issue.ts';
import type { NativeStageApprovalClaim } from '../../production/neon106/native-stage-authority.ts';
import { isTerminalCompletedStage } from '../../production/neon106/native-run-stages.ts';
import { isNativeRunStep, type RunStep } from '../../production/neon106/run-storage.ts';
import { advanceNativeStage, nextRunStep, Recipe, RunSelection, savedRecipe } from '../../production/run.ts';
import type { ProjectRepository } from '../../repository.ts';
import { bounded, nativeStageReply, sessionRunView } from '../production-responses.ts';
import type { registerAgentProposals } from '../agent-proposals.ts';
import { type NativeRunControls, nativeRecoveryTool } from './native-stage-input.ts';
import { automaticDraftMode } from '../standalone-auto-writer.ts';

export const ImportedIssueSchema = IssueDraft.omit({ manuscripts: true }).extend({
  importRequests: z.array(ProposalHash).min(1).max(10),
  defaultSection: IssueDraft.shape.manuscripts.element.shape.section,
  sections: z
    .array(
      z
        .object({
          sourceSha256: ProposalHash,
          section: IssueDraft.shape.manuscripts.element.shape.section,
        })
        .strict()
    )
    .max(100)
    .default([]),
  order: z.array(ProposalHash).min(1).max(100).optional(),
});

export type ImportedIssueInput = z.infer<typeof ImportedIssueSchema>;

type OverviewFile = NonNullable<
  ReturnType<ProjectRepository['getProjectOverview']>
>['files'][number];
type RunStepResult = Awaited<ReturnType<typeof nextRunStep>>;

interface AssetRef {
  fileId: string;
  sourceSha256: string;
}

interface CollectedImportAssets {
  sources: Map<string, string>;
  referenceOnly: Array<AssetRef & { kind: string }>;
  layouts: AssetRef[];
  images: AssetRef[];
}

interface ControlledIssueLoopParams {
  root: string;
  read: () => Promise<ProjectRepository>;
  submit: ReturnType<typeof registerAgentProposals>;
  selection: z.infer<typeof RunSelection>;
  expectedFirstDigest?: string;
  env: NodeJS.ProcessEnv;
  nativeControls: z.infer<typeof NativeRunControls>;
  allowedStages: ReadonlyArray<RunStep>;
  waitSeconds: number;
  maxProposals: number;
  signal: AbortSignal;
  nativeStageApproval?: Partial<NativeStageApprovalClaim>;
}

function isAppliedProjectImport(
  receipt: Awaited<ReturnType<typeof proposalStatus>>,
  action: Awaited<ReturnType<typeof loadProposal>>['action'],
  projectId: string
): action is Extract<Awaited<ReturnType<typeof loadProposal>>['action'], { kind: 'import_files' }> {
  if (receipt.state !== 'applied' || receipt.projectId !== projectId) return false;
  return action.kind === 'import_files' && action.projectId === projectId;
}

function recordNonDocxAsset(
  file: { fileId: string; sha256: string; kind: string },
  seenAssets: Set<string>,
  collected: CollectedImportAssets
): void {
  const ref: AssetRef = { fileId: file.fileId, sourceSha256: file.sha256 };
  if (seenAssets.has(file.sha256)) return;
  seenAssets.add(file.sha256);
  if (file.kind === 'idml') {
    collected.layouts.push(ref);
  } else if (file.kind === 'image') {
    collected.images.push(ref);
  } else {
    collected.referenceOnly.push({ ...ref, kind: file.kind });
  }
}

function recordImportedFile(
  repo: ProjectRepository,
  file: { fileId: string; sha256: string; kind: string },
  projectId: string,
  state: { seenAssets: Set<string>; collected: CollectedImportAssets }
): void {
  if (file.kind !== 'docx') {
    recordNonDocxAsset(file, state.seenAssets, state.collected);
    return;
  }
  if (state.collected.sources.has(file.sha256)) throw new IssueError('DUPLICATE_MANUSCRIPT');
  const article = repo.getArticleByFileId(file.fileId);
  if (!article || sourceForPlan(repo, projectId, article.articleId).file.fileId !== file.fileId) {
    throw new IssueError('SOURCE_CHANGED');
  }
  state.collected.sources.set(file.sha256, file.fileId);
}

function resolveUniqueImportedFile(
  files: ReadonlyArray<OverviewFile>,
  projectId: string,
  sha256: string
): OverviewFile {
  const matches = files.filter(
    (f) =>
      f.sha256 === sha256 &&
      f.projectId === projectId &&
      !f.isSampleData &&
      f.status === 'parsed'
  );
  if (matches.length !== 1) throw new IssueError('UNRESOLVED_IMPORT');
  return matches[0];
}

interface ImportContext {
  repo: ProjectRepository;
  root: string;
  projectId: string;
  files: ReadonlyArray<OverviewFile>;
  seenAssets: Set<string>;
  collected: CollectedImportAssets;
}

async function collectReceiptImportFiles(state: ImportContext, receiptId: string): Promise<void> {
  const { repo, root, projectId, files } = state;
  const receipt = await proposalStatus(root, receiptId);
  const { action } = await loadProposal(root, receiptId);
  if (!isAppliedProjectImport(receipt, action, projectId)) {
    throw new IssueError('APPLIED_IMPORT_REQUIRED');
  }
  for (const row of action.files) {
    const matched = resolveUniqueImportedFile(files, projectId, row.sha256);
    recordImportedFile(repo, matched, projectId, state);
  }
}

async function collectAssetsFromReceipts(
  repo: ProjectRepository,
  root: string,
  input: ImportedIssueInput
): Promise<CollectedImportAssets> {
  const files = repo.getProjectOverview(input.projectId)?.files;
  if (!files || repo.getProject(input.projectId)?.isSampleData !== false) {
    throw new IssueError('REAL_PROJECT_REQUIRED');
  }
  if (new Set(input.importRequests).size !== input.importRequests.length) {
    throw new IssueError('DUPLICATE_IMPORT_RECEIPT');
  }

  const collected: CollectedImportAssets = {
    sources: new Map<string, string>(),
    referenceOnly: [],
    layouts: [],
    images: [],
  };
  const state = { repo, root, projectId: input.projectId, files, seenAssets: new Set<string>(), collected };

  for (const id of input.importRequests) {
    await collectReceiptImportFiles(state, id);
  }
  return collected;
}

function validateOrderAndSections(
  input: ImportedIssueInput,
  sources: ReadonlyMap<string, string>
): { order: string[]; sections: Map<string, string> } {
  const order = input.order ?? [...sources.keys()];
  const orderInvalid =
    new Set(order).size !== sources.size ||
    order.length !== sources.size ||
    order.some((k) => !sources.has(k));
  if (orderInvalid) throw new IssueError('ORDER_MUST_COVER_EVERY_WORD_FILE');

  const sections = new Map(input.sections.map((row) => [row.sourceSha256, row.section]));
  const sectionsInvalid =
    sections.size !== input.sections.length ||
    input.sections.some((row) => !sources.has(row.sourceSha256));
  if (sectionsInvalid) throw new IssueError('INVALID_SECTION_SOURCE');

  return { order, sections };
}

export async function buildImportedIssueSummary(
  repo: ProjectRepository,
  root: string,
  input: ImportedIssueInput
) {
  const { sources, layouts, images, referenceOnly } = await collectAssetsFromReceipts(
    repo,
    root,
    input
  );
  const { order, sections } = validateOrderAndSections(input, sources);
  const draft = IssueDraft.parse({
    projectId: input.projectId,
    issueTitle: input.issueTitle,
    issueNumber: input.issueNumber,
    targetPageBudget: input.targetPageBudget,
    manuscripts: order.map((sourceSha256) => ({
      sourceSha256,
      fileId: sources.get(sourceSha256),
      section: sections.get(sourceSha256) ?? input.defaultSection,
    })),
  });
  const prepared = buildIssueDraft(repo, { ...draft, kind: 'create_issue' });
  return {
    draft,
    layouts,
    images,
    referenceOnly,
    minPages: prepared.minPages,
    maxPages: prepared.maxPages,
    expectedDigest: fingerprint([draft, layouts, images, referenceOnly, input.importRequests]),
  };
}

export function validateImportedImageDispositions(params: {
  assignedSources: ReadonlyArray<{ sourceSha256: string; position: number }>;
  deferredImages: ReadonlyArray<{ sourceSha256: string }>;
  importedImages: ReadonlyArray<AssetRef>;
  manuscriptCount: number;
}): void {
  const used = new Set<string>();
  for (const image of params.assignedSources) {
    if (used.has(image.sourceSha256) || image.position > params.manuscriptCount) {
      throw new IssueError('INVALID_IMAGE_ASSIGNMENT');
    }
    used.add(image.sourceSha256);
  }
  validateDeferredImages(used, params);
}

function validateDeferredImages(used: Set<string>, params: Parameters<typeof validateImportedImageDispositions>[0]): void {
  const imported = new Set(params.importedImages.map(image => image.sourceSha256));
  for (const image of params.deferredImages) {
    if (
      used.has(image.sourceSha256) ||
      !imported.has(image.sourceSha256)
    ) {
      throw new IssueError('INVALID_IMAGE_DISPOSITION');
    }
    used.add(image.sourceSha256);
  }
  if (params.importedImages.some((a) => !used.has(a.sourceSha256))) {
    throw new IssueError('ASSIGN_OR_EXPLICITLY_DEFER_EACH_IMAGE');
  }
}

type SavedRecipe = Awaited<ReturnType<typeof savedRecipe>>;

function inspectImageCategoryItems(r: SavedRecipe) {
  return [
    ...(r.images?.allowedFrames ?? []).map((frameRef) => ({
      frameRef,
      role: 'allowed-replacement',
    })),
    ...(r.images?.sources ?? []).map((row) => ({ ...row, role: 'assign' })),
    ...(r.intake?.deferredImages ?? []).map((row) => ({ ...row, role: 'deferred' })),
  ];
}

function inspectReferenceCategoryItems(r: SavedRecipe) {
  return [
    ...(r.layout ? [{ ...r.layout, role: 'selected' }] : []),
    ...(r.references ?? []).map((row) => ({ ...row, role: 'reference' })),
  ];
}

function inspectPolicyCategoryItems(r: SavedRecipe) {
  return [
    ...(r.policy?.fixedStarts ?? []),
    ...(r.policy?.reservedPages ?? []).map((reservedPage) => ({ reservedPage })),
    ...r.excludedStories.map((excludedStory) => ({ excludedStory })),
  ];
}

function inspectSourceCategoryItems(r: SavedRecipe) {
  if (r.source.kind === 'new') {
    return r.source.manuscripts.map((row, i) => ({ position: i + 1, ...row }));
  }
  return [{ planId: r.source.planId, expectedVersion: r.source.expectedVersion }];
}

function inspectStyleCategoryItems(r: SavedRecipe) {
  return [...(r.overrides?.styles ?? []), ...(r.overrides?.characterStyles ?? [])];
}

const CATEGORY_INSPECTORS = {
  sources: inspectSourceCategoryItems,
  images: inspectImageCategoryItems,
  references: inspectReferenceCategoryItems,
  policy: inspectPolicyCategoryItems,
  styles: inspectStyleCategoryItems,
};

export function buildInspectCategoryItems(
  r: SavedRecipe,
  category: 'sources' | 'images' | 'references' | 'policy' | 'styles'
) {
  return CATEGORY_INSPECTORS[category](r);
}

function hasWaitDeadlineExpired(waitSeconds: number, end: number): boolean {
  return Boolean(waitSeconds && Date.now() >= end);
}

function canWaitForEditor(
  view: Record<string, unknown>,
  waitSeconds: number,
  end: number
): view is { reason: 'await-editor'; requestId: string; stage: unknown } {
  if (view.reason !== 'await-editor' || typeof view.requestId !== 'string') return false;
  if (!view.stage) return false;
  return Boolean(waitSeconds && Date.now() < end);
}

function submissionStop(
  params: ControlledIssueLoopParams,
  step: { stage: string; expectedDigest: string; view: unknown },
  proposed: ReadonlySet<string>,
  end: number,
): LoopStepOutcome | null {
  const firstDigest = proposed.size === 0 ? params.expectedFirstDigest : undefined;
  if (firstDigest && firstDigest !== step.expectedDigest) {
    return { kind: 'finish', view: { reason: 'step-changed', next: 'resume_issue_run' } };
  }
  const stop = { kind: 'finish' as const, view: step.view };
  if (proposed.size >= params.maxProposals || proposed.has(step.stage)) return stop;
  if (!params.allowedStages.some(stage => stage === step.stage)) return stop;
  return hasWaitDeadlineExpired(params.waitSeconds, end) ? stop : null;
}

function isUnchangedProposalStep(
  fresh: RunStepResult,
  expectedDigest: string,
  key: string
): fresh is RunStepResult & {
  proposal: NonNullable<RunStepResult['proposal']>;
} {
  return Boolean(
    fresh.proposal && fresh.proposal.expectedDigest === expectedDigest && fresh.proposal.key === key
  );
}

type LoopStepOutcome =
  | { kind: 'finish'; view: unknown }
  | { kind: 'reply'; response: Awaited<ReturnType<ReturnType<typeof registerAgentProposals>>> }
  | { kind: 'continue'; step: RunStepResult };

function nativeStageStop(
  advanced: Awaited<ReturnType<typeof advanceNativeStage>>,
  atLimit: boolean,
): LoopStepOutcome | null {
  const completed = isTerminalCompletedStage(advanced.record);
  if (completed && advanced.nextStage && !atLimit) return null;
  return {
    kind: 'finish',
    view: {
      stage: advanced.stage,
      nativeRecord: nativeStageReply(advanced.record),
      nextStage: advanced.nextStage,
      next: completed ? 'resume_issue_run' : 'inspect_native_stages',
    },
  };
}

function nativeFailure(view: Record<string, unknown>, error: unknown): LoopStepOutcome {
  const code = error instanceof IssueError ? error.message : 'NATIVE_STAGE_UNAVAILABLE';
  if (code === 'NATIVE_STAGE_APPROVAL_REQUIRED' || code === 'NATIVE_APPROVAL_KEY_MISSING') {
    return {
      kind: 'finish',
      view: {
        ...view,
        readyForNativeStage: false,
        readyToPropose: false,
        reason: 'native-stage-approval-required',
        next: 'advance_native_stage',
        publicationApproved: false,
        printReady: false,
      },
    };
  }
  return {
    kind: 'finish',
    view: {
      ...view,
      readyForNativeStage: false,
      readyToPropose: false,
      reason: code === 'NATIVE_HOST_UNAVAILABLE' ? 'native-host-unavailable' : code,
      next: nativeRecoveryTool(code),
    },
  };
}

async function advanceNativeControlledStep(
  params: ControlledIssueLoopParams,
  view: Record<string, unknown>,
  proposed: Set<string>,
  end: number,
): Promise<LoopStepOutcome> {
  const { stage, expectedDigest } = view;
  if (typeof stage !== 'string' || !isNativeRunStep(stage)) return { kind: 'finish', view };
  if (typeof expectedDigest !== 'string' || !expectedDigest) return { kind: 'finish', view };
  const stop = submissionStop(params, { stage, expectedDigest, view }, proposed, end);
  if (stop) return stop;
  try {
    const repo = await params.read();
    if (params.signal.aborted || hasWaitDeadlineExpired(params.waitSeconds, end)) {
      return { kind: 'finish', view };
    }
    const approval = params.nativeStageApproval;
    const advanced = await advanceNativeStage(params.root, repo, params.selection, {
      ...params.nativeControls,
      env: params.env,
      expectedDigest,
      stage,
      ...(approval?.approvalId ? { approvalId: approval.approvalId } : {}),
      ...(approval?.claimId ? { claimId: approval.claimId } : {}),
      ...(approval?.actorId ? { actorId: approval.actorId } : {}),
      ...(approval?.approvalSignature ? { approvalSignature: approval.approvalSignature } : {}),
    });
    proposed.add(stage);
    const outcome = nativeStageStop(advanced, proposed.size >= params.maxProposals);
    if (outcome) return outcome;
    const next = await nextRunStep(params.root, await params.read(), params.selection, params.env);
    return { kind: 'continue', step: next };
  } catch (error) {
    return nativeFailure(view, error);
  }
}

function canAdvanceNativeStage(view: Record<string, unknown>): boolean {
  if (view.requiresPairedEditor === true) return false;
  return view.readyForNativeStage === true && view.automaticLocal === true;
}

async function advanceAwaitingEditorStep(
  params: ControlledIssueLoopParams,
  step: RunStepResult,
  proposed: Set<string>,
  end: number,
): Promise<LoopStepOutcome> {
  const view = step.view as Record<string, unknown>;
  if (canAdvanceNativeStage(view)) {
    return advanceNativeControlledStep(params, view, proposed, end);
  }
  if (view.automaticLocal === true) return { kind: 'finish', view: sessionRunView(view) };
  if (!canWaitForEditor(view, params.waitSeconds, end)) {
    return { kind: 'finish', view };
  }
  const receipt = await proposalStatus(params.root, view.requestId);
  if (receipt.state === 'pending') {
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(2000, Math.max(0, end - Date.now())))
    );
    if (Date.now() >= end) {
      return { kind: 'finish', view: { ...view, reason: 'refresh-editor-decision', requestId: view.requestId } };
    }
    return { kind: 'continue', step };
  }
  if (receipt.state !== 'applied') {
    return { kind: 'finish', view: { reason: 'reconcile-request', receipt } };
  }
  const next = await nextRunStep(params.root, await params.read(), params.selection, params.env);
  return { kind: 'continue', step: next };
}

async function advanceProposalStep(
  params: ControlledIssueLoopParams,
  step: RunStepResult & { proposal: NonNullable<RunStepResult['proposal']> },
  proposed: Set<string>,
  end: number
): Promise<LoopStepOutcome> {
  const { key, action, expectedDigest } = step.proposal;
  const stop = submissionStop(params, { stage: action.kind, expectedDigest, view: step.view }, proposed, end);
  if (stop) return stop;

  const fresh = await nextRunStep(params.root, await params.read(), params.selection, params.env);
  if (!isUnchangedProposalStep(fresh, expectedDigest, key)) {
    return { kind: 'finish', view: { reason: 'step-changed', next: 'resume_issue_run' } };
  }
  if (params.signal.aborted || hasWaitDeadlineExpired(params.waitSeconds, end)) {
    return { kind: 'finish', view: fresh.view };
  }

  const response = await params.submit(key, fresh.proposal.action);
  if (response.isError) return { kind: 'reply', response };
  proposed.add(action.kind);
  const receipt = JSON.parse(response.content[0].text);
  const appliedLocally = step.view.automaticLocal === true && receipt.state === 'applied';
  const continueAutomatically = appliedLocally && proposed.size < params.maxProposals;
  if (!continueAutomatically && (!params.waitSeconds || step.view.automaticLocal === true)) {
    return { kind: 'finish', view: { stage: action.kind, receipt } };
  }
  const next = await nextRunStep(params.root, await params.read(), params.selection, params.env);
  return { kind: 'continue', step: next };
}

export async function runControlledIssueLoop(params: ControlledIssueLoopParams) {
  const { root, read, selection, waitSeconds, signal } = params;
  const end = Date.now() + waitSeconds * 1000;
  const proposed = new Set<string>();
  const automaticLocal = await automaticDraftMode(root, params.env);
  const finish = (view: unknown) =>
    bounded({
      ...selection,
      view,
      submitted: [...proposed],
      proposed: proposed.size,
      allowedStages: params.allowedStages,
      remainingProposals: params.maxProposals - proposed.size,
      resumeSelection: selection,
      resume: 'resume_issue_run',
      automaticLocal,
      editorApprovalRequired: !automaticLocal,
      publicationApproved: false,
    });

  let step = await nextRunStep(root, await read(), selection, params.env);
  while (!signal.aborted) {
    const outcome = step.proposal
      ? await advanceProposalStep(params, { ...step, proposal: step.proposal }, proposed, end)
      : await advanceAwaitingEditorStep(params, step, proposed, end);
    if (outcome.kind === 'reply') return outcome.response;
    if (outcome.kind === 'finish') return finish(outcome.view);
    step = outcome.step;
  }
  return finish({ reason: 'cancelled-check-receipts' });
}

export { Recipe };
