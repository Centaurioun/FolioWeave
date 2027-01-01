import { fingerprint } from '../../agent-proposal-store.ts';
import type { ProjectRepository } from '../../repository.ts';
import { IssueError } from '../issue-error.ts';
import { readNativeStageLedger, type NativeStageLedger } from './native-run-stages.ts';
import { NATIVE_RUN_STEPS, type NativeRunStep, type RunSelectionData } from './run-storage.ts';

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;

export interface NativeStageDigestParams {
  selection: RunSelectionData;
  plan: IssuePlan;
  compositionId: string;
  derivativeSha256: string;
  stage: NativeRunStep;
  ledger: NativeStageLedger | null;
}

export function computeNativeStageDigest(params: NativeStageDigestParams): string {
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

export function matchesNativePlan(
  scope: { projectId?: string; planId?: string; planVersion?: number },
  plan: IssuePlan,
): boolean {
  if (scope.projectId !== plan.projectId) return false;
  return scope.planId === plan.planId && scope.planVersion === plan.version;
}

export function matchesNativeOutput(
  scope: { compositionId?: string; derivativeSha256?: string },
  composition: { compositionId: string; derivativeSha256: string },
): boolean {
  return scope.compositionId === composition.compositionId && scope.derivativeSha256 === composition.derivativeSha256;
}

export function hasInFlightStage(ledger: NativeStageLedger): boolean {
  return Object.values(ledger.stages).some(
    (record) => record?.status === 'running' || record?.status === 'reconciliation-required',
  );
}

export function assertNativeStageOrder(ledger: NativeStageLedger, requiresThreeWay: boolean): void {
  const optional = requiresThreeWay ? null : 'three_way_revision';
  let unfinished = false;
  for (const step of NATIVE_RUN_STEPS) {
    const record = ledger.stages[step];
    if (record && record.stage !== step) throw new IssueError('NATIVE_STAGE_SCOPE_CHANGED');
    if (!record || record.status === 'pending') {
      unfinished = true;
      continue;
    }
    const unexpectedSkip = (record.status === 'skipped') !== (step === optional);
    if (unfinished || unexpectedSkip) throw new IssueError('NATIVE_STAGE_SCOPE_CHANGED');
    unfinished = record.status !== 'completed';
  }
}

export async function readNativeRunLedger(
  root: string,
  selection: RunSelectionData,
  plan: IssuePlan,
  composition: { compositionId: string; derivativeSha256: string } | null,
): Promise<NativeStageLedger | null> {
  // One ledger file belongs to this run. A mismatch must never look like an unused run.
  const ledger = await readNativeStageLedger(root, selection);
  if (!ledger) return null;
  const planMatches = matchesNativePlan(ledger, plan);
  const outputMatches = composition !== null && matchesNativeOutput(ledger, composition);
  if (!planMatches || !outputMatches) {
    throw new IssueError('NATIVE_STAGE_SCOPE_CHANGED');
  }
  if (!hasInFlightStage(ledger)) {
    assertNativeStageOrder(ledger, plan.derivedFrom?.purpose === 'manuscript-revision');
  }
  return ledger;
}
