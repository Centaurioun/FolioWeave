import path from 'node:path';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { ProposalHash } from '../../../../packages/contracts/src/agent-proposals.ts';
import {
  isIssueCompositionRecordComplete,
  type IssueCompositionRecordV2,
} from '../../../../packages/contracts/src/index.ts';
import { fingerprint } from '../../agent-proposal-store.ts';
import { isExplicitAutoLocalMode } from '../../mcp/standalone-auto-writer.ts';
import type { ProjectRepository } from '../../repository.ts';
import { IssueError } from '../issue.ts';
import {
  createEmptyNativeStageLedger,
  readNativeStageLedger,
  resolveNextNativeStageFromLedger,
  resolvePlanIdFromSavedRecipe,
  type NativeStageLedger,
} from './native-run-stages.ts';
import { resolveNativeWordLayout } from './native-word-layout.ts';
import { NATIVE_RUN_STEPS, type NativeRunStep } from './run-steps.ts';
import { lookupPastStep, type RunSelectionData } from './run-storage.ts';

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type IssuePlanSummary = Pick<IssuePlan, 'planId' | 'version'>;
type BoundWordLayout = NonNullable<Awaited<ReturnType<typeof resolveNativeWordLayout>>>;
type StructuralComposition = IssueCompositionRecordV2 & { derivativeSha256: string; inputKind?: never };
export type NativeRunCompositionRecord = StructuralComposition | BoundWordLayout;

function matchesNativePlan(
  scope: { projectId?: string; planId?: string; planVersion?: number },
  plan: IssuePlan,
) {
  return scope.projectId === plan.projectId && scope.planId === plan.planId && scope.planVersion === plan.version;
}

function matchesNativeOutput(
  scope: { compositionId?: string; derivativeSha256?: string },
  composition: Pick<NativeRunCompositionRecord, 'compositionId' | 'derivativeSha256'>,
) {
  return scope.compositionId === composition.compositionId && scope.derivativeSha256 === composition.derivativeSha256;
}

async function resolvePlanIdForRun(
  root: string,
  selection: RunSelectionData,
): Promise<string> {
  const existingPlanId = await resolvePlanIdFromSavedRecipe(root, selection);
  if (existingPlanId) return existingPlanId;
  const creation = await lookupPastStep(root, selection, 'create_issue');
  if (creation?.state !== 'applied' || creation.projectId !== selection.projectId) throw new IssueError('PLAN_REQUIRED');
  if (!creation.planId) throw new IssueError('PLAN_REQUIRED');
  return creation.planId;
}

async function resolvePlanForNativeRun(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
): Promise<IssuePlan> {
  const planId = await resolvePlanIdForRun(root, selection);
  const plan = repo.getIssuePlan(planId);
  if (!plan || plan.isSampleData) throw new IssueError('PLAN_REQUIRED');
  if (plan.planId !== planId || plan.projectId !== selection.projectId) throw new IssueError('PLAN_REQUIRED');
  return plan;
}

async function resolveCompositionForRun(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
  plan: IssuePlan,
): Promise<NativeRunCompositionRecord | null> {
  const layout = await resolveNativeWordLayout(root, repo, selection, plan);
  if (layout) return layout;
  const receipt = await lookupPastStep(root, selection, 'compose_idml');
  if (receipt?.state !== 'applied') return null;
  if (!matchesNativePlan(receipt, plan) || !receipt.compositionId) throw new IssueError('NATIVE_STAGE_SCOPE_CHANGED');
  const record = repo.getIssueComposition(receipt.compositionId);
  if (!isIssueCompositionRecordComplete(record) || !record.derivativeSha256) throw new IssueError('NATIVE_STAGE_SCOPE_CHANGED');
  const composition = { ...record, derivativeSha256: record.derivativeSha256 };
  if (!matchesNativePlan(record, plan) || !matchesNativeOutput(receipt, composition)) {
    throw new IssueError('NATIVE_STAGE_SCOPE_CHANGED');
  }
  return composition;
}

function hasInFlightStage(ledger: NativeStageLedger) {
  return Object.values(ledger.stages).some(record =>
    record?.status === 'running' || record?.status === 'reconciliation-required');
}

function assertNativeStageOrder(ledger: NativeStageLedger, requiresThreeWay: boolean) {
  const optional = requiresThreeWay ? null : 'three_way_revision';
  let unfinished = false;
  for (const step of NATIVE_RUN_STEPS) {
    const record = ledger.stages[step];
    if (record && record.stage !== step) throw new IssueError('NATIVE_STAGE_SCOPE_CHANGED');
    if (!record || record.status === 'pending') {
      unfinished = true;
      continue;
    }
    if (unfinished || (record.status === 'skipped') !== (step === optional)) throw new IssueError('NATIVE_STAGE_SCOPE_CHANGED');
    unfinished = record.status !== 'completed';
  }
}

export async function readNativeRunLedger(
  root: string,
  selection: RunSelectionData,
  plan: IssuePlan,
  composition: Pick<NativeRunCompositionRecord, 'compositionId' | 'derivativeSha256'> | null,
) {
  // One ledger file belongs to this run. A mismatch must never look like an unused run.
  const ledger = await readNativeStageLedger(root, selection);
  if (!ledger) return null;
  if (!composition || !matchesNativePlan(ledger, plan) || !matchesNativeOutput(ledger, composition)) {
    throw new IssueError('NATIVE_STAGE_SCOPE_CHANGED');
  }
  if (!hasInFlightStage(ledger)) assertNativeStageOrder(ledger, plan.derivedFrom?.purpose === 'manuscript-revision');
  return ledger;
}

export async function resolveNativeRun(root: string, repo: ProjectRepository, selection: RunSelectionData) {
  const plan = await resolvePlanForNativeRun(root, repo, selection);
  const composition = await resolveCompositionForRun(root, repo, selection, plan);
  const ledger = await readNativeRunLedger(root, selection, plan, composition);
  return { plan, composition, ledger };
}

export function computeNativeStageDigest(params: {
  selection: RunSelectionData;
  plan: IssuePlanSummary;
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

export async function prepareNativeStageProposal(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
  options: {
    readonly stage?: NativeRunStep;
    readonly expectedDigest?: string;
    readonly nativeDocumentId?: number | string;
    readonly nativeDocumentPath?: string | null;
    readonly env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  } = {},
): Promise<{
  readonly stage: NativeRunStep;
  readonly expectedDigest: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly compositionId: string;
  readonly derivativeSha256: string;
}> {
  const { plan, composition, ledger: existingLedger } = await resolveNativeRun(root, repo, selection);
  if (!composition) throw new IssueError('APPLIED_COMPOSITION_REQUIRED');
  if (composition.inputKind === 'bound-template') {
    const external = options.nativeDocumentId !== undefined || options.nativeDocumentPath !== undefined;
    if (external || !isExplicitAutoLocalMode(options.env ?? process.env)) {
      throw new IssueError('NATIVE_WORD_LAYOUT_AUTOMATIC_DERIVATIVE_REQUIRED');
    }
  }
  const ledger =
    existingLedger ??
    createEmptyNativeStageLedger({
      projectId: selection.projectId,
      runRef: selection.runRef,
      planId: plan.planId,
      planVersion: plan.version,
      compositionId: composition.compositionId,
      derivativeSha256: composition.derivativeSha256,
    });
  const requiresThreeWay = plan.derivedFrom?.purpose === 'manuscript-revision';
  const stage = options.stage ?? resolveNextNativeStageFromLedger({ ledger, requiresThreeWayRevision: requiresThreeWay });
  if (!stage) throw new IssueError('ALL_NATIVE_STAGES_COMPLETED');
  const existingRecord = ledger.stages[stage];
  if (existingRecord && (existingRecord.status === 'running' || existingRecord.status === 'reconciliation-required')) {
    throw new IssueError('RECONCILE_NATIVE_STAGE_FIRST');
  }
  const expectedDigest = computeNativeStageDigest({
    selection,
    plan,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
    stage,
    ledger,
  });
  if (options.expectedDigest && options.expectedDigest !== expectedDigest) {
    throw new IssueError('STEP_CHANGED_RESUME_FIRST');
  }
  return {
    stage,
    expectedDigest,
    planId: plan.planId,
    planVersion: plan.version,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
  };
}

export async function ensurePrivateRunDir(root: string, runRef: string): Promise<string> {
  const parsedRunRef = ProposalHash.safeParse(runRef);
  if (!parsedRunRef.success) {
    throw new IssueError('RUN_DIR_NOT_PRIVATE');
  }
  const canonicalRoot = await realpath(root);
  let parent = canonicalRoot;
  // Validate each level before creating its children. Recursive mkdir would
  // already have followed a linked ancestor by the time we inspect the leaf.
  for (const name of ['.local', 'artifacts', 'publishing', `run-${parsedRunRef.data.slice(0, 16)}`]) {
    const dir = path.join(parent, name);
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new IssueError('RUN_DIR_NOT_PRIVATE');
    }
    parent = await realpath(dir);
    if (parent !== dir) throw new IssueError('RUN_DIR_NOT_PRIVATE');
  }
  const rel = path.relative(canonicalRoot, parent);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new IssueError('RUN_DIR_NOT_PRIVATE');
  }
  return parent;
}
