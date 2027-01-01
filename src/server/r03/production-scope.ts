import { isIssueCompositionRecordComplete, type IssueCompositionRecordV2, type NativeArtifactMetadata } from '../../../packages/contracts/src/index.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import type { ValidatedPersistedWorkspace } from '../project-store-contract.ts';
import type { History } from './production-history.ts';

type RecoveryScope = {
  workspace: ValidatedPersistedWorkspace;
  artifacts: ReadonlyMap<string, NativeArtifactMetadata>;
};

function verifySourceFile(
  workspace: ValidatedPersistedWorkspace, expected: { projectId: string; fileId: string; sha256: string; kind: string },
) {
  const { projectId, fileId, sha256, kind } = expected;
  const file = workspace.filesById.get(fileId);
  if (file?.projectId !== projectId) throw new Error('PRODUCTION_RECOVERY_SOURCE_CHANGED');
  if (file.isSampleData) throw new Error('PRODUCTION_RECOVERY_SOURCE_CHANGED');
  if (file.sha256 !== sha256 || file.kind !== kind) throw new Error('PRODUCTION_RECOVERY_SOURCE_CHANGED');
  if (['rejected', 'unsupported'].includes(file.status)) throw new Error('PRODUCTION_RECOVERY_SOURCE_CHANGED');
}

type SourceCheck = (fileId: string, sha256: string, kind: string) => void;

function verifySourceList(rows: readonly {fileId: string; sourceSha256: string}[] | undefined, kind: string, check: SourceCheck) {
  for (const row of rows ?? []) check(row.fileId, row.sourceSha256, kind);
}

function verifySources(workspace: ValidatedPersistedWorkspace, recipe: History['recipe']) {
  const { source, layout } = recipe;
  if (workspace.projectsById.get(source.projectId)?.isSampleData !== false) {
    throw new Error('PRODUCTION_RECOVERY_PROJECT_CHANGED');
  }
  const check = (fileId: string, sha256: string, kind: string) =>
    verifySourceFile(workspace, { projectId: source.projectId, fileId, sha256, kind });
  if (!layout && !recipe.references) throw new Error('PRODUCTION_RECOVERY_LAYOUT_MISSING');
  if (layout) check(layout.layoutFileId, layout.layoutSha256, 'idml');
  if (source.kind === 'new') verifySourceList(source.manuscripts, 'docx', check);
  verifySourceList(recipe.references, 'idml', check);
  verifySourceList(recipe.images?.sources, 'image', check);
  verifySourceList(recipe.policy?.fixedPageAssets, 'pdf', check);
  if (recipe.styleProfile && recipe.styleProfile.layoutSha256 !== layout?.layoutSha256) {
    throw new Error('PRODUCTION_RECOVERY_PROFILE_CHANGED');
  }
}

type RecordedLedger = NonNullable<History['ledger']>;

function verifyTemplate(ledger: RecordedLedger, recipe: History['recipe']) {
  const matchesTemplate = recipe.layout
    ? recipe.layout.layoutSha256 === ledger.derivativeSha256
    : recipe.references?.some(row => row.sourceSha256 === ledger.derivativeSha256);
  if (!matchesTemplate || !/^native-word-[a-f0-9]{64}$/.test(ledger.compositionId)) {
    throw new Error('PRODUCTION_RECOVERY_COMPOSITION_CHANGED');
  }
}

function verifyComposition({ workspace, artifacts }: RecoveryScope, ledger: RecordedLedger) {
  const output = workspace.issueCompositionsById.get(ledger.compositionId);
  if (!isIssueCompositionRecordComplete(output)) throw new Error('PRODUCTION_RECOVERY_COMPOSITION_CHANGED');
  if (output.projectId !== ledger.projectId || output.planId !== ledger.planId) {
    throw new Error('PRODUCTION_RECOVERY_COMPOSITION_CHANGED');
  }
  if (output.planVersion !== ledger.planVersion || output.derivativeSha256 !== ledger.derivativeSha256) {
    throw new Error('PRODUCTION_RECOVERY_COMPOSITION_CHANGED');
  }
  verifyManagedArtifacts(artifacts, output);
}

function verifyManagedArtifacts(artifacts: RecoveryScope['artifacts'], output: IssueCompositionRecordV2) {
  const derivative = artifacts.get(output.derivativeArtifactId!);
  const qc = artifacts.get(output.qcArtifactId!);
  if (derivative?.kind !== 'derivative' || derivative.sha256 !== output.derivativeSha256) {
    throw new Error('PRODUCTION_RECOVERY_DERIVATIVE_CHANGED');
  }
  if (qc?.kind !== 'report' || qc.sourceArtifactId !== derivative.sourceArtifactId) {
    throw new Error('PRODUCTION_RECOVERY_REPORT_CHANGED');
  }
  verifyArtifactJobs(output, [derivative, qc]);
}

function verifyArtifactJobs(output: IssueCompositionRecordV2, items: readonly { jobId?: string; projectId: string }[]) {
  for (const item of items) {
    if (item.jobId !== output.jobId || item.projectId !== output.projectId) throw new Error('PRODUCTION_RECOVERY_JOB_CHANGED');
  }
}

function recordedPlan({ recipe: { source }, ledger }: History) {
  const initial = source.kind === 'existing' ? source.expectedVersion : 1;
  const planId = source.kind === 'existing' ? source.planId : ledger?.planId;
  return { projectId: source.projectId, planId, initial, recorded: ledger?.planVersion ?? initial };
}

function isHistoricalPlan(workspace: ValidatedPersistedWorkspace, history: History) {
  const { projectId, planId, initial, recorded } = recordedPlan(history);
  if (!planId) return false;
  const plan = workspace.issuePlansById.get(planId);
  if (plan?.projectId !== projectId || plan.isSampleData) throw new Error('PRODUCTION_RECOVERY_PLAN_CHANGED');
  if (recorded > plan.version || recorded < initial) throw new Error('PRODUCTION_RECOVERY_PLAN_CHANGED');
  return recorded < plan.version;
}

function verifyLedger(scope: RecoveryScope, row: History, ledger: RecordedLedger) {
  const { source } = row.recipe;
  if (ledger.runRef !== row.runRef || ledger.projectId !== source.projectId) {
    throw new Error('PRODUCTION_RECOVERY_LEDGER_CHANGED');
  }
  if (source.kind === 'existing' && source.planId !== ledger.planId) throw new Error('PRODUCTION_RECOVERY_PLAN_CHANGED');
  if (row.recipe.nativeWordStructures) verifyTemplate(ledger, row.recipe);
  else verifyComposition(scope, ledger);
}

export function verifyProductionScope(scope: RecoveryScope, row: History, name: string) {
  if (name !== row.runRef + '.history.json' || fingerprint(row.recipe) !== row.runRef) {
    throw new Error('PRODUCTION_RECOVERY_RECIPE_CHANGED');
  }
  verifySources(scope.workspace, row.recipe);
  if (row.ledger) verifyLedger(scope, row, row.ledger);
  return isHistoricalPlan(scope.workspace, row);
}
