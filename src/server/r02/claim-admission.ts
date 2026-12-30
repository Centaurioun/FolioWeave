import { types as nodeTypes } from 'node:util';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  assertNoDuplicateRawJsonKeys,
  buildAdmissionBindingDigestPayload,
  buildAdmissionRequestDigestPayload,
  buildResolvedTargetProjection,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
  isValidNativeProducerAuthority,
  StrictEditOperationSchema,
  TargetSafetyFactsSchema,
  validateStoryTarget,
  type EditOperation,
  type IdmlInspectionReport,
  type NativeArtifactMetadata,
  type NativeJobRecord,
  type SemanticDocumentContext,
  type TargetSafetyFacts,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type { ApprovalRecord, ApprovalScope } from '../approval-store.ts';
import type { LocalPairingIdentity } from '../local-pairing.ts';
import { IdempotencyConflictError, type NativeJobStore } from '../native-job-store.ts';
import {
  ApprovalAdmissionError,
  cloneClaim,
  sha256Utf8NfcJson,
  type ApprovalClaimRecord,
} from './claim-journal-codec.ts';

const MUTATING_CAPABILITIES: Partial<Record<EditOperation['operation'], string>> = {
  replace_story_content: 'replace-story-content',
  assign_article_to_layout: 'assign-article-to-layout',
  replace_linked_asset: 'replace-linked-asset',
};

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
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      400,
      `MISSING_OR_INVALID_${field.toUpperCase()}`,
    );
  }
}

export function computeTargetSafetyFacts(
  report: IdmlInspectionReport,
  plan: VersionedIssuePlan,
  operation: EditOperation,
): TargetSafetyFacts {
  const storyId = operation.target.storyId;
  const story = storyId ? report.stories.find((candidate) => candidate.storyId === storyId) : undefined;
  const frameId = operation.target.frameId;
  const textFrame = frameId
    ? report.textFrames.find((candidate) =>
        candidate.frameId === frameId &&
        candidate.spreadType === 'document-spread' &&
        candidate.isVisible)
    : undefined;
  const imageFrame = frameId && !textFrame
    ? report.imageFrames.find((candidate) =>
        candidate.frameId === frameId &&
        candidate.spreadType === 'document-spread' &&
        candidate.isVisible)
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
  const now = input.now ?? Date.now;

  // NC05: Server-owned LocalPairing session authority; caller-supplied actorId is forbidden.
  if (input.callerSuppliedActorId !== undefined) {
    throw new ApprovalAdmissionError(
      'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
      403,
      'CALLER_ACTOR_OVERRIDE_FORBIDDEN',
    );
  }
  if (!input.sessionIdentity || typeof input.sessionIdentity.actorId !== 'string' ||
      !input.sessionIdentity.actorId.trim() || Date.parse(input.sessionIdentity.expiresAt) <= now()) {
    throw new ApprovalAdmissionError(
      'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
      401,
      'LOCAL_PAIRING_REQUIRED',
    );
  }

  // NC01: Contract identity & version verification.
  if (input.contractId !== APPROVAL_CONSUMPTION_CONTRACT_ID ||
      input.contractVersion !== APPROVAL_CONSUMPTION_CONTRACT_VERSION) {
    throw new ApprovalAdmissionError(
      'ERR_CONTRACT_IDENTITY_UNSUPPORTED',
      422,
      'CONTRACT_IDENTITY_UNSUPPORTED',
    );
  }

  // NC02: Schema fingerprint parity check (recomputed from descriptor).
  const expectedSchemaFingerprint = sha256Utf8NfcJson(APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR);
  if (input.schemaFingerprint !== expectedSchemaFingerprint ||
      expectedSchemaFingerprint !== APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FINGERPRINT_MISMATCH',
      422,
      'SCHEMA_FINGERPRINT_MISMATCH',
    );
  }

  // NC10: Never accept synthetic or unauthenticated host claims at admission.
  if (input.hostObservation !== undefined || input.allowSyntheticHostClaimPromotion === true) {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'SYNTHETIC_HOST_CLAIM_FORBIDDEN',
    );
  }

  // NC03: Required scalar fields.
  requireNonEmptyField(input.projectId, 'projectId');
  requireNonEmptyField(input.fileId, 'fileId');
  requireNonEmptyField(input.planId, 'planId');
  requireNonEmptyField(input.approvalId, 'approvalId');
  requireNonEmptyField(input.idempotencyKey, 'idempotencyKey');
  if (input.idempotencyKey.length > 256) {
    throw new ApprovalAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', 400, 'IDEMPOTENCY_KEY_TOO_LONG');
  }
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new ApprovalAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', 400, 'ISSUE_PLAN_VERSION_REQUIRED');
  }
  const mode = input.mode ?? 'mutate';
  if (mode !== 'mutate' && mode !== 'inspect' && mode !== 'compose-idml') {
    throw new ApprovalAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', 400, 'INVALID_JOB_MODE');
  }

  // NC04 / AC-NATIVE-01: Raw duplicate-key scan & strict UTF-8 NFC canonicalization BEFORE Zod strips fields.
  try {
    if (input.rawBodyJson !== undefined) {
      assertNoDuplicateRawJsonKeys(input.rawBodyJson);
    }
    canonicalizeUtf8NfcJson(input.operation, { isProxy: nodeTypes.isProxy });
    canonicalizeUtf8NfcJson(
      {
        projectId: input.projectId,
        fileId: input.fileId,
        planId: input.planId,
        approvalId: input.approvalId,
        idempotencyKey: input.idempotencyKey,
      },
      { isProxy: nodeTypes.isProxy },
    );
  } catch (error) {
    if (error instanceof CanonicalizationError) {
      throw new ApprovalAdmissionError(
        'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
        422,
        error.code,
        error.message,
      );
    }
    throw error;
  }

  // NC03: Closed-schema validation for EditOperation.
  const opParsed = StrictEditOperationSchema.safeParse(input.operation);
  if (!opParsed.success) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      422,
      'EDIT_OPERATION_SCHEMA_VIOLATION',
      opParsed.error.message,
    );
  }
  const effectiveOperation: EditOperation = { ...opParsed.data, requiresApproval: true };
  if (effectiveOperation.operation === 'inspect_story_frames') {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      400,
      'READ_ONLY_OPERATION_DOES_NOT_NEED_APPROVAL',
    );
  }
  const capability = MUTATING_CAPABILITIES[effectiveOperation.operation];
  if (!capability) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      422,
      'OPERATION_CAPABILITY_UNSUPPORTED',
    );
  }

  // NC04: Verify operationDigest if caller supplied one.
  const operationDigest = sha256Utf8NfcJson(effectiveOperation);
  if (input.expectedOperationDigest !== undefined && input.expectedOperationDigest !== operationDigest) {
    throw new ApprovalAdmissionError(
      'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
      422,
      'OPERATION_DIGEST_MISMATCH',
    );
  }

  return {
    actorId: input.sessionIdentity.actorId,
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

  // NC06 / NC07: Fresh current-state resolution (never trusts stale cached approval snapshots alone).
  if (current.file.projectId !== params.projectId ||
      current.file.fileId !== params.fileId ||
      current.file.kind !== 'idml' ||
      current.file.sha256 !== current.report.sha256 ||
      current.sourceArtifact.kind !== 'source' ||
      current.sourceArtifact.projectId !== params.projectId ||
      current.sourceArtifact.sha256 !== current.file.sha256 ||
      current.plan.projectId !== params.projectId ||
      current.plan.planId !== params.planId) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'SOURCE_OR_PLAN_IDENTITY_MISMATCH',
    );
  }
  if (current.plan.version !== params.expectedVersion) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'STALE_ISSUE_PLAN_VERSION',
    );
  }
  if ((params.expectedSourceSha256 !== undefined && params.expectedSourceSha256 !== current.file.sha256) ||
      (params.expectedSourceArtifactId !== undefined && params.expectedSourceArtifactId !== current.sourceArtifact.artifactId) ||
      (params.expectedDocumentFingerprint !== undefined && params.expectedDocumentFingerprint !== current.report.documentFingerprint)) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'STALE_SOURCE_OR_FINGERPRINT_IDENTITY',
    );
  }

  // NC07: Confirmed article-to-story binding & live validateStoryTarget check.
  if (effectiveOperation.operation === 'replace_story_content' ||
      effectiveOperation.operation === 'assign_article_to_layout') {
    const article = current.plan.articles.find((candidate) => candidate.articleId === effectiveOperation.sourceArticleId);
    if (!article || article.bindingStatus !== 'confirmed') {
      throw new ApprovalAdmissionError(
        'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
        422,
        'ISSUE_PLAN_BINDING_UNCONFIRMED',
      );
    }
    if (article.targetIssueFileId !== params.fileId || article.targetStoryId !== effectiveOperation.target.storyId) {
      throw new ApprovalAdmissionError(
        'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
        422,
        'ISSUE_PLAN_BINDING_MISMATCH',
      );
    }
  }

  try {
    validateStoryTarget({ ...effectiveOperation, requiresApproval: false }, current.semanticContext);
  } catch (error) {
    throw new ApprovalAdmissionError(
      'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
      422,
      'TARGET_VALIDATION_FAILED',
      error instanceof Error ? error.message : 'TARGET_VALIDATION_FAILED',
    );
  }

  // AC-NATIVE-04: Fresh admission-time resolvedTargetDigest.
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
  const requestDigest = sha256Utf8NfcJson(params.nativePublishScope
    ? { admission: admissionRequestPayload, nativePublishScope: params.nativePublishScope }
    : admissionRequestPayload);

  return { resolvedTargetDigest, requestDigest };
}

export async function resolveExistingClaimForAdmission(params: {
  existingClaim: ApprovalClaimRecord;
  approvalStorePath?: string;
  actorId: string;
  requestDigest: string;
  expectedBindingDigest?: unknown;
  jobStore: NativeJobStore;
}): Promise<ClaimAdmissionResult> {
  const { existingClaim, approvalStorePath, actorId, requestDigest, expectedBindingDigest, jobStore } = params;
  if (approvalStorePath && existingClaim.approvalStorePath &&
      existingClaim.approvalStorePath !== approvalStorePath) {
    throw new ApprovalAdmissionError(
      'RESTORE_AUTHORIZATION_RESET_REQUIRED',
      409,
      'RESTORE_AUTHORIZATION_RESET_REQUIRED',
    );
  }
  if (existingClaim.actorId !== actorId) {
    throw new ApprovalAdmissionError(
      'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
      403,
      'APPROVAL_ACTOR_MISMATCH',
    );
  }
  if (existingClaim.requestDigest !== requestDigest) {
    throw new IdempotencyConflictError();
  }
  if (expectedBindingDigest !== undefined &&
      expectedBindingDigest !== existingClaim.bindingDigest) {
    throw new ApprovalAdmissionError(
      'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
      422,
      'BINDING_DIGEST_MISMATCH',
    );
  }
  if (existingClaim.state === 'unknown_outcome' || existingClaim.state === 'reconciliation_required') {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'RECONCILIATION_REQUIRED',
    );
  }
  if (existingClaim.state === 'reconciled_aborted') {
    return {
      outcome: 'reconciled-aborted',
      claim: cloneClaim(existingClaim),
      digests: {
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        operationDigest: existingClaim.operationDigest,
        resolvedTargetDigest: existingClaim.resolvedTargetDigest,
        requestDigest: existingClaim.requestDigest,
        bindingDigest: existingClaim.bindingDigest,
      },
    };
  }
  if (existingClaim.state === 'rejected_before_consume') {
    throw new ApprovalAdmissionError(
      'ERR_APPROVAL_NOT_ACTIVE',
      409,
      'CLAIM_REJECTED_BEFORE_CONSUME',
    );
  }
  if (existingClaim.state === 'claim_pending' || existingClaim.state === 'approval_consumed') {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'CLAIM_REQUIRES_RECONCILIATION',
    );
  }
  const existingJob = existingClaim.jobId ? await jobStore.get(existingClaim.jobId) : null;
  if (!existingJob) {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'ADMITTED_JOB_MISSING_RECONCILIATION_REQUIRED',
    );
  }
  if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'RECONCILIATION_REQUIRED',
    );
  }
  return {
    outcome: 'existing-job',
    job: existingJob,
    claim: cloneClaim(existingClaim),
    digests: {
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      operationDigest: existingClaim.operationDigest,
      resolvedTargetDigest: existingClaim.resolvedTargetDigest,
      requestDigest: existingClaim.requestDigest,
      bindingDigest: existingClaim.bindingDigest,
    },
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
  const { approvalRecord } = params;
  if (!approvalRecord) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_NOT_FOUND');
  }
  if (approvalRecord.actorId !== params.actorId) {
    throw new ApprovalAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 403, 'APPROVAL_ACTOR_MISMATCH');
  }
  if (approvalRecord.revokedAt !== null) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_REVOKED');
  }
  if (approvalRecord.consumedAt !== null || params.isAlreadyConsumedInJournal) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_ALREADY_CONSUMED');
  }
  if (Date.parse(approvalRecord.expiresAt) <= params.nowMs) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_EXPIRED');
  }

  // Enforce full binding at admission boundary (Requirement 2 & NC06 / NC07)
  if (approvalRecord.scope.projectId !== params.projectId ||
      approvalRecord.scope.documentId !== params.documentId ||
      approvalRecord.scope.sourceSha256 !== params.sourceSha256 ||
      approvalRecord.scope.documentFingerprint !== params.documentFingerprint ||
      approvalRecord.scope.planId !== params.planId ||
      approvalRecord.scope.planVersion !== params.planVersion ||
      approvalRecord.scope.sourceArtifactId !== params.sourceArtifactId) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'APPROVAL_SOURCE_OR_PLAN_SCOPE_MISMATCH',
    );
  }
  if (approvalRecord.scope.operationDigest !== params.operationDigest ||
      approvalRecord.scope.resolvedTargetDigest !== params.resolvedTargetDigest ||
      approvalRecord.scope.capabilities.length !== params.capabilities.length ||
      approvalRecord.scope.capabilities.some((cap, idx) => cap !== params.capabilities[idx])) {
    throw new ApprovalAdmissionError(
      'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
      422,
      'APPROVAL_TARGET_OR_OPERATION_SCOPE_MISMATCH',
    );
  }
  if (params.nativePublish === true) {
    assertNativePublishScopeMatches(approvalRecord.scope, params.nativePublishScope);
  }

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

  const expectedScope = buildExpectedApprovalScope(params);
  return { bindingDigest, expectedScope, expiresAt: approvalRecord.expiresAt };
}

function assertNativePublishScopeMatches(
  recordedScope: ApprovalScope,
  nativePublishScope?: NativePublishScopeInput,
): void {
  const scopeMismatch =
    recordedScope.nativePublish !== true ||
    recordedScope.nativeCompositionId !== nativePublishScope?.compositionId ||
    recordedScope.nativeSourceDocxSha256 !== nativePublishScope?.sourceDocxSha256 ||
    recordedScope.nativeComposedIdmlSha256 !== nativePublishScope?.composedIdmlSha256 ||
    recordedScope.nativeRunId !== nativePublishScope?.runId ||
    recordedScope.nativePdfExportPreset !== nativePublishScope?.pdfExportPreset ||
    (recordedScope.nativeProducerBindingSha256 ?? null) !== (nativePublishScope?.producerBindingSha256 ?? null) ||
    !isValidNativeProducerAuthority({
      contract: nativePublishScope?.nativeAuthorityContract,
      producer: nativePublishScope?.producer,
      producerBindingSha256: nativePublishScope?.producerBindingSha256,
      allowLegacyV1: true,
    }) ||
    (nativePublishScope?.producer !== undefined &&
      (nativePublishScope.nativeAuthorityContract?.contractId !== NATIVE_AUTHORITY_CONTRACT_ID ||
        nativePublishScope.nativeAuthorityContract.contractVersion !== 2 ||
        nativePublishScope.nativeAuthorityContract.schemaFingerprint !== NATIVE_AUTHORITY_SCHEMA_FINGERPRINT));
  if (scopeMismatch) {
    throw new ApprovalAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 422, 'NATIVE_PUBLISH_SCOPE_MISMATCH');
  }
}

function buildExpectedApprovalScope(params: {
  projectId: string;
  documentId: string;
  sourceSha256: string;
  documentFingerprint: string;
  operationDigest: string;
  planId: string;
  planVersion: number;
  capabilities: string[];
  sourceArtifactId: string;
  resolvedTargetDigest: string;
  nativePublish?: boolean;
  nativePublishScope?: NativePublishScopeInput;
}): ApprovalScope {
  return {
    projectId: params.projectId,
    documentId: params.documentId,
    sourceSha256: params.sourceSha256,
    documentFingerprint: params.documentFingerprint,
    operationDigest: params.operationDigest,
    planId: params.planId,
    planVersion: params.planVersion,
    capabilities: [...params.capabilities],
    sourceArtifactId: params.sourceArtifactId,
    resolvedTargetDigest: params.resolvedTargetDigest,
    ...(params.nativePublish === true && params.nativePublishScope ? {
      nativePublish: true,
      nativeCompositionId: params.nativePublishScope.compositionId,
      nativeSourceDocxSha256: params.nativePublishScope.sourceDocxSha256,
      nativeComposedIdmlSha256: params.nativePublishScope.composedIdmlSha256,
      ...(params.nativePublishScope.producerBindingSha256 ? { nativeProducerBindingSha256: params.nativePublishScope.producerBindingSha256 } : {}),
      nativeRunId: params.nativePublishScope.runId,
      nativePdfExportPreset: params.nativePublishScope.pdfExportPreset,
    } : {}),
  };
}
