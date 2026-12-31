import { constants as fsConstants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isIssueCompositionRecordComplete, type IssueCompositionRecordV2 } from '../../packages/contracts/src/index.ts';

const TEST_TURN_LOCK_PATH = path.join(os.tmpdir(), 'folioweave-native-stage-test-turn.lock');

export async function withNativeStageTestTurn<T>(fn: () => Promise<T>): Promise<T> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  const deadline = Date.now() + 60_000;
  while (!handle) {
    try {
      handle = await open(TEST_TURN_LOCK_PATH, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await unlink(TEST_TURN_LOCK_PATH).catch(() => {});
  }
}
import { initializeNativeApprovalKey, loadNativeApprovalKey } from '../../src/server/native-approval-key.ts';
import {
  readNativeStageLedger,
  resolveNextNativeStageFromLedger,
  resolvePlanIdFromSavedRecipe,
} from '../../src/server/production/neon106/native-run-stages.ts';
import {
  issueNativeStageApprovalClaim,
  type NativeStageApprovalClaim,
} from '../../src/server/production/neon106/native-stage-authority.ts';
import { computeNativeStageDigest } from '../../src/server/production/neon106/native-stage-executor.ts';
import { lookupPastStep, type NativeRunStep, type RunSelectionData } from '../../src/server/production/neon106/run-storage.ts';
import type { ProjectRepository } from '../../src/server/repository.ts';

type CompositionRecord = IssueCompositionRecordV2 & { derivativeSha256: string };

export async function ensureTestNativeApprovalKey(root: string): Promise<void> {
  const existing = await loadNativeApprovalKey({ dataRoot: root });
  if (!existing) {
    await initializeNativeApprovalKey(root);
  }
}

export async function issueApprovalForNextNativeStage(params: {
  root: string;
  repo: ProjectRepository;
  selection: RunSelectionData;
  stage?: NativeRunStep;
  actorId?: string;
}): Promise<NativeStageApprovalClaim & { readonly jobId: string; readonly stage: NativeRunStep; readonly stageDigest: string }> {
  await ensureTestNativeApprovalKey(params.root);
  const existingPlanId = await resolvePlanIdFromSavedRecipe(params.root, params.selection);
  const creation = existingPlanId ? null : await lookupPastStep(params.root, params.selection, 'create_issue');
  const planId = existingPlanId ?? (creation && 'planId' in creation ? creation.planId : null);
  if (!planId) throw new Error('TEST_PLAN_NOT_FOUND');
  const plan = params.repo.getIssuePlan(planId);
  if (!plan) throw new Error('TEST_PLAN_NOT_FOUND');
  const composition = params.repo
    .listIssueCompositions(plan.projectId)
    .filter(
      (r): r is CompositionRecord =>
        isIssueCompositionRecordComplete(r) &&
        r.planId === plan.planId &&
        r.planVersion === plan.version &&
        Boolean(r.derivativeSha256),
    )
    .at(-1);
  if (!composition) throw new Error('TEST_COMPOSITION_NOT_FOUND');
  const ledger = await readNativeStageLedger(params.root, params.selection, {
    planId: plan.planId,
    planVersion: plan.version,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
  });
  const requiresThreeWay = plan.derivedFrom?.purpose === 'manuscript-revision';
  const stage =
    params.stage ?? resolveNextNativeStageFromLedger({ ledger, requiresThreeWayRevision: requiresThreeWay });
  if (!stage) throw new Error('TEST_NO_REMAINING_NATIVE_STAGE');
  const stageDigest = computeNativeStageDigest({
    selection: params.selection,
    plan,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
    stage,
    ledger,
  });
  const issued = await issueNativeStageApprovalClaim({
    root: params.root,
    repo: params.repo,
    selection: params.selection,
    plan,
    composition,
    stage,
    stageDigest,
    actorId: params.actorId ?? 'operator-test',
  });
  return { ...issued, stage, stageDigest };
}
