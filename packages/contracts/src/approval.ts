import { z } from 'zod';
import { CompositionProfileRefSchema, SCHEMA_VERSION } from './common.ts';
import { CompositionProducerBindingSchema } from './composition.ts';
import { EditOperationSchema, IdmlInddLineageApprovalScopeSchema, NativeJobStateSchema, type EditOperation } from './native-authority.ts';

// ---------------------------------------------------------------------------
// 10. CANONICALIZATION, APPROVAL CONSUMPTION & ADMISSION CONTRACTS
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
export type NativePublishingProducer = 'existing-story-v1' | 'overflow-safe-v1';
export function haveMatchingNativeAuthorityContractReferences(
  left?: NativeAuthorityContractReference,
  right?: NativeAuthorityContractReference,
): boolean {
  if (left === undefined || right === undefined) return left === undefined && right === undefined;
  return left.contractId === right.contractId &&
    left.contractVersion === right.contractVersion &&
    left.schemaFingerprint === right.schemaFingerprint;
}
export function isValidNativeProducerAuthority(input: {
  contract?: NativeAuthorityContractReference;
  producer?: NativePublishingProducer;
  producerBindingSha256?: string;
  allowLegacyV1?: boolean;
}): boolean {
  if (input.allowLegacyV1 && input.contract === undefined && input.producer === undefined && input.producerBindingSha256 === undefined) return true;
  if (input.contract?.contractId !== NATIVE_AUTHORITY_CONTRACT_ID ||
      input.contract.contractVersion !== NATIVE_AUTHORITY_CONTRACT_VERSION ||
      input.contract.schemaFingerprint !== NATIVE_AUTHORITY_SCHEMA_FINGERPRINT) return false;
  if (input.producer === 'overflow-safe-v1') return /^[a-f0-9]{64}$/.test(input.producerBindingSha256 ?? '');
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

export type CanonicalizationErrorCode =
  | 'ERR_CANONICALIZATION_NEGATIVE_ZERO'
  | 'ERR_CANONICALIZATION_NON_NFC_STRING'
  | 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE'
  | 'ERR_CANONICALIZATION_FORBIDDEN_KEY'
  | 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY'
  | 'ERR_CANONICALIZATION_CYCLIC_VALUE';

export class CanonicalizationError extends Error {
  constructor(
    readonly code: CanonicalizationErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = 'CanonicalizationError';
  }
}

export type NegativePredicateErrorCode =
  | 'ERR_CONTRACT_IDENTITY_UNSUPPORTED'
  | 'ERR_SCHEMA_FINGERPRINT_MISMATCH'
  | 'ERR_SCHEMA_FIELD_VIOLATION'
  | 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED'
  | 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE'
  | 'ERR_STALE_SOURCE_OR_PLAN_IDENTITY'
  | 'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED'
  | 'ERR_APPROVAL_NOT_ACTIVE'
  | 'ERR_IDEMPOTENCY_CONFLICT'
  | 'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED';

export interface CanonicalizeOptions {
  isProxy?: (value: object) => boolean;
  allowNegativeZero?: boolean;
}

function isWellFormedUtf16(input: string): boolean {
  const maybeWellFormed = (input as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof maybeWellFormed === 'function') {
    return maybeWellFormed.call(input);
  }
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function validateCanonicalString(value: string, label: string): void {
  if (!isWellFormedUtf16(value)) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Lone UTF-16 surrogate at ${label}`);
  }
  if (value.includes('\u0000')) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `NUL byte rejected at ${label}`);
  }
  if (value !== value.normalize('NFC')) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_NON_NFC_STRING', `Non-NFC string rejected at ${label}`);
  }
}

/**
 * Deterministic UTF-8 NFC recursive key-sorted canonical JSON (`folioweave-canonical-json-utf8-nfc-v1`).
 * Browser- and server-safe (no Node-only dependencies; pass `options.isProxy` from `node:util` on server).
 */
export function canonicalizeUtf8NfcJson(value: unknown, options: CanonicalizeOptions = {}): string {
  const seen = new Set<object>();

  const encode = (current: unknown, trail: string): string => {
    if (current === null) return 'null';
    if (typeof current === 'boolean') return current ? 'true' : 'false';
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) {
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Non-finite number at ${trail}`);
      }
      if (Object.is(current, -0)) {
        if (options.allowNegativeZero) return '0';
        throw new CanonicalizationError('ERR_CANONICALIZATION_NEGATIVE_ZERO', `Negative zero rejected at ${trail}`);
      }
      return JSON.stringify(current);
    }
    if (typeof current === 'string') {
      validateCanonicalString(current, trail);
      return JSON.stringify(current);
    }
    if (typeof current !== 'object') {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Unsupported type ${typeof current} at ${trail}`);
    }
    if (options.isProxy?.(current)) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Proxy rejected at ${trail}`);
    }
    if (seen.has(current)) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_CYCLIC_VALUE', `Cyclic reference at ${trail}`);
    }
    if (Object.getOwnPropertySymbols(current).length > 0) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Symbol property rejected at ${trail}`);
    }

    seen.add(current);
    try {
      if (Array.isArray(current)) {
        const items: string[] = [];
        for (let i = 0; i < current.length; i += 1) {
          if (!Object.prototype.hasOwnProperty.call(current, i)) {
            throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Sparse array hole at ${trail}[${i}]`);
          }
          items.push(encode(current[i], `${trail}[${i}]`));
        }
        return `[${items.join(',')}]`;
      }

      const proto = Object.getPrototypeOf(current);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Non-plain object rejected at ${trail}`);
      }

      const record = current as Record<string, unknown>;
      const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const parts: string[] = [];
      for (const key of keys) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new CanonicalizationError('ERR_CANONICALIZATION_FORBIDDEN_KEY', `Forbidden key ${key} at ${trail}`);
        }
        validateCanonicalString(key, `${trail}<key:${key}>`);
        const val = record[key];
        if (val === undefined) {
          throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Undefined field ${trail}.${key}`);
        }
        parts.push(`${JSON.stringify(key)}:${encode(val, `${trail}.${key}`)}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      seen.delete(current);
    }
  };

  return encode(value, '$');
}

/** Rejects duplicate keys in raw JSON text before `JSON.parse` collapses them. */
export function assertNoDuplicateRawJsonKeys(rawJson: string): void {
  if (typeof rawJson !== 'string' || rawJson.length === 0) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'JSON payload must be a non-empty string');
  }
  let index = 0;
  const len = rawJson.length;
  const skipWs = () => {
    while (index < len) {
      const code = rawJson.charCodeAt(index);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) index += 1;
      else break;
    }
  };
  const readString = (): string => {
    if (rawJson[index] !== '"') {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected JSON string');
    }
    index += 1;
    let out = '';
    while (index < len) {
      const ch = rawJson[index]!;
      if (ch === '"') {
        index += 1;
        return out;
      }
      if (ch === '\\') {
        index += 1;
        if (index >= len) throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated escape');
        const esc = rawJson[index++]!;
        switch (esc) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'u': {
            const hex = rawJson.slice(index, index + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Invalid unicode escape');
            }
            out += String.fromCharCode(Number.parseInt(hex, 16));
            index += 4;
            break;
          }
          default:
            throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', `Invalid JSON escape \\${esc}`);
        }
      } else {
        out += ch;
        index += 1;
      }
    }
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated JSON string');
  };

  const readValue = (depth: number): void => {
    if (depth > 128) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'JSON nesting depth exceeded');
    }
    skipWs();
    if (index >= len) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unexpected end of JSON');
    }
    const ch = rawJson[index]!;
    if (ch === '{') {
      index += 1;
      skipWs();
      if (rawJson[index] === '}') {
        index += 1;
        return;
      }
      const seen = new Set<string>();
      while (index < len) {
        skipWs();
        const key = readString();
        if (seen.has(key)) {
          throw new CanonicalizationError('ERR_CANONICALIZATION_DUPLICATE_RAW_KEY', `Duplicate raw JSON key: ${key}`);
        }
        seen.add(key);
        skipWs();
        if (rawJson[index] !== ':') {
          throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected colon after JSON key');
        }
        index += 1;
        readValue(depth + 1);
        skipWs();
        if (rawJson[index] === ',') {
          index += 1;
          continue;
        }
        if (rawJson[index] === '}') {
          index += 1;
          return;
        }
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected comma or closing brace');
      }
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated JSON object');
    }
    if (ch === '[') {
      index += 1;
      skipWs();
      if (rawJson[index] === ']') {
        index += 1;
        return;
      }
      while (index < len) {
        readValue(depth + 1);
        skipWs();
        if (rawJson[index] === ',') {
          index += 1;
          continue;
        }
        if (rawJson[index] === ']') {
          index += 1;
          return;
        }
        throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Expected comma or closing bracket');
      }
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unterminated JSON array');
    }
    if (ch === '"') {
      readString();
      return;
    }
    const start = index;
    while (index < len && !',]} \t\n\r'.includes(rawJson[index]!)) {
      index += 1;
    }
    if (index === start) {
      throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Unexpected JSON token');
    }
  };

  readValue(0);
  skipWs();
  if (index !== len) {
    throw new CanonicalizationError('ERR_CANONICALIZATION_UNSUPPORTED_TYPE', 'Trailing bytes after JSON value');
  }
}

export async function sha256Utf8NfcJson(value: unknown, options: CanonicalizeOptions = {}): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalizeUtf8NfcJson(value, options));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function parseAndValidateCanonicalJson(rawJson: string, options: CanonicalizeOptions = {}): unknown {
  assertNoDuplicateRawJsonKeys(rawJson);
  const parsed: unknown = JSON.parse(rawJson);
  canonicalizeUtf8NfcJson(parsed, options);
  return parsed;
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

function validateNativeApprovalScope(
  value: {
    capabilities: readonly string[];
    nativePublish?: boolean;
    nativeCompositionId?: string;
    nativeSourceDocxSha256?: string;
    nativeComposedIdmlSha256?: string;
    nativeProducerBindingSha256?: string;
    nativeRunId?: string;
    nativePdfExportPreset?: string;
  },
  context: z.RefinementCtx,
): void {
  const nativeFields = [
    value.nativeCompositionId,
    value.nativeSourceDocxSha256,
    value.nativeComposedIdmlSha256,
    value.nativeRunId,
    value.nativePdfExportPreset,
  ];
  if (value.nativePublish === true) {
    if (!value.capabilities.includes('native-publish')) {
      context.addIssue({ code: 'custom', path: ['capabilities'], message: 'Native publishing requires the native-publish capability.' });
    }
    for (const [index, field] of nativeFields.entries()) {
      if (field === undefined || field.length === 0) {
        const path = [
          'nativeCompositionId',
          'nativeSourceDocxSha256',
          'nativeComposedIdmlSha256',
          'nativeRunId',
          'nativePdfExportPreset',
        ][index]!;
        context.addIssue({ code: 'custom', path: [path], message: 'Native publishing scope is incomplete.' });
      }
    }
  } else if (value.nativePublish !== undefined || value.nativeProducerBindingSha256 !== undefined || nativeFields.some((field) => field !== undefined) ||
    value.capabilities.includes('native-publish')) {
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
