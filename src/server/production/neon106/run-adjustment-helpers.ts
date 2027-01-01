import { isIssueCompositionRecordComplete } from '../../../../packages/contracts/src/index.ts';
import type { ProposalReceipt } from '../../../../packages/contracts/src/agent-proposals.ts';
import {
  interruptedRequests,
  loadProposal,
  pendingProposals,
} from '../../agent-proposal-store.ts';
import { loadLayout } from '../../agent-layout.ts';
import type { ProjectRepository } from '../../repository.ts';
import { IssueError } from '../issue.ts';
import {
  lookupPastStep,
  PROPOSAL_RUN_STEPS,
  type PastStepReceipt,
  type ProposalRunStep,
  type RunSelectionData,
  type RunStep,
} from './run-storage.ts';
import { readNativeStageLedger } from './native-run-stages.ts';
import type { LayoutRef } from './run-step-helpers.ts';

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;

export interface HistoryEntry {
  stage: RunStep;
  state: PastStepReceipt['state'];
  requestId: string;
}

export interface ReplayedRunState<TImages> {
  base: string | undefined;
  version: number;
  layout: LayoutRef | undefined;
  images: TImages | undefined;
  history: HistoryEntry[];
}

function isTerminalIgnoredState(state: PastStepReceipt['state']): boolean {
  return state === 'declined' || state === 'expired' || state === 'stale';
}

function isValidPriorAppliedStep(receipt: PastStepReceipt, projectId: string, planId: string, stage: ProposalRunStep): receipt is ProposalReceipt {
  if (receipt.state !== 'applied' || stage === 'compose_idml') return false;
  return receipt.projectId === projectId && receipt.planId === planId;
}

async function replayLayoutChange(root: string, receipt: ProposalReceipt, version: number) {
  const { action } = await loadProposal(root, receipt.requestId);
  if (action.kind !== 'bind_stories' && action.kind !== 'plan_images') throw new IssueError('INCONSISTENT_RUN_HISTORY');
  if (!receipt.planVersion || action.expectedVersion !== version) throw new IssueError('INCONSISTENT_RUN_HISTORY');
  return {
    version: receipt.planVersion,
    layout: { layoutFileId: action.layoutFileId, layoutSha256: action.layoutSha256 },
    imagesApplied: action.kind === 'plan_images',
  };
}

async function readAppliedAdjustment(
  scope: { root: string; selection: RunSelectionData; planId: string },
  stage: ProposalRunStep,
  history: HistoryEntry[],
): Promise<ProposalReceipt | undefined> {
  const receipt = await lookupPastStep(scope.root, scope.selection, stage);
  if (!receipt) return;
  history.push({ stage, state: receipt.state, requestId: receipt.requestId });
  if (isTerminalIgnoredState(receipt.state)) return;
  if (!isValidPriorAppliedStep(receipt, scope.selection.projectId, scope.planId, stage)) {
    throw new IssueError('RESOLVE_PREVIOUS_STEP_FIRST');
  }
  return receipt;
}

export async function replayAdjustmentHistory<TImages>(ctx: {
  root: string;
  selection: RunSelectionData;
  planId: string;
  initial: { base: string | undefined; version: number; layout: LayoutRef | undefined; images: TImages | undefined };
}): Promise<ReplayedRunState<TImages>> {
  const { root } = ctx;
  let { base, version, layout, images } = ctx.initial;
  const history: HistoryEntry[] = [];

  for (const stage of PROPOSAL_RUN_STEPS) {
    const receipt = await readAppliedAdjustment(ctx, stage, history);
    if (!receipt) continue;
    if (stage === 'create_issue') base = receipt.planId;
    if (stage !== 'bind_stories' && stage !== 'plan_images') continue;
    const next = await replayLayoutChange(root, receipt, version);
    version = next.version;
    layout = next.layout;
    if (next.imagesApplied) images = undefined;
  }
  return { base, version, layout, images, history };
}

function isAdjustmentPlanConsistent(
  plan: ReturnType<ProjectRepository['getIssuePlan']>,
  repo: ProjectRepository,
  ctx: { projectId: string; planId: string; expectedVersion: number; replayedBase: string | undefined; replayedVersion: number },
): plan is IssuePlan {
  if (!plan) return false;
  if (plan.isSampleData || plan.status === 'processing') return false;
  if (ctx.replayedBase !== ctx.planId || ctx.replayedVersion !== ctx.expectedVersion) return false;
  if (plan.projectId !== ctx.projectId || plan.version !== ctx.replayedVersion) return false;
  return !hasCompositionForVersion(repo, ctx);
}

function hasCompositionForVersion(repo: ProjectRepository, ctx: { projectId: string; planId: string; replayedVersion: number }) {
  return repo
    .listIssueCompositions(ctx.projectId)
    .some((c) => 'planId' in c && c.planId === ctx.planId && c.planVersion === ctx.replayedVersion);
}

export async function assertAdjustmentPlanReady(ctx: {
  root: string;
  repo: ProjectRepository;
  projectId: string;
  planId: string;
  expectedVersion: number;
  replayedBase: string | undefined;
  replayedVersion: number;
}): Promise<IssuePlan> {
  const { root, repo, projectId, planId } = ctx;
  const plan = repo.getIssuePlan(planId);
  if (!isAdjustmentPlanConsistent(plan, repo, ctx)) {
    throw new IssueError('NEW_PLAN_SELECTION_REQUIRED');
  }
  await checkOutstandingRequests(root, projectId);
  return plan;
}

async function checkOutstandingRequests(root: string, projectId: string) {
  const waiting = await pendingProposals(root);
  const hasProjectPending = waiting.some(
    (r) => 'projectId' in r.proposal.action && r.proposal.action.projectId === projectId,
  );
  if (waiting.length === 32 || hasProjectPending) throw new IssueError('REVIEW_PENDING_PROPOSALS');

  const interrupted = await interruptedRequests(root, projectId);
  if (interrupted.items.length || interrupted.nextCursor) throw new IssueError('REVIEW_INTERRUPTED_REQUESTS');
}

export async function assertNoActiveNativeStage(root: string, selection: RunSelectionData): Promise<void> {
  const ledger = await readNativeStageLedger(root, selection);
  if (!ledger) return;
  const blocked = Object.values(ledger.stages).some(
    (rec) => rec && (rec.status === 'running' || rec.status === 'reconciliation-required'),
  );
  if (blocked) throw new IssueError('RECONCILE_NATIVE_STAGE_FIRST');
}

export function applyLayoutChange(
  repo: ProjectRepository,
  plan: IssuePlan,
  source: { kind: 'existing'; projectId: string; planId: string; expectedVersion: number },
  chosen: LayoutRef,
): LayoutRef {
  if (plan.articles.some((a) => a.targetIssueFileId && a.targetIssueFileId !== chosen.layoutFileId)) {
    throw new IssueError('KEEP_CONFIRMED_LAYOUT');
  }
  loadLayout(repo, { ...source, ...chosen });
  return chosen;
}

export function applyImageFramePins<
  TImages extends {
    allowedFrames?: string[];
    sources: Array<{ sourceSha256: string; frameRef?: string }>;
  },
>(
  images: TImages | undefined,
  imageFrames: { allowedFrames?: string[]; pinned: Array<{ sourceSha256: string; frameRef: string }> },
): TImages {
  if (!images) throw new IssueError('NO_PENDING_IMAGES');
  const pins = new Map(imageFrames.pinned.map((row) => [row.sourceSha256, row.frameRef]));
  const duplicatePin = pins.size !== imageFrames.pinned.length || new Set(pins.values()).size !== pins.size;
  const ambiguousSource = [...pins.keys()].some((hash) => images.sources.filter((s) => s.sourceSha256 === hash).length !== 1);
  if (duplicatePin || ambiguousSource) throw new IssueError('IMAGE_PIN_CONFLICT');
  return {
    ...images,
    allowedFrames: imageFrames.allowedFrames,
    sources: images.sources.map((row) => ({
      ...row,
      frameRef: pins.get(row.sourceSha256) ?? row.frameRef,
    })),
  };
}

function isActionMatchingOutput(
  action: { kind: string; planId?: string; expectedVersion?: number },
  output: ProposalReceipt,
): boolean {
  if (action.kind !== 'compose_idml') return false;
  return action.planId === output.planId && action.expectedVersion === output.planVersion;
}

function isRecordMatchingDelivery(
  record: ReturnType<ProjectRepository['getIssueComposition']>,
  plan: IssuePlan,
  output: ProposalReceipt,
  action: { layoutFileId?: string; layoutSha256?: string },
): boolean {
  if (!isIssueCompositionRecordComplete(record)) return false;
  if (record.projectId !== plan.projectId) return false;
  if (record.planId !== plan.planId || record.planVersion !== plan.version) {
    return false;
  }
  if (record.derivativeSha256 !== output.derivativeSha256) return false;
  if (record.idmlSourceFileId !== action.layoutFileId || record.idmlSourceSha256 !== action.layoutSha256) {
    return false;
  }
  return record.articles.length === plan.articles.length;
}

export function validateCompletedDelivery(ctx: {
  action: { kind: string; planId?: string; expectedVersion?: number; layoutFileId?: string; layoutSha256?: string };
  output: ProposalReceipt;
  plan: ReturnType<ProjectRepository['getIssuePlan']>;
  record: ReturnType<ProjectRepository['getIssueComposition']>;
  projectId: string;
}): IssuePlan {
  const { action, output, plan, record, projectId } = ctx;
  if (!isActionMatchingOutput(action, output)) throw new IssueError('RUN_DELIVERY_CHANGED');
  if (!plan || plan.isSampleData) throw new IssueError('RUN_DELIVERY_CHANGED');
  if (plan.projectId !== projectId || plan.version !== output.planVersion) {
    throw new IssueError('RUN_DELIVERY_CHANGED');
  }
  if (!isRecordMatchingDelivery(record, plan, output, action)) {
    throw new IssueError('RUN_DELIVERY_CHANGED');
  }
  return plan;
}

export function classifyReceiptResolution(state: PastStepReceipt['state']): string {
  if (state === 'applied') return 'recorded';
  if (state === 'pending') return 'await-editor';
  if (isTerminalIgnoredState(state)) return 'review-before-new-intent';
  return 'reconcile-do-not-retry';
}
