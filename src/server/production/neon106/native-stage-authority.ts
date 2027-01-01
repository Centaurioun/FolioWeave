import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  buildAdmissionBindingDigestPayload,
  buildAdmissionRequestDigestPayload,
  canonicalizeUtf8NfcJson,
  NativeJobRecordSchema,
  type IssueCompositionRecordV2,
  type NativeJobRecord,
} from '../../../../packages/contracts/src/index.ts';
import type {
  AdmissionClaimBinding,
  AdmissionClaimVerificationContext,
} from '../../../../packages/native-bridge/src/native-publishing-admission.ts';
import { ApprovalClaimJournal, sha256Utf8NfcJson } from '../../approval-claim-journal.ts';
import { LocalApprovalStore } from '../../approval-store.ts';
import { createDurableAdmissionClaimVerifier } from '../../native-admission-verifier.ts';
import { loadNativeApprovalKey } from '../../native-approval-key.ts';
import { NativeJobStore } from '../../native-job-store.ts';
import type { ProjectRepository } from '../../repository.ts';
import {
  getLeaseWriterFenceToken,
  tryAcquireProjectWriterLease,
  type ProjectWriterLease,
} from '../../writer-authority.ts';
import { IssueError } from '../issue.ts';
import type { NativeRunStep, RunSelectionData } from './run-storage.ts';

/**
 * Architectural Note (Dual Native Dispatch Path):
 * `advanceNativeStage` intentionally retains a second native dispatch path outside
 * `ExecutionCoordinator` to preserve single-stage MCP ergonomics. Any future authority,
 * approval-consumption, host-lock, or recovery contract changes MUST be applied to BOTH
 * `src/server/coordinated-native-worker.ts` and `src/server/production/neon106/native-stage-executor.ts`.
 */

const STAGE_APPROVAL_DOMAIN = 'folioweave-native-stage-approval-v1';
const HEX_SHA256_RE = /^[a-f0-9]{64}$/;
const DEFAULT_STAGE_APPROVAL_TTL_MS = 10 * 60 * 1000;

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type CompositionRecord = {
  readonly compositionId: string;
  readonly idmlSourceFileId: string;
  readonly idmlSourceSha256: string;
  readonly derivativeSha256: string;
  readonly derivativeArtifactId?: string | null;
};

export interface NativeStageApprovalClaim {
  readonly approvalId: string;
  readonly claimId: string;
  readonly actorId: string;
  readonly approvalSignature: string;
}

export interface NativeStageAuthorityHandle {
  readonly jobId: string;
  readonly claimId: string;
  readonly approvalId: string;
  readonly actorId: string;
  markDispatched(): Promise<void>;
  markSucceeded(): Promise<void>;
  markFailed(failureCode: string): Promise<void>;
  markUnknownOutcome(reason: string): Promise<void>;
}

function isNonEmpty(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function hasCompleteNativeStageApprovalClaim(
  input: Partial<NativeStageApprovalClaim> | undefined,
): input is NativeStageApprovalClaim {
  if (!input) return false;
  if (!isNonEmpty(input.approvalId) || !isNonEmpty(input.claimId)) return false;
  if (!isNonEmpty(input.actorId)) return false;
  return typeof input.approvalSignature === 'string' && HEX_SHA256_RE.test(input.approvalSignature);
}

export function computeNativeStageApprovalSignature(params: {
  key: string;
  projectId: string;
  runRef: string;
  stage: NativeRunStep;
  stageDigest: string;
  approvalId: string;
  claimId: string;
  actorId: string;
}): string {
  const payload = canonicalizeUtf8NfcJson({
    domain: STAGE_APPROVAL_DOMAIN,
    projectId: params.projectId,
    runRef: params.runRef,
    stage: params.stage,
    stageDigest: params.stageDigest,
    approvalId: params.approvalId,
    claimId: params.claimId,
    actorId: params.actorId,
  });
  return createHmac('sha256', params.key).update(payload, 'utf8').digest('hex');
}

function verifySignatureConstantTime(expectedHex: string, actualHex: string): boolean {
  if (!HEX_SHA256_RE.test(actualHex)) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = Buffer.from(actualHex, 'hex');
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function resolveFirstDocxSha256(repo: ProjectRepository, plan: IssuePlan, fallbackSha: string): string {
  const firstArticle = plan.articles[0] ? repo.getArticle(plan.articles[0].articleId) : undefined;
  const firstFile = firstArticle ? repo.getFile(firstArticle.sourceFileId) : undefined;
  return firstFile?.sha256 ?? fallbackSha;
}

async function openBoundAuthorityStores(canonicalRoot: string, lease: ProjectWriterLease) {
  const fenceToken = getLeaseWriterFenceToken(lease);
  const approvalStorePath = path.join(canonicalRoot, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath, { fenceToken });
  const jobStore = new NativeJobStore(path.join(canonicalRoot, 'native-jobs-v1'), { fenceToken });
  const claimJournal = new ApprovalClaimJournal(path.join(canonicalRoot, 'approval-claims-v1'), {
    approvalStorePath: approvalStore.getStoragePath(),
    fenceToken,
  });
  await approvalStore.load();
  await jobStore.load();
  await claimJournal.load();
  return { approvalStore, jobStore, claimJournal };
}

function buildStageAdmissionPayloads(params: {
  claim: NonNullable<Awaited<ReturnType<ApprovalClaimJournal['getClaim']>>>;
  approvalClaim: NativeStageApprovalClaim;
  stage: NativeRunStep;
  currentDigest: string;
  runDir: string;
  plan: IssuePlan;
  composition: CompositionRecord;
  documentFingerprint: string;
  sourceDocxSha256: string;
}): { binding: AdmissionClaimBinding; context: AdmissionClaimVerificationContext } {
  const targetStoryId = params.plan.articles[0]?.targetStoryId ?? params.stage;
  const jobId = params.claim.jobId!;
  const binding: AdmissionClaimBinding = {
    claimId: params.claim.claimId,
    jobId,
    approvalId: params.approvalClaim.approvalId,
    actorId: params.approvalClaim.actorId,
    operationId: params.stage,
    requestDigest: params.claim.requestDigest,
    bindingDigest: params.claim.bindingDigest,
    operationDigest: params.currentDigest,
    resolvedTargetDigest: params.claim.resolvedTargetDigest,
    sourceArtifactId: params.claim.sourceArtifactId,
    sourceSha256: params.composition.idmlSourceSha256,
    sourceDocxSha256: params.sourceDocxSha256,
    composedIdmlSha256: params.composition.derivativeSha256,
    documentFingerprint: params.documentFingerprint,
    targetStoryId,
    expectedVersion: params.plan.version,
    planVersion: params.plan.version,
    outputScope: params.runDir,
    state: 'job_admitted',
  };
  const context: AdmissionClaimVerificationContext = {
    jobId,
    actorId: params.approvalClaim.actorId,
    operationId: params.stage,
    sourceDocxSha256: params.sourceDocxSha256,
    templateInddSha256: null,
    composedIdmlSha256: params.composition.derivativeSha256,
    documentFingerprint: params.documentFingerprint,
    targetStoryId,
    expectedVersion: params.plan.version,
    planVersion: params.plan.version,
    outputScope: params.runDir,
  };
  return { binding, context };
}

function createAuthorityHandle(params: {
  jobId: string;
  claimId: string;
  approvalClaim: NativeStageApprovalClaim;
  stores: Awaited<ReturnType<typeof openBoundAuthorityStores>>;
}): NativeStageAuthorityHandle {
  const { jobId, claimId, approvalClaim, stores } = params;
  return {
    jobId,
    claimId,
    approvalId: approvalClaim.approvalId,
    actorId: approvalClaim.actorId,
    async markDispatched() {
      await stores.claimJournal.markDispatched(claimId, stores.jobStore);
    },
    async markSucceeded() {
      await stores.jobStore.reload();
      const job = await stores.jobStore.get(jobId);
      if (job?.state === 'running') {
        await stores.jobStore.transition(jobId, 'succeeded');
      }
    },
    async markFailed(failureCode: string) {
      await stores.jobStore.reload();
      const job = await stores.jobStore.get(jobId);
      if (job?.state === 'running') {
        await stores.jobStore.transition(jobId, 'failed', { failureCode });
      }
    },
    async markUnknownOutcome(reason: string) {
      await stores.claimJournal.markUnknownOutcome(claimId, stores.jobStore, reason);
    },
  };
}

export async function verifyAndPrepareNativeStageAuthority(params: {
  canonicalRoot: string;
  lease: ProjectWriterLease;
  repo: ProjectRepository;
  selection: RunSelectionData;
  plan: IssuePlan;
  composition: CompositionRecord;
  stage: NativeRunStep;
  currentDigest: string;
  runDir: string;
  approvalClaim: Partial<NativeStageApprovalClaim>;
}): Promise<NativeStageAuthorityHandle> {
  const approvalKey = await loadNativeApprovalKey({ dataRoot: params.canonicalRoot });
  if (!approvalKey) {
    throw new IssueError('NATIVE_APPROVAL_KEY_MISSING');
  }
  if (!hasCompleteNativeStageApprovalClaim(params.approvalClaim)) {
    throw new IssueError('NATIVE_STAGE_APPROVAL_REQUIRED');
  }
  const claimInput = params.approvalClaim;
  const expectedSig = computeNativeStageApprovalSignature({
    key: approvalKey,
    projectId: params.selection.projectId,
    runRef: params.selection.runRef,
    stage: params.stage,
    stageDigest: params.currentDigest,
    approvalId: claimInput.approvalId,
    claimId: claimInput.claimId,
    actorId: claimInput.actorId,
  });
  if (!verifySignatureConstantTime(expectedSig, claimInput.approvalSignature)) {
    throw new IssueError('NATIVE_STAGE_APPROVAL_SIGNATURE_INVALID');
  }

  const stores = await openBoundAuthorityStores(params.canonicalRoot, params.lease);
  const claim = await stores.claimJournal.getClaim(claimInput.claimId);
  if (!claim || !claim.jobId) {
    throw new IssueError('NATIVE_STAGE_CLAIM_NOT_FOUND');
  }
  if (claim.operationDigest !== params.currentDigest) {
    throw new IssueError('NATIVE_STAGE_APPROVAL_DIGEST_MISMATCH');
  }
  if (claim.projectId !== params.selection.projectId) {
    throw new IssueError('NATIVE_STAGE_APPROVAL_SCOPE_MISMATCH');
  }

  const idmlReport = params.repo.getIdmlReport(params.composition.idmlSourceFileId);
  if (!idmlReport) {
    throw new IssueError('NATIVE_STAGE_SOURCE_METADATA_MISSING');
  }
  const sourceDocxSha256 = resolveFirstDocxSha256(
    params.repo,
    params.plan,
    params.composition.idmlSourceSha256,
  );
  const { binding, context } = buildStageAdmissionPayloads({
    claim,
    approvalClaim: claimInput,
    stage: params.stage,
    currentDigest: params.currentDigest,
    runDir: params.runDir,
    plan: params.plan,
    composition: params.composition,
    documentFingerprint: idmlReport.documentFingerprint,
    sourceDocxSha256,
  });
  const authorizedOutputRoot = path.join(params.canonicalRoot, '.local', 'artifacts', 'publishing');
  const verifyAdmission = createDurableAdmissionClaimVerifier({
    claimJournal: stores.claimJournal,
    approvalStore: stores.approvalStore,
    jobStore: stores.jobStore,
    authorizedOutputRoot,
  });
  await verifyAdmission(binding, context);

  return createAuthorityHandle({
    jobId: claim.jobId,
    claimId: claim.claimId,
    approvalClaim: claimInput,
    stores,
  });
}

function buildAdmissionDigests(params: {
  projectId: string;
  runRef: string;
  stage: NativeRunStep;
  stageDigest: string;
  composition: CompositionRecord;
  plan: IssuePlan;
  documentFingerprint: string;
  sourceArtifactId: string;
  resolvedTargetDigest: string;
  approvalId: string;
  actorId: string;
  expiresAt: string;
  capabilities: string[];
}): { requestDigest: string; idempotencyKey: string; bindingDigest: string } {
  const requestDigest = sha256Utf8NfcJson(
    buildAdmissionRequestDigestPayload({
      projectId: params.projectId,
      mode: 'mutate',
      documentId: params.composition.idmlSourceFileId,
      sourceArtifactId: params.sourceArtifactId,
      sourceSha256: params.composition.idmlSourceSha256,
      issuePlanId: params.plan.planId,
      issuePlanVersion: params.plan.version,
      operationDigest: params.stageDigest,
      resolvedTargetDigest: params.resolvedTargetDigest,
      approvalId: params.approvalId,
    }),
  );
  const idempotencyKey = `native-stage:${params.runRef.slice(0, 12)}:${params.stage}:${randomUUID()}`;
  const bindingDigest = sha256Utf8NfcJson(
    buildAdmissionBindingDigestPayload({
      approvalId: params.approvalId,
      actorId: params.actorId,
      projectId: params.projectId,
      documentId: params.composition.idmlSourceFileId,
      sourceArtifactId: params.sourceArtifactId,
      sourceSha256: params.composition.idmlSourceSha256,
      documentFingerprint: params.documentFingerprint,
      planId: params.plan.planId,
      planVersion: params.plan.version,
      capabilities: params.capabilities,
      operationDigest: params.stageDigest,
      resolvedTargetDigest: params.resolvedTargetDigest,
      idempotencyKey,
      requestDigest,
      expiresAt: params.expiresAt,
    }),
  );
  return { requestDigest, idempotencyKey, bindingDigest };
}

async function admitStageApprovalUnderLease(params: {
  canonicalRoot: string;
  lease: ProjectWriterLease;
  selection: RunSelectionData;
  plan: IssuePlan;
  composition: CompositionRecord;
  documentFingerprint: string;
  stage: NativeRunStep;
  stageDigest: string;
  actorId: string;
  ttlMs: number;
  approvalKey: string;
}): Promise<NativeStageApprovalClaim & { readonly jobId: string }> {
  const stores = await openBoundAuthorityStores(params.canonicalRoot, params.lease);
  const sourceArtifactId = params.composition.derivativeArtifactId ?? params.composition.idmlSourceFileId;
  const resolvedTargetDigest = createHash('sha256')
    .update(canonicalizeUtf8NfcJson({ stage: params.stage, stageDigest: params.stageDigest }))
    .digest('hex');
  const capabilities = ['mutate'];
  const expiresAt = new Date(Date.now() + params.ttlMs).toISOString();
  const approval = await stores.approvalStore.create(
    {
      projectId: params.selection.projectId,
      documentId: params.composition.idmlSourceFileId,
      sourceSha256: params.composition.idmlSourceSha256,
      documentFingerprint: params.documentFingerprint,
      operationDigest: params.stageDigest,
      planId: params.plan.planId,
      planVersion: params.plan.version,
      capabilities,
      sourceArtifactId,
      resolvedTargetDigest,
    },
    params.actorId,
    expiresAt,
  );
  const digests = buildAdmissionDigests({
    projectId: params.selection.projectId,
    runRef: params.selection.runRef,
    stage: params.stage,
    stageDigest: params.stageDigest,
    composition: params.composition,
    plan: params.plan,
    documentFingerprint: params.documentFingerprint,
    sourceArtifactId,
    resolvedTargetDigest,
    approvalId: approval.approvalId,
    actorId: params.actorId,
    expiresAt: approval.expiresAt,
    capabilities,
  });
  const admitted = await stores.claimJournal.executeFencedAdmission({
    approvalStore: stores.approvalStore,
    jobStore: stores.jobStore,
    projectId: params.selection.projectId,
    idempotencyKey: digests.idempotencyKey,
    approvalId: approval.approvalId,
    actorId: params.actorId,
    mode: 'mutate',
    documentId: params.composition.idmlSourceFileId,
    sourceArtifactId,
    sourceSha256: params.composition.idmlSourceSha256,
    documentFingerprint: params.documentFingerprint,
    planId: params.plan.planId,
    planVersion: params.plan.version,
    capabilities,
    operationDigest: params.stageDigest,
    resolvedTargetDigest,
    requestDigest: digests.requestDigest,
    expectedBindingDigest: digests.bindingDigest,
  });
  if (admitted.outcome !== 'admitted' || !admitted.job) {
    throw new IssueError('NATIVE_STAGE_APPROVAL_ADMISSION_FAILED');
  }
  const approvalSignature = computeNativeStageApprovalSignature({
    key: params.approvalKey,
    projectId: params.selection.projectId,
    runRef: params.selection.runRef,
    stage: params.stage,
    stageDigest: params.stageDigest,
    approvalId: approval.approvalId,
    claimId: admitted.claim.claimId,
    actorId: params.actorId,
  });
  return {
    approvalId: approval.approvalId,
    claimId: admitted.claim.claimId,
    actorId: params.actorId,
    approvalSignature,
    jobId: admitted.job.jobId,
  };
}

/**
 * Issues a durable, single-use, HMAC-signed approval claim for a specific native stage digest
 * using `LocalApprovalStore`, `ApprovalClaimJournal`, `NativeJobStore`, and `loadNativeApprovalKey`.
 */
export async function issueNativeStageApprovalClaim(params: {
  root: string;
  repo: ProjectRepository;
  selection: RunSelectionData;
  plan: IssuePlan;
  composition: CompositionRecord;
  stage: NativeRunStep;
  stageDigest: string;
  actorId: string;
  ttlMs?: number;
}): Promise<NativeStageApprovalClaim & { readonly jobId: string }> {
  const canonicalRoot = await realpath(params.root);
  const approvalKey = await loadNativeApprovalKey({ dataRoot: canonicalRoot });
  if (!approvalKey) {
    throw new IssueError('NATIVE_APPROVAL_KEY_MISSING');
  }
  const idmlReport = params.repo.getIdmlReport(params.composition.idmlSourceFileId);
  if (!idmlReport) {
    throw new IssueError('NATIVE_STAGE_SOURCE_METADATA_MISSING');
  }
  const leaseResult = await tryAcquireProjectWriterLease(canonicalRoot, { createRoot: false });
  if (!leaseResult.acquired) {
    throw new IssueError('WORKSPACE_WRITER_BUSY');
  }
  try {
    return await admitStageApprovalUnderLease({
      canonicalRoot,
      lease: leaseResult.lease,
      selection: params.selection,
      plan: params.plan,
      composition: params.composition,
      documentFingerprint: idmlReport.documentFingerprint,
      stage: params.stage,
      stageDigest: params.stageDigest,
      actorId: params.actorId,
      ttlMs: params.ttlMs ?? DEFAULT_STAGE_APPROVAL_TTL_MS,
      approvalKey,
    });
  } finally {
    await leaseResult.lease.release();
  }
}

export interface StageJobScopeParams {
  readonly canonicalRoot: string;
  readonly runRef: string;
  readonly record: { readonly jobId?: string; readonly stage: NativeRunStep };
  readonly projectId: string;
  readonly plan: { readonly planId: string; readonly version: number };
  readonly composition: {
    readonly jobId: string;
    readonly idmlSourceFileId: string;
    readonly idmlSourceSha256: string;
  };
}

async function isPrivateDirAt(dirPath: string): Promise<boolean> {
  const info = await lstat(dirPath);
  if (!info.isDirectory()) return false;
  const uid = process.getuid ? process.getuid() : info.uid;
  if (info.uid !== uid || (info.mode & 0o077) !== 0) return false;
  return (await realpath(dirPath)) === dirPath;
}

async function isPrivateFileAt(filePath: string): Promise<boolean> {
  const info = await lstat(filePath);
  if (!info.isFile() || info.nlink !== 1) return false;
  const uid = process.getuid ? process.getuid() : info.uid;
  if (info.uid !== uid || (info.mode & 0o077) !== 0) return false;
  return (await realpath(filePath)) === filePath;
}

async function readPrivateJobJournal(canonicalRoot: string): Promise<string | null> {
  const storeDir = path.join(canonicalRoot, 'native-jobs-v1');
  const journalPath = path.join(storeDir, 'jobs.journal');
  try {
    if (!(await isPrivateDirAt(storeDir))) return null;
    if (!(await isPrivateFileAt(journalPath))) return null;
    const raw = await readFile(journalPath, 'utf8');
    const lastNewline = raw.lastIndexOf('\n');
    return lastNewline >= 0 ? raw.slice(0, lastNewline) : null;
  } catch {
    return null;
  }
}

function parseJobRecordFromLine(line: string): NativeJobRecord | null {
  try {
    const parsed = JSON.parse(line) as { job?: unknown };
    const result = NativeJobRecordSchema.safeParse(parsed.job);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function findJobRecordInJournal(journalText: string, jobId: string): NativeJobRecord | null {
  const lines = journalText.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line || !line.includes(jobId)) continue;
    const job = parseJobRecordFromLine(line);
    if (job && job.jobId === jobId) return job;
  }
  return null;
}

function matchesStageJobScope(job: NativeJobRecord, params: StageJobScopeParams): boolean {
  if (job.projectId !== params.projectId) return false;
  if (job.issuePlanId !== params.plan.planId || job.issuePlanVersion !== params.plan.version) return false;
  if (job.documentId !== params.composition.idmlSourceFileId) return false;
  if (job.sourceSha256 !== params.composition.idmlSourceSha256) return false;
  const expectedKeyPrefix = `native-stage:${params.runRef.slice(0, 12)}:${params.record.stage}:`;
  return job.idempotencyKey.startsWith(expectedKeyPrefix);
}

/**
 * Verifies in read-only mode (without creating directories or acquiring writer locks) that a
 * NativeStageRecord's `jobId` either matches the legacy `composition.jobId` or corresponds to
 * an admitted `NativeJobStore` job bound to the exact project, plan, source IDML, and stage digest.
 */
export async function verifyStageRecordJobScope(params: StageJobScopeParams): Promise<boolean> {
  const { jobId } = params.record;
  if (!jobId) return false;
  if (jobId === params.composition.jobId) return true;
  const journalText = await readPrivateJobJournal(params.canonicalRoot);
  if (!journalText) return false;
  const job = findJobRecordInJournal(journalText, jobId);
  return job !== null && matchesStageJobScope(job, params);
}
