import { types as nodeTypes } from 'node:util';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  isValidNativeProducerAuthority,
  StrictEditOperationSchema,
} from '../../../../packages/contracts/src/r14/approval-admission.ts';
import {
  assertNoDuplicateRawJsonKeys,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
} from '../../../../packages/contracts/src/r14/canonical-json.ts';
import {
  validateStoryTarget,
  type EditOperation,
  type SemanticDocumentContext,
} from '../../../../packages/contracts/src/r14/edit-operations.ts';
import type { ApprovalRecord, ApprovalScope } from '../../approval-store.ts';
import type { LocalPairingIdentity } from '../../local-pairing.ts';
import { IdempotencyConflictError, type NativeJobStore } from '../../native-job-store.ts';
import {
  ApprovalAdmissionError,
  sha256Utf8NfcJson,
  type ApprovalClaimRecord,
} from '../claim-journal-codec.ts';
import type {
  ClaimAdmissionDigests,
  NativePublishScopeInput,
  ResolvedAdmissionContext,
} from '../claim-admission.ts';

type BindingRequiredOperation = EditOperation & {
  operation: 'replace_story_content' | 'assign_article_to_layout';
};

const MUTATING_CAPABILITIES: Partial<Record<EditOperation['operation'], string>> = {
  replace_story_content: 'replace-story-content',
  assign_article_to_layout: 'assign-article-to-layout',
  replace_linked_asset: 'replace-linked-asset',
};

const VALID_JOB_MODES = new Set(['mutate', 'inspect', 'compose-idml']);

export function requireNonEmptyStringField(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      400,
      `MISSING_OR_INVALID_${field.toUpperCase()}`,
    );
  }
}

function isActiveSessionIdentity(
  sessionIdentity: LocalPairingIdentity | null,
  nowMs: number,
): sessionIdentity is LocalPairingIdentity {
  if (!sessionIdentity || typeof sessionIdentity.actorId !== 'string') return false;
  if (!sessionIdentity.actorId.trim()) return false;
  return !(Date.parse(sessionIdentity.expiresAt) <= nowMs);
}

export function assertValidSessionIdentity(
  sessionIdentity: LocalPairingIdentity | null,
  callerSuppliedActorId: unknown,
  now: () => number,
): string {
  if (callerSuppliedActorId !== undefined) {
    throw new ApprovalAdmissionError(
      'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
      403,
      'CALLER_ACTOR_OVERRIDE_FORBIDDEN',
    );
  }
  if (!isActiveSessionIdentity(sessionIdentity, now())) {
    throw new ApprovalAdmissionError(
      'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
      401,
      'LOCAL_PAIRING_REQUIRED',
    );
  }
  return sessionIdentity.actorId;
}

export function assertSupportedContractAndSchema(
  contractId: unknown,
  contractVersion: unknown,
  schemaFingerprint: unknown,
): void {
  if (contractId !== APPROVAL_CONSUMPTION_CONTRACT_ID ||
      contractVersion !== APPROVAL_CONSUMPTION_CONTRACT_VERSION) {
    throw new ApprovalAdmissionError(
      'ERR_CONTRACT_IDENTITY_UNSUPPORTED',
      422,
      'CONTRACT_IDENTITY_UNSUPPORTED',
    );
  }
  const expectedSchemaFingerprint = sha256Utf8NfcJson(APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR);
  if (schemaFingerprint !== expectedSchemaFingerprint ||
      expectedSchemaFingerprint !== APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FINGERPRINT_MISMATCH',
      422,
      'SCHEMA_FINGERPRINT_MISMATCH',
    );
  }
}

export function assertNoSyntheticHostClaim(
  hostObservation: unknown,
  allowSyntheticHostClaimPromotion: unknown,
): void {
  if (hostObservation !== undefined || allowSyntheticHostClaimPromotion === true) {
    throw new ApprovalAdmissionError(
      'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
      409,
      'SYNTHETIC_HOST_CLAIM_FORBIDDEN',
    );
  }
}

export function validatePreflightScalars(input: {
  projectId: string;
  fileId: string;
  planId: string;
  approvalId: string;
  idempotencyKey: string;
  expectedVersion: number;
  mode?: 'mutate' | 'inspect' | 'compose-idml';
}): 'mutate' | 'inspect' | 'compose-idml' {
  requireNonEmptyStringField(input.projectId, 'projectId');
  requireNonEmptyStringField(input.fileId, 'fileId');
  requireNonEmptyStringField(input.planId, 'planId');
  requireNonEmptyStringField(input.approvalId, 'approvalId');
  requireNonEmptyStringField(input.idempotencyKey, 'idempotencyKey');
  if (input.idempotencyKey.length > 256) {
    throw new ApprovalAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', 400, 'IDEMPOTENCY_KEY_TOO_LONG');
  }
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new ApprovalAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', 400, 'ISSUE_PLAN_VERSION_REQUIRED');
  }
  const mode = input.mode ?? 'mutate';
  if (!VALID_JOB_MODES.has(mode)) {
    throw new ApprovalAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', 400, 'INVALID_JOB_MODE');
  }
  return mode;
}

export function assertCanonicalPreflightInputs(input: {
  rawBodyJson?: string;
  operation: unknown;
  projectId: string;
  fileId: string;
  planId: string;
  approvalId: string;
  idempotencyKey: string;
}): void {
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
}

function resolveMutatingCapability(operation: EditOperation['operation']): string {
  if (operation === 'inspect_story_frames') {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      400,
      'READ_ONLY_OPERATION_DOES_NOT_NEED_APPROVAL',
    );
  }
  const capability = MUTATING_CAPABILITIES[operation];
  if (!capability) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      422,
      'OPERATION_CAPABILITY_UNSUPPORTED',
    );
  }
  return capability;
}

export function parseAndVerifyEditOperation(
  operation: unknown,
  expectedOperationDigest?: unknown,
): { effectiveOperation: EditOperation; capability: string; operationDigest: string } {
  const opParsed = StrictEditOperationSchema.safeParse(operation);
  if (!opParsed.success) {
    throw new ApprovalAdmissionError(
      'ERR_SCHEMA_FIELD_VIOLATION',
      422,
      'EDIT_OPERATION_SCHEMA_VIOLATION',
      opParsed.error.message,
    );
  }
  const effectiveOperation: EditOperation = { ...opParsed.data, requiresApproval: true };
  const capability = resolveMutatingCapability(effectiveOperation.operation);
  const operationDigest = sha256Utf8NfcJson(effectiveOperation);
  if (expectedOperationDigest !== undefined && expectedOperationDigest !== operationDigest) {
    throw new ApprovalAdmissionError(
      'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
      422,
      'OPERATION_DIGEST_MISMATCH',
    );
  }
  return { effectiveOperation, capability, operationDigest };
}

function hasMatchingSourceFileIdentity(
  current: ResolvedAdmissionContext,
  projectId: string,
  fileId: string,
): boolean {
  if (current.file.projectId !== projectId || current.file.fileId !== fileId) return false;
  return current.file.kind === 'idml' && current.file.sha256 === current.report.sha256;
}

function hasMatchingSourceArtifactIdentity(
  current: ResolvedAdmissionContext,
  projectId: string,
): boolean {
  if (current.sourceArtifact.kind !== 'source' || current.sourceArtifact.projectId !== projectId) return false;
  return current.sourceArtifact.sha256 === current.file.sha256;
}

function hasMatchingSourceAndPlanIdentity(
  current: ResolvedAdmissionContext,
  projectId: string,
  fileId: string,
  planId: string,
): boolean {
  if (!hasMatchingSourceFileIdentity(current, projectId, fileId)) return false;
  if (!hasMatchingSourceArtifactIdentity(current, projectId)) return false;
  return current.plan.projectId === projectId && current.plan.planId === planId;
}

function hasExpectedSourceFingerprints(params: {
  current: ResolvedAdmissionContext;
  expectedSourceSha256?: unknown;
  expectedSourceArtifactId?: unknown;
  expectedDocumentFingerprint?: unknown;
}): boolean {
  const { current } = params;
  if (params.expectedSourceSha256 !== undefined && params.expectedSourceSha256 !== current.file.sha256) {
    return false;
  }
  if (params.expectedSourceArtifactId !== undefined &&
      params.expectedSourceArtifactId !== current.sourceArtifact.artifactId) {
    return false;
  }
  if (params.expectedDocumentFingerprint !== undefined &&
      params.expectedDocumentFingerprint !== current.report.documentFingerprint) {
    return false;
  }
  return true;
}

export function assertResolvedSourceAndPlanMatch(params: {
  current: ResolvedAdmissionContext;
  projectId: string;
  fileId: string;
  planId: string;
  expectedVersion: number;
  expectedSourceSha256?: unknown;
  expectedSourceArtifactId?: unknown;
  expectedDocumentFingerprint?: unknown;
}): void {
  if (!hasMatchingSourceAndPlanIdentity(params.current, params.projectId, params.fileId, params.planId)) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'SOURCE_OR_PLAN_IDENTITY_MISMATCH',
    );
  }
  if (params.current.plan.version !== params.expectedVersion) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'STALE_ISSUE_PLAN_VERSION',
    );
  }
  if (!hasExpectedSourceFingerprints(params)) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'STALE_SOURCE_OR_FINGERPRINT_IDENTITY',
    );
  }
}

function isBindingRequiredOperation(operation: EditOperation): operation is BindingRequiredOperation {
  return (
    operation.operation === 'replace_story_content' ||
    operation.operation === 'assign_article_to_layout'
  );
}

function assertArticleTargetMatches(
  article: ResolvedAdmissionContext['plan']['articles'][number],
  fileId: string,
  storyId: EditOperation['target']['storyId'],
): void {
  if (article.targetIssueFileId !== fileId || article.targetStoryId !== storyId) {
    throw new ApprovalAdmissionError(
      'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
      422,
      'ISSUE_PLAN_BINDING_MISMATCH',
    );
  }
}

export function assertConfirmedArticleBinding(
  current: ResolvedAdmissionContext,
  fileId: string,
  effectiveOperation: EditOperation,
): void {
  if (!isBindingRequiredOperation(effectiveOperation)) return;

  const article = current.plan.articles.find(
    (candidate) => candidate.articleId === effectiveOperation.sourceArticleId,
  );
  if (!article || article.bindingStatus !== 'confirmed') {
    throw new ApprovalAdmissionError(
      'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
      422,
      'ISSUE_PLAN_BINDING_UNCONFIRMED',
    );
  }
  assertArticleTargetMatches(article, fileId, effectiveOperation.target.storyId);
}

export function assertValidStoryTarget(
  effectiveOperation: EditOperation,
  semanticContext: SemanticDocumentContext,
): void {
  try {
    validateStoryTarget({ ...effectiveOperation, requiresApproval: false }, semanticContext);
  } catch (error) {
    throw new ApprovalAdmissionError(
      'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
      422,
      'TARGET_VALIDATION_FAILED',
      error instanceof Error ? error.message : 'TARGET_VALIDATION_FAILED',
    );
  }
}

export function buildClaimDigests(claim: ApprovalClaimRecord): ClaimAdmissionDigests {
  return {
    schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    operationDigest: claim.operationDigest,
    resolvedTargetDigest: claim.resolvedTargetDigest,
    requestDigest: claim.requestDigest,
    bindingDigest: claim.bindingDigest,
  };
}

function hasMismatchedApprovalStorePath(
  recordedPath: string | undefined,
  expectedPath: string | undefined,
): boolean {
  if (!expectedPath || !recordedPath) return false;
  return recordedPath !== expectedPath;
}

function assertMatchingBindingDigest(recordedDigest: string, expectedBindingDigest: unknown): void {
  if (expectedBindingDigest !== undefined && expectedBindingDigest !== recordedDigest) {
    throw new ApprovalAdmissionError(
      'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
      422,
      'BINDING_DIGEST_MISMATCH',
    );
  }
}

export function assertExistingClaimMatchesRequest(params: {
  existingClaim: ApprovalClaimRecord;
  approvalStorePath?: string;
  actorId: string;
  requestDigest: string;
  expectedBindingDigest?: unknown;
}): void {
  const { existingClaim, approvalStorePath, actorId, requestDigest, expectedBindingDigest } = params;
  if (hasMismatchedApprovalStorePath(existingClaim.approvalStorePath, approvalStorePath)) {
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
  assertMatchingBindingDigest(existingClaim.bindingDigest, expectedBindingDigest);
}

export async function loadAdmittedJobOrThrow(
  jobStore: NativeJobStore,
  jobId: string | undefined,
) {
  const existingJob = jobId ? await jobStore.get(jobId) : null;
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
  return existingJob;
}

function assertApprovalNotConsumedOrExpired(
  approvalRecord: ApprovalRecord,
  isAlreadyConsumedInJournal: boolean,
  nowMs: number,
): void {
  if (approvalRecord.revokedAt !== null) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_REVOKED');
  }
  if (approvalRecord.consumedAt !== null || isAlreadyConsumedInJournal) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_ALREADY_CONSUMED');
  }
  if (Date.parse(approvalRecord.expiresAt) <= nowMs) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_EXPIRED');
  }
}

export function assertApprovalLifecycleActive(params: {
  approvalRecord: ApprovalRecord | null;
  actorId: string;
  isAlreadyConsumedInJournal: boolean;
  nowMs: number;
}): ApprovalRecord {
  const { approvalRecord } = params;
  if (!approvalRecord) {
    throw new ApprovalAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 422, 'APPROVAL_NOT_FOUND');
  }
  if (approvalRecord.actorId !== params.actorId) {
    throw new ApprovalAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 403, 'APPROVAL_ACTOR_MISMATCH');
  }
  assertApprovalNotConsumedOrExpired(approvalRecord, params.isAlreadyConsumedInJournal, params.nowMs);
  return approvalRecord;
}

function hasMatchingApprovalSourceScope(
  scope: ApprovalScope,
  params: {
    projectId: string;
    documentId: string;
    sourceSha256: string;
    documentFingerprint: string;
    planId: string;
    planVersion: number;
    sourceArtifactId: string;
  },
): boolean {
  const docMatches =
    scope.projectId === params.projectId &&
    scope.documentId === params.documentId &&
    scope.sourceSha256 === params.sourceSha256;
  if (!docMatches) return false;
  const planMatches =
    scope.documentFingerprint === params.documentFingerprint &&
    scope.planId === params.planId &&
    scope.planVersion === params.planVersion;
  return planMatches && scope.sourceArtifactId === params.sourceArtifactId;
}

function hasMatchingApprovalOperationScope(
  scope: ApprovalScope,
  operationDigest: string,
  resolvedTargetDigest: string,
  capabilities: string[],
): boolean {
  if (scope.operationDigest !== operationDigest || scope.resolvedTargetDigest !== resolvedTargetDigest) {
    return false;
  }
  if (scope.capabilities.length !== capabilities.length) {
    return false;
  }
  return scope.capabilities.every((cap, idx) => cap === capabilities[idx]);
}

export function assertApprovalScopeMatches(
  scope: ApprovalScope,
  params: {
    projectId: string;
    documentId: string;
    sourceSha256: string;
    documentFingerprint: string;
    planId: string;
    planVersion: number;
    sourceArtifactId: string;
    operationDigest: string;
    resolvedTargetDigest: string;
    capabilities: string[];
    nativePublish?: boolean;
    nativePublishScope?: NativePublishScopeInput;
  },
): void {
  if (!hasMatchingApprovalSourceScope(scope, params)) {
    throw new ApprovalAdmissionError(
      'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
      409,
      'APPROVAL_SOURCE_OR_PLAN_SCOPE_MISMATCH',
    );
  }
  if (!hasMatchingApprovalOperationScope(
    scope,
    params.operationDigest,
    params.resolvedTargetDigest,
    params.capabilities,
  )) {
    throw new ApprovalAdmissionError(
      'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
      422,
      'APPROVAL_TARGET_OR_OPERATION_SCOPE_MISMATCH',
    );
  }
  if (params.nativePublish === true) {
    assertNativePublishScopeMatches(scope, params.nativePublishScope);
  }
}

function hasMatchingNativePublishArtifacts(
  recordedScope: ApprovalScope,
  nativePublishScope: NativePublishScopeInput,
): boolean {
  if (recordedScope.nativeCompositionId !== nativePublishScope.compositionId) return false;
  if (recordedScope.nativeSourceDocxSha256 !== nativePublishScope.sourceDocxSha256) return false;
  return recordedScope.nativeComposedIdmlSha256 === nativePublishScope.composedIdmlSha256;
}

function hasMatchingNativePublishRun(
  recordedScope: ApprovalScope,
  nativePublishScope: NativePublishScopeInput,
): boolean {
  if (recordedScope.nativeRunId !== nativePublishScope.runId) return false;
  if (recordedScope.nativePdfExportPreset !== nativePublishScope.pdfExportPreset) return false;
  const recordedBinding = recordedScope.nativeProducerBindingSha256 ?? null;
  const expectedBinding = nativePublishScope.producerBindingSha256 ?? null;
  return recordedBinding === expectedBinding;
}

function hasMatchingNativePublishFields(
  recordedScope: ApprovalScope,
  nativePublishScope?: NativePublishScopeInput,
): boolean {
  if (recordedScope.nativePublish !== true || !nativePublishScope) {
    return false;
  }
  if (!hasMatchingNativePublishArtifacts(recordedScope, nativePublishScope)) {
    return false;
  }
  return hasMatchingNativePublishRun(recordedScope, nativePublishScope);
}

function isV2NativeAuthorityContract(
  contract: NativePublishScopeInput['nativeAuthorityContract'],
): boolean {
  if (!contract) return false;
  if (contract.contractId !== NATIVE_AUTHORITY_CONTRACT_ID) return false;
  return contract.contractVersion === 2 && contract.schemaFingerprint === NATIVE_AUTHORITY_SCHEMA_FINGERPRINT;
}

function hasValidNativeAuthorityContract(nativePublishScope?: NativePublishScopeInput): boolean {
  const { nativeAuthorityContract, producer, producerBindingSha256 } = nativePublishScope ?? {};
  const authorityValid = isValidNativeProducerAuthority({
    contract: nativeAuthorityContract,
    producer,
    producerBindingSha256,
    allowLegacyV1: true,
  });
  if (!authorityValid) return false;
  if (producer === undefined) return true;
  return isV2NativeAuthorityContract(nativeAuthorityContract);
}

export function assertNativePublishScopeMatches(
  recordedScope: ApprovalScope,
  nativePublishScope?: NativePublishScopeInput,
): void {
  if (!hasMatchingNativePublishFields(recordedScope, nativePublishScope) ||
      !hasValidNativeAuthorityContract(nativePublishScope)) {
    throw new ApprovalAdmissionError(
      'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
      422,
      'NATIVE_PUBLISH_SCOPE_MISMATCH',
    );
  }
}

export function buildExpectedApprovalScope(params: {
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
  const nativeFields = params.nativePublish === true && params.nativePublishScope
    ? {
        nativePublish: true as const,
        nativeCompositionId: params.nativePublishScope.compositionId,
        nativeSourceDocxSha256: params.nativePublishScope.sourceDocxSha256,
        nativeComposedIdmlSha256: params.nativePublishScope.composedIdmlSha256,
        ...(params.nativePublishScope.producerBindingSha256
          ? { nativeProducerBindingSha256: params.nativePublishScope.producerBindingSha256 }
          : {}),
        nativeRunId: params.nativePublishScope.runId,
        nativePdfExportPreset: params.nativePublishScope.pdfExportPreset,
      }
    : {};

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
    ...nativeFields,
  };
}
