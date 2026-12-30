import { createHash, randomUUID } from 'node:crypto';
import { types as nodeTypes } from 'node:util';
import { z } from 'zod';
import {
  ApprovalClaimStateSchema,
  assertNoDuplicateRawJsonKeys,
  canonicalizeUtf8NfcJson,
  type ApprovalClaimState,
} from '../../../packages/contracts/src/index.ts';

export const ZERO_DIGEST = '0'.repeat(64);
export const SHA256_HEX = /^[a-f0-9]{64}$/;

export type AdmissionErrorCode =
  | 'ERR_CONTRACT_IDENTITY_UNSUPPORTED'
  | 'ERR_SCHEMA_FINGERPRINT_MISMATCH'
  | 'ERR_SCHEMA_FIELD_VIOLATION'
  | 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED'
  | 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE'
  | 'ERR_STALE_SOURCE_OR_PLAN_IDENTITY'
  | 'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED'
  | 'ERR_APPROVAL_NOT_ACTIVE'
  | 'ERR_IDEMPOTENCY_CONFLICT'
  | 'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED'
  | 'RESTORE_AUTHORIZATION_RESET_REQUIRED'
  | 'APPROVAL_STORE_UNCERTAIN_STATE'
  | 'JOURNAL_CORRUPT_RECONCILIATION_REQUIRED';

export class ApprovalAdmissionError extends Error {
  readonly code: AdmissionErrorCode;
  readonly httpStatus: number;
  readonly reason: string;

  constructor(
    code: AdmissionErrorCode,
    httpStatus: number,
    reason: string,
    message?: string,
  ) {
    super(message ?? `${code}: ${reason}`);
    this.code = code;
    this.httpStatus = httpStatus;
    this.reason = reason;
    this.name = 'ApprovalAdmissionError';
  }
}

export const ApprovalClaimEventSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().positive(),
  eventId: z.string().min(1).max(128),
  claimId: z.string().min(1).max(128),
  approvalId: z.string().min(1).max(128),
  actorId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(256),
  requestDigest: z.string().regex(SHA256_HEX),
  mode: z.enum(['mutate', 'inspect', 'compose-idml']).optional(),
  nativeAuthorityVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  bindingDigest: z.string().regex(SHA256_HEX),
  operationDigest: z.string().regex(SHA256_HEX),
  resolvedTargetDigest: z.string().regex(SHA256_HEX),
  sourceArtifactId: z.string().min(1).max(128),
  expiresAt: z.string().datetime(),
  state: ApprovalClaimStateSchema,
  occurredAt: z.string().datetime(),
  previousDigest: z.string().regex(SHA256_HEX),
  digest: z.string().regex(SHA256_HEX),
  jobId: z.string().min(1).max(128).optional(),
  reason: z.string().min(1).max(256).optional(),
  approvalStorePath: z.string().min(1).max(4096).optional(),
}).strict();

export type ApprovalClaimEvent = z.infer<typeof ApprovalClaimEventSchema>;

export type ApprovalClaimEventInput = Omit<
  ApprovalClaimEvent,
  'schemaVersion' | 'sequence' | 'eventId' | 'occurredAt' | 'previousDigest' | 'digest'
>;

export interface ApprovalClaimRecord {
  claimId: string;
  approvalId: string;
  actorId: string;
  projectId: string;
  idempotencyKey: string;
  requestDigest: string;
  mode?: 'mutate' | 'inspect' | 'compose-idml';
  nativeAuthorityVersion?: 1 | 2;
  bindingDigest: string;
  operationDigest: string;
  resolvedTargetDigest: string;
  sourceArtifactId: string;
  expiresAt: string;
  state: ApprovalClaimState;
  sequence: number;
  lastDigest: string;
  updatedAt: string;
  jobId?: string;
  reason?: string;
  approvalStorePath?: string;
}

export function sha256Utf8NfcJson(value: unknown, allowNegativeZero = false): string {
  const canonical = canonicalizeUtf8NfcJson(value, {
    isProxy: nodeTypes.isProxy,
    allowNegativeZero,
  });
  return createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex');
}

export function claimIdempotencyKey(projectId: string, key: string): string {
  return `${projectId}\u0000${key}`;
}

export function cloneClaim(record: ApprovalClaimRecord): ApprovalClaimRecord {
  return { ...record };
}

export function buildClaimEventIdentity(claim: ApprovalClaimRecord) {
  return {
    claimId: claim.claimId,
    approvalId: claim.approvalId,
    actorId: claim.actorId,
    projectId: claim.projectId,
    idempotencyKey: claim.idempotencyKey,
    requestDigest: claim.requestDigest,
    ...(claim.mode !== undefined ? { mode: claim.mode } : {}),
    ...(claim.nativeAuthorityVersion !== undefined ? { nativeAuthorityVersion: claim.nativeAuthorityVersion } : {}),
    bindingDigest: claim.bindingDigest,
    operationDigest: claim.operationDigest,
    resolvedTargetDigest: claim.resolvedTargetDigest,
    sourceArtifactId: claim.sourceArtifactId,
    expiresAt: claim.expiresAt,
    ...(claim.approvalStorePath ? { approvalStorePath: claim.approvalStorePath } : {}),
  };
}

export function encodeApprovalClaimEvent(params: {
  input: ApprovalClaimEventInput;
  sequence: number;
  previousDigest: string;
  occurredAtMs: number;
}): { event: ApprovalClaimEvent; line: string } {
  const { input, sequence, previousDigest, occurredAtMs } = params;
  const base = {
    schemaVersion: 1 as const,
    sequence,
    eventId: randomUUID(),
    claimId: input.claimId,
    approvalId: input.approvalId,
    actorId: input.actorId,
    projectId: input.projectId,
    idempotencyKey: input.idempotencyKey,
    requestDigest: input.requestDigest,
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.nativeAuthorityVersion !== undefined ? { nativeAuthorityVersion: input.nativeAuthorityVersion } : {}),
    bindingDigest: input.bindingDigest,
    operationDigest: input.operationDigest,
    resolvedTargetDigest: input.resolvedTargetDigest,
    sourceArtifactId: input.sourceArtifactId,
    expiresAt: input.expiresAt,
    state: input.state,
    occurredAt: new Date(occurredAtMs).toISOString(),
    previousDigest,
    ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.approvalStorePath !== undefined ? { approvalStorePath: input.approvalStorePath } : {}),
  };
  const digest = sha256Utf8NfcJson(base);
  const event = ApprovalClaimEventSchema.parse({ ...base, digest });
  return { event, line: `${JSON.stringify(event)}\n` };
}

export function decodeAndVerifyClaimJournalLine(
  line: string,
  expectedSequence: number,
  expectedPreviousDigest: string,
  onCorrupt: (message: string) => Error,
): ApprovalClaimEvent {
  let parsedRaw: unknown;
  try {
    assertNoDuplicateRawJsonKeys(line);
    parsedRaw = JSON.parse(line);
  } catch {
    throw onCorrupt('complete claim journal record has invalid JSON or duplicate keys');
  }
  let event: ApprovalClaimEvent;
  try {
    event = ApprovalClaimEventSchema.parse(parsedRaw);
  } catch {
    throw onCorrupt('complete claim journal record violates schema');
  }
  if (event.sequence !== expectedSequence) {
    throw onCorrupt('claim journal sequence gap');
  }
  if (event.previousDigest !== expectedPreviousDigest) {
    throw onCorrupt('claim journal hash-chain predecessor mismatch');
  }
  const { digest, ...body } = event;
  if (sha256Utf8NfcJson(body) !== digest) {
    throw onCorrupt('claim journal digest mismatch');
  }
  return event;
}

export function verifyClaimJournalBoundaryLine(
  boundaryLine: string,
  expectedSequence: number,
  expectedDigest: string,
  onCorrupt: (message: string) => Error,
): void {
  let boundaryEvent: ApprovalClaimEvent;
  try {
    boundaryEvent = ApprovalClaimEventSchema.parse(JSON.parse(boundaryLine));
  } catch {
    throw onCorrupt('approval claim journal boundary event is corrupt');
  }
  if (boundaryEvent.sequence !== expectedSequence || boundaryEvent.digest !== expectedDigest) {
    throw onCorrupt('approval claim journal history diverged from loaded projection');
  }
}
