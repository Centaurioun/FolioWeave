import {
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  buildAdmissionBindingDigestPayload,
  buildAdmissionRequestDigestPayload,
  buildResolvedTargetProjection,
  TargetSafetyFactsSchema,
  type TargetSafetyFacts,
} from '../../../packages/contracts/src/r14/approval-admission.ts';
import type { EditOperation, SemanticDocumentContext } from '../../../packages/contracts/src/r14/edit-operations.ts';
import type { IdmlInspectionReport } from '../../../packages/contracts/src/r14/idml-inspection.ts';
import type { NativeArtifactMetadata, NativeJobRecord } from '../../../packages/contracts/src/r14/native-jobs.ts';
import type { UploadedFileRecord } from '../../../packages/contracts/src/r14/project-files-and-ai.ts';
import type { VersionedIssuePlan } from '../../../packages/contracts/src/r14/issue-plan.ts';
import type { ApprovalRecord, ApprovalScope } from '../approval-store.ts';
import type { LocalPairingIdentity } from '../local-pairing.ts';
import type { NativeJobStore } from '../native-job-store.ts';
import {
  ApprovalAdmissionError,
  cloneClaim,
  sha256Utf8NfcJson,
  type ApprovalClaimRecord,
} from './claim-journal-codec.ts';
import {
  assertApprovalLifecycleActive,
  assertApprovalScopeMatches,
  assertCanonicalPreflightInputs,
  assertConfirmedArticleBinding,
  assertExistingClaimMatchesRequest,
  assertNoSyntheticHostClaim,
  assertResolvedSourceAndPlanMatch,
  assertSupportedContractAndSchema,
  assertValidSessionIdentity,
  assertValidStoryTarget,
  buildClaimDigests,
  buildExpectedApprovalScope,
  loadAdmittedJobOrThrow,
  parseAndVerifyEditOperation,
  requireNonEmptyStringField,
  validatePreflightScalars,
} from './neon106/claim-admission-helpers.ts';

export interface NativePublishScopeInput {
  compositionId: string;
  producer?: 'existing-story-v1' | 'overflow-safe-v1';
  sourceDocxSha256: string;
  composedIdmlSha256: string;
  producerBindingSha256?: string;
  runId: string;
  pdfExportPreset: string;
  nativeAuthorityContract?: { contractId: string; contractVersion: number; schemaFingerprint: string };
}

export interface ClaimAdmissionDigests {
  schemaFingerprint: string;
  operationDigest: string;
  resolvedTargetDigest: string;
  requestDigest: string;
  bindingDigest: string;
}

export interface ClaimAdmissionResult {
  outcome: 'admitted' | 'existing-job' | 'reconciled-aborted';
  job?: NativeJobRecord;
  claim: ApprovalClaimRecord;
  digests: ClaimAdmissionDigests;
}

export interface ResolvedAdmissionContext {
  file: UploadedFileRecord;
  report: IdmlInspectionReport;
  plan: VersionedIssuePlan;
  sourceArtifact: NativeArtifactMetadata;
  semanticContext: SemanticDocumentContext;
}

export function requireNonEmptyField(value: unknown, field: string): asserts value is string {
  requireNonEmptyStringField(value, field);
}

function isVisibleDocumentFrame(
  candidate: { frameId: string; spreadType: string; isVisible: boolean },
  frameId: string,
): boolean {
  return (
    candidate.frameId === frameId &&
    candidate.spreadType === 'document-spread' &&
    candidate.isVisible
  );
}

export function computeTargetSafetyFacts(
  report: IdmlInspectionReport,
  plan: VersionedIssuePlan,
  operation: EditOperation,
): TargetSafetyFacts {
  const { storyId, frameId } = operation.target;
  const story = storyId
    ? report.stories.find((candidate) => candidate.storyId === storyId)
    : undefined;
  const textFrame = frameId
    ? report.textFrames.find((candidate) => isVisibleDocumentFrame(candidate, frameId))
    : undefined;
  const imageFrame = frameId && !textFrame
    ? report.imageFrames.find((candidate) => isVisibleDocumentFrame(candidate, frameId))
    : undefined;
  const article = operation.sourceArticleId
    ? plan.articles.find((candidate) => candidate.articleId === operation.sourceArticleId)
    : undefined;

  return TargetSafetyFactsSchema.parse({
    storyActive: Boolean(story?.isActive),
    storyContext: story?.storyContext ?? 'orphan',
    editSafety: story?.editSafety ?? 'unsupported-read-only',
    frameKnown: Boolean(textFrame || imageFrame),
    frameParentStoryId: textFrame ? textFrame.parentStoryId : null,
    articleBindingStatus: article?.bindingStatus ?? 'unassigned',
  });
}

export function validateAdmissionRequestPreflight(input: {
  sessionIdentity: LocalPairingIdentity | null;
  callerSuppliedActorId?: unknown;
  contractId: unknown;
  contractVersion: unknown;
  schemaFingerprint: unknown;
  projectId: string;
  fileId: string;
  planId: string;
  expectedVersion: number;
  approvalId: string;
  idempotencyKey: string;
  mode?: 'mutate' | 'inspect' | 'compose-idml';
  operation: unknown;
  rawBodyJson?: string;
  expectedOperationDigest?: unknown;
  hostObservation?: unknown;
  allowSyntheticHostClaimPromotion?: unknown;
  now?: () => number;
}): {
  actorId: string;
  mode: 'mutate' | 'inspect' | 'compose-idml';
  effectiveOperation: EditOperation;
  capability: string;
  operationDigest: string;
} {
  const actorId = assertValidSessionIdentity(
    input.sessionIdentity,
    input.callerSuppliedActorId,
    input.now ?? Date.now,
  );
  assertSupportedContractAndSchema(input.contractId, input.contractVersion, input.schemaFingerprint);
  assertNoSyntheticHostClaim(input.hostObservation, input.allowSyntheticHostClaimPromotion);
  const mode = validatePreflightScalars(input);
  assertCanonicalPreflightInputs(input);
  const { effectiveOperation, capability, operationDigest } = parseAndVerifyEditOperation(
    input.operation,
    input.expectedOperationDigest,
  );

  return {
    actorId,
    mode,
    effectiveOperation,
    capability,
    operationDigest,
  };
}

export function verifyResolvedAdmissionStateAndDigests(params: {
  current: ResolvedAdmissionContext;
  projectId: string;
  fileId: string;
  planId: string;
  expectedVersion: number;
  approvalId: string;
  mode: 'mutate' | 'inspect' | 'compose-idml';
  effectiveOperation: EditOperation;
  operationDigest: string;
  expectedSourceSha256?: unknown;
  expectedSourceArtifactId?: unknown;
  expectedDocumentFingerprint?: unknown;
  expectedResolvedTargetDigest?: unknown;
  nativePublishScope?: NativePublishScopeInput;
}): { resolvedTargetDigest: string; requestDigest: string } {
  const { current, effectiveOperation, operationDigest } = params;
  assertResolvedSourceAndPlanMatch(params);
  assertConfirmedArticleBinding(current, params.fileId, effectiveOperation);
  assertValidStoryTarget(effectiveOperation, current.semanticContext);

  const targetSafetyFacts = computeTargetSafetyFacts(current.report, current.plan, effectiveOperation);
  const resolvedTargetDigest = sha256Utf8NfcJson(
    buildResolvedTargetProjection({
      projectId: current.file.projectId,
      documentId: current.file.fileId,
      documentFingerprint: current.report.documentFingerprint,
      sourceArtifactId: current.sourceArtifact.artifactId,
      sourceSha256: current.file.sha256,
      planId: current.plan.planId,
      planVersion: current.plan.version,
      operationDigest,
      operation: effectiveOperation.operation,
      target: effectiveOperation.target,
      ...(effectiveOperation.sourceArticleId !== undefined
        ? { sourceArticleId: effectiveOperation.sourceArticleId }
        : {}),
      ...(effectiveOperation.bindingState !== undefined
        ? { bindingState: effectiveOperation.bindingState }
        : {}),
      targetSafetyFacts,
    }),
  );

  if (params.expectedResolvedTargetDigest !== undefined &&
      params.expectedResolvedTargetDigest !== resolvedTargetDigest) {
    throw new ApprovalAdmissionError(
      'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
      422,
      'RESOLVED_TARGET_DIGEST_MISMATCH',
    );
  }

  const admissionRequestPayload = buildAdmissionRequestDigestPayload({
    projectId: current.file.projectId,
    mode: params.mode,
    documentId: current.file.fileId,
    sourceArtifactId: current.sourceArtifact.artifactId,
    sourceSha256: current.file.sha256,
    issuePlanId: current.plan.planId,
    issuePlanVersion: current.plan.version,
    operationDigest,
    resolvedTargetDigest,
    approvalId: params.approvalId,
  });
  const requestDigest = sha256Utf8NfcJson(
    params.nativePublishScope
      ? { admission: admissionRequestPayload, nativePublishScope: params.nativePublishScope }
      : admissionRequestPayload,
  );

  return { resolvedTargetDigest, requestDigest };
}

function assertExistingClaimStateAdmittable(state: ApprovalClaimRecord['state']): void {
  if (state === 'unknown_outcome' || state === 'reconciliation_required') {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'RECONCILIATION_REQUIRED',
    );
  }
  if (state === 'rejected_before_consume') {
    throw new ApprovalAdmissionError(
      'ERR_APPROVAL_NOT_ACTIVE',
      409,
      'CLAIM_REJECTED_BEFORE_CONSUME',
    );
  }
  if (state === 'claim_pending' || state === 'approval_consumed') {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'CLAIM_REQUIRES_RECONCILIATION',
    );
  }
}

export async function resolveExistingClaimForAdmission(params: {
  existingClaim: ApprovalClaimRecord;
  approvalStorePath?: string;
  actorId: string;
  requestDigest: string;
  expectedBindingDigest?: unknown;
  jobStore: NativeJobStore;
}): Promise<ClaimAdmissionResult> {
  const { existingClaim, jobStore } = params;
  assertExistingClaimMatchesRequest(params);

  if (existingClaim.state === 'reconciled_aborted') {
    return {
      outcome: 'reconciled-aborted',
      claim: cloneClaim(existingClaim),
      digests: buildClaimDigests(existingClaim),
    };
  }
  assertExistingClaimStateAdmittable(existingClaim.state);

  const existingJob = await loadAdmittedJobOrThrow(jobStore, existingClaim.jobId);
  return {
    outcome: 'existing-job',
    job: existingJob,
    claim: cloneClaim(existingClaim),
    digests: buildClaimDigests(existingClaim),
  };
}

export function validateApprovalAndBuildAdmissionScope(params: {
  approvalRecord: ApprovalRecord | null;
  isAlreadyConsumedInJournal: boolean;
  nowMs: number;
  projectId: string;
  idempotencyKey: string;
  approvalId: string;
  actorId: string;
  documentId: string;
  sourceArtifactId: string;
  sourceSha256: string;
  documentFingerprint: string;
  planId: string;
  planVersion: number;
  capabilities: string[];
  operationDigest: string;
  resolvedTargetDigest: string;
  requestDigest: string;
  expectedBindingDigest?: unknown;
  nativePublish?: boolean;
  nativePublishScope?: NativePublishScopeInput;
}): { bindingDigest: string; expectedScope: ApprovalScope; expiresAt: string } {
  const approvalRecord = assertApprovalLifecycleActive(params);
  assertApprovalScopeMatches(approvalRecord.scope, params);

  const bindingDigest = sha256Utf8NfcJson(
    buildAdmissionBindingDigestPayload({
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      approvalId: params.approvalId,
      actorId: params.actorId,
      projectId: params.projectId,
      documentId: params.documentId,
      sourceArtifactId: params.sourceArtifactId,
      sourceSha256: params.sourceSha256,
      documentFingerprint: params.documentFingerprint,
      planId: params.planId,
      planVersion: params.planVersion,
      capabilities: params.capabilities,
      operationDigest: params.operationDigest,
      resolvedTargetDigest: params.resolvedTargetDigest,
      idempotencyKey: params.idempotencyKey,
      requestDigest: params.requestDigest,
      expiresAt: approvalRecord.expiresAt,
    }),
  );

  if (params.expectedBindingDigest !== undefined && params.expectedBindingDigest !== bindingDigest) {
    throw new ApprovalAdmissionError(
      'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
      422,
      'BINDING_DIGEST_MISMATCH',
    );
  }

  return {
    bindingDigest,
    expectedScope: buildExpectedApprovalScope(params),
    expiresAt: approvalRecord.expiresAt,
  };
}
