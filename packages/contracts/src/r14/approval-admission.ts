import { z } from 'zod';
import { SCHEMA_VERSION } from './schema-version.ts';
import type { EditOperation } from './edit-operations.ts';

// ---------------------------------------------------------------------------
// 10. APPROVAL CONSUMPTION & ADMISSION CONTRACTS
//     (FW-1.1.2 AC-NATIVE-01..05 & FW-1.3.1 C:FW-0.4.2>FW-1.3.1)
// ---------------------------------------------------------------------------

export const APPROVAL_CONSUMPTION_CONTRACT_ID = 'C:FW-0.4.2>FW-1.3.1' as const;
export const APPROVAL_CONSUMPTION_CONTRACT_VERSION = '1.2.0' as const;
export const APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT =
  '465e535683487244efcc1ef0a6950f1520ffec7d6b326723bc92be30c6a62575' as const;

export const NATIVE_AUTHORITY_CONTRACT_ID = 'C:FW-0.4.2>FW-1.1.2' as const;
export const NATIVE_AUTHORITY_CONTRACT_VERSION = 2 as const;
export const NATIVE_AUTHORITY_SCHEMA_FINGERPRINT =
  'bdffed307226c328e8e0a30c4f1b63fea51336eba1739233c43a80b499115810' as const;

export type NativeAuthorityContractReference = {
  contractId: string;
  contractVersion: number;
  schemaFingerprint: string;
};
export type NativePublishingProducer = 'existing-story-v1' | 'overflow-safe-v1' | 'overflow-safe-v2';

export function haveMatchingNativeAuthorityContractReferences(
  left?: NativeAuthorityContractReference,
  right?: NativeAuthorityContractReference,
): boolean {
  if (left === undefined || right === undefined) return left === undefined && right === undefined;
  return left.contractId === right.contractId &&
    left.contractVersion === right.contractVersion &&
    left.schemaFingerprint === right.schemaFingerprint;
}

function isUnboundLegacyProducerInput(input: {
  contract?: NativeAuthorityContractReference;
  producer?: NativePublishingProducer;
  producerBindingSha256?: string;
}): boolean {
  return input.contract === undefined && input.producer === undefined && input.producerBindingSha256 === undefined;
}

function matchesNativeAuthorityContract(contract?: NativeAuthorityContractReference): boolean {
  return contract?.contractId === NATIVE_AUTHORITY_CONTRACT_ID &&
    contract.contractVersion === NATIVE_AUTHORITY_CONTRACT_VERSION &&
    contract.schemaFingerprint === NATIVE_AUTHORITY_SCHEMA_FINGERPRINT;
}

export function isValidNativeProducerAuthority(input: {
  contract?: NativeAuthorityContractReference;
  producer?: NativePublishingProducer;
  producerBindingSha256?: string;
  allowLegacyV1?: boolean;
}): boolean {
  if (input.allowLegacyV1 && isUnboundLegacyProducerInput(input)) return true;
  if (!matchesNativeAuthorityContract(input.contract)) return false;
  if (input.producer === 'overflow-safe-v1' || input.producer === 'overflow-safe-v2') return /^[a-f0-9]{64}$/.test(input.producerBindingSha256 ?? '');
  if (input.producer === 'existing-story-v1') return input.producerBindingSha256 === undefined;
  return false;
}

export function isValidNativeProducerAuthorityPair(input: {
  approval: { contract?: NativeAuthorityContractReference; producer?: NativePublishingProducer; producerBindingSha256?: string };
  claim: { contract?: NativeAuthorityContractReference; producer?: NativePublishingProducer; producerBindingSha256?: string };
}): boolean {
  return haveMatchingNativeAuthorityContractReferences(input.approval.contract, input.claim.contract) &&
    isValidNativeProducerAuthority({ ...input.approval, allowLegacyV1: true }) &&
    isValidNativeProducerAuthority({ ...input.claim, allowLegacyV1: true }) &&
    (input.approval.producer ?? 'existing-story-v1') === (input.claim.producer ?? 'existing-story-v1') &&
    (input.approval.producerBindingSha256 ?? null) === (input.claim.producerBindingSha256 ?? null);
}

export const ApprovalClaimStateSchema = z.enum([
  'claim_pending',
  'approval_consumed',
  'job_admitted',
  'dispatched',
  'unknown_outcome',
  'reconciliation_required',
  'reconciled_completed',
  'reconciled_aborted',
  'rejected_before_consume',
]);
export type ApprovalClaimState = z.infer<typeof ApprovalClaimStateSchema>;

const APPROVAL_CLAIM_TRANSITIONS: Readonly<Record<ApprovalClaimState, readonly ApprovalClaimState[]>> = {
  claim_pending: ['approval_consumed', 'rejected_before_consume'],
  approval_consumed: ['job_admitted', 'reconciled_aborted'],
  job_admitted: ['dispatched', 'reconciled_aborted', 'reconciliation_required'],
  dispatched: ['reconciled_completed', 'reconciled_aborted', 'unknown_outcome', 'reconciliation_required'],
  unknown_outcome: ['reconciliation_required'],
  reconciliation_required: ['reconciled_completed', 'reconciled_aborted'],
  reconciled_completed: [],
  reconciled_aborted: [],
  rejected_before_consume: [],
};

export function isAllowedApprovalClaimTransition(from: ApprovalClaimState, to: ApprovalClaimState): boolean {
  return APPROVAL_CLAIM_TRANSITIONS[from]?.includes(to) ?? false;
}

const ContractSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const StrictEditOperationSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  operationId: z.string().min(1),
  documentFingerprint: z.string().min(1),
  operation: z.enum([
    'replace_story_content',
    'assign_article_to_layout',
    'replace_linked_asset',
    'inspect_story_frames',
  ]),
  target: z.object({
    storyId: z.string().min(1).optional(),
    pageId: z.string().min(1).optional(),
    frameId: z.string().min(1).optional(),
    archetypeId: z.string().min(1).optional(),
  }).strict(),
  sourceArticleId: z.string().min(1).optional(),
  bindingState: z.enum(['inferred', 'confirmed']).optional(),
  preconditions: z.array(
    z.object({
      field: z.string().min(1),
      operator: z.enum(['equals', 'exists', 'unchanged-hash']),
      value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    }).strict()
  ),
  preserve: z.array(z.string().min(1)).refine((values) => new Set(values).size === values.length, 'Duplicate preserve constraint'),
  requiresApproval: z.boolean(),
}).strict();

const ApprovalScopeContractBaseSchema = z.object({
  projectId: z.string().min(1),
  documentId: z.string().min(1),
  sourceSha256: ContractSha256Schema,
  documentFingerprint: z.string().min(1),
  operationDigest: ContractSha256Schema,
  planId: z.string().min(1),
  planVersion: z.number().int().positive(),
  capabilities: z.array(z.string().min(1)).min(1)
    .refine((values) => new Set(values).size === values.length, 'Approval capabilities must be unique'),
  idmlInddLineageScopeDigest: ContractSha256Schema.optional(),
  sourceArtifactId: z.string().min(1).optional(),
  resolvedTargetDigest: ContractSha256Schema.optional(),
  nativePublish: z.boolean().optional(),
  nativeCompositionId: z.string().min(1).optional(),
  nativeSourceDocxSha256: ContractSha256Schema.optional(),
  nativeComposedIdmlSha256: ContractSha256Schema.optional(),
  nativeProducerBindingSha256: ContractSha256Schema.optional(),
  nativeRunId: z.string().min(1).optional(),
  nativePdfExportPreset: z.string().min(1).optional(),
}).strict();

interface NativeApprovalScopeInput {
  capabilities: readonly string[];
  nativePublish?: boolean;
  nativeCompositionId?: string;
  nativeSourceDocxSha256?: string;
  nativeComposedIdmlSha256?: string;
  nativeProducerBindingSha256?: string;
  nativeRunId?: string;
  nativePdfExportPreset?: string;
}

const REQUIRED_NATIVE_SCOPE_KEYS = [
  'nativeCompositionId',
  'nativeSourceDocxSha256',
  'nativeComposedIdmlSha256',
  'nativeRunId',
  'nativePdfExportPreset',
] as const;

function hasAnyNativeScopeField(value: NativeApprovalScopeInput): boolean {
  if (value.nativePublish !== undefined || value.nativeProducerBindingSha256 !== undefined) return true;
  if (value.capabilities.includes('native-publish')) return true;
  return REQUIRED_NATIVE_SCOPE_KEYS.some((key) => value[key] !== undefined);
}

function validateEnabledNativeApprovalScope(value: NativeApprovalScopeInput, context: z.RefinementCtx): void {
  if (!value.capabilities.includes('native-publish')) {
    context.addIssue({ code: 'custom', path: ['capabilities'], message: 'Native publishing requires the native-publish capability.' });
  }
  for (const key of REQUIRED_NATIVE_SCOPE_KEYS) {
    const fieldValue = value[key];
    if (fieldValue === undefined || fieldValue.length === 0) {
      context.addIssue({ code: 'custom', path: [key], message: 'Native publishing scope is incomplete.' });
    }
  }
}

function validateNativeApprovalScope(value: NativeApprovalScopeInput, context: z.RefinementCtx): void {
  if (value.nativePublish === true) {
    validateEnabledNativeApprovalScope(value, context);
    return;
  }
  if (hasAnyNativeScopeField(value)) {
    context.addIssue({
      code: 'custom',
      path: ['nativePublish'],
      message: 'Native scope fields require nativePublish=true.',
    });
  }
}

export const ApprovalScopeContractSchema = ApprovalScopeContractBaseSchema.superRefine(validateNativeApprovalScope);

export const ApprovalScopeStrictAdmissionSchema = ApprovalScopeContractBaseSchema.extend({
  sourceArtifactId: z.string().min(1),
  resolvedTargetDigest: ContractSha256Schema,
}).superRefine(validateNativeApprovalScope);

export const TargetSafetyFactsSchema = z.object({
  storyActive: z.boolean(),
  storyContext: z.enum(['document-active', 'master-spread-only', 'hidden-only', 'orphan']),
  editSafety: z.enum(['safe-editable', 'review-required', 'unsupported-read-only']),
  frameKnown: z.boolean(),
  frameParentStoryId: z.string().nullable(),
  articleBindingStatus: z.enum(['unassigned', 'inferred', 'confirmed']),
}).strict();
export type TargetSafetyFacts = z.infer<typeof TargetSafetyFactsSchema>;

export const ApprovalAdmissionEnvelopeSchema = z.object({
  contractRef: z.object({
    contractId: z.literal(APPROVAL_CONSUMPTION_CONTRACT_ID),
    contractVersion: z.literal(APPROVAL_CONSUMPTION_CONTRACT_VERSION),
    schemaFingerprint: z.literal(APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT),
    bindingDigest: ContractSha256Schema,
  }).strict(),
  approvalBinding: z.object({
    approvalId: z.string().min(1),
    actorId: z.string().min(1),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    revokedAt: z.string().datetime().nullable(),
    consumedAt: z.string().datetime().nullable(),
    scope: ApprovalScopeContractSchema,
  }).strict(),
  admissionTarget: z.object({
    sourceArtifactId: z.string().min(1),
    sourceSha256: ContractSha256Schema,
    documentFingerprint: z.string().min(1),
    planId: z.string().min(1),
    planVersion: z.number().int().positive(),
    operationDigest: ContractSha256Schema,
    resolvedTargetDigest: ContractSha256Schema,
  }).strict(),
  jobAdmission: z.object({
    projectId: z.string().min(1),
    idempotencyKey: z.string().min(1).max(256),
    requestDigest: ContractSha256Schema,
    mode: z.enum(['inspect', 'mutate', 'compose-idml']),
    documentId: z.string().min(1),
    issuePlanId: z.string().min(1),
    issuePlanVersion: z.number().int().positive(),
  }).strict(),
  claimLifecyclePolicy: z.object({
    claimId: z.string().min(1),
    claimState: ApprovalClaimStateSchema,
    singleUseRequired: z.literal(true),
    unknownOutcomeHaltRequired: z.literal(true),
  }).strict(),
}).strict();
export type ApprovalAdmissionEnvelope = z.infer<typeof ApprovalAdmissionEnvelopeSchema>;

export function buildResolvedTargetProjection(input: {
  projectId: string;
  documentId: string;
  documentFingerprint: string;
  sourceArtifactId: string;
  sourceSha256: string;
  planId: string;
  planVersion: number;
  operationDigest: string;
  operation: EditOperation['operation'];
  target: EditOperation['target'];
  sourceArticleId?: string;
  bindingState?: EditOperation['bindingState'];
  targetSafetyFacts: TargetSafetyFacts;
}): Record<string, unknown> {
  return {
    projectId: input.projectId,
    documentId: input.documentId,
    documentFingerprint: input.documentFingerprint,
    sourceArtifactId: input.sourceArtifactId,
    sourceSha256: input.sourceSha256,
    planId: input.planId,
    planVersion: input.planVersion,
    operationDigest: input.operationDigest,
    operation: input.operation,
    target: input.target,
    ...(input.sourceArticleId !== undefined ? { sourceArticleId: input.sourceArticleId } : {}),
    ...(input.bindingState !== undefined ? { bindingState: input.bindingState } : {}),
    targetSafetyFacts: input.targetSafetyFacts,
  };
}

export function buildAdmissionRequestDigestPayload(input: {
  projectId: string;
  mode: 'inspect' | 'mutate' | 'compose-idml';
  documentId: string;
  sourceArtifactId: string;
  sourceSha256: string;
  issuePlanId: string;
  issuePlanVersion: number;
  operationDigest: string;
  resolvedTargetDigest: string;
  approvalId: string;
}): Record<string, unknown> {
  return {
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    projectId: input.projectId,
    mode: input.mode,
    documentId: input.documentId,
    sourceArtifactId: input.sourceArtifactId,
    sourceSha256: input.sourceSha256,
    issuePlanId: input.issuePlanId,
    issuePlanVersion: input.issuePlanVersion,
    operationDigest: input.operationDigest,
    resolvedTargetDigest: input.resolvedTargetDigest,
    approvalId: input.approvalId,
  };
}

export function buildAdmissionBindingDigestPayload(input: {
  contractVersion?: string;
  schemaFingerprint?: string;
  approvalId: string;
  actorId: string;
  projectId: string;
  documentId: string;
  sourceArtifactId: string;
  sourceSha256: string;
  documentFingerprint: string;
  planId: string;
  planVersion: number;
  capabilities: readonly string[];
  operationDigest: string;
  resolvedTargetDigest: string;
  idempotencyKey: string;
  requestDigest: string;
  expiresAt: string;
}): Record<string, unknown> {
  return {
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    contractVersion: input.contractVersion ?? APPROVAL_CONSUMPTION_CONTRACT_VERSION,
    schemaFingerprint: input.schemaFingerprint ?? APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    approvalId: input.approvalId,
    actorId: input.actorId,
    projectId: input.projectId,
    documentId: input.documentId,
    sourceArtifactId: input.sourceArtifactId,
    sourceSha256: input.sourceSha256,
    documentFingerprint: input.documentFingerprint,
    planId: input.planId,
    planVersion: input.planVersion,
    capabilities: [...input.capabilities].sort(),
    operationDigest: input.operationDigest,
    resolvedTargetDigest: input.resolvedTargetDigest,
    idempotencyKey: input.idempotencyKey,
    requestDigest: input.requestDigest,
    expiresAt: input.expiresAt,
  };
}

export const APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR = {
  contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
  contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  edgeKind: 'contract',
  canonicalization: 'FW-CANON-JSON-v1',
  digestAlgorithm: 'SHA-256',
  architectureSelection: 'OPTION_B_RECOVERABLE_CLAIM_JOURNAL',
  lockOrder: ['claims.writer-lock', 'approval.writer-lock', 'jobs.writer-lock'],
  envelopeFields: {
    contractRef: {
      required: ['contractId', 'contractVersion', 'schemaFingerprint', 'bindingDigest'],
      strict: true,
    },
    approvalBinding: {
      required: ['approvalId', 'actorId', 'createdAt', 'expiresAt', 'revokedAt', 'consumedAt', 'scope'],
      optional: [],
      strict: true,
    },
    approvalScope: {
      required: ['projectId', 'documentId', 'sourceSha256', 'documentFingerprint', 'operationDigest', 'planId', 'planVersion', 'capabilities'],
      optional: [
        'idmlInddLineageScopeDigest',
        'sourceArtifactId',
        'resolvedTargetDigest',
        'nativePublish',
        'nativeCompositionId',
        'nativeSourceDocxSha256',
        'nativeComposedIdmlSha256',
        'nativeProducerBindingSha256',
        'nativeRunId',
        'nativePdfExportPreset',
      ],
      strict: true,
      nativePublishRule: 'true-requires-all-native-bindings; false-or-absent-forbids-native-bindings',
      nativePublishCapabilityRule: 'native-publish-capability-present-if-and-only-if-nativePublish-is-true',
    },
    admissionTarget: {
      required: [
        'sourceArtifactId',
        'sourceSha256',
        'documentFingerprint',
        'planId',
        'planVersion',
        'operationDigest',
        'resolvedTargetDigest',
      ],
      strict: true,
    },
    jobAdmission: {
      required: [
        'projectId',
        'idempotencyKey',
        'requestDigest',
        'mode',
        'documentId',
        'issuePlanId',
        'issuePlanVersion',
      ],
      strict: true,
    },
    claimLifecyclePolicy: {
      required: ['claimId', 'claimState', 'singleUseRequired', 'unknownOutcomeHaltRequired'],
      strict: true,
    },
  },
  resolvedTargetDigestInputOrder: [
    'projectId',
    'documentId',
    'documentFingerprint',
    'sourceArtifactId',
    'sourceSha256',
    'planId',
    'planVersion',
    'operationDigest',
    'operation',
    'target',
    'sourceArticleId',
    'bindingState',
    'targetSafetyFacts',
  ],
  requestDigestInputOrder: [
    'contractId',
    'projectId',
    'mode',
    'documentId',
    'sourceArtifactId',
    'sourceSha256',
    'issuePlanId',
    'issuePlanVersion',
    'operationDigest',
    'resolvedTargetDigest',
    'approvalId',
  ],
  bindingDigestInputOrder: [
    'contractId',
    'contractVersion',
    'schemaFingerprint',
    'approvalId',
    'actorId',
    'projectId',
    'documentId',
    'sourceArtifactId',
    'sourceSha256',
    'documentFingerprint',
    'planId',
    'planVersion',
    'capabilities',
    'operationDigest',
    'resolvedTargetDigest',
    'idempotencyKey',
    'requestDigest',
    'expiresAt',
  ],
  claimStates: [
    'claim_pending',
    'approval_consumed',
    'job_admitted',
    'dispatched',
    'unknown_outcome',
    'reconciliation_required',
    'reconciled_completed',
    'reconciled_aborted',
    'rejected_before_consume',
  ],
  claimTransitions: {
    claim_pending: ['approval_consumed', 'rejected_before_consume'],
    approval_consumed: ['job_admitted', 'reconciled_aborted'],
    job_admitted: ['dispatched', 'reconciled_aborted'],
    dispatched: ['reconciled_completed', 'reconciled_aborted', 'unknown_outcome'],
    unknown_outcome: ['reconciliation_required'],
    reconciliation_required: ['reconciled_completed', 'reconciled_aborted'],
    reconciled_completed: [],
    reconciled_aborted: [],
    rejected_before_consume: [],
  },
  jobStates: ['queued', 'running', 'succeeded', 'failed', 'unknown-outcome', 'reconciliation-required'],
  negativeCaseIds: [
    'AC-CONSUME-01',
    'AC-CONSUME-02',
    'AC-CONSUME-03',
    'AC-CONSUME-04',
    'AC-CONSUME-05',
    'AC-CONSUME-06',
    'AC-CONSUME-07',
    'AC-CONSUME-08',
    'AC-CONSUME-09',
    'AC-CONSUME-10',
    'AC-CONSUME-11',
    'AC-CONSUME-12',
  ],
} as const;
