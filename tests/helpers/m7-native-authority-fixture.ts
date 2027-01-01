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

export async function cleanupCoordinatedHostLock(): Promise<void> {
  try {
    const raw = await readFile(COORDINATED_HOST_LOCK_PATH, 'utf8');
    const parsed = JSON.parse(raw) as { pid?: unknown };
    if (typeof parsed.pid === 'number' && parsed.pid !== process.pid && isProcessAlive(parsed.pid)) {
      return;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  await rm(COORDINATED_HOST_LOCK_PATH, { force: true });
  await rm(`${COORDINATED_HOST_LOCK_PATH}.mutation-guard`, { force: true });
}

export async function withSerializedNativeHostTestLock<T>(fn: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(TEST_HOST_SERIAL_LOCK_PATH), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 60_000;
  while (true) {
    try {
      const handle = await open(TEST_HOST_SERIAL_LOCK_PATH, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), 'utf8');
      } finally {
        await handle.close();
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        const raw = await readFile(TEST_HOST_SERIAL_LOCK_PATH, 'utf8');
        const parsed = JSON.parse(raw) as { pid?: unknown };
        if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) {
          await rm(TEST_HOST_SERIAL_LOCK_PATH, { force: true });
          continue;
        }
      } catch {
        // Concurrent creator may still be writing; retry.
      }
      if (Date.now() > deadline) {
        throw new Error('TEST_HOST_SERIAL_LOCK_TIMEOUT');
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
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

async function resolvePlanAndComposition(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
) {
  let planId = await resolvePlanIdFromSavedRecipe(root, selection);
  if (!planId) {
    const created = await lookupPastStep(root, selection, 'create_issue');
    if (created && 'planId' in created && created.planId) {
      planId = created.planId;
    }
  }
  if (!planId) throw new Error('TEST_FIXTURE_PLAN_NOT_FOUND');
  const plan = repo.getIssuePlan(planId);
  if (!plan) throw new Error('TEST_FIXTURE_PLAN_NOT_FOUND');
  const wordLayout = await resolveNativeWordLayout(root, repo, selection, plan);
  if (wordLayout) {
    return { plan, composition: wordLayout };
  }
  const applied = await lookupPastStep(root, selection, 'compose_idml');
  if (applied && 'compositionId' in applied && applied.compositionId) {
    const byId = repo.getIssueComposition(applied.compositionId);
    if (byId && isIssueCompositionRecordComplete(byId) && byId.derivativeSha256) {
      return {
        plan,
        composition: byId as IssueCompositionRecordV2 & { derivativeSha256: string },
      };
    }
  }
  const composition = repo
    .listIssueCompositions(plan.projectId)
    .filter(
      (r): r is IssueCompositionRecordV2 & { derivativeSha256: string } =>
        isIssueCompositionRecordComplete(r) &&
        r.planId === plan.planId &&
        r.planVersion === plan.version &&
        Boolean(r.derivativeSha256),
    )
    .at(-1);
  if (!composition) throw new Error('TEST_FIXTURE_COMPOSITION_NOT_FOUND');
  return { plan, composition };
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
  const ledger = await readNativeStageLedger(canonicalRoot, params.selection, {
    planId: plan.planId,
    planVersion: plan.version,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
  });
  const requiresThreeWay = plan.derivedFrom?.purpose === 'manuscript-revision';
  const stage =
    params.stage ??
    resolveNextNativeStageFromLedger({ ledger, requiresThreeWayRevision: requiresThreeWay });
  if (!stage) throw new Error('TEST_FIXTURE_NO_NEXT_STAGE');

  const sourceFile = params.repo.getFile(composition.idmlSourceFileId);
  const idmlReport = params.repo.getIdmlReport(composition.idmlSourceFileId);
  if (!sourceFile || !idmlReport) throw new Error('TEST_FIXTURE_SOURCE_MISSING');

  const operationDigest = computeNativeStageOperationDigest({
    projectId: params.selection.projectId,
    runRef: params.selection.runRef,
    planId: plan.planId,
    planVersion: plan.version,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
    stage,
  });
  const sourceArtifactId =
    'derivativeArtifactId' in composition && composition.derivativeArtifactId
      ? composition.derivativeArtifactId
      : `art-${randomUUID()}`;
  const resolvedTargetDigest = sha256Utf8NfcJson({
    projectId: params.selection.projectId,
    runRef: params.selection.runRef,
    compositionId: composition.compositionId,
    stage,
  });

  const approvalStorePath = path.join(canonicalRoot, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath);
  const jobStore = new NativeJobStore(path.join(canonicalRoot, 'native-jobs-v1'));
  const claimJournal = new ApprovalClaimJournal(path.join(canonicalRoot, 'approval-claims-v1'), {
    approvalStorePath,
  });
  await approvalStore.load();
  await jobStore.load();
  await claimJournal.load();

  const expiresAtIso = new Date(Date.now() + 300_000).toISOString();
  const approval = await approvalStore.create(
    {
      projectId: params.selection.projectId,
      documentId: sourceFile.fileId,
      sourceSha256: sourceFile.sha256,
      documentFingerprint: idmlReport.documentFingerprint,
      operationDigest,
      planId: plan.planId,
      planVersion: plan.version,
      capabilities: ['replace-story-content'],
      sourceArtifactId,
      resolvedTargetDigest,
    },
    actorId,
    expiresAtIso,
  );

  const requestDigest = sha256Utf8NfcJson(
    buildAdmissionRequestDigestPayload({
      projectId: params.selection.projectId,
      mode: 'mutate',
      documentId: sourceFile.fileId,
      sourceArtifactId,
      sourceSha256: sourceFile.sha256,
      issuePlanId: plan.planId,
      issuePlanVersion: plan.version,
      operationDigest,
      resolvedTargetDigest,
      approvalId: approval.approvalId,
    }),
  );

  const fenced = await claimJournal.executeFencedAdmission({
    approvalStore,
    jobStore,
    projectId: params.selection.projectId,
    idempotencyKey: `stage-idem-${randomUUID()}`,
    approvalId: approval.approvalId,
    actorId,
    mode: 'mutate',
    documentId: sourceFile.fileId,
    sourceArtifactId,
    sourceSha256: sourceFile.sha256,
    documentFingerprint: idmlReport.documentFingerprint,
    planId: plan.planId,
    planVersion: plan.version,
    capabilities: ['replace-story-content'],
    operationDigest,
    resolvedTargetDigest,
    requestDigest,
  });
  if (!fenced.job) throw new Error('TEST_FIXTURE_JOB_ADMISSION_FAILED');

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
    claimId: fenced.claim.claimId,
    nativeJobId: fenced.job.jobId,
    approvalId: approval.approvalId,
  };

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
      stage,
    };
  } finally {
    authority.close();
  }
}
