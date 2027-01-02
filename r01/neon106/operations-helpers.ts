import path from 'node:path';
import type express from 'express';
import {
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  CanonicalizationError,
  EditOperationSchema,
} from '../../packages/contracts/src/index.ts';
import {
  signNativePublishingApproval,
  type NativePublishingApproval,
} from '../../packages/native-bridge/src/native-publishing-engine.ts';
import {
  ApprovalAdmissionError,
  sha256Utf8NfcJson,
  type ApprovalClaimRecord,
} from '../../src/server/approval-claim-journal.ts';
import { IdempotencyConflictError } from '../../src/server/native-job-store.ts';
import { isProjectWriterAuthorityError } from '../../src/server/writer-authority.ts';
import { isKnownDomainValidationError } from '../server-security-middleware.ts';
import type { ResolvedNativePublishingScope } from '../approval-scope.ts';
import { getOperationContext, type ServerRouteContext } from '../server-context.ts';

export const ALLOWED_ADMISSION_BODY_KEYS = new Set([
  'contractId',
  'contractVersion',
  'schemaFingerprint',
  'projectId',
  'fileId',
  'planId',
  'expectedVersion',
  'approvalId',
  'idempotencyKey',
  'mode',
  'operation',
  'bindingDigest',
  'operationDigest',
  'resolvedTargetDigest',
  'sourceSha256',
  'sourceArtifactId',
  'documentFingerprint',
  'hostObservation',
  'allowSyntheticHostClaimPromotion',
  'nativePublish',
  'compositionId',
]);

export function isNativeCompositionScopeConsistent(ctx: {
  nativeScope: ResolvedNativePublishingScope;
  projectId: string;
  planId: string;
  expectedVersion: number;
  fileId: string;
  storyId: string | undefined;
}): boolean {
  const { nativeScope, projectId, planId, expectedVersion, fileId, storyId } = ctx;
  const comp = nativeScope.nativeComposition;
  if (comp.projectId !== projectId || comp.planId !== planId) return false;
  if (comp.planVersion !== expectedVersion) return false;
  return comp.idmlSourceFileId === fileId && nativeScope.nativeStoryId === storyId;
}

function isValidAdmissionSource(
  file: ReturnType<ServerRouteContext['repository']['getFile']>,
): file is NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>> {
  return Boolean(file && file.kind === 'idml');
}

export async function resolveAdmissionCurrentState(
  ctx: ServerRouteContext,
  fileId: string,
  planId: string,
) {
  const { repository, artifactStore } = ctx;
  const file = repository.getFile(fileId);
  const report = repository.getIdmlReport(fileId);
  const plan = repository.getIssuePlan(planId);
  if (!isValidAdmissionSource(file) || !report || !plan) {
    throw new ApprovalAdmissionError('ERR_STALE_SOURCE_OR_PLAN_IDENTITY', 404, 'IDML_DOCUMENT_OR_PLAN_NOT_FOUND');
  }
  const sourceArtifact = (await artifactStore.list()).find(
    (item) => item.kind === 'source' && item.projectId === file.projectId && item.sha256 === file.sha256,
  );
  if (!sourceArtifact) {
    throw new ApprovalAdmissionError('ERR_STALE_SOURCE_OR_PLAN_IDENTITY', 409, 'SOURCE_ARTIFACT_NOT_FOUND');
  }
  const archetypes = repository.getProjectArchetypes(file.projectId);
  const semanticContext = getOperationContext(
    report,
    file.sha256,
    new Set(archetypes.map((archetype) => archetype.archetypeId)),
    new Set(),
  );
  return { file, report, plan, sourceArtifact, semanticContext };
}

type ApprovalLookupResult = Awaited<ReturnType<ServerRouteContext['approvalStore']['get']>>;
type StoredApprovalRecord = NonNullable<ApprovalLookupResult>;

function isNativeScopeBindingMatching(
  scope: StoredApprovalRecord['scope'],
  nativeScope: ResolvedNativePublishingScope,
): boolean {
  if (scope.nativeCompositionId !== nativeScope.nativeCompositionId) return false;
  if (scope.nativeSourceDocxSha256 !== nativeScope.nativeSourceDocxSha256) return false;
  if (scope.nativeComposedIdmlSha256 !== nativeScope.nativeComposedIdmlSha256) return false;
  if (scope.nativeProducerBindingSha256 !== nativeScope.nativeProducerBindingSha256) return false;
  return scope.nativeRunId === nativeScope.nativeRunId && scope.nativePdfExportPreset === nativeScope.nativePdfExportPreset;
}

function isConsumedApprovalValid(
  approval: ApprovalLookupResult,
  ctx: {
    claim: Pick<ApprovalClaimRecord, 'operationDigest' | 'projectId' | 'actorId'>;
    nativeScope: ResolvedNativePublishingScope;
    actorId: string;
    operationDigest: string;
  },
): approval is StoredApprovalRecord {
  const { claim, nativeScope, actorId, operationDigest } = ctx;
  if (!approval || approval.consumedAt === null || approval.revokedAt !== null) return false;
  if (approval.actorId !== actorId || claim.actorId !== actorId) return false;
  const scope = approval.scope;
  const comp = nativeScope.nativeComposition;
  if (scope.nativePublish !== true || !scope.capabilities.includes('native-publish')) return false;
  if (scope.operationDigest !== claim.operationDigest || claim.operationDigest !== operationDigest) return false;
  if (scope.documentId !== comp.idmlSourceFileId || scope.sourceSha256 !== comp.idmlSourceSha256) return false;
  if (scope.planId !== comp.planId || scope.planVersion !== comp.planVersion) return false;
  return claim.projectId === comp.projectId && isNativeScopeBindingMatching(scope, nativeScope);
}

export async function buildConsumedNativePublishPayload(ctx: {
  approvalStore: ServerRouteContext['approvalStore'];
  approvalHmacKey: string;
  actorId: string;
  rawOperation: unknown;
  nativeScope: ResolvedNativePublishingScope;
  job: { jobId: string };
  claim: Pick<
    ApprovalClaimRecord,
    | 'claimId'
    | 'jobId'
    | 'approvalId'
    | 'actorId'
    | 'projectId'
    | 'requestDigest'
    | 'bindingDigest'
    | 'operationDigest'
    | 'resolvedTargetDigest'
    | 'sourceArtifactId'
  >;
}): Promise<{ nativePublishingApproval: NativePublishingApproval; nativeAdmissionClaim: Record<string, unknown> }> {
  const { approvalStore, approvalHmacKey, actorId, rawOperation, nativeScope, job, claim } = ctx;
  const approval = await approvalStore.get(claim.approvalId);
  const operation = EditOperationSchema.parse(rawOperation);
  const operationDigest = sha256Utf8NfcJson(rawOperation);
  if (!isConsumedApprovalValid(approval, { claim, nativeScope, actorId, operationDigest })) {
    throw new Error('NATIVE_PUBLISH_CONSUMED_APPROVAL_SCOPE_MISMATCH');
  }
  const comp = nativeScope.nativeComposition;
  const outputScope = path.resolve(process.cwd(), '.local', 'artifacts', 'publishing', nativeScope.nativeRunId);
  const nativeAuthorityContract = {
    contractId: NATIVE_AUTHORITY_CONTRACT_ID,
    contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
    schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  };
  const nativeAdmissionClaim = {
    claimId: claim.claimId,
    jobId: claim.jobId,
    approvalId: claim.approvalId,
    actorId: claim.actorId,
    operationId: operation.operationId,
    requestDigest: claim.requestDigest,
    bindingDigest: claim.bindingDigest,
    operationDigest: claim.operationDigest,
    resolvedTargetDigest: claim.resolvedTargetDigest,
    sourceArtifactId: claim.sourceArtifactId,
    sourceSha256: comp.idmlSourceSha256,
    sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
    composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
    documentFingerprint: approval.scope.documentFingerprint,
    targetStoryId: operation.target.storyId!,
    expectedVersion: comp.planVersion,
    planVersion: comp.planVersion,
    outputScope,
    nativePublishScope: {
      compositionId: nativeScope.nativeCompositionId,
      producer: nativeScope.nativeProducer,
      nativeAuthorityContract,
      sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
      composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
      ...(nativeScope.nativeProducerBindingSha256 ? { producerBindingSha256: nativeScope.nativeProducerBindingSha256 } : {}),
      runId: nativeScope.nativeRunId,
      pdfExportPreset: nativeScope.nativePdfExportPreset,
    },
    state: 'job_admitted' as const,
  };
  const nativePublishingApproval = signNativePublishingApproval(
    {
      jobId: job.jobId,
      actorId,
      operationId: operation.operationId,
      operation: 'native-publish',
      sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
      sourceIdmlSha256: comp.idmlSourceSha256,
      templateInddSha256: null,
      composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
      documentFingerprint: approval.scope.documentFingerprint,
      targetStoryId: operation.target.storyId!,
      expectedVersion: comp.planVersion,
      planVersion: comp.planVersion,
      outputScope,
      pdfExportPreset: nativeScope.nativePdfExportPreset,
      nativeAuthorityContract,
      producer: nativeScope.nativeProducer,
      ...(nativeScope.nativeProducerBindingSha256 ? { producerBindingSha256: nativeScope.nativeProducerBindingSha256 } : {}),
      approvedAt: approval.createdAt,
      expiresAt: approval.expiresAt,
    },
    approvalHmacKey,
  );
  return { nativePublishingApproval, nativeAdmissionClaim };
}

export function sendAdmissionErrorResponse(
  res: express.Response,
  next: express.NextFunction,
  err: unknown,
  disabled: { nativeMutationEnabled: false; nativeCommandDispatches: 0 },
) {
  if (isProjectWriterAuthorityError(err)) throw err;
  if (err instanceof IdempotencyConflictError) {
    return res.status(409).json({
      error: 'ERR_IDEMPOTENCY_CONFLICT',
      code: 'ERR_IDEMPOTENCY_CONFLICT',
      message: err.message,
      ...disabled,
    });
  }
  if (err instanceof ApprovalAdmissionError) {
    return res.status(err.httpStatus).json({
      error: err.code,
      code: err.code,
      reason: err.reason,
      message: err.message,
      ...disabled,
    });
  }
  if (err instanceof CanonicalizationError) {
    return res.status(422).json({
      error: err.code,
      code: err.code,
      message: err.message,
      ...disabled,
    });
  }
  if (isKnownDomainValidationError(err)) {
    return res.status(422).json({
      error: 'ERR_ADMISSION_FAILED',
      message: err.message,
      ...disabled,
    });
  }
  return next(err);
}
