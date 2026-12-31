import path from 'node:path';
import { z } from 'zod';
import {
  ApprovalClaimStateSchema,
  assertNoDuplicateRawJsonKeys,
  isAllowedApprovalClaimTransition,
} from '../../packages/contracts/src/index.ts';
import type { ApprovalClaimEvent, ApprovalClaimRecord } from './approval-claim-journal.ts';
import { sha256Utf8Nfc, ZERO_DIGEST } from './sqlite-ledger.ts';
import {
  readPrivateLegacyFileOptional,
  splitCompleteJournalLines,
} from './sqlite-ledger-import-io.ts';

const SHA256_HEX = /^[a-f0-9]{64}$/;

export const LegacyClaimEventSchema = z.object({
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

export interface LegacyClaimsSource {
  readonly claimsRoot?: string;
}

export interface LegacyClaimsData {
  readonly claimEvents: ApprovalClaimEvent[];
  readonly claimsMap: Map<string, ApprovalClaimRecord>;
}

interface ClaimReplayState {
  seq: number;
  prevDigest: string;
  readonly claimsMap: Map<string, ApprovalClaimRecord>;
  readonly claimEvents: ApprovalClaimEvent[];
}

interface RawClaimLine {
  readonly line: string;
}

interface ClaimTransitionCheck {
  readonly event: ApprovalClaimEvent;
  readonly prior: ApprovalClaimRecord | undefined;
}

interface ClaimOptionalCopyInput {
  readonly target: Partial<ApprovalClaimRecord>;
  readonly event: ApprovalClaimEvent;
  readonly prior: ApprovalClaimRecord | undefined;
}

interface ClaimEventChainCheck {
  readonly event: ApprovalClaimEvent;
  readonly state: ClaimReplayState;
}

interface ClaimLineApplyInput {
  readonly line: string;
  readonly state: ClaimReplayState;
}

const INHERITED_CLAIM_FIELDS: ReadonlyArray<'jobId' | 'reason' | 'approvalStorePath'> = [
  'jobId',
  'reason',
  'approvalStorePath',
];

function parseLegacyClaimEventLine(input: RawClaimLine): ApprovalClaimEvent {
  let parsedRaw: unknown;
  try {
    assertNoDuplicateRawJsonKeys(input.line);
    parsedRaw = JSON.parse(input.line);
  } catch {
    throw new Error('LEGACY_IMPORT_CLAIM_INVALID_JSON');
  }
  try {
    return LegacyClaimEventSchema.parse(parsedRaw);
  } catch {
    throw new Error('LEGACY_IMPORT_CLAIM_INVALID_SCHEMA');
  }
}

function assertValidClaimEventTransition(input: ClaimTransitionCheck): void {
  if (!input.prior) {
    if (input.event.state !== 'claim_pending') {
      throw new Error('LEGACY_IMPORT_CLAIM_INVALID_INITIAL_STATE');
    }
    return;
  }
  if (!isAllowedApprovalClaimTransition(input.prior.state, input.event.state)) {
    throw new Error('LEGACY_IMPORT_CLAIM_ILLEGAL_TRANSITION');
  }
}

function copyInheritedClaimFields(input: ClaimOptionalCopyInput): void {
  for (const key of INHERITED_CLAIM_FIELDS) {
    const value = input.event[key] ?? input.prior?.[key];
    if (value !== undefined) {
      input.target[key] = value;
    }
  }
}

function copyOptionalClaimFields(input: ClaimOptionalCopyInput): void {
  if (input.event.mode !== undefined) input.target.mode = input.event.mode;
  if (input.event.nativeAuthorityVersion !== undefined) {
    input.target.nativeAuthorityVersion = input.event.nativeAuthorityVersion;
  }
  copyInheritedClaimFields(input);
}

function projectClaimRecord(input: ClaimTransitionCheck): ApprovalClaimRecord {
  const { event, prior } = input;
  const record: ApprovalClaimRecord = {
    claimId: event.claimId,
    approvalId: event.approvalId,
    actorId: event.actorId,
    projectId: event.projectId,
    idempotencyKey: event.idempotencyKey,
    requestDigest: event.requestDigest,
    bindingDigest: event.bindingDigest,
    operationDigest: event.operationDigest,
    resolvedTargetDigest: event.resolvedTargetDigest,
    sourceArtifactId: event.sourceArtifactId,
    expiresAt: event.expiresAt,
    state: event.state,
    sequence: event.sequence,
    lastDigest: event.digest,
    updatedAt: event.occurredAt,
  };
  copyOptionalClaimFields({ target: record, event, prior });
  return record;
}

function verifyClaimEventChainLink(input: ClaimEventChainCheck): void {
  const { event, state } = input;
  if (event.sequence !== state.seq + 1) throw new Error('LEGACY_IMPORT_CLAIM_SEQUENCE_GAP');
  if (event.previousDigest !== state.prevDigest) throw new Error('LEGACY_IMPORT_CLAIM_PREDECESSOR_MISMATCH');
  const { digest, ...body } = event;
  if (sha256Utf8Nfc(body) !== digest) throw new Error('LEGACY_IMPORT_CLAIM_DIGEST_MISMATCH');
}

function applyLegacyClaimEventLine(input: ClaimLineApplyInput): void {
  const event = parseLegacyClaimEventLine({ line: input.line });
  verifyClaimEventChainLink({ event, state: input.state });
  const prior = input.state.claimsMap.get(event.claimId);
  assertValidClaimEventTransition({ event, prior });
  input.state.claimsMap.set(event.claimId, projectClaimRecord({ event, prior }));
  input.state.claimEvents.push(event);
  input.state.seq = event.sequence;
  input.state.prevDigest = event.digest;
}

export async function readLegacyClaims(source: LegacyClaimsSource): Promise<LegacyClaimsData> {
  const claimsMap = new Map<string, ApprovalClaimRecord>();
  const claimEvents: ApprovalClaimEvent[] = [];
  if (!source.claimsRoot) return { claimEvents, claimsMap };
  const journalBytes = await readPrivateLegacyFileOptional({
    filePath: path.join(source.claimsRoot, 'approval-claims.journal'),
  });
  if (!journalBytes) return { claimEvents, claimsMap };
  const state: ClaimReplayState = { seq: 0, prevDigest: ZERO_DIGEST, claimsMap, claimEvents };
  for (const line of splitCompleteJournalLines(journalBytes)) {
    applyLegacyClaimEventLine({ line, state });
  }
  return { claimEvents, claimsMap };
}
