import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { types as nodeTypes } from 'node:util';
import {
  EditOperationSchema,
  validateStoryTarget,
  type EditOperation,
  type SemanticDocumentContext,
} from '../packages/contracts/src/index.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { IdempotencyConflictError, NativeJobStore } from '../src/server/native-job-store.ts';
import { inspectResolvedNativeTarget } from '../packages/native-bridge/src/local-inspector.ts';
import { resolveNativeTarget, type TrustedTargetEvidence } from '../packages/native-bridge/src/target-resolver.ts';

const ARTIFACT_DIR = path.resolve(
  process.cwd(),
  'docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.1.2',
);

const EXPECTED_CONTRACT_ID = 'C:FW-0.4.2>FW-1.1.2';
const EXPECTED_CONTRACT_VERSION = 1;
const EXPECTED_BASELINE_SHA = 'ae2ef2662c6e69b7e5b9811e0cc5644c5bda001f';

// ---------------------------------------------------------------------------
// 1. Producer-side (FW-0.4.2) independent canonicalization & receipt verifier
// ---------------------------------------------------------------------------

function producerSha256(utf8Text: string): string {
  return createHash('sha256').update(Buffer.from(utf8Text, 'utf8')).digest('hex');
}

function producerCanonicalJson(input: unknown, pathLabel = '$'): string {
  if (input === null) return 'null';
  if (typeof input === 'boolean') return input ? 'true' : 'false';
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new Error(`ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED: non-finite ${pathLabel}`);
    if (Object.is(input, -0)) throw new Error(`ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED: negative zero ${pathLabel}`);
    return JSON.stringify(input);
  }
  if (typeof input === 'string') {
    const wellFormed = typeof (input as unknown as { isWellFormed?: () => boolean }).isWellFormed === 'function'
      ? (input as unknown as { isWellFormed: () => boolean }).isWellFormed()
      : !/[\uD800-\uDFFF]/.test(input);
    if (!wellFormed || input.includes('\u0000') || input !== input.normalize('NFC')) {
      throw new Error(`ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED: invalid string ${pathLabel}`);
    }
    return JSON.stringify(input);
  }
  if (Array.isArray(input)) {
    return `[${input.map((item, idx) => producerCanonicalJson(item, `${pathLabel}[${idx}]`)).join(',')}]`;
  }
  if (typeof input === 'object') {
    if (nodeTypes.isProxy(input)) {
      throw new Error(`ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED: proxy ${pathLabel}`);
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED: non-plain object ${pathLabel}`);
    }
    const obj = input as Record<string, unknown>;
    const sortedKeys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const k of sortedKeys) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        throw new Error(`ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED: forbidden key ${k}`);
      }
      if (k.includes('\u0000') || k !== k.normalize('NFC')) {
        throw new Error(`ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED: non-NFC key ${k}`);
      }
      const val = obj[k];
      if (val === undefined) {
        throw new Error(`ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED: undefined property ${pathLabel}.${k}`);
      }
      parts.push(`${JSON.stringify(k)}:${producerCanonicalJson(val, `${pathLabel}.${k}`)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED: unsupported type ${typeof input}`);
}

function producerComputeDigests(schemaDescriptor: unknown, envelope: Record<string, unknown>) {
  const schemaCanonical = producerCanonicalJson(schemaDescriptor, '$.schemaDescriptor');
  const schemaFingerprint = producerSha256(schemaCanonical);
  const staticIntent = envelope.staticIntent as Record<string, unknown>;
  const resolvedTargetBinding = envelope.resolvedTargetBinding as Record<string, unknown>;
  const operationDigest = producerSha256(producerCanonicalJson(staticIntent.operationPayload, '$.operationPayload'));
  const resolvedTargetDigest = producerSha256(producerCanonicalJson(resolvedTargetBinding.projection, '$.projection'));
  const bindingCanonical = producerCanonicalJson(envelope, '$.bindingEnvelope');
  const bindingDigest = producerSha256(bindingCanonical);
  return { schemaCanonical, schemaFingerprint, operationDigest, resolvedTargetDigest, bindingCanonical, bindingDigest };
}

// ---------------------------------------------------------------------------
// 2. Consumer-side (FW-1.1.2) independent canonicalizer, raw-JSON scanner & gate
// ---------------------------------------------------------------------------

class ContractAdmissionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
    this.name = 'ContractAdmissionError';
  }
}

function assertNoDuplicateRawJsonKeys(rawJson: string): void {
  let index = 0;
  const len = rawJson.length;

  const skipWs = () => {
    while (index < len && (rawJson[index] === ' ' || rawJson[index] === '\t' || rawJson[index] === '\n' || rawJson[index] === '\r')) {
      index += 1;
    }
  };

  const readString = (): string => {
    assert.equal(rawJson[index], '"');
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
        const esc = rawJson[index++];
        if (esc === 'u') {
          const hex = rawJson.slice(index, index + 4);
          out += String.fromCharCode(Number.parseInt(hex, 16));
          index += 4;
        } else {
          out += esc;
        }
      } else {
        out += ch;
        index += 1;
      }
    }
    throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 'Unterminated JSON string');
  };

  const readValue = (): void => {
    skipWs();
    const ch = rawJson[index];
    if (ch === '{') {
      index += 1;
      skipWs();
      const seen = new Set<string>();
      if (rawJson[index] === '}') {
        index += 1;
        return;
      }
      while (index < len) {
        skipWs();
        const key = readString();
        if (seen.has(key)) {
          throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', `Duplicate raw JSON key: ${key}`);
        }
        seen.add(key);
        skipWs();
        if (rawJson[index] !== ':') {
          throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 'Expected colon');
        }
        index += 1;
        readValue();
        skipWs();
        if (rawJson[index] === ',') {
          index += 1;
          continue;
        }
        if (rawJson[index] === '}') {
          index += 1;
          return;
        }
        throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 'Expected comma or closing brace');
      }
    } else if (ch === '[') {
      index += 1;
      skipWs();
      if (rawJson[index] === ']') {
        index += 1;
        return;
      }
      while (index < len) {
        readValue();
        skipWs();
        if (rawJson[index] === ',') {
          index += 1;
          continue;
        }
        if (rawJson[index] === ']') {
          index += 1;
          return;
        }
        throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 'Expected comma or closing bracket');
      }
    } else if (ch === '"') {
      readString();
    } else {
      while (index < len && !',]} \t\n\r'.includes(rawJson[index]!)) {
        index += 1;
      }
    }
  };

  readValue();
}

function consumerCanonicalize(value: unknown, trail = '$'): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value) || Object.is(value, -0)) {
        throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', `Invalid number at ${trail}`);
      }
      return JSON.stringify(value);
    case 'string': {
      const wellFormed = typeof (value as unknown as { isWellFormed?: () => boolean }).isWellFormed === 'function'
        ? (value as unknown as { isWellFormed: () => boolean }).isWellFormed()
        : !/[\uD800-\uDFFF]/.test(value);
      if (!wellFormed || value.includes('\u0000') || value !== value.normalize('NFC')) {
        throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', `Invalid string encoding/NFC at ${trail}`);
      }
      return JSON.stringify(value);
    }
    case 'object': {
      if (nodeTypes.isProxy(value)) {
        throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', `Proxy rejected at ${trail}`);
      }
      if (Array.isArray(value)) {
        const encoded: string[] = [];
        for (let idx = 0; idx < value.length; idx += 1) {
          if (!(idx in value)) {
            throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', `Sparse array at ${trail}[${idx}]`);
          }
          encoded.push(consumerCanonicalize(value[idx], `${trail}[${idx}]`));
        }
        return `[${encoded.join(',')}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', `Non-plain object at ${trail}`);
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      const out: string[] = [];
      for (const key of keys) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
          throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', `Prototype key rejected: ${key}`);
        }
        if (key.includes('\u0000') || key !== key.normalize('NFC')) {
          throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', `Non-NFC key rejected: ${key}`);
        }
        if (record[key] === undefined) {
          throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', `Undefined field at ${trail}.${key}`);
        }
        out.push(`${JSON.stringify(key)}:${consumerCanonicalize(record[key], `${trail}.${key}`)}`);
      }
      return `{${out.join(',')}}`;
    }
    default:
      throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', `Forbidden JS type ${typeof value} at ${trail}`);
  }
}

function consumerSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function assertExactClosedKeys(
  obj: unknown,
  required: readonly string[],
  optional: readonly string[],
  sectionName: string,
): Record<string, unknown> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new ContractAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', `${sectionName} must be an object`);
  }
  const record = obj as Record<string, unknown>;
  const keys = Object.keys(record);
  const allowed = new Set([...required, ...optional]);
  for (const key of keys) {
    if (!allowed.has(key)) {
      throw new ContractAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', `Unrecognized field ${sectionName}.${key}`);
    }
  }
  for (const reqKey of required) {
    if (!Object.hasOwn(record, reqKey) || record[reqKey] === undefined) {
      throw new ContractAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', `Missing required field ${sectionName}.${reqKey}`);
    }
  }
  return record;
}

interface DescriptorDoc {
  schemaDescriptor: {
    contractId: string;
    contractVersion: number;
    productBaselineSha: string;
    envelopeSections: Record<string, { required: string[]; optional: string[] }>;
    lifecycleReceiptSchema: { required: string[]; optional: string[]; allowedStates: string[] };
  };
  schemaFingerprint: string;
  schemaCanonicalJson: string;
}

interface AdmissionContext {
  nowIso: string;
  expectedContractId: string;
  expectedContractVersion: number;
  expectedSchemaFingerprint: string;
  session: {
    authenticated: boolean;
    actorId: string | null;
    expiresAt: string;
    callerSuppliedActorId: string | null;
  };
  approvalLifecycle: {
    exists: boolean;
    actorId: string;
    createdAt: string;
    expiresAt: string;
    revokedAt: string | null;
    consumedAt: string | null;
  };
  currentState: {
    projectId: string;
    documentId: string;
    sourceArtifactId: string;
    sourceSha256: string;
    documentFingerprint: string;
    planId: string;
    planVersion: number;
    confirmedStoryBinding: {
      articleId: string;
      bindingStatus: string;
      targetIssueFileId: string;
      targetStoryId: string;
    };
    storySnapshot: {
      storyId: string;
      isActive: boolean;
      storyContext: string;
      editSafety: string;
    };
    frameSnapshot: {
      frameId: string;
      spreadType: string;
      isVisible: boolean;
      parentStoryId: string | null;
      boundsHash: string;
    };
  };
  existingJobWithIdempotencyKey: null | {
    jobId: string;
    projectId: string;
    idempotencyKey: string;
    requestDigest: string;
    state: string;
  };
  hostExecutionClaim: null | {
    provenanceKind: string;
    workerAuthenticated: boolean;
    jobState: string;
    retryAttemptedWithoutReconciliation?: boolean;
  };
}

function consumerAdmitEnvelope(
  descriptor: DescriptorDoc,
  vector: {
    bindingEnvelope: unknown;
    expectedBindingDigest: string | null;
    rawJsonTextViolation?: string;
    nonNfcString?: string;
    admissionContext: AdmissionContext;
  },
): { decision: 'ADMIT_PENDING_AUTHENTICATED_HOST'; bindingDigest: string; operationDigest: string; resolvedTargetDigest: string } {
  const ctx = vector.admissionContext;
  const expectedSchemaFingerprint = consumerSha256(consumerCanonicalize(descriptor.schemaDescriptor, '$.schemaDescriptor'));
  assert.equal(expectedSchemaFingerprint, descriptor.schemaFingerprint);

  // NC04b: raw JSON duplicate key or non-NFC canonicalization checks
  if (vector.rawJsonTextViolation !== undefined) {
    assertNoDuplicateRawJsonKeys(vector.rawJsonTextViolation);
  }
  if (vector.nonNfcString !== undefined) {
    consumerCanonicalize(vector.nonNfcString, '$.nonNfcString');
  }

  // NC03: closed top-level envelope sections
  const topSectionNames = Object.keys(descriptor.schemaDescriptor.envelopeSections);
  const envelope = assertExactClosedKeys(vector.bindingEnvelope, topSectionNames, [], 'bindingEnvelope');
  for (const section of topSectionNames) {
    const spec = descriptor.schemaDescriptor.envelopeSections[section]!;
    assertExactClosedKeys(envelope[section], spec.required, spec.optional, `bindingEnvelope.${section}`);
  }

  // NC01: contractId / contractVersion validation
  const schemaRef = envelope.schemaReference as Record<string, unknown>;
  if (schemaRef.contractId !== ctx.expectedContractId || schemaRef.contractVersion !== ctx.expectedContractVersion) {
    throw new ContractAdmissionError('ERR_CONTRACT_IDENTITY_UNSUPPORTED', `Unsupported contract ${String(schemaRef.contractId)} v${String(schemaRef.contractVersion)}`);
  }

  // NC02: schemaFingerprint validation
  if (schemaRef.schemaFingerprint !== expectedSchemaFingerprint || schemaRef.schemaFingerprint !== ctx.expectedSchemaFingerprint) {
    throw new ContractAdmissionError('ERR_SCHEMA_FINGERPRINT_MISMATCH', 'Producer and consumer schemaFingerprint differ');
  }

  // NC04: canonicalization + acyclic digest DAG verification (AC-NATIVE-01, AC-NATIVE-03)
  const canonicalEnvelope = consumerCanonicalize(envelope, '$.bindingEnvelope');
  const recomputedBindingDigest = consumerSha256(canonicalEnvelope);
  if (vector.expectedBindingDigest !== null && recomputedBindingDigest !== vector.expectedBindingDigest) {
    throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 'bindingDigest mismatch after payload tampering');
  }

  const staticIntent = envelope.staticIntent as Record<string, unknown>;
  const operationPayload = staticIntent.operationPayload as Record<string, unknown>;
  const recomputedOperationDigest = consumerSha256(consumerCanonicalize(operationPayload, '$.staticIntent.operationPayload'));
  if (staticIntent.operationDigest !== recomputedOperationDigest) {
    throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 'operationDigest mismatch');
  }

  const resolvedTargetBinding = envelope.resolvedTargetBinding as Record<string, unknown>;
  const approvedProjection = resolvedTargetBinding.projection as Record<string, unknown>;
  const recomputedApprovedTargetDigest = consumerSha256(consumerCanonicalize(approvedProjection, '$.resolvedTargetBinding.projection'));
  if (resolvedTargetBinding.resolvedTargetDigest !== recomputedApprovedTargetDigest) {
    throw new ContractAdmissionError('ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED', 'resolvedTargetDigest mismatch');
  }

  // Cross-section equality checks
  const approvalAuthority = envelope.approvalAuthority as Record<string, unknown>;
  const approvalScope = envelope.approvalScope as Record<string, unknown>;
  const sourceArtifact = envelope.sourceArtifactIdentity as Record<string, unknown>;
  const jobIdentity = envelope.durableJobIdentity as Record<string, unknown>;
  if (
    approvalScope.operationDigest !== recomputedOperationDigest ||
    jobIdentity.operationDigest !== recomputedOperationDigest ||
    jobIdentity.approvalId !== approvalAuthority.approvalId ||
    jobIdentity.sourceArtifactId !== sourceArtifact.sourceArtifactId ||
    jobIdentity.sourceSha256 !== sourceArtifact.sourceSha256 ||
    approvalScope.sourceSha256 !== sourceArtifact.sourceSha256 ||
    approvedProjection.operationDigest !== recomputedOperationDigest
  ) {
    throw new ContractAdmissionError('ERR_SCHEMA_FIELD_VIOLATION', 'Cross-section identity mismatch');
  }

  // AC-NATIVE-05 & NC05: server-owned LocalPairing session authentication (digest equality is NOT sufficient!)
  if (ctx.session.callerSuppliedActorId !== null && ctx.session.callerSuppliedActorId !== ctx.session.actorId) {
    throw new ContractAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 'Caller-supplied actorId override rejected');
  }
  const nowMs = Date.parse(ctx.nowIso);
  if (!ctx.session.authenticated || !ctx.session.actorId || Date.parse(ctx.session.expiresAt) <= nowMs || ctx.session.actorId !== approvalAuthority.actorId) {
    throw new ContractAdmissionError('ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', 'Unauthenticated or mismatched LocalPairing session');
  }

  // NC08: approval lifecycle state at admission
  const life = ctx.approvalLifecycle;
  if (
    !life.exists ||
    life.actorId !== approvalAuthority.actorId ||
    life.revokedAt !== null ||
    life.consumedAt !== null ||
    Date.parse(life.expiresAt) <= nowMs ||
    Date.parse(String(approvalAuthority.expiresAt)) <= nowMs
  ) {
    throw new ContractAdmissionError('ERR_APPROVAL_NOT_ACTIVE', 'Approval is missing, expired, revoked, or already consumed');
  }

  // NC06: current source & plan freshness check
  const cur = ctx.currentState;
  if (
    cur.projectId !== approvalScope.projectId ||
    cur.documentId !== approvalScope.documentId ||
    cur.sourceArtifactId !== sourceArtifact.sourceArtifactId ||
    cur.sourceSha256 !== approvalScope.sourceSha256 ||
    cur.documentFingerprint !== approvalScope.documentFingerprint ||
    cur.planId !== approvalScope.planId ||
    cur.planVersion !== approvalScope.planVersion
  ) {
    throw new ContractAdmissionError('ERR_STALE_SOURCE_OR_PLAN_IDENTITY', 'Current source artifact, document fingerprint, or issue plan version drifted');
  }

  // AC-NATIVE-04 & NC07: fresh target resolution & live validateStoryTarget enforcement
  if (
    cur.confirmedStoryBinding.bindingStatus !== 'confirmed' ||
    cur.confirmedStoryBinding.targetIssueFileId !== cur.documentId ||
    cur.confirmedStoryBinding.targetStoryId !== (operationPayload.target as Record<string, unknown>).storyId ||
    !cur.storySnapshot.isActive ||
    cur.storySnapshot.storyContext !== 'document-active' ||
    cur.storySnapshot.editSafety !== 'safe-editable' ||
    !cur.frameSnapshot.isVisible ||
    cur.frameSnapshot.spreadType !== 'document-spread' ||
    cur.frameSnapshot.parentStoryId !== cur.storySnapshot.storyId
  ) {
    throw new ContractAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 'Current target resolution failed confirmed binding or active-story guard');
  }

  const liveTargetProjection = {
    projectId: cur.projectId,
    documentId: cur.documentId,
    documentFingerprint: cur.documentFingerprint,
    planId: cur.planId,
    planVersion: cur.planVersion,
    operationDigest: recomputedOperationDigest,
    sourceArtifactId: cur.sourceArtifactId,
    sourceSha256: cur.sourceSha256,
    confirmedStoryBinding: cur.confirmedStoryBinding,
    storySnapshot: cur.storySnapshot,
    frameSnapshot: cur.frameSnapshot,
    validateStoryTargetStatus: 'valid',
  };
  const liveResolvedTargetDigest = consumerSha256(consumerCanonicalize(liveTargetProjection, '$.liveTargetProjection'));
  if (liveResolvedTargetDigest !== recomputedApprovedTargetDigest) {
    throw new ContractAdmissionError('ERR_TARGET_BINDING_OR_RESOLUTION_FAILED', 'Live resolvedTargetDigest differs from approved target');
  }

  // NC09: job idempotency conflict check
  if (
    ctx.existingJobWithIdempotencyKey &&
    ctx.existingJobWithIdempotencyKey.projectId === jobIdentity.projectId &&
    ctx.existingJobWithIdempotencyKey.idempotencyKey === jobIdentity.idempotencyKey &&
    ctx.existingJobWithIdempotencyKey.requestDigest !== jobIdentity.requestDigest
  ) {
    throw new ContractAdmissionError('ERR_IDEMPOTENCY_CONFLICT', 'Existing job idempotencyKey has a different requestDigest');
  }

  // NC10: host provenance & unknown-outcome reconciliation check
  if (ctx.hostExecutionClaim) {
    if (!ctx.hostExecutionClaim.workerAuthenticated || ctx.hostExecutionClaim.jobState === 'unknown-outcome' || ctx.hostExecutionClaim.retryAttemptedWithoutReconciliation) {
      throw new ContractAdmissionError('ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED', 'Unauthenticated host claim or un-reconciled unknown-outcome blocks execution');
    }
  }

  return {
    decision: 'ADMIT_PENDING_AUTHENTICATED_HOST',
    bindingDigest: recomputedBindingDigest,
    operationDigest: recomputedOperationDigest,
    resolvedTargetDigest: liveResolvedTargetDigest,
  };
}

// ---------------------------------------------------------------------------
// 3. Executable Contract & Parity Test Suite
// ---------------------------------------------------------------------------

test('FW-1.1.2 contract group: independent producer and consumer achieve byte-exact schemaFingerprint and bindingDigest parity', async () => {
  const [descriptorRaw, vectorsRaw, producerReceiptRaw, consumerReceiptRaw] = await Promise.all([
    readFile(path.join(ARTIFACT_DIR, 'C-FW-0.4.2-FW-1.1.2-v1.json'), 'utf8'),
    readFile(path.join(ARTIFACT_DIR, 'TEST-VECTORS-NC01-NC10-v1.json'), 'utf8'),
    readFile(path.join(ARTIFACT_DIR, 'PRODUCER-RECEIPT-FW-0.4.2-v1.json'), 'utf8'),
    readFile(path.join(ARTIFACT_DIR, 'CONSUMER-RECEIPT-FW-1.1.2-v1.json'), 'utf8'),
  ]);

  assertNoDuplicateRawJsonKeys(descriptorRaw);
  assertNoDuplicateRawJsonKeys(vectorsRaw);
  assertNoDuplicateRawJsonKeys(producerReceiptRaw);
  assertNoDuplicateRawJsonKeys(consumerReceiptRaw);

  const descriptor = JSON.parse(descriptorRaw) as DescriptorDoc;
  const vectorsDoc = JSON.parse(vectorsRaw) as { schemaFingerprint: string; vectors: Array<Record<string, unknown>> };
  const producerReceipt = JSON.parse(producerReceiptRaw) as Record<string, unknown>;
  const consumerReceipt = JSON.parse(consumerReceiptRaw) as Record<string, unknown>;

  assert.equal(descriptor.schemaDescriptor.contractId, EXPECTED_CONTRACT_ID);
  assert.equal(descriptor.schemaDescriptor.contractVersion, EXPECTED_CONTRACT_VERSION);
  assert.equal(descriptor.schemaDescriptor.productBaselineSha, EXPECTED_BASELINE_SHA);

  const pc01 = vectorsDoc.vectors.find((v) => v.vectorId === 'PC-01')!;
  assert.ok(pc01);

  // Independent producer calculation
  const producerComputed = producerComputeDigests(
    descriptor.schemaDescriptor,
    pc01.bindingEnvelope as Record<string, unknown>,
  );

  // Independent consumer calculation
  const consumerSchemaCanonical = consumerCanonicalize(descriptor.schemaDescriptor, '$.schemaDescriptor');
  const consumerSchemaFingerprint = consumerSha256(consumerSchemaCanonical);
  const consumerAdmitted = consumerAdmitEnvelope(descriptor, pc01 as never);

  assert.equal(producerComputed.schemaCanonical, descriptor.schemaCanonicalJson);
  assert.equal(consumerSchemaCanonical, descriptor.schemaCanonicalJson);
  assert.equal(producerComputed.schemaFingerprint, descriptor.schemaFingerprint);
  assert.equal(consumerSchemaFingerprint, descriptor.schemaFingerprint);
  assert.equal(producerReceipt.schemaFingerprint, descriptor.schemaFingerprint);
  assert.equal(consumerReceipt.schemaFingerprint, descriptor.schemaFingerprint);
  assert.equal(vectorsDoc.schemaFingerprint, descriptor.schemaFingerprint);

  assert.equal(producerComputed.operationDigest, pc01.expectedOperationDigest);
  assert.equal(consumerAdmitted.operationDigest, pc01.expectedOperationDigest);
  assert.equal(producerComputed.resolvedTargetDigest, pc01.expectedResolvedTargetDigest);
  assert.equal(consumerAdmitted.resolvedTargetDigest, pc01.expectedResolvedTargetDigest);
  assert.equal(producerComputed.bindingDigest, pc01.expectedBindingDigest);
  assert.equal(consumerAdmitted.bindingDigest, pc01.expectedBindingDigest);
  assert.equal(producerReceipt.positiveControlBindingDigest, pc01.expectedBindingDigest);
  assert.equal(consumerReceipt.positiveControlBindingDigest, pc01.expectedBindingDigest);

  // Verify receipt vector digest tables match 100%
  assert.deepEqual(producerReceipt.vectorDigests, consumerReceipt.vectorDigests);
});

test('FW-1.1.2 contract group (AC-NATIVE-02 & AC-NATIVE-03): lifecycle state transitions preserve immutable bindingDigest and acyclic DAG', async () => {
  const descriptor = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'C-FW-0.4.2-FW-1.1.2-v1.json'), 'utf8')) as DescriptorDoc;
  const vectorsDoc = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'TEST-VECTORS-NC01-NC10-v1.json'), 'utf8')) as {
    vectors: Array<{
      vectorId: string;
      expectedBindingDigest: string;
      lifecycleChain: Array<{ receipt: Record<string, unknown>; receiptDigest: string }>;
    }>;
  };
  const pc01 = vectorsDoc.vectors.find((v) => v.vectorId === 'PC-01')!;
  assert.equal(pc01.lifecycleChain.length, 4);

  let prevDigest = '0'.repeat(64);
  for (const item of pc01.lifecycleChain) {
    assertExactClosedKeys(
      item.receipt,
      descriptor.schemaDescriptor.lifecycleReceiptSchema.required,
      descriptor.schemaDescriptor.lifecycleReceiptSchema.optional,
      'lifecycleReceipt',
    );
    assert.ok(descriptor.schemaDescriptor.lifecycleReceiptSchema.allowedStates.includes(String(item.receipt.state)));
    assert.equal(item.receipt.schemaFingerprint, descriptor.schemaFingerprint);
    assert.equal(item.receipt.bindingDigest, pc01.expectedBindingDigest);
    assert.equal(item.receipt.previousReceiptDigest, prevDigest);
    const recomputed = consumerSha256(consumerCanonicalize(item.receipt, '$.lifecycleReceipt'));
    assert.equal(recomputed, item.receiptDigest);
    prevDigest = recomputed;
  }

  // AC-NATIVE-03: changing volatile receiptMetadata.validatedAt never alters bindingDigest or schemaFingerprint
  assert.notEqual(
    JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'PRODUCER-RECEIPT-FW-0.4.2-v1.json'), 'utf8')).receiptMetadata.validatedAt,
    JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'CONSUMER-RECEIPT-FW-1.1.2-v1.json'), 'utf8')).receiptMetadata.validatedAt,
  );
});

test('FW-1.1.2 contract group (NC01-NC10): every canonical positive and negative vector matches expected decision and fail-closed error code', async () => {
  const descriptor = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'C-FW-0.4.2-FW-1.1.2-v1.json'), 'utf8')) as DescriptorDoc;
  const vectorsDoc = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'TEST-VECTORS-NC01-NC10-v1.json'), 'utf8')) as {
    vectors: Array<{
      vectorId: string;
      predicate: string;
      expectedDecision: string;
      expectedErrorCode: string | null;
      bindingEnvelope: Record<string, unknown>;
      expectedCanonicalJson: string | null;
      expectedBindingDigest: string | null;
      rawJsonTextViolation?: string;
      nonNfcString?: string;
      admissionContext: AdmissionContext;
    }>;
  };

  assert.equal(vectorsDoc.vectors.length, 20);
  const coveredPredicates = new Set(vectorsDoc.vectors.map((v) => v.predicate));
  for (const required of ['POSITIVE_CONTROL', 'NC01', 'NC02', 'NC03', 'NC04', 'NC05', 'NC06', 'NC07', 'NC08', 'NC09', 'NC10']) {
    assert.ok(coveredPredicates.has(required), `Missing vector coverage for ${required}`);
  }

  for (const vector of vectorsDoc.vectors) {
    if (vector.expectedDecision === 'ADMIT_PENDING_AUTHENTICATED_HOST') {
      const admitted = consumerAdmitEnvelope(descriptor, vector);
      assert.equal(admitted.bindingDigest, vector.expectedBindingDigest);
      assert.equal(producerComputeDigests(descriptor.schemaDescriptor, vector.bindingEnvelope).bindingDigest, vector.expectedBindingDigest);
    } else {
      assert.throws(
        () => consumerAdmitEnvelope(descriptor, vector),
        (err: unknown) => err instanceof ContractAdmissionError && err.code === vector.expectedErrorCode,
        `Vector ${vector.vectorId} (${vector.predicate}) failed to reject with ${vector.expectedErrorCode}`,
      );
    }
  }
});

test('FW-1.1.2 contract group (AC-NATIVE-01): strict canonicalizer rejects undefined, non-finite numbers, -0, lone surrogates, prototype keys, and Proxy', () => {
  const invalidPayloads: unknown[] = [
    { a: undefined },
    { a: Number.NaN },
    { a: Number.POSITIVE_INFINITY },
    { a: Number.NEGATIVE_INFINITY },
    { a: -0 },
    { a: '\uD800' },
    { a: 'o\u0308yku\u0308' },
    JSON.parse('{"__proto__": 1}'),
    { constructor: 1 },
    { prototype: 1 },
    new Proxy({ a: 1 }, {}),
    new Date('2026-12-23T00:00:00.000Z'),
  ];
  for (const payload of invalidPayloads) {
    assert.throws(
      () => consumerCanonicalize(payload),
      (err: unknown) => err instanceof ContractAdmissionError && err.code === 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
    );
    assert.throws(() => producerCanonicalJson(payload), /ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED/);
  }
  assert.throws(
    () => assertNoDuplicateRawJsonKeys('{"k":1,"k":2}'),
    (err: unknown) => err instanceof ContractAdmissionError && err.code === 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
  );
});

test('FW-1.1.2 contract group: aligns with production LocalPairing, LocalApprovalStore, NativeJobStore, validateStoryTarget, and local-inspector boundaries', async (t) => {
  const vectorsDoc = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'TEST-VECTORS-NC01-NC10-v1.json'), 'utf8')) as {
    vectors: Array<{
      vectorId: string;
      bindingEnvelope: {
        approvalScope: {
          projectId: string;
          documentId: string;
          sourceSha256: string;
          documentFingerprint: string;
          operationDigest: string;
          planId: string;
          planVersion: number;
          capabilities: string[];
        };
        staticIntent: { operationPayload: EditOperation };
        resolvedTargetBinding: {
          projection: {
            frameSnapshot: { frameId: string; boundsHash: string };
          };
        };
        sourceArtifactIdentity: { sourceArtifactId: string; sourceSha256: string };
        durableJobIdentity: {
          projectId: string;
          idempotencyKey: string;
          requestDigest: string;
          mode: 'mutate';
          documentId: string;
          sourceArtifactId: string;
          sourceSha256: string;
          issuePlanId: string;
          issuePlanVersion: number;
          operationDigest: string;
          approvalId: string;
        };
      };
    }>;
  };
  const pc01 = vectorsDoc.vectors.find((v) => v.vectorId === 'PC-01')!;
  const env = pc01.bindingEnvelope;

  // 1. LocalPairing actorId matches contract actorId
  const pairingSecret = 'synthetic-fixture-secret-with-32-bytes-minimum';
  let nowMs = Date.parse('2026-12-23T18:01:00.000Z');
  const pairing = new LocalPairing(pairingSecret, { now: () => nowMs });
  const paired = pairing.pair(pairingSecret);
  assert.ok(paired);
  assert.equal(pairing.authenticate(paired.sessionToken)?.actorId, paired.identity.actorId);

  // 2. LocalApprovalStore accepts exact PC-01 approvalScope and enforces single-use consumption
  const root = await mkdtemp(path.join(tmpdir(), 'fw-contract-group-01-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const approvalStore = new LocalApprovalStore(path.join(root, 'approvals.json'), { now: () => nowMs });
  await approvalStore.load();
  const created = await approvalStore.create(
    env.approvalScope,
    paired.identity.actorId,
    '2026-12-23T18:05:00.000Z',
  );
  assert.equal(await approvalStore.verify(created.approvalId, env.approvalScope, paired.identity.actorId), true);
  const consumed = await approvalStore.consume(created.approvalId, env.approvalScope, paired.identity.actorId);
  assert.ok(consumed.consumedAt);
  await assert.rejects(
    approvalStore.consume(created.approvalId, env.approvalScope, paired.identity.actorId),
    /APPROVAL_ALREADY_CONSUMED/,
  );

  // 3. validateStoryTarget enforces PC-01 staticIntent + active/orphan/frame invariants (NC07)
  const op = EditOperationSchema.parse(env.staticIntent.operationPayload);
  const baseSemanticCtx: SemanticDocumentContext = {
    fingerprint: env.approvalScope.documentFingerprint,
    sourceSha256: env.approvalScope.sourceSha256,
    resolvedFieldSnapshot: new Map<string, string | number | boolean | null>([
      ['document.fingerprint', env.approvalScope.documentFingerprint],
      ['document.sha256', env.approvalScope.sourceSha256],
      ['story:u1a.active', true],
      ['story:u1a.storyContext', 'document-active'],
      ['story:u1a.editSafety', 'safe-editable'],
      ['frame:tf-main-01.parentStoryId', 'u1a'],
      ['frame:tf-main-01.boundsHash', env.resolvedTargetBinding.projection.frameSnapshot.boundsHash],
    ]),
    activeStoryIds: new Set(['u1a']),
    orphanStoryIds: new Set(['uc29']),
    knownFrameIds: new Set(['tf-main-01']),
    knownArchetypeIds: new Set(),
    approvedOperationIds: new Set([op.operationId]),
  };
  assert.deepEqual(validateStoryTarget(op, baseSemanticCtx), { valid: true, preservationStatus: 'pending' });
  assert.throws(
    () => validateStoryTarget({ ...op, target: { storyId: 'uc29', frameId: 'tf-main-01' } }, baseSemanticCtx),
    /YETIM_OYKU_HEDEFLENDI/,
  );

  // 4. NativeJobStore enforces idempotency conflict (NC09)
  const jobStore = new NativeJobStore(path.join(root, 'jobs'), { now: () => nowMs });
  await jobStore.load();
  await jobStore.create({ ...env.durableJobIdentity, approvalId: created.approvalId });
  await assert.rejects(
    jobStore.create({ ...env.durableJobIdentity, approvalId: created.approvalId, requestDigest: 'e'.repeat(64) }),
    (err: unknown) => err instanceof IdempotencyConflictError,
  );

  // 5. local-inspector rejects unauthenticated host-observed claims (NC10 / AC-NATIVE-05)
  const inspectRequest = {
    schemaVersion: '1.0.0' as const,
    projectId: env.approvalScope.projectId,
    sourceArtifactId: env.sourceArtifactIdentity.sourceArtifactId,
    sourceSha256: env.sourceArtifactIdentity.sourceSha256,
    derivativeArtifactId: 'art_22222222-2222-4222-8222-222222222222',
    derivativeSha256: 'b'.repeat(64),
    expectedIssuePlanId: env.approvalScope.planId,
    expectedIssuePlanVersion: env.approvalScope.planVersion,
    requestId: 'req-contract-group-01',
    opaqueTargetId: 'opaque-target-01',
    nativeDocumentId: 'doc-native-01',
    mode: 'inspect' as const,
    capabilities: ['inspect-stories' as const],
  };
  const fakeEvidence: TrustedTargetEvidence = {
    projectId: inspectRequest.projectId,
    source: {
      schemaVersion: 1,
      artifactId: inspectRequest.sourceArtifactId,
      kind: 'source',
      sha256: inspectRequest.sourceSha256,
      sizeBytes: 12,
      createdAt: '2026-12-23T18:00:00.000Z',
      projectId: inspectRequest.projectId,
      validationStatus: 'structural',
      cleanupEligible: false,
    },
    sourceCanonicalPath: '/tmp/nonexistent-source.idml',
    derivative: {
      schemaVersion: 1,
      artifactId: inspectRequest.derivativeArtifactId,
      kind: 'derivative',
      sha256: inspectRequest.derivativeSha256,
      sizeBytes: 12,
      createdAt: '2026-12-23T18:00:00.000Z',
      projectId: inspectRequest.projectId,
      sourceArtifactId: inspectRequest.sourceArtifactId,
      jobId: 'job-01',
      validationStatus: 'structural',
      cleanupEligible: false,
      canonicalPath: '/tmp/nonexistent-derivative.idml',
      nativeEligible: true,
    },
    issuePlan: {
      schemaVersion: '1.0.0',
      planId: inspectRequest.expectedIssuePlanId,
      projectId: inspectRequest.projectId,
      publicationId: 'pub-01',
      issueTitle: 'Issue 1',
      issueNumber: '1',
      version: inspectRequest.expectedIssuePlanVersion,
      updatedAt: '2026-12-23T18:00:00.000Z',
      status: 'approved',
      targetPageBudget: 16,
      articles: [],
      createdBy: 'user-authored',
      nativeLayoutVerified: false,
      isSampleData: true,
    },
    documents: [{
      documentId: inspectRequest.nativeDocumentId,
      canonicalPath: '/tmp/nonexistent-derivative.idml',
      state: 'open-saved',
      opaqueTargetId: inspectRequest.opaqueTargetId,
    }],
  };
  const sourcePayload = Buffer.from('source-bytes');
  const derivPayload = Buffer.from('deriv-bytes');
  fakeEvidence.source.sha256 = createHash('sha256').update(sourcePayload).digest('hex');
  fakeEvidence.source.sizeBytes = sourcePayload.byteLength;
  fakeEvidence.derivative.sha256 = createHash('sha256').update(derivPayload).digest('hex');
  fakeEvidence.derivative.sizeBytes = derivPayload.byteLength;
  inspectRequest.sourceSha256 = fakeEvidence.source.sha256;
  inspectRequest.derivativeSha256 = fakeEvidence.derivative.sha256;

  const resolved = await resolveNativeTarget(inspectRequest, fakeEvidence, {
    realpath: async (p) => p,
    lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => true, isFile: () => true, dev: 1, ino: 2, nlink: 1 }),
    openReadNoFollow: async (p) => {
      const buf = p.includes('source') ? sourcePayload : derivPayload;
      return {
        stat: async () => ({ isFile: () => true, dev: 1, ino: 2, nlink: 1, size: buf.byteLength }),
        readFile: async () => buf,
        close: async () => undefined,
      };
    },
  });
  assert.ok('nativeDocumentId' in resolved);
  const hostEnvelope = JSON.parse(
    await readFile(path.resolve(process.cwd(), 'tests/fixtures/native-inspection-synthetic.json'), 'utf8'),
  ) as Record<string, unknown>;
  const { mode: _mode, capabilities: _capabilities, ...nativeTargetFields } = inspectRequest;
  hostEnvelope.target = nativeTargetFields;
  hostEnvelope.request = inspectRequest;
  hostEnvelope.provenance = {
    kind: 'host-observed',
    host: { status: 'measured', value: 'Adobe InDesign' },
    version: { status: 'measured', value: '2027' },
    capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'],
  };
  const inspected = await inspectResolvedNativeTarget(resolved, {
    inspect: async () => ({
      kind: 'response',
      payload: hostEnvelope,
    }),
  });
  assert.equal(inspected.ok, false);
  assert.equal(inspected.error.code, 'INSPECTION_UNAVAILABLE');
  assert.match(inspected.error.message, /authenticated local worker/i);
});
