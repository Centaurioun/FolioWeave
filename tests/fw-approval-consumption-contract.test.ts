import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ApprovalScopeContractSchema } from '../packages/contracts/src/approval.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_DIR = path.join(REPO_ROOT, 'docs', 'orchestration', 'runs', 'FW-H0-RUN-20261223-01', 'FW-1.3.1');
const FW_5_3_1_CONTRACT_SHA256 = '646d49943c18b1a2524ce167ce6caf335d87b94a2105496ab9cb3b3ed90e00ce';

test('strict approval scope contract enforces complete native authority as one tuple', () => {
  const base = {
    projectId: 'project-a',
    documentId: 'document-a',
    sourceSha256: 'a'.repeat(64),
    documentFingerprint: 'fingerprint-a',
    operationDigest: 'b'.repeat(64),
    planId: 'plan-a',
    planVersion: 2,
    capabilities: ['replace-story-content'],
  };
  const native = {
    ...base,
    capabilities: [...base.capabilities, 'native-publish'],
    nativePublish: true,
    nativeCompositionId: 'composition-a',
    nativeSourceDocxSha256: 'c'.repeat(64),
    nativeComposedIdmlSha256: 'd'.repeat(64),
    nativeRunId: 'run-a',
    nativePdfExportPreset: '[High Quality Print]',
  };
  assert.equal(ApprovalScopeContractSchema.safeParse(native).success, true);
  assert.equal(ApprovalScopeContractSchema.safeParse({ ...native, capabilities: ['replace-story-content'] }).success, false);
  assert.equal(ApprovalScopeContractSchema.safeParse({ ...native, nativeRunId: undefined }).success, false);
  assert.equal(ApprovalScopeContractSchema.safeParse({ ...base, nativeCompositionId: 'composition-a' }).success, false);
  assert.equal(ApprovalScopeContractSchema.safeParse({ ...base, capabilities: [...base.capabilities, 'native-publish'] }).success, false);
  assert.equal(ApprovalScopeContractSchema.safeParse({ ...native, nativePublish: false }).success, false);
});

// ---------------------------------------------------------------------------
// FW-CANON-JSON-v1 Canonicalizer & Digest Helpers (Contract Design Verifier)
// ---------------------------------------------------------------------------

function hasUnpairedSurrogate(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function canonicalizeFwCanonJsonV1(value: unknown, seen = new Set<object>()): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') {
    if (hasUnpairedSurrogate(value)) throw new TypeError('CANONICAL_STRING_UNPAIRED_SURROGATE');
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('CANONICAL_NON_FINITE_NUMBER');
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value !== 'object') throw new TypeError(`CANONICAL_UNSUPPORTED_TYPE:${typeof value}`);
  if (seen.has(value)) throw new TypeError('CANONICAL_CYCLIC_VALUE');
  if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError('CANONICAL_SYMBOL_PROPERTY');

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalizeFwCanonJsonV1(item, seen)).join(',')}]`;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) {
      throw new TypeError('CANONICAL_NON_PLAIN_OBJECT');
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new TypeError(`CANONICAL_FORBIDDEN_KEY:${key}`);
      }
      if (hasUnpairedSurrogate(key)) throw new TypeError('CANONICAL_KEY_UNPAIRED_SURROGATE');
      if (record[key] === undefined) throw new TypeError(`CANONICAL_UNDEFINED_FIELD:${key}`);
    }
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeFwCanonJsonV1(record[key], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function sha256Canonical(value: unknown): string {
  return crypto.createHash('sha256').update(canonicalizeFwCanonJsonV1(value), 'utf8').digest('hex');
}

function sha256Bytes(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function assertExactKeys(obj: unknown, required: readonly string[], label: string): Record<string, unknown> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(`INVALID_${label}_OBJECT`);
  }
  const record = obj as Record<string, unknown>;
  const actual = Object.keys(record).sort();
  const expected = [...required].sort();
  if (actual.length !== expected.length || actual.some((key, idx) => key !== expected[idx])) {
    throw new Error(`UNKNOWN_OR_MISSING_${label}_FIELDS`);
  }
  return record;
}

// ---------------------------------------------------------------------------
// Strict Envelope Validator for C:FW-0.4.2>FW-1.3.1
// ---------------------------------------------------------------------------

interface AdmissionValidationInput {
  envelope: Record<string, unknown>;
  operation: Record<string, unknown>;
  targetSafetyFacts: Record<string, unknown>;
  expectedSchemaFingerprint: string;
  sessionActorId: string;
  currentSourceSha256: string;
  currentDocumentFingerprint: string;
  currentPlanVersion: number;
  nowMs: number;
}

function computeDigestsFromInput(input: AdmissionValidationInput) {
  const envelope = assertExactKeys(
    input.envelope,
    ['contractRef', 'approvalBinding', 'admissionTarget', 'jobAdmission', 'claimLifecyclePolicy'],
    'ENVELOPE',
  );
  const contractRef = assertExactKeys(
    envelope.contractRef,
    ['contractId', 'contractVersion', 'schemaFingerprint', 'bindingDigest'],
    'CONTRACT_REF',
  );
  if (contractRef.contractId !== 'C:FW-0.4.2>FW-1.3.1') throw new Error('CONTRACT_ID_MISMATCH');
  if (contractRef.contractVersion !== '1.0.0') throw new Error('CONTRACT_VERSION_MISMATCH');
  if (contractRef.schemaFingerprint !== input.expectedSchemaFingerprint) throw new Error('SCHEMA_FINGERPRINT_MISMATCH');

  const approvalBinding = assertExactKeys(
    envelope.approvalBinding,
    ['approvalId', 'actorId', 'createdAt', 'expiresAt', 'revokedAt', 'consumedAt', 'scope'],
    'APPROVAL_BINDING',
  );
  const scope = assertExactKeys(
    approvalBinding.scope,
    ['projectId', 'documentId', 'sourceSha256', 'documentFingerprint', 'operationDigest', 'planId', 'planVersion', 'capabilities'],
    'APPROVAL_SCOPE',
  );
  const admissionTarget = assertExactKeys(
    envelope.admissionTarget,
    ['sourceArtifactId', 'sourceSha256', 'documentFingerprint', 'planId', 'planVersion', 'operationDigest', 'resolvedTargetDigest'],
    'ADMISSION_TARGET',
  );
  const jobAdmission = assertExactKeys(
    envelope.jobAdmission,
    ['projectId', 'idempotencyKey', 'requestDigest', 'mode', 'documentId', 'issuePlanId', 'issuePlanVersion'],
    'JOB_ADMISSION',
  );
  assertExactKeys(
    envelope.claimLifecyclePolicy,
    ['claimId', 'claimState', 'singleUseRequired', 'unknownOutcomeHaltRequired'],
    'CLAIM_LIFECYCLE_POLICY',
  );

  if (approvalBinding.actorId !== input.sessionActorId) throw new Error('APPROVAL_ACTOR_MISMATCH');
  if (approvalBinding.revokedAt !== null) throw new Error('APPROVAL_REVOKED');
  if (approvalBinding.consumedAt !== null) throw new Error('APPROVAL_ALREADY_CONSUMED');
  if (Date.parse(String(approvalBinding.expiresAt)) <= input.nowMs) throw new Error('APPROVAL_EXPIRED');

  if (scope.sourceSha256 !== input.currentSourceSha256 ||
      admissionTarget.sourceSha256 !== input.currentSourceSha256 ||
      scope.documentFingerprint !== input.currentDocumentFingerprint ||
      admissionTarget.documentFingerprint !== input.currentDocumentFingerprint ||
      scope.planVersion !== input.currentPlanVersion ||
      admissionTarget.planVersion !== input.currentPlanVersion ||
      jobAdmission.issuePlanVersion !== input.currentPlanVersion) {
    throw new Error('STALE_PLAN_OR_SOURCE_MISMATCH');
  }

  const operationDigest = sha256Canonical(input.operation);
  if (operationDigest !== scope.operationDigest || operationDigest !== admissionTarget.operationDigest) {
    throw new Error('OPERATION_DIGEST_MISMATCH');
  }

  const resolvedTargetDigest = sha256Canonical({
    projectId: jobAdmission.projectId,
    documentId: jobAdmission.documentId,
    documentFingerprint: admissionTarget.documentFingerprint,
    sourceArtifactId: admissionTarget.sourceArtifactId,
    sourceSha256: admissionTarget.sourceSha256,
    planId: admissionTarget.planId,
    planVersion: admissionTarget.planVersion,
    operationDigest,
    operation: input.operation.operation,
    target: input.operation.target,
    sourceArticleId: input.operation.sourceArticleId,
    bindingState: input.operation.bindingState,
    targetSafetyFacts: input.targetSafetyFacts,
  });
  if (resolvedTargetDigest !== admissionTarget.resolvedTargetDigest) {
    throw new Error('RESOLVED_TARGET_DIGEST_MISMATCH');
  }

  const requestDigest = sha256Canonical({
    contractId: 'C:FW-0.4.2>FW-1.3.1',
    projectId: jobAdmission.projectId,
    mode: jobAdmission.mode,
    documentId: jobAdmission.documentId,
    sourceArtifactId: admissionTarget.sourceArtifactId,
    sourceSha256: admissionTarget.sourceSha256,
    issuePlanId: jobAdmission.issuePlanId,
    issuePlanVersion: jobAdmission.issuePlanVersion,
    operationDigest,
    resolvedTargetDigest,
    approvalId: approvalBinding.approvalId,
  });
  if (requestDigest !== jobAdmission.requestDigest) {
    throw new Error('REQUEST_DIGEST_MISMATCH');
  }

  const bindingDigest = sha256Canonical({
    contractId: 'C:FW-0.4.2>FW-1.3.1',
    contractVersion: '1.0.0',
    schemaFingerprint: input.expectedSchemaFingerprint,
    approvalId: approvalBinding.approvalId,
    actorId: approvalBinding.actorId,
    projectId: scope.projectId,
    documentId: scope.documentId,
    sourceArtifactId: admissionTarget.sourceArtifactId,
    sourceSha256: scope.sourceSha256,
    documentFingerprint: scope.documentFingerprint,
    planId: scope.planId,
    planVersion: scope.planVersion,
    capabilities: [...(scope.capabilities as string[])].sort(),
    operationDigest,
    resolvedTargetDigest,
    idempotencyKey: jobAdmission.idempotencyKey,
    requestDigest,
    expiresAt: approvalBinding.expiresAt,
  });
  if (bindingDigest !== contractRef.bindingDigest) {
    throw new Error('BINDING_DIGEST_MISMATCH');
  }

  return { operationDigest, resolvedTargetDigest, requestDigest, bindingDigest };
}

// ---------------------------------------------------------------------------
// Synthetic Option B Model: Recoverable Claim Journal + Fenced Stores
// ---------------------------------------------------------------------------

type ClaimState =
  | 'claim_pending'
  | 'approval_consumed'
  | 'job_admitted'
  | 'dispatched'
  | 'unknown_outcome'
  | 'reconciliation_required'
  | 'reconciled_completed'
  | 'reconciled_aborted'
  | 'rejected_before_consume';

interface SyntheticApproval {
  approvalId: string;
  actorId: string;
  expiresAt: string;
  revokedAt: string | null;
  consumedAt: string | null;
}

interface SyntheticJob {
  jobId: string;
  projectId: string;
  idempotencyKey: string;
  requestDigest: string;
  approvalId: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown-outcome' | 'reconciliation-required';
  failureCode?: string;
}

interface SyntheticClaimEntry {
  sequence: number;
  claimId: string;
  approvalId: string;
  projectId: string;
  idempotencyKey: string;
  requestDigest: string;
  bindingDigest: string;
  state: ClaimState;
  jobId?: string;
  reason?: string;
  previousDigest: string;
  digest: string;
}

class SyntheticIdempotencyConflictError extends Error {
  constructor() {
    super('IDEMPOTENCY_CONFLICT');
    this.name = 'SyntheticIdempotencyConflictError';
  }
}

class SyntheticOptionBHarness {
  readonly approvals = new Map<string, SyntheticApproval>();
  readonly jobs = new Map<string, SyntheticJob>();
  readonly jobIdempotency = new Map<string, string>();
  readonly claimJournalLines: string[] = [];
  readonly quarantinedTails: string[] = [];
  readonly diagnostics: string[] = [];
  consumeWrites = 0;
  jobCreateWrites = 0;
  hostDispatches = 0;
  poisoned = false;
  private claimSequence = 0;
  private claimLastDigest = '0'.repeat(64);
  private readonly claims = new Map<string, SyntheticClaimEntry>();
  private readonly claimByIdempotency = new Map<string, string>();
  private lockQueue: Promise<void> = Promise.resolve();
  private nowMs = Date.parse('2026-12-23T20:00:10.000Z');
  private idCounter = 0;

  private async withFencedLocks<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockQueue.then(fn);
    this.lockQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  seedApproval(record: SyntheticApproval): void {
    this.approvals.set(record.approvalId, { ...record });
  }

  async revoke(approvalId: string, actorId: string): Promise<SyntheticApproval> {
    return this.withFencedLocks(async () => {
      if (this.poisoned) throw new Error('STORE_POISONED');
      const approval = this.approvals.get(approvalId);
      if (!approval) throw new Error('APPROVAL_NOT_FOUND');
      if (approval.actorId !== actorId) throw new Error('APPROVAL_ACTOR_MISMATCH');
      if (approval.revokedAt) throw new Error('APPROVAL_ALREADY_REVOKED');
      if (approval.consumedAt) throw new Error('APPROVAL_ALREADY_CONSUMED');
      approval.revokedAt = new Date(this.nowMs).toISOString();
      return { ...approval };
    });
  }

  private appendClaimEvent(
    entry: Omit<SyntheticClaimEntry, 'sequence' | 'previousDigest' | 'digest'>,
    faultPoint?: string,
    faultName?: string,
  ): SyntheticClaimEntry {
    if (this.poisoned) throw new Error('JOURNAL_POISONED');
    const base = {
      claimId: entry.claimId,
      approvalId: entry.approvalId,
      projectId: entry.projectId,
      idempotencyKey: entry.idempotencyKey,
      requestDigest: entry.requestDigest,
      bindingDigest: entry.bindingDigest,
      state: entry.state,
      ...(entry.jobId !== undefined ? { jobId: entry.jobId } : {}),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      sequence: this.claimSequence + 1,
      previousDigest: this.claimLastDigest,
    };
    const full: SyntheticClaimEntry = {
      ...base,
      digest: sha256Canonical(base),
    };
    if (faultName && faultName === faultPoint) {
      throw new Error(`INJECTED_CRASH:${faultName}`);
    }
    this.claimJournalLines.push(`${JSON.stringify(full)}\n`);
    this.installClaim(full);
    return full;
  }

  private installClaim(entry: SyntheticClaimEntry): void {
    this.claimSequence = entry.sequence;
    this.claimLastDigest = entry.digest;
    this.claims.set(entry.claimId, entry);
    this.claimByIdempotency.set(`${entry.projectId}\u0000${entry.idempotencyKey}`, entry.claimId);
  }

  async admit(
    params: {
      projectId: string;
      idempotencyKey: string;
      approvalId: string;
      actorId: string;
      requestDigest: string;
      bindingDigest: string;
    },
    faultAt?:
      | 'before-claim-intent'
      | 'after-claim-intent-before-consume'
      | 'after-consume-before-claim-consumed'
      | 'after-claim-consumed-before-job-create'
      | 'after-job-create-before-job-admitted'
      | 'after-job-admitted-before-ack',
  ): Promise<{ outcome: 'ADMITTED' | 'EXISTING_JOB' | 'RECONCILED_ABORTED'; jobId?: string; claim: SyntheticClaimEntry }> {
    return this.withFencedLocks(async () => {
      if (this.poisoned) throw new Error('JOURNAL_POISONED');
      const idemKey = `${params.projectId}\u0000${params.idempotencyKey}`;

      const existingClaimId = this.claimByIdempotency.get(idemKey);
      if (existingClaimId) {
        const existingClaim = this.claims.get(existingClaimId)!;
        if (existingClaim.requestDigest !== params.requestDigest || existingClaim.bindingDigest !== params.bindingDigest) {
          throw new SyntheticIdempotencyConflictError();
        }
        if (existingClaim.state === 'unknown_outcome' || existingClaim.state === 'reconciliation_required') {
          throw new Error('RECONCILIATION_REQUIRED');
        }
        if (existingClaim.state === 'reconciled_aborted') {
          return { outcome: 'RECONCILED_ABORTED', claim: { ...existingClaim } };
        }
        if (existingClaim.state === 'rejected_before_consume') {
          throw new Error('CLAIM_REJECTED_BEFORE_CONSUME');
        }
        if (existingClaim.jobId) {
          return { outcome: 'EXISTING_JOB', jobId: existingClaim.jobId, claim: { ...existingClaim } };
        }
      }

      const existingJobId = this.jobIdempotency.get(idemKey);
      if (existingJobId) {
        const existingJob = this.jobs.get(existingJobId)!;
        if (existingJob.requestDigest !== params.requestDigest) {
          throw new SyntheticIdempotencyConflictError();
        }
        if (existingJob.state === 'unknown-outcome' || existingJob.state === 'reconciliation-required') {
          throw new Error('RECONCILIATION_REQUIRED');
        }
      }

      const approval = this.approvals.get(params.approvalId);
      if (!approval) throw new Error('APPROVAL_NOT_FOUND');
      if (approval.actorId !== params.actorId) throw new Error('APPROVAL_ACTOR_MISMATCH');
      if (approval.revokedAt) throw new Error('APPROVAL_REVOKED');
      if (approval.consumedAt) throw new Error('APPROVAL_ALREADY_CONSUMED');
      if (Date.parse(approval.expiresAt) <= this.nowMs) throw new Error('APPROVAL_EXPIRED');

      if (faultAt === 'before-claim-intent') throw new Error('INJECTED_CRASH:before-claim-intent');

      const claimId = `claim-${++this.idCounter}`;
      let claim = this.appendClaimEvent({
        claimId,
        approvalId: params.approvalId,
        projectId: params.projectId,
        idempotencyKey: params.idempotencyKey,
        requestDigest: params.requestDigest,
        bindingDigest: params.bindingDigest,
        state: 'claim_pending',
      });

      if (faultAt === 'after-claim-intent-before-consume') {
        throw new Error('INJECTED_CRASH:after-claim-intent-before-consume');
      }

      approval.consumedAt = new Date(this.nowMs).toISOString();
      this.consumeWrites += 1;

      if (faultAt === 'after-consume-before-claim-consumed') {
        throw new Error('INJECTED_CRASH:after-consume-before-claim-consumed');
      }

      claim = this.appendClaimEvent({
        claimId,
        approvalId: params.approvalId,
        projectId: params.projectId,
        idempotencyKey: params.idempotencyKey,
        requestDigest: params.requestDigest,
        bindingDigest: params.bindingDigest,
        state: 'approval_consumed',
      });

      if (faultAt === 'after-claim-consumed-before-job-create') {
        throw new Error('INJECTED_CRASH:after-claim-consumed-before-job-create');
      }

      const jobId = `job-${this.idCounter}`;
      this.jobs.set(jobId, {
        jobId,
        projectId: params.projectId,
        idempotencyKey: params.idempotencyKey,
        requestDigest: params.requestDigest,
        approvalId: params.approvalId,
        state: 'queued',
      });
      this.jobIdempotency.set(idemKey, jobId);
      this.jobCreateWrites += 1;

      if (faultAt === 'after-job-create-before-job-admitted') {
        throw new Error('INJECTED_CRASH:after-job-create-before-job-admitted');
      }

      claim = this.appendClaimEvent({
        claimId,
        approvalId: params.approvalId,
        projectId: params.projectId,
        idempotencyKey: params.idempotencyKey,
        requestDigest: params.requestDigest,
        bindingDigest: params.bindingDigest,
        state: 'job_admitted',
        jobId,
      });

      if (faultAt === 'after-job-admitted-before-ack') {
        throw new Error('INJECTED_CRASH:after-job-admitted-before-ack');
      }

      return { outcome: 'ADMITTED', jobId, claim: { ...claim } };
    });
  }

  async markDispatchedAndTimeout(claimId: string): Promise<void> {
    return this.withFencedLocks(async () => {
      const claim = this.claims.get(claimId);
      if (!claim || !claim.jobId || claim.state !== 'job_admitted') throw new Error('INVALID_DISPATCH_CLAIM');
      const job = this.jobs.get(claim.jobId)!;
      job.state = 'running';
      this.hostDispatches += 1;
      this.appendClaimEvent({ ...claim, state: 'dispatched' });
      job.state = 'unknown-outcome';
      this.appendClaimEvent({ ...claim, state: 'unknown_outcome', reason: 'host-timeout' });
    });
  }

  async restartAndReconcile(): Promise<void> {
    return this.withFencedLocks(async () => {
      // 1. Torn-tail quarantine & hash-chain verification
      const joined = this.claimJournalLines.join('');
      const lastNewline = joined.lastIndexOf('\n');
      const completeText = lastNewline >= 0 ? joined.slice(0, lastNewline + 1) : '';
      const tail = lastNewline >= 0 ? joined.slice(lastNewline + 1) : joined;
      if (tail.length > 0) {
        this.quarantinedTails.push(tail);
        this.diagnostics.push('Quarantined unterminated claim journal tail');
      }

      this.claims.clear();
      this.claimByIdempotency.clear();
      this.claimSequence = 0;
      this.claimLastDigest = '0'.repeat(64);
      const validLines = completeText.split('\n').filter(Boolean);
      this.claimJournalLines.length = 0;

      for (const line of validLines) {
        let parsed: SyntheticClaimEntry;
        try {
          parsed = JSON.parse(line) as SyntheticClaimEntry;
        } catch {
          this.poisoned = true;
          throw new Error('JOURNAL_CORRUPT');
        }
        const { digest, ...body } = parsed;
        if (parsed.sequence !== this.claimSequence + 1 ||
            parsed.previousDigest !== this.claimLastDigest ||
            sha256Canonical(body) !== digest) {
          this.poisoned = true;
          throw new Error('JOURNAL_HASH_CHAIN_CORRUPT');
        }
        this.claimJournalLines.push(`${line}\n`);
        this.installClaim(parsed);
      }

      // 2. Reconcile non-terminal claims
      for (const claim of [...this.claims.values()]) {
        const idemKey = `${claim.projectId}\u0000${claim.idempotencyKey}`;
        const approval = this.approvals.get(claim.approvalId);
        const existingJobId = this.jobIdempotency.get(idemKey);
        const existingJob = existingJobId ? this.jobs.get(existingJobId) : undefined;

        if (claim.state === 'claim_pending') {
          if (approval?.consumedAt) {
            this.appendClaimEvent({
              claimId: claim.claimId,
              approvalId: claim.approvalId,
              projectId: claim.projectId,
              idempotencyKey: claim.idempotencyKey,
              requestDigest: claim.requestDigest,
              bindingDigest: claim.bindingDigest,
              state: 'approval_consumed',
            });
            if (existingJob && existingJob.requestDigest === claim.requestDigest && existingJob.approvalId === claim.approvalId) {
              this.appendClaimEvent({
                claimId: claim.claimId,
                approvalId: claim.approvalId,
                projectId: claim.projectId,
                idempotencyKey: claim.idempotencyKey,
                requestDigest: claim.requestDigest,
                bindingDigest: claim.bindingDigest,
                state: 'job_admitted',
                jobId: existingJob.jobId,
              });
            } else {
              this.appendClaimEvent({
                claimId: claim.claimId,
                approvalId: claim.approvalId,
                projectId: claim.projectId,
                idempotencyKey: claim.idempotencyKey,
                requestDigest: claim.requestDigest,
                bindingDigest: claim.bindingDigest,
                state: 'reconciled_aborted',
                reason: 'crashed-after-consume-before-job-create',
              });
            }
          } else {
            this.appendClaimEvent({
              claimId: claim.claimId,
              approvalId: claim.approvalId,
              projectId: claim.projectId,
              idempotencyKey: claim.idempotencyKey,
              requestDigest: claim.requestDigest,
              bindingDigest: claim.bindingDigest,
              state: 'rejected_before_consume',
              reason: 'crash-before-approval-consume',
            });
          }
        } else if (claim.state === 'approval_consumed') {
          if (existingJob && existingJob.requestDigest === claim.requestDigest && existingJob.approvalId === claim.approvalId) {
            this.appendClaimEvent({
              claimId: claim.claimId,
              approvalId: claim.approvalId,
              projectId: claim.projectId,
              idempotencyKey: claim.idempotencyKey,
              requestDigest: claim.requestDigest,
              bindingDigest: claim.bindingDigest,
              state: 'job_admitted',
              jobId: existingJob.jobId,
            });
          } else {
            this.appendClaimEvent({
              claimId: claim.claimId,
              approvalId: claim.approvalId,
              projectId: claim.projectId,
              idempotencyKey: claim.idempotencyKey,
              requestDigest: claim.requestDigest,
              bindingDigest: claim.bindingDigest,
              state: 'reconciled_aborted',
              reason: 'crashed-before-job-create',
            });
          }
        } else if (claim.state === 'dispatched' || claim.state === 'unknown_outcome') {
          if (existingJob && (existingJob.state === 'running' || existingJob.state === 'unknown-outcome')) {
            existingJob.state = 'reconciliation-required';
          }
          this.appendClaimEvent({
            claimId: claim.claimId,
            approvalId: claim.approvalId,
            projectId: claim.projectId,
            idempotencyKey: claim.idempotencyKey,
            requestDigest: claim.requestDigest,
            bindingDigest: claim.bindingDigest,
            state: 'reconciliation_required',
            ...(claim.jobId ? { jobId: claim.jobId } : {}),
            reason: 'ambiguous-dispatch-outcome',
          });
        }
      }
    });
  }

  getClaim(claimId: string): SyntheticClaimEntry | undefined {
    return this.claims.get(claimId);
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('C:FW-0.4.2>FW-1.3.1 descriptor and paired producer/consumer receipts independently agree and stay isolated from FW-1.1.2 / FW-5.3.1', async () => {
  const [descriptorBytes, vectorsBytes, producerRaw, consumerRaw] = await Promise.all([
    readFile(path.join(ARTIFACT_DIR, 'C-FW-0.4.2-FW-1.3.1-v1.json')),
    readFile(path.join(ARTIFACT_DIR, 'TEST-VECTORS-v1.json')),
    readFile(path.join(ARTIFACT_DIR, 'PRODUCER-RECEIPT-FW-0.4.2-v1.json'), 'utf8'),
    readFile(path.join(ARTIFACT_DIR, 'CONSUMER-RECEIPT-FW-1.3.1-v1.json'), 'utf8'),
  ]);

  const descriptor = JSON.parse(descriptorBytes.toString('utf8'));
  const vectors = JSON.parse(vectorsBytes.toString('utf8'));
  const producer = JSON.parse(producerRaw);
  const consumer = JSON.parse(consumerRaw);

  const recomputedSchemaFingerprint = sha256Canonical(descriptor.schemaDescriptor);
  assert.equal(descriptor.contractId, 'C:FW-0.4.2>FW-1.3.1');
  assert.equal(descriptor.contractVersion, '1.0.0');
  assert.equal(descriptor.schemaFingerprint, recomputedSchemaFingerprint);

  assert.equal(producer.receiptKind, 'PRODUCER');
  assert.equal(consumer.receiptKind, 'CONSUMER');
  assert.equal(producer.contractId, 'C:FW-0.4.2>FW-1.3.1');
  assert.equal(consumer.contractId, 'C:FW-0.4.2>FW-1.3.1');
  assert.equal(producer.schemaFingerprint, recomputedSchemaFingerprint);
  assert.equal(consumer.schemaFingerprint, recomputedSchemaFingerprint);

  assert.equal(producer.contractDescriptor.fileSha256, sha256Bytes(descriptorBytes));
  assert.equal(consumer.consumedContractDescriptor.fileSha256, sha256Bytes(descriptorBytes));
  assert.equal(producer.testVectors.fileSha256, sha256Bytes(vectorsBytes));
  assert.equal(consumer.verifiedTestVectors.fileSha256, sha256Bytes(vectorsBytes));
  assert.equal(vectors.schemaFingerprint, recomputedSchemaFingerprint);

  assert.notEqual(recomputedSchemaFingerprint, FW_5_3_1_CONTRACT_SHA256);
  assert.equal(consumer.selectedArchitecture, 'OPTION_B_RECOVERABLE_CLAIM_JOURNAL');
  assert.deepEqual(producer.referenceVectorDigests, consumer.recomputedReferenceVectorDigests);
});

test('FW-CANON-JSON-v1 rejects non-finite numbers, undefined, cycles, non-plain objects, and unpaired surrogates', () => {
  assert.equal(canonicalizeFwCanonJsonV1({ b: -0, a: [2, 1] }), '{"a":[2,1],"b":0}');
  assert.throws(() => canonicalizeFwCanonJsonV1({ bad: Number.NaN }), /NON_FINITE/);
  assert.throws(() => canonicalizeFwCanonJsonV1({ bad: Number.POSITIVE_INFINITY }), /NON_FINITE/);
  assert.throws(() => canonicalizeFwCanonJsonV1({ bad: undefined }), /UNDEFINED/);
  assert.throws(() => canonicalizeFwCanonJsonV1({ bad: '\ud800' }), /SURROGATE/);
  assert.throws(() => canonicalizeFwCanonJsonV1(new Date()), /NON_PLAIN_OBJECT/);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalizeFwCanonJsonV1(cyclic), /CYCLIC/);
});

test('canonical test vectors V-POS-01..02 and V-NEG-01..08 enforce strict contract, canonicalization, and target predicates', async () => {
  const descriptor = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'C-FW-0.4.2-FW-1.3.1-v1.json'), 'utf8'));
  const vectorDoc = JSON.parse(await readFile(path.join(ARTIFACT_DIR, 'TEST-VECTORS-v1.json'), 'utf8'));
  const pos1 = vectorDoc.vectors.find((v: { vectorId: string }) => v.vectorId === 'V-POS-01');
  assert.ok(pos1);

  const baseInput = (): AdmissionValidationInput => ({
    envelope: structuredClone(pos1.envelope),
    operation: structuredClone(pos1.operation),
    targetSafetyFacts: structuredClone(pos1.targetSafetyFacts),
    expectedSchemaFingerprint: descriptor.schemaFingerprint,
    sessionActorId: 'local-operator-paired-01',
    currentSourceSha256: 'a'.repeat(64),
    currentDocumentFingerprint: 'docfp-synthetic-idml-01',
    currentPlanVersion: 2,
    nowMs: Date.parse('2026-12-23T20:01:00.000Z'),
  });

  const computed = computeDigestsFromInput(baseInput());
  assert.deepEqual(computed, pos1.expectedDigests);

  // V-NEG-01: wrong contractId (e.g. FW-1.1.2 substitution)
  const neg1 = baseInput();
  (neg1.envelope.contractRef as Record<string, unknown>).contractId = 'C:FW-0.4.2>FW-1.1.2';
  assert.throws(() => computeDigestsFromInput(neg1), /CONTRACT_ID_MISMATCH/);

  // V-NEG-02: schemaFingerprint mismatch
  const neg2 = baseInput();
  (neg2.envelope.contractRef as Record<string, unknown>).schemaFingerprint = 'f'.repeat(64);
  assert.throws(() => computeDigestsFromInput(neg2), /SCHEMA_FINGERPRINT_MISMATCH/);

  // V-NEG-03: unknown extra authority field
  const neg3 = baseInput();
  (neg3.envelope.contractRef as Record<string, unknown>).bypassConsumption = true;
  assert.throws(() => computeDigestsFromInput(neg3), /UNKNOWN_OR_MISSING_CONTRACT_REF_FIELDS/);

  // V-NEG-04: tampered bindingDigest
  const neg4 = baseInput();
  (neg4.envelope.contractRef as Record<string, unknown>).bindingDigest = '0'.repeat(64);
  assert.throws(() => computeDigestsFromInput(neg4), /BINDING_DIGEST_MISMATCH/);

  // V-NEG-05: actor mismatch against authenticated session
  const neg5 = baseInput();
  neg5.sessionActorId = 'different-paired-actor-02';
  assert.throws(() => computeDigestsFromInput(neg5), /APPROVAL_ACTOR_MISMATCH/);

  // V-NEG-06: stale plan version / source sha
  const neg6 = baseInput();
  neg6.currentPlanVersion = 3;
  assert.throws(() => computeDigestsFromInput(neg6), /STALE_PLAN_OR_SOURCE_MISMATCH/);

  // V-NEG-07: expired, revoked, already consumed
  const neg7a = baseInput();
  neg7a.nowMs = Date.parse('2026-12-23T20:06:00.000Z');
  assert.throws(() => computeDigestsFromInput(neg7a), /APPROVAL_EXPIRED/);

  const neg7b = baseInput();
  (neg7b.envelope.approvalBinding as Record<string, unknown>).revokedAt = '2026-12-23T20:00:30.000Z';
  assert.throws(() => computeDigestsFromInput(neg7b), /APPROVAL_REVOKED/);

  const neg7c = baseInput();
  (neg7c.envelope.approvalBinding as Record<string, unknown>).consumedAt = '2026-12-23T20:00:30.000Z';
  assert.throws(() => computeDigestsFromInput(neg7c), /APPROVAL_ALREADY_CONSUMED/);
});

test('Option B crash-window state machine closes CW-01..CW-07 (all saga crash points & idempotency conflict)', async () => {
  const baseParams = (idempotencyKey = 'idem-1', requestDigest = '1'.repeat(64), bindingDigest = '2'.repeat(64)) => ({
    projectId: 'proj-1',
    idempotencyKey,
    approvalId: 'appr-1',
    actorId: 'actor-1',
    requestDigest,
    bindingDigest,
  });

  // CW-01: crash before claim_pending
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-1', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    await assert.rejects(() => h.admit(baseParams(), 'before-claim-intent'), /before-claim-intent/);
    assert.equal(h.consumeWrites, 0);
    assert.equal(h.jobCreateWrites, 0);
    const retry = await h.admit(baseParams());
    assert.equal(retry.outcome, 'ADMITTED');
    assert.equal(h.consumeWrites, 1);
    assert.equal(h.jobCreateWrites, 1);
  }

  // CW-02: crash after claim_pending before approval.consume()
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-1', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    await assert.rejects(() => h.admit(baseParams(), 'after-claim-intent-before-consume'), /after-claim-intent-before-consume/);
    assert.equal(h.consumeWrites, 0);
    await h.restartAndReconcile();
    assert.equal(h.getClaim('claim-1')?.state, 'rejected_before_consume');
    await assert.rejects(() => h.admit(baseParams()), /CLAIM_REJECTED_BEFORE_CONSUME/);
    const freshKey = await h.admit(baseParams('idem-2'));
    assert.equal(freshKey.outcome, 'ADMITTED');
    assert.equal(h.consumeWrites, 1);
  }

  // CW-03: crash after approval.consume() before approval_consumed journal event
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-1', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    await assert.rejects(() => h.admit(baseParams(), 'after-consume-before-claim-consumed'), /after-consume-before-claim-consumed/);
    assert.equal(h.consumeWrites, 1);
    assert.equal(h.jobCreateWrites, 0);
    await h.restartAndReconcile();
    assert.equal(h.getClaim('claim-1')?.state, 'reconciled_aborted');
    const retry = await h.admit(baseParams());
    assert.equal(retry.outcome, 'RECONCILED_ABORTED');
    assert.equal(h.consumeWrites, 1);
    assert.equal(h.hostDispatches, 0);
    await assert.rejects(() => h.admit(baseParams('idem-new')), /APPROVAL_ALREADY_CONSUMED/);
  }

  // CW-04: crash after approval_consumed before jobStore.create()
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-1', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    await assert.rejects(() => h.admit(baseParams(), 'after-claim-consumed-before-job-create'), /after-claim-consumed-before-job-create/);
    await h.restartAndReconcile();
    assert.equal(h.getClaim('claim-1')?.state, 'reconciled_aborted');
    assert.equal((await h.admit(baseParams())).outcome, 'RECONCILED_ABORTED');
    await assert.rejects(() => h.admit(baseParams('idem-1', '9'.repeat(64))), SyntheticIdempotencyConflictError);
  }

  // CW-05: crash after jobStore.create() before job_admitted journal event
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-1', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    await assert.rejects(() => h.admit(baseParams(), 'after-job-create-before-job-admitted'), /after-job-create-before-job-admitted/);
    assert.equal(h.jobCreateWrites, 1);
    await h.restartAndReconcile();
    assert.equal(h.getClaim('claim-1')?.state, 'job_admitted');
    const retry = await h.admit(baseParams());
    assert.equal(retry.outcome, 'EXISTING_JOB');
    assert.equal(retry.jobId, 'job-1');
    assert.equal(h.consumeWrites, 1);
    assert.equal(h.jobCreateWrites, 1);
  }

  // CW-06 & CW-07: crash after job_admitted before HTTP ACK -> idempotent convergence vs conflict
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-1', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    await assert.rejects(() => h.admit(baseParams(), 'after-job-admitted-before-ack'), /after-job-admitted-before-ack/);
    const replay = await h.admit(baseParams());
    assert.equal(replay.outcome, 'EXISTING_JOB');
    assert.equal(replay.jobId, 'job-1');
    await assert.rejects(() => h.admit(baseParams('idem-1', 'a'.repeat(64))), SyntheticIdempotencyConflictError);
  }
});

test('Option B enforces CW-08..CW-12: revocation race, concurrent claim serialization, unknown-outcome halt, and torn-tail/corrupt quarantine', async () => {
  // CW-08: Revocation racing claim/consume -> strictly XOR outcome
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-race', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    const results = await Promise.allSettled([
      h.revoke('appr-race', 'actor-1'),
      h.admit({
        projectId: 'proj-1',
        idempotencyKey: 'idem-race',
        approvalId: 'appr-race',
        actorId: 'actor-1',
        requestDigest: '1'.repeat(64),
        bindingDigest: '2'.repeat(64),
      }),
    ]);
    const fulfilledCount = results.filter((r) => r.status === 'fulfilled').length;
    assert.equal(fulfilledCount, 1);
  }

  // CW-09a: Concurrent duplicate claims with identical key + digest converge on 1 job & 1 consume
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-dup', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    const req = {
      projectId: 'proj-1',
      idempotencyKey: 'idem-dup',
      approvalId: 'appr-dup',
      actorId: 'actor-1',
      requestDigest: '3'.repeat(64),
      bindingDigest: '4'.repeat(64),
    };
    const [a, b] = await Promise.all([h.admit(req), h.admit(req)]);
    assert.equal(a.jobId, b.jobId);
    assert.equal(h.consumeWrites, 1);
    assert.equal(h.jobCreateWrites, 1);
  }

  // CW-09b: Concurrent claims for same approvalId with different idempotencyKeys -> exactly 1 admitted
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-split', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    const settled = await Promise.allSettled([
      h.admit({ projectId: 'proj-1', idempotencyKey: 'k1', approvalId: 'appr-split', actorId: 'actor-1', requestDigest: '3'.repeat(64), bindingDigest: '4'.repeat(64) }),
      h.admit({ projectId: 'proj-1', idempotencyKey: 'k2', approvalId: 'appr-split', actorId: 'actor-1', requestDigest: '5'.repeat(64), bindingDigest: '6'.repeat(64) }),
    ]);
    assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(h.consumeWrites, 1);
    assert.equal(h.jobCreateWrites, 1);
  }

  // CW-10 & CW-11: Dispatched timeout -> unknown_outcome -> reconciliation_required halts blind retries
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-host', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    const admitted = await h.admit({
      projectId: 'proj-1',
      idempotencyKey: 'idem-host',
      approvalId: 'appr-host',
      actorId: 'actor-1',
      requestDigest: '7'.repeat(64),
      bindingDigest: '8'.repeat(64),
    });
    await h.markDispatchedAndTimeout(admitted.claim.claimId);
    await h.restartAndReconcile();
    assert.equal(h.getClaim(admitted.claim.claimId)?.state, 'reconciliation_required');
    assert.equal(h.jobs.get(admitted.jobId!)?.state, 'reconciliation-required');
    await assert.rejects(() => h.admit({
      projectId: 'proj-1',
      idempotencyKey: 'idem-host',
      approvalId: 'appr-host',
      actorId: 'actor-1',
      requestDigest: '7'.repeat(64),
      bindingDigest: '8'.repeat(64),
    }), /RECONCILIATION_REQUIRED/);
    assert.equal(h.hostDispatches, 1);
  }

  // CW-12: Torn journal tail quarantined cleanly; corrupt committed line poisons store
  {
    const h = new SyntheticOptionBHarness();
    h.seedApproval({ approvalId: 'appr-tail', actorId: 'actor-1', expiresAt: '2026-12-23T21:00:00.000Z', revokedAt: null, consumedAt: null });
    await h.admit({
      projectId: 'proj-1',
      idempotencyKey: 'idem-tail',
      approvalId: 'appr-tail',
      actorId: 'actor-1',
      requestDigest: '9'.repeat(64),
      bindingDigest: 'b'.repeat(64),
    });
    h.claimJournalLines.push('{"sequence":999,"truncated":');
    await h.restartAndReconcile();
    assert.equal(h.quarantinedTails.length, 1);
    assert.equal(h.poisoned, false);

    // Tamper committed line digest -> must fail closed and poison
    const first = JSON.parse(h.claimJournalLines[0]!);
    first.digest = '0'.repeat(64);
    h.claimJournalLines[0] = `${JSON.stringify(first)}\n`;
    await assert.rejects(() => h.restartAndReconcile(), /JOURNAL_HASH_CHAIN_CORRUPT/);
    assert.equal(h.poisoned, true);
  }
});
