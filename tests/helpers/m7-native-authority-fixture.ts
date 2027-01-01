import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  buildAdmissionRequestDigestPayload,
  isIssueCompositionRecordComplete,
  type IssueCompositionRecordV2,
} from '../../packages/contracts/src/index.ts';
import { COORDINATED_HOST_LOCK_PATH } from '../../packages/native-bridge/src/durable-host-lock.ts';
import { ApprovalClaimJournal, sha256Utf8NfcJson } from '../../src/server/approval-claim-journal.ts';
import { LocalApprovalStore } from '../../src/server/approval-store.ts';
import {
  executionAdmissionRequestDigest,
  openExecutionAuthority,
} from '../../src/server/execution-authority-store.ts';
import {
  initializeNativeApprovalKey,
  loadNativeApprovalKey,
} from '../../src/server/native-approval-key.ts';
import { NativeJobStore } from '../../src/server/native-job-store.ts';
import {
  computeNativeStageAuthorityScopeDigest,
  computeNativeStageOperationDigest,
  signNativeStageApprovalHmac,
  type NativeStageAuthorityScope,
} from '../../src/server/production/neon106/native-stage-authority.ts';
import {
  readNativeStageLedger,
  resolveNextNativeStageFromLedger,
  resolvePlanIdFromSavedRecipe,
} from '../../src/server/production/neon106/native-run-stages.ts';
import { resolveNativeWordLayout } from '../../src/server/production/neon106/native-word-layout.ts';
import { lookupPastStep, type NativeRunStep, type RunSelectionData } from '../../src/server/production/neon106/run-storage.ts';
import type { ProjectRepository } from '../../src/server/repository.ts';

export interface ProvisionedNativeStageGrant {
  readonly executionRunId: string;
  readonly admissionId: string;
  readonly actorId: string;
  readonly claimId: string;
  readonly nativeJobId: string;
  readonly approvalId: string;
  readonly approvalSignature: string;
  readonly stage: NativeRunStep;
}

type CompleteComposition = IssueCompositionRecordV2 & { derivativeSha256: string };
type FixturePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type FixtureComposition = {
  readonly compositionId: string;
  readonly derivativeSha256: string;
  readonly derivativeArtifactId?: string;
  readonly idmlSourceFileId: string;
};

const TEST_HOST_SERIAL_LOCK_PATH = path.join(
  path.dirname(COORDINATED_HOST_LOCK_PATH),
  '.test-native-host-serial.lock',
);

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function parseLockOwnerPid(raw: string): number | null {
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown };
    return typeof parsed.pid === 'number' ? parsed.pid : null;
  } catch {
    return null;
  }
}

function isOtherProcessHoldingLock(raw: string): boolean {
  const pid = parseLockOwnerPid(raw);
  if (pid === null || pid === process.pid) return false;
  return isProcessAlive(pid);
}

async function readHostLockIfPresent(): Promise<string | null> {
  try {
    return await readFile(COORDINATED_HOST_LOCK_PATH, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return '';
  }
}

export async function cleanupCoordinatedHostLock(): Promise<void> {
  const raw = await readHostLockIfPresent();
  if (raw === null) return;
  if (raw.length > 0 && isOtherProcessHoldingLock(raw)) return;
  await rm(COORDINATED_HOST_LOCK_PATH, { force: true });
  await rm(`${COORDINATED_HOST_LOCK_PATH}.mutation-guard`, { force: true });
}

async function writeAndCloseSerialLock(handle: Awaited<ReturnType<typeof open>>): Promise<void> {
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), 'utf8');
  } finally {
    await handle.close();
  }
}

async function tryAcquireSerialLockFile(): Promise<boolean> {
  try {
    const handle = await open(TEST_HOST_SERIAL_LOCK_PATH, 'wx', 0o600);
    await writeAndCloseSerialLock(handle);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return false;
  }
}

async function clearStaleSerialLockIfDead(): Promise<boolean> {
  try {
    const raw = await readFile(TEST_HOST_SERIAL_LOCK_PATH, 'utf8');
    const pid = parseLockOwnerPid(raw);
    if (pid === null || isProcessAlive(pid)) return false;
    await rm(TEST_HOST_SERIAL_LOCK_PATH, { force: true });
    return true;
  } catch {
    return false;
  }
}

async function waitForSerialLockRetry(deadline: number): Promise<void> {
  if (await clearStaleSerialLockIfDead()) return;
  if (Date.now() > deadline) {
    throw new Error('TEST_HOST_SERIAL_LOCK_TIMEOUT');
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
}

async function acquireSerialTestLock(deadline: number): Promise<void> {
  while (!(await tryAcquireSerialLockFile())) {
    await waitForSerialLockRetry(deadline);
  }
}

export async function withSerializedNativeHostTestLock<T>(fn: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(TEST_HOST_SERIAL_LOCK_PATH), { recursive: true, mode: 0o700 });
  await acquireSerialTestLock(Date.now() + 60_000);
  try {
    return await fn();
  } finally {
    await cleanupCoordinatedHostLock();
    await rm(TEST_HOST_SERIAL_LOCK_PATH, { force: true });
  }
}

export async function ensureNativeAuthorityProvisioned(root: string): Promise<string> {
  const canonicalRoot = await realpath(root);
  const existingKey = await loadNativeApprovalKey({ dataRoot: canonicalRoot });
  if (!existingKey) {
    await initializeNativeApprovalKey(canonicalRoot);
  }
  const hmacKey = await loadNativeApprovalKey({ dataRoot: canonicalRoot });
  if (!hmacKey) {
    throw new Error('FAILED_TO_PROVISION_TEST_HMAC_KEY');
  }
  const authorityRoot = path.join(canonicalRoot, 'execution-authority-v1');
  const authority = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true });
  authority.close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { recursive: true, mode: 0o700 });
  return hmacKey;
}

async function resolveFixturePlanId(root: string, selection: RunSelectionData): Promise<string> {
  const fromRecipe = await resolvePlanIdFromSavedRecipe(root, selection);
  if (fromRecipe) return fromRecipe;
  const created = await lookupPastStep(root, selection, 'create_issue');
  const createdPlanId = created && 'planId' in created ? created.planId : undefined;
  if (!createdPlanId) throw new Error('TEST_FIXTURE_PLAN_NOT_FOUND');
  return createdPlanId;
}

function isCompleteCompositionWithHash(record: unknown): record is CompleteComposition {
  if (!record) return false;
  const candidate = record as IssueCompositionRecordV2;
  return isIssueCompositionRecordComplete(candidate) && Boolean(candidate.derivativeSha256);
}

async function findAppliedComposition(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
): Promise<CompleteComposition | null> {
  const applied = await lookupPastStep(root, selection, 'compose_idml');
  const compositionId = applied && 'compositionId' in applied ? applied.compositionId : undefined;
  if (!compositionId) return null;
  const byId = repo.getIssueComposition(compositionId);
  return isCompleteCompositionWithHash(byId) ? byId : null;
}

function isMatchingPlanComposition(
  record: unknown,
  plan: FixturePlan,
): record is CompleteComposition {
  if (!isCompleteCompositionWithHash(record)) return false;
  return record.planId === plan.planId && record.planVersion === plan.version;
}

async function resolvePlanAndComposition(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
) {
  const planId = await resolveFixturePlanId(root, selection);
  const plan = repo.getIssuePlan(planId);
  if (!plan) throw new Error('TEST_FIXTURE_PLAN_NOT_FOUND');
  const wordLayout = await resolveNativeWordLayout(root, repo, selection, plan);
  if (wordLayout) return { plan, composition: wordLayout };
  const applied = await findAppliedComposition(root, repo, selection);
  if (applied) return { plan, composition: applied };
  const composition = repo
    .listIssueCompositions(plan.projectId)
    .filter((r) => isMatchingPlanComposition(r, plan))
    .at(-1);
  if (!composition) throw new Error('TEST_FIXTURE_COMPOSITION_NOT_FOUND');
  return { plan, composition };
}

async function resolveFixtureTargetStage(params: {
  readonly canonicalRoot: string;
  readonly selection: RunSelectionData;
  readonly plan: FixturePlan;
  readonly composition: FixtureComposition;
  readonly explicitStage?: NativeRunStep;
}): Promise<NativeRunStep> {
  if (params.explicitStage) return params.explicitStage;
  const ledger = await readNativeStageLedger(params.canonicalRoot, params.selection, {
    planId: params.plan.planId,
    planVersion: params.plan.version,
    compositionId: params.composition.compositionId,
    derivativeSha256: params.composition.derivativeSha256,
  });
  const derivedFrom = params.plan.derivedFrom;
  const requiresThreeWay = Boolean(derivedFrom && derivedFrom.purpose === 'manuscript-revision');
  const stage = resolveNextNativeStageFromLedger({
    ledger,
    requiresThreeWayRevision: requiresThreeWay,
  });
  if (!stage) throw new Error('TEST_FIXTURE_NO_NEXT_STAGE');
  return stage;
}

async function openFixtureDurableStores(canonicalRoot: string) {
  const approvalStorePath = path.join(canonicalRoot, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath);
  const jobStore = new NativeJobStore(path.join(canonicalRoot, 'native-jobs-v1'));
  const claimJournal = new ApprovalClaimJournal(path.join(canonicalRoot, 'approval-claims-v1'), {
    approvalStorePath,
  });
  await approvalStore.load();
  await jobStore.load();
  await claimJournal.load();
  return { approvalStore, jobStore, claimJournal };
}

function computeFixtureAdmissionDigests(params: {
  readonly selection: RunSelectionData;
  readonly plan: FixturePlan;
  readonly composition: FixtureComposition;
  readonly stage: NativeRunStep;
}) {
  const { selection, plan, composition, stage } = params;
  const operationDigest = computeNativeStageOperationDigest({
    projectId: selection.projectId,
    runRef: selection.runRef,
    planId: plan.planId,
    planVersion: plan.version,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
    stage,
  });
  const sourceArtifactId = composition.derivativeArtifactId ?? `art-${randomUUID()}`;
  const resolvedTargetDigest = sha256Utf8NfcJson({
    projectId: selection.projectId,
    runRef: selection.runRef,
    compositionId: composition.compositionId,
    stage,
  });
  return { operationDigest, sourceArtifactId, resolvedTargetDigest };
}

async function createFixtureApprovalRecord(params: {
  readonly approvalStore: LocalApprovalStore;
  readonly selection: RunSelectionData;
  readonly plan: FixturePlan;
  readonly actorId: string;
  readonly sourceFile: { readonly fileId: string; readonly sha256: string };
  readonly documentFingerprint: string;
  readonly operationDigest: string;
  readonly sourceArtifactId: string;
  readonly resolvedTargetDigest: string;
}) {
  const { approvalStore, selection, plan, actorId, sourceFile, documentFingerprint } = params;
  return approvalStore.create(
    {
      projectId: selection.projectId,
      documentId: sourceFile.fileId,
      sourceSha256: sourceFile.sha256,
      documentFingerprint,
      operationDigest: params.operationDigest,
      planId: plan.planId,
      planVersion: plan.version,
      capabilities: ['replace-story-content'],
      sourceArtifactId: params.sourceArtifactId,
      resolvedTargetDigest: params.resolvedTargetDigest,
    },
    actorId,
    new Date(Date.now() + 300_000).toISOString(),
  );
}

async function admitFixtureClaimAndJob(params: {
  readonly canonicalRoot: string;
  readonly selection: RunSelectionData;
  readonly plan: FixturePlan;
  readonly composition: FixtureComposition;
  readonly stage: NativeRunStep;
  readonly actorId: string;
  readonly sourceFile: { readonly fileId: string; readonly sha256: string };
  readonly documentFingerprint: string;
}): Promise<{ approvalId: string; claimId: string; nativeJobId: string }> {
  const { canonicalRoot, selection, plan, composition, stage, actorId, sourceFile, documentFingerprint } = params;
  const digests = computeFixtureAdmissionDigests({ selection, plan, composition, stage });
  const { approvalStore, jobStore, claimJournal } = await openFixtureDurableStores(canonicalRoot);
  const approval = await createFixtureApprovalRecord({
    approvalStore,
    selection,
    plan,
    actorId,
    sourceFile,
    documentFingerprint,
    ...digests,
  });
  const requestDigest = sha256Utf8NfcJson(
    buildAdmissionRequestDigestPayload({
      projectId: selection.projectId,
      mode: 'mutate',
      documentId: sourceFile.fileId,
      sourceArtifactId: digests.sourceArtifactId,
      sourceSha256: sourceFile.sha256,
      issuePlanId: plan.planId,
      issuePlanVersion: plan.version,
      operationDigest: digests.operationDigest,
      resolvedTargetDigest: digests.resolvedTargetDigest,
      approvalId: approval.approvalId,
    }),
  );
  const fenced = await claimJournal.executeFencedAdmission({
    approvalStore,
    jobStore,
    projectId: selection.projectId,
    idempotencyKey: `stage-idem-${randomUUID()}`,
    approvalId: approval.approvalId,
    actorId,
    mode: 'mutate',
    documentId: sourceFile.fileId,
    sourceArtifactId: digests.sourceArtifactId,
    sourceSha256: sourceFile.sha256,
    documentFingerprint,
    planId: plan.planId,
    planVersion: plan.version,
    capabilities: ['replace-story-content'],
    operationDigest: digests.operationDigest,
    resolvedTargetDigest: digests.resolvedTargetDigest,
    requestDigest,
  });
  if (!fenced.job) throw new Error('TEST_FIXTURE_JOB_ADMISSION_FAILED');
  return {
    approvalId: approval.approvalId,
    claimId: fenced.claim.claimId,
    nativeJobId: fenced.job.jobId,
  };
}

function admitExecutionAuthorityRun(params: {
  readonly canonicalRoot: string;
  readonly actorId: string;
  readonly scope: NativeStageAuthorityScope;
  readonly hmacKey: string;
}): ProvisionedNativeStageGrant {
  const { canonicalRoot, actorId, scope, hmacKey } = params;
  const authority = openExecutionAuthority({
    dataRoot: path.join(canonicalRoot, 'execution-authority-v1'),
    initialize: false,
  });
  try {
    const run = authority.createRun({ actorId, scope });
    const authApproval = authority.issueApproval({
      runId: run.runId,
      actorId,
      expiresAt: Date.now() + 300_000,
    });
    const idemKey = `exec-idem-${randomUUID()}`;
    const authReqDigest = executionAdmissionRequestDigest(
      run.runId,
      run.scopeDigest,
      authApproval.approvalId,
      idemKey,
    );
    const admitted = authority.admit({
      runId: run.runId,
      actorId,
      approvalId: authApproval.approvalId,
      idempotencyKey: idemKey,
      requestDigest: authReqDigest,
    });
    const approvalSignature = signNativeStageApprovalHmac(
      {
        executionRunId: run.runId,
        admissionId: admitted.admissionId,
        actorId,
        scopeDigest: computeNativeStageAuthorityScopeDigest(scope),
        claimId: scope.claimId,
        nativeJobId: scope.nativeJobId,
        approvalId: scope.approvalId,
      },
      hmacKey,
    );
    return {
      executionRunId: run.runId,
      admissionId: admitted.admissionId,
      actorId,
      claimId: scope.claimId,
      nativeJobId: scope.nativeJobId,
      approvalId: scope.approvalId,
      approvalSignature,
      stage: scope.stage,
    };
  } finally {
    authority.close();
  }
}

export async function provisionNativeStageGrant(params: {
  readonly root: string;
  readonly repo: ProjectRepository;
  readonly selection: RunSelectionData;
  readonly stage?: NativeRunStep;
  readonly actorId?: string;
}): Promise<ProvisionedNativeStageGrant> {
  const canonicalRoot = await realpath(params.root);
  const hmacKey = await ensureNativeAuthorityProvisioned(canonicalRoot);
  const actorId = params.actorId ?? 'operator-local';
  const { plan, composition } = await resolvePlanAndComposition(
    canonicalRoot,
    params.repo,
    params.selection,
  );
  const stage = await resolveFixtureTargetStage({
    canonicalRoot,
    selection: params.selection,
    plan,
    composition,
    explicitStage: params.stage,
  });
  const sourceFile = params.repo.getFile(composition.idmlSourceFileId);
  const idmlReport = params.repo.getIdmlReport(composition.idmlSourceFileId);
  if (!sourceFile || !idmlReport) throw new Error('TEST_FIXTURE_SOURCE_MISSING');
  const { approvalId, claimId, nativeJobId } = await admitFixtureClaimAndJob({
    canonicalRoot,
    selection: params.selection,
    plan,
    composition,
    stage,
    actorId,
    sourceFile,
    documentFingerprint: idmlReport.documentFingerprint,
  });
  const scope: NativeStageAuthorityScope = {
    kind: 'native-stage-v1',
    productionRunId: `run-${params.selection.runRef.slice(0, 16)}:${stage}:${randomUUID().slice(0, 8)}`,
    projectId: params.selection.projectId,
    runRef: params.selection.runRef,
    planId: plan.planId,
    planVersion: plan.version,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
    stage,
    claimId,
    nativeJobId,
    approvalId,
  };
  return admitExecutionAuthorityRun({ canonicalRoot, actorId, scope, hmacKey });
}
