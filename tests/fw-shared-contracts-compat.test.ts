import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, lstat, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { ProjectRecordSchema, SCHEMA_VERSION, UploadedFileRecordSchema } from '../packages/contracts/src/common.ts';
import {
  canonicalizeIssueCompositionProposal,
  digestIssueCompositionProposal,
  isIssueCompositionRecordComplete,
  IssueCompositionRecordV2Schema,
  IssueCompositionRequestSchema,
  IssueCompositionRoleStyleMappingSchema,
} from '../packages/contracts/src/composition.ts';
import {
  ArchetypeLibrarySchema,
  ArchetypeRetrievalRequestSchema,
  ArchetypeRetrievalResultSchema,
  DesignEraSchema,
  LayoutProvenanceSchema,
  ProvenanceRichLayoutArchetypeSchema,
  StyleDriftReportSchema,
} from '../packages/contracts/src/design-dna.ts';
import { StructuredArticleSchema } from '../packages/contracts/src/docx.ts';
import { IdmlInspectionReportSchema, StoryFlowAnalysisSchema } from '../packages/contracts/src/idml.ts';
import { VersionedIssuePlanSchema, type VersionedIssuePlan } from '../packages/contracts/src/issue-plan.ts';
import {
  EditOperationSchema,
  IdmlInddLineageRecordSchema,
  isAllowedNativeJobTransition,
  NativeArtifactMetadataSchema,
  NativeInspectionLimitsSchema,
  NativeJobRecordSchema,
  safeParseNativeInspectionEnvelope,
  validateStoryTarget,
  type NativeArtifactMetadata,
  type NativeInspectionRequest,
  type SemanticDocumentContext,
} from '../packages/contracts/src/native-authority.ts';
import {
  buildArticleEditorialLedger,
  compileDocxFidelity,
  DocxFidelityIRSchema,
  DocxLossAccountingReportSchema,
  DocxNativePlacementPlanSchema,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import {
  ArchetypeLibraryStore,
  assertNoCrossEraContamination,
  toOfflinePlanningArchetype,
} from '../packages/design-dna/src/index.ts';
import {
  applyIssuePlanUpdate,
  validateIssuePlanProposal,
} from '../packages/issue-planner/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { analyzeStoryFlows } from '../packages/story-flow/src/index.ts';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
  evaluateNativeAuditReport,
  evaluateProofAttestation,
  NATIVE_AUDIT_REQUIRED_CHECKS,
  NativeAuditReportSchema,
  NativeProofAttestationSchema,
} from '../packages/renderer-contracts/src/index.ts';
import {
  activationScopeDigest,
  HOST_CHANNEL_PROTOCOL_VERSION,
  HostChannelTicketSchema,
  HostChannelTransportReportSchema,
  targetScopeDigest,
  validateHostChannelReport,
} from '../packages/native-bridge/src/host-channel-protocol.ts';
import {
  HOST_DISCOVERY_CAPABILITY,
  HOST_DISCOVERY_PROTOCOL_VERSION,
  HostDiscoveryTicketSchema,
} from '../packages/native-bridge/src/host-discovery-protocol.ts';
import {
  evaluateIdmlInddLineage,
  idmlInddLineageApprovalScopeDigest,
  idmlInddLineageScopeDigest,
} from '../packages/native-bridge/src/idml-indd-lineage.ts';
import { PilotProbeRequestSchema } from '../packages/native-bridge/src/pilot-protocol.ts';
import { resolveNativeTarget, type TrustedTargetEvidence } from '../packages/native-bridge/src/target-resolver.ts';
import { verifyAndHashRegularFile } from '../packages/native-bridge/src/appleevent-runner.ts';
import { runSyntheticReadinessWorker } from '../packages/native-bridge/src/synthetic-readiness-worker.ts';
import { isVerifiedRealProvenance } from '../packages/issue-planner/src/design-dna-adapter.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { AIConsentGrants } from '../src/server/ai-consent.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { acquireLocalDataLease } from '../src/server/local-backup.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { buildIssueProductionOutput } from '../src/server/production-output.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';

const REPO_ROOT = process.cwd();
const FW_042_DIR = join(REPO_ROOT, 'docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-0.4.2');
const EDGES_DIR = join(FW_042_DIR, 'edges');

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);
const ISO_NOW = '2026-12-23T12:00:00.000Z';

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, canonicalValue(record[key])])
    );
  }
  return value;
}

function computeSchemaFingerprint(descriptor: Record<string, unknown>): string {
  const { schemaFingerprint: _sf, producerReceipt: _pr, consumerReceipt: _cr, ...body } = descriptor;
  const json = JSON.stringify(canonicalValue(body));
  return createHash('sha256').update(json, 'utf8').digest('hex');
}

function permuteKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(permuteKeysDeep);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).reverse();
    return Object.fromEntries(entries.map(([k, v]) => [k, permuteKeysDeep(v)]));
  }
  return value;
}

// ---------------------------------------------------------------------------
// 1. Canonical Matrix, Descriptor Fingerprints & Paired Receipts
// ---------------------------------------------------------------------------

test('FW-0.4.2 matrix covers all 16 catalog edges and verifies all 14 schemaFingerprints and paired receipts', async () => {
  const matrix = JSON.parse(await readFile(join(FW_042_DIR, 'CONTRACT-MATRIX.json'), 'utf8'));
  const edges = matrix.catalog_dependencies.all_direct_contract_edges as Array<Record<string, any>>;
  assert.equal(edges.length, 16);

  const expectedEdgeIds = [
    'C:FW-0.4.2>FW-0.8.1',
    'C:FW-0.4.2>FW-1.1.1',
    'C:FW-0.4.2>FW-1.1.2',
    'C:FW-0.4.2>FW-1.2.1',
    'C:FW-0.4.2>FW-1.2.2',
    'C:FW-0.4.2>FW-1.3.1',
    'C:FW-0.4.2>FW-1.3.2',
    'C:FW-0.4.2>FW-2.1.1',
    'C:FW-0.4.2>FW-3.1.1',
    'C:FW-0.4.2>FW-3.1.2',
    'C:FW-0.4.2>FW-3.3.1',
    'C:FW-0.4.2>FW-4.1.1',
    'C:FW-0.4.2>FW-4.1.2',
    'C:FW-0.4.2>FW-5.1.1',
    'C:FW-0.4.2>FW-5.3.1',
    'C:FW-0.4.2>FW-6.1.1',
  ];
  assert.deepEqual(edges.map((e) => e.contract_id), expectedEdgeIds);

  const delegated = edges.filter((e) => e.status === 'DELEGATED_TO_SIBLING_WORKER');
  assert.deepEqual(delegated.map((e) => e.contract_id), ['C:FW-0.4.2>FW-1.1.2', 'C:FW-0.4.2>FW-1.3.1']);

  const edgeFiles = (await readdir(EDGES_DIR)).filter((name) => name.endsWith('.json')).sort();
  assert.equal(edgeFiles.length, 14);

  for (const file of edgeFiles) {
    const raw = JSON.parse(await readFile(join(EDGES_DIR, file), 'utf8')) as Record<string, any>;
    const recomputed = computeSchemaFingerprint(raw);
    assert.equal(raw.schemaFingerprint, recomputed, `Fingerprint mismatch for ${file}`);
    assert.equal(raw.producerReceipt.schemaFingerprint, recomputed);
    assert.equal(raw.consumerReceipt.consumedSchemaFingerprint, recomputed);

    // Key-permutation canonical stability check
    const permuted = permuteKeysDeep(raw) as Record<string, any>;
    assert.equal(computeSchemaFingerprint(permuted), recomputed);

    // Tamper sensitivity: changing contractVersion must alter fingerprint
    const tampered = { ...raw, contractVersion: '9.9.9-tampered' };
    assert.notEqual(computeSchemaFingerprint(tampered), recomputed);

    const matrixRow = edges.find((e) => e.contract_id === raw.contractId);
    assert.ok(matrixRow, `Missing matrix row for ${raw.contractId}`);
    assert.equal(matrixRow.schemaFingerprint, recomputed);
    assert.equal(matrixRow.producer_receipt_matched, true);
    assert.equal(matrixRow.consumer_receipt_matched, true);
  }

  // Verify PR #83 preservation constants on C:FW-0.4.2>FW-5.3.1
  const edge531 = JSON.parse(await readFile(join(EDGES_DIR, 'C-FW-0.4.2-FW-5.3.1.json'), 'utf8'));
  assert.equal(edge531.contractVersion, '1.0.0-draft.2');
  assert.equal(
    edge531.authority.preservedArtifacts.contractV1Draft2Sha256,
    '646d49943c18b1a2524ce167ce6caf335d87b94a2105496ab9cb3b3ed90e00ce'
  );
  assert.equal(
    edge531.authority.preservedArtifacts.alternativeBPolicySha256,
    '8780d3648ba0fe9ef7bb50e6f85133f49e474b9cd6ffaf109459506920f7b576'
  );
});

// ---------------------------------------------------------------------------
// 2. C:FW-0.4.2>FW-0.8.1 — Local Security, Pairing, AI Consent & Lease
// ---------------------------------------------------------------------------

test('C:FW-0.4.2>FW-0.8.1: LocalPairing throttle/expiry, AIConsentGrants single-use, and LocalDataLease lock', async (t) => {
  let clock = 1_000_000;
  const secret = 's'.repeat(32);
  const pairing = new LocalPairing(secret, { now: () => clock, sessionTtlMs: 1000, maxAttempts: 2, attemptWindowMs: 5000 });
  assert.equal(pairing.enabled, true);
  assert.equal(new LocalPairing('short-secret').enabled, false);

  assert.equal(pairing.pair('w'.repeat(32)), null);
  assert.equal(pairing.pair('w'.repeat(32)), null);
  // Locked out even on valid secret within attempt window
  assert.equal(pairing.pair(secret), null);

  clock += 5001;
  const session = pairing.pair(secret);
  assert.ok(session);
  assert.equal(pairing.authenticate(session.sessionToken)?.actorId, session.identity.actorId);
  clock += 1000;
  assert.equal(pairing.authenticate(session.sessionToken), null);

  const consent = new AIConsentGrants(() => clock);
  const token = consent.issue('proj-1', 'art-1', SHA_A);
  // Mismatched consumption fails AND burns the single-use grant
  assert.equal(consent.consume(token, 'proj-1', 'art-2', SHA_A), false);
  assert.equal(consent.consume(token, 'proj-1', 'art-1', SHA_A), false);

  const token2 = consent.issue('proj-1', 'art-1', SHA_A);
  assert.equal(consent.consume(token2, 'proj-1', 'art-1', SHA_A), true);
  assert.equal(consent.consume(token2, 'proj-1', 'art-1', SHA_A), false);

  const tmpRoot = await mkdtemp(join(tmpdir(), 'fw-compat-lease-'));
  t.after(() => rm(tmpRoot, { recursive: true, force: true }));
  const dataRoot = join(tmpRoot, 'data-root');
  const lease = await acquireLocalDataLease(dataRoot, { createRoot: true });
  await assert.rejects(acquireLocalDataLease(dataRoot), /active or has a stale lease/);
  await lease.release();
  const second = await acquireLocalDataLease(dataRoot);
  await second.release();

  // NativeArtifactMetadataSchema strict validation (extra key, version, sha256, artifactId)
  const validMeta = NativeArtifactMetadataSchema.parse({
    schemaVersion: 1,
    artifactId: 'art-valid-1',
    kind: 'source',
    sha256: SHA_A,
    sizeBytes: 128,
    createdAt: ISO_NOW,
    projectId: 'proj-1',
    validationStatus: 'unverified',
  });
  assert.equal(validMeta.cleanupEligible, false);
  assert.equal(NativeArtifactMetadataSchema.safeParse({ ...validMeta, extraField: true }).success, false);
  assert.equal(NativeArtifactMetadataSchema.safeParse({ ...validMeta, schemaVersion: 2 }).success, false);
  assert.equal(NativeArtifactMetadataSchema.safeParse({ ...validMeta, sha256: 'not-hex' }).success, false);
  assert.equal(NativeArtifactMetadataSchema.safeParse({ ...validMeta, artifactId: '' }).success, false);
});

// ---------------------------------------------------------------------------
// 3. C:FW-0.4.2>FW-1.1.1 & C:FW-0.4.2>FW-1.3.2 — Approval, Target, Job & Lineage
// ---------------------------------------------------------------------------

test('C:FW-0.4.2>FW-1.1.1 & FW-1.3.2: validateStoryTarget guards, LocalApprovalStore single-use, and Lineage evaluator', async (t) => {
  const ctx: SemanticDocumentContext = {
    fingerprint: 'fp-1',
    activeStoryIds: new Set(['u_active']),
    orphanStoryIds: new Set(['uc29']),
    masterOnlyStoryIds: new Set(['u_master']),
    hiddenStoryIds: new Set(['u_hidden']),
    knownFrameIds: new Set(['frame-1']),
    knownArchetypeIds: new Set(['arch-1']),
    approvedOperationIds: new Set(['op-1']),
    resolvedFieldSnapshot: new Map<string, string | number | boolean | null>([
      ['document.fingerprint', 'fp-1'],
      ['frame:frame-1.parentStoryId', 'u_active'],
    ]),
  };

  const validOp = EditOperationSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-1',
    documentFingerprint: 'fp-1',
    operation: 'replace_story_content',
    target: { storyId: 'u_active', frameId: 'frame-1' },
    sourceArticleId: 'article-1',
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.fingerprint', operator: 'equals', value: 'fp-1' }],
    preserve: ['frame:frame-1.parentStoryId'],
    requiresApproval: true,
  });
  assert.equal(validateStoryTarget(validOp, ctx).valid, true);

  assert.throws(
    () => validateStoryTarget({ ...validOp, target: { storyId: 'uc29' } }, ctx),
    /YETIM_OYKU_HEDEFLENDI/
  );
  assert.throws(
    () => validateStoryTarget({ ...validOp, target: { storyId: 'u_master' } }, ctx),
    /MASTER_SPREAD_OYKUSU_HEDEFLENDI/
  );
  assert.throws(
    () => validateStoryTarget({ ...validOp, bindingState: 'inferred' }, ctx),
    /DOGRULANMAMIS_BAGLANTI/
  );

  const root = await mkdtemp(join(tmpdir(), 'fw-compat-approval-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const approvalPath = join(root, 'approvals-v1.json');
  let nowMs = Date.parse(ISO_NOW);
  const store = new LocalApprovalStore(approvalPath, { now: () => nowMs });
  await store.load();

  const scope: ApprovalScope = {
    projectId: 'proj-1',
    documentId: 'doc-1',
    sourceSha256: SHA_A,
    documentFingerprint: 'fp-1',
    operationDigest: SHA_B,
    planId: 'plan-1',
    planVersion: 1,
    capabilities: ['replace_story_content'],
  };
  const expiresAt = new Date(nowMs + 60_000).toISOString();
  const created = await store.create(scope, 'local-actor-1', expiresAt);
  const consumed = await store.consume(created.approvalId, scope, 'local-actor-1');
  assert.ok(consumed.consumedAt);
  // Replay fails closed
  await assert.rejects(
    store.consume(created.approvalId, scope, 'local-actor-1'),
    /APPROVAL_ALREADY_CONSUMED/
  );
  // Actor mismatch and scope drift fail closed on fresh approval
  const second = await store.create(scope, 'local-actor-1', expiresAt);
  await assert.rejects(
    store.consume(second.approvalId, scope, 'other-actor'),
    /APPROVAL_ACTOR_MISMATCH/
  );
  await assert.rejects(
    store.consume(second.approvalId, { ...scope, planVersion: 2 }, 'local-actor-1'),
    /APPROVAL_SCOPE_MISMATCH/
  );

  // Revoked approval fails verify() and consume() closed
  const revocable = await store.create(scope, 'local-actor-1', expiresAt);
  assert.equal(await store.verify(revocable.approvalId, scope, 'local-actor-1'), true);
  const revoked = await store.revoke(revocable.approvalId, 'local-actor-1');
  assert.ok(revoked.revokedAt);
  assert.equal(await store.verify(revocable.approvalId, scope, 'local-actor-1'), false);
  await assert.rejects(
    store.consume(revocable.approvalId, scope, 'local-actor-1'),
    /APPROVAL_REVOKED/
  );

  // Broad permissions and unsupported version fail closed on load
  const badStorePath = join(root, 'approvals-v2.json');
  await writeFile(badStorePath, JSON.stringify({ schemaVersion: 2, records: [] }), { encoding: 'utf8', mode: 0o644 });
  // Creation mode is filtered by umask. Set the deliberately unsafe fixture explicitly.
  await chmod(badStorePath, 0o644);
  await assert.rejects(new LocalApprovalStore(badStorePath).load(), /APPROVAL_STORE_PERMISSIONS_TOO_BROAD/);
  await chmod(badStorePath, 0o600);
  await assert.rejects(new LocalApprovalStore(badStorePath).load(), /APPROVAL_STORE_UNSUPPORTED_SCHEMA/);

  // NativeJobRecord transition guard + IdmlInddLineageRecord evaluation
  assert.equal(isAllowedNativeJobTransition('queued', 'running'), true);
  assert.equal(isAllowedNativeJobTransition('succeeded', 'running'), false);
  assert.equal(NativeJobRecordSchema.safeParse({ schemaVersion: 2 }).success, false);

  const lineageScope = {
    projectId: 'proj-1',
    sourceArtifactId: 'art-src',
    sourceSha256: SHA_A,
    sourceSizeBytes: 120,
    sourcePath: '/tmp/fw/source.idml',
    sourceDevice: 1,
    sourceInode: 10,
    derivativeArtifactId: 'art-deriv',
    derivativeSha256: SHA_B,
    derivativeSizeBytes: 140,
    materializationId: `mat_${'0'.repeat(8)}-${'0'.repeat(4)}-${'0'.repeat(4)}-${'0'.repeat(4)}-${'0'.repeat(12)}`,
    materializedPath: '/tmp/fw/materialized.idml',
    materializedDevice: 1,
    materializedInode: 11,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
    issuePlanDigest: SHA_C,
    operationDigest: SHA_D,
    outputArtifactId: 'art-out',
    outputRoot: '/tmp/fw/out',
    outputPath: '/tmp/fw/out/issue.indd',
  };
  const scopeDigest = idmlInddLineageScopeDigest(lineageScope);
  const approvalScope = {
    projectId: 'proj-1',
    documentId: 'doc-1',
    sourceSha256: SHA_A,
    documentFingerprint: 'fp-1',
    operationDigest: SHA_D,
    planId: 'plan-1',
    planVersion: 1,
    capabilities: ['compose-idml'],
    idmlInddLineageScopeDigest: scopeDigest,
  };
  const approvalScopeDigest = idmlInddLineageApprovalScopeDigest(approvalScope);
  const lineageRecord = IdmlInddLineageRecordSchema.parse({
    schemaVersion: 1,
    classification: 'idml-to-indd-lineage-host-reported-untrusted-v1',
    jobId: 'job-1',
    scope: lineageScope,
    approval: {
      approvalId: 'appr-1',
      actorId: 'local-actor-1',
      scope: approvalScope,
      approvalScopeDigest,
      scopeDigest,
      approvedAt: '2026-12-23T12:00:00.000Z',
      expiresAt: '2026-12-23T12:05:00.000Z',
      consumedAt: '2026-12-23T12:00:10.000Z',
    },
    startedAt: '2026-12-23T12:00:20.000Z',
    hostObservation: {
      classification: 'host-reported-untrusted',
      host: 'InDesign',
      hostVersion: '20.0',
      hostDocumentId: 101,
      openedPath: '/tmp/fw/materialized.idml',
      openedAt: '2026-12-23T12:00:30.000Z',
      savedAsPath: '/tmp/fw/out/issue.indd',
      saveObservedAt: '2026-12-23T12:00:40.000Z',
    },
    integrity: {
      sourceBefore: { path: lineageScope.sourcePath, sha256: SHA_A, sizeBytes: 120, device: 1, inode: 10, linkCount: 1, capturedAt: '2026-12-23T12:00:15.000Z' },
      sourceAfter: { path: lineageScope.sourcePath, sha256: SHA_A, sizeBytes: 120, device: 1, inode: 10, linkCount: 1, capturedAt: '2026-12-23T12:00:45.000Z' },
      materializedIdmlBefore: { path: lineageScope.materializedPath, sha256: SHA_B, sizeBytes: 140, device: 1, inode: 11, linkCount: 1, capturedAt: '2026-12-23T12:00:15.000Z' },
      materializedIdmlAfter: { path: lineageScope.materializedPath, sha256: SHA_B, sizeBytes: 140, device: 1, inode: 11, linkCount: 1, capturedAt: '2026-12-23T12:00:45.000Z' },
      outputBefore: { path: lineageScope.outputPath, exists: false, capturedAt: '2026-12-23T12:00:15.000Z' },
      outputAfter: { path: lineageScope.outputPath, sha256: SHA_C, sizeBytes: 200, device: 1, inode: 12, linkCount: 1, capturedAt: '2026-12-23T12:00:45.000Z' },
    },
    output: { artifactId: 'art-out', path: lineageScope.outputPath, format: 'indd', sha256: SHA_C, sizeBytes: 200 },
  });

  const validEval = evaluateIdmlInddLineage(lineageRecord, {
    now: Date.parse('2026-12-23T12:01:00.000Z'),
    currentIssuePlanId: 'plan-1',
    currentIssuePlanVersion: 1,
    currentIssuePlanDigest: SHA_C,
  });
  assert.equal(validEval.status, 'valid-untrusted-lineage');
  assert.equal(validEval.nativeProofAllowed, false);

  const staleEval = evaluateIdmlInddLineage(lineageRecord, {
    now: Date.parse('2026-12-23T12:01:00.000Z'),
    currentIssuePlanId: 'plan-1',
    currentIssuePlanVersion: 2,
    currentIssuePlanDigest: SHA_C,
  });
  assert.equal(staleEval.status, 'blocked');
  if (staleEval.status === 'blocked') assert.equal(staleEval.reason, 'stale-issue-plan');
});

// ---------------------------------------------------------------------------
// 4. C:FW-0.4.2>FW-1.2.1 & C:FW-0.4.2>FW-1.2.2 — Bounded Runner & Host Channel
// ---------------------------------------------------------------------------

test('C:FW-0.4.2>FW-1.2.1 & FW-1.2.2: HostChannelTicket digests, inspection limits, path safety, and synthetic worker', async (t) => {
  const target = {
    projectId: 'proj-1',
    fileId: 'file-1',
    sourceArtifactId: 'art-src',
    sourceSha256: SHA_A,
    derivativeArtifactId: 'art-deriv',
    derivativeSha256: SHA_B,
    jobId: 'job-1',
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
    issuePlanDigest: SHA_C,
    materializationId: 'mat-1',
    expectedPath: '/tmp/fw/deriv.idml',
  };
  const capabilities = ['read-document-identity', 'read-document-state'] as const;
  const tDigest = targetScopeDigest(target);
  const aDigest = activationScopeDigest({
    target,
    expectedHostVersion: '20.0',
    expectedUxpVersion: '8.0.0',
    pluginSha256: SHA_D,
    capabilities,
  });

  const ticket = HostChannelTicketSchema.parse({
    protocolVersion: HOST_CHANNEL_PROTOCOL_VERSION,
    sessionId: 'f'.repeat(32),
    requestId: 'req-1',
    nonce: SHA_A,
    credential: `${'A'.repeat(42)}A`,
    issuedAt: '2026-12-23T12:00:00.000Z',
    expiresAt: '2026-12-23T12:00:30.000Z',
    targetScopeDigest: tDigest,
    activationScopeDigest: aDigest,
    expectedHostVersion: '20.0',
    expectedUxpVersion: '8.0.0',
    pluginSha256: SHA_D,
    capabilities,
    target,
  });

  const report = HostChannelTransportReportSchema.parse({
    classification: 'authenticated-transport-session-report-untrusted',
    protocolVersion: HOST_CHANNEL_PROTOCOL_VERSION,
    sessionId: ticket.sessionId,
    requestId: ticket.requestId,
    nonce: ticket.nonce,
    targetScopeDigest: tDigest,
    activationScopeDigest: aDigest,
    pluginSha256: SHA_D,
    capabilities,
    target,
    capturedAt: '2026-12-23T12:00:10.000Z',
    host: { name: 'InDesign', version: '20.0', uxpVersion: '8.0.0' },
    documentCount: 1,
    docs: [{ id: '101', fullName: '/tmp/fw/deriv.idml', filePath: '/tmp/fw/deriv.idml', saved: true, modified: false }],
  });
  assert.equal(validateHostChannelReport(ticket, report), true);
  assert.equal(validateHostChannelReport(ticket, { ...report, capturedAt: '2026-12-23T12:00:31.000Z' }), false);
  assert.equal(
    HostChannelTicketSchema.safeParse({ ...ticket, targetScopeDigest: SHA_B }).success,
    false
  );
  assert.equal(
    HostChannelTicketSchema.safeParse({ ...ticket, expiresAt: '2026-12-23T12:02:00.000Z' }).success,
    false
  );

  // Inspection limits & HostDiscoveryTicket bounds
  assert.equal(NativeInspectionLimitsSchema.safeParse({ maxRecords: 1001, maxPayloadBytes: 2048, deadlineMs: 1000 }).success, false);
  assert.equal(NativeInspectionLimitsSchema.safeParse({ maxRecords: 10, maxPayloadBytes: 2048, deadlineMs: 30_001 }).success, false);
  assert.equal(
    HostDiscoveryTicketSchema.safeParse({
      protocolVersion: HOST_DISCOVERY_PROTOCOL_VERSION,
      capability: HOST_DISCOVERY_CAPABILITY,
      sessionId: randomUUID(),
      requestId: randomUUID(),
      credential: 'A'.repeat(43),
      issuedAt: '2026-12-23T12:00:00.000Z',
      expiresAt: '2026-12-23T12:02:00.000Z',
      expectedHostVersion: '20.0',
      expectedUxpVersion: '8.0.0',
    }).success,
    false
  );

  // Path safety & synthetic worker execution
  const tmpBase = realpathSync(await mkdtemp(join(tmpdir(), 'fw-compat-worker-')));
  t.after(() => rm(tmpBase, { recursive: true, force: true }));
  const realFile = join(tmpBase, 'sample.idml');
  const bytes = Buffer.from('synthetic-idml-bytes');
  await writeFile(realFile, bytes);
  const verified = await verifyAndHashRegularFile(realFile);
  assert.equal(verified.sizeBytes, bytes.byteLength);

  const linkPath = join(tmpBase, 'alias.idml');
  await symlink(realFile, linkPath);
  await assert.rejects(verifyAndHashRegularFile(linkPath), /symlink|alias/i);

  const lockPath = join(tmpBase, 'worker.lock');
  const receipt = await runSyntheticReadinessWorker(
    {
      jobId: 'job-synth-1',
      scope: {
        projectId: 'proj-1',
        documentId: 'doc-1',
        sourceArtifactId: 'art-src',
        sourceSha256: SHA_A,
        derivativeArtifactId: 'art-deriv',
        issuePlanId: 'plan-1',
        issuePlanVersion: 1,
        catalogRequestDigest: SHA_C,
      },
      materialization: {
        materializationId: 'mat-1',
        fileName: 'sample.idml',
        sha256: verified.sha256,
        sizeBytes: verified.sizeBytes,
        device: verified.device,
        inode: verified.inode,
        linkCount: 1,
        workspaceRoot: tmpBase,
        absolutePath: verified.canonicalPath,
      },
      deadlineMs: 5000,
    },
    { lockPath }
  );
  assert.equal(receipt.kind, 'mock');
  assert.equal(receipt.hostContacted, false);

  // Path escape in worker materialization fails closed
  await assert.rejects(
    runSyntheticReadinessWorker(
      {
        jobId: 'job-synth-bad',
        scope: {
          projectId: 'proj-1',
          documentId: 'doc-1',
          sourceArtifactId: 'art-src',
          sourceSha256: SHA_A,
          derivativeArtifactId: 'art-deriv',
          issuePlanId: 'plan-1',
          issuePlanVersion: 1,
          catalogRequestDigest: SHA_C,
        },
        materialization: {
          materializationId: 'mat-1',
          fileName: '../escape.idml',
          sha256: verified.sha256,
          sizeBytes: verified.sizeBytes,
          device: verified.device,
          inode: verified.inode,
          linkCount: 1,
          workspaceRoot: tmpBase,
          absolutePath: verified.canonicalPath,
        },
        deadlineMs: 5000,
      },
      { lockPath }
    ),
    /Invalid synthetic worker request/
  );

  // Dispatched worker timeout triggers unknown-outcome and preserves lockPath on disk
  const timeoutLockPath = join(tmpBase, 'worker-timeout.lock');
  const timeoutEvents: string[] = [];
  const hangingSpawn = (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.pid = 98765;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => false;
    setImmediate(() => child.emit('spawn'));
    return child;
  }) as unknown as typeof import('node:child_process').spawn;

  await assert.rejects(
    runSyntheticReadinessWorker(
      {
        jobId: 'job-synth-timeout',
        scope: {
          projectId: 'proj-1',
          documentId: 'doc-1',
          sourceArtifactId: 'art-src',
          sourceSha256: SHA_A,
          derivativeArtifactId: 'art-deriv',
          issuePlanId: 'plan-1',
          issuePlanVersion: 1,
          catalogRequestDigest: SHA_C,
        },
        materialization: {
          materializationId: 'mat-timeout',
          fileName: 'sample.idml',
          sha256: verified.sha256,
          sizeBytes: verified.sizeBytes,
          device: verified.device,
          inode: verified.inode,
          linkCount: 1,
          workspaceRoot: tmpBase,
          absolutePath: verified.canonicalPath,
        },
        deadlineMs: 5000,
      },
      {
        lockPath: timeoutLockPath,
        spawn: hangingSpawn,
        timeoutMs: 15,
        onLifecycle: (ev) => {
          timeoutEvents.push(ev.state);
        },
      }
    ),
    /deadline|unknown/i
  );
  assert.ok(timeoutEvents.includes('cancellation-requested'));
  assert.ok(timeoutEvents.includes('unknown-outcome'));
  assert.equal((await lstat(timeoutLockPath)).isFile(), true);
  assert.match(await readFile(timeoutLockPath, 'utf8'), /job-synth-timeout/);
});

// ---------------------------------------------------------------------------
// 5. C:FW-0.4.2>FW-2.1.1 — Manuscript Preservation Contract (Milestone C)
// ---------------------------------------------------------------------------

test('C:FW-0.4.2>FW-2.1.1: DOCX parse, editorial ledger, fidelity compiler round-trip & order/version negatives', async () => {
  const docxBuffer = await buildSyntheticDocxBuffer('revisions-and-formatting');
  const article = await parseDocxBuffer(docxBuffer, {
    articleId: 'art-docx-1',
    sourceFileId: 'file-docx-1',
    fileName: 'manuscript.docx',
    isSampleData: true,
  });
  const roundTripped = StructuredArticleSchema.parse(JSON.parse(JSON.stringify(article)));
  assert.equal(roundTripped.schemaVersion, SCHEMA_VERSION);

  const ledger = buildArticleEditorialLedger(roundTripped);
  assert.equal(ledger.format, 'folioweave-editorial-ledger');
  assert.equal(ledger.sourceBlockOrder.length, roundTripped.segments.length);

  // Non-contiguous orderIndex must fail closed
  const brokenArticle = {
    ...roundTripped,
    segments: roundTripped.segments.map((seg, idx) => (idx === 0 ? { ...seg, orderIndex: 5 } : seg)),
  };
  assert.throws(() => buildArticleEditorialLedger(brokenArticle), /not contiguous/);

  // Fidelity compiler IR + LossReport + PlacementPlan round-trip
  const compiled = await compileDocxFidelity(docxBuffer, {
    articleId: 'art-docx-1',
    sourceFileId: 'file-docx-1',
    fileName: 'manuscript.docx',
  });
  assert.equal(DocxFidelityIRSchema.parse(compiled.ir).schemaVersion, SCHEMA_VERSION);
  assert.equal(DocxLossAccountingReportSchema.parse(compiled.lossReport).version, 1);
  const placementPlan = DocxNativePlacementPlanSchema.parse(compiled.placementPlan);
  assert.equal(placementPlan.sourceSha256, compiled.ir.source.sha256);

  // Unsupported version & missing field negatives
  assert.equal(StructuredArticleSchema.safeParse({ ...roundTripped, schemaVersion: '2.0.0' }).success, false);
  const { lossAccounting: _la, ...missingLoss } = roundTripped;
  assert.equal(StructuredArticleSchema.safeParse(missingLoss).success, false);
});

// ---------------------------------------------------------------------------
// 6. C:FW-0.4.2>FW-3.1.1, FW-3.1.2, FW-3.3.1 — Design DNA Corpus & Constraints (Milestone D)
// ---------------------------------------------------------------------------

test('C:FW-0.4.2>FW-3.1.1/3.1.2/3.3.1: DesignEra, ArchetypeLibraryStore, Cross-Era Barrier & Planning Compat', () => {
  const provenance = LayoutProvenanceSchema.parse({
    issueId: 'issue-42',
    issueFileName: 'issue-42.idml',
    sourceSha256: SHA_A,
    spreadId: 'sp-1',
    frameIds: ['tf-1'],
    extractedAt: ISO_NOW,
    reviewLifecycleStatus: 'approved',
  });
  // Offline boundary fails closed even when approved/SHA-shaped strings are supplied
  assert.equal(isVerifiedRealProvenance(provenance), false);
  assert.equal(isVerifiedRealProvenance({ ...provenance, reviewLifecycleStatus: 'sample' }), false);
  assert.equal(LayoutProvenanceSchema.safeParse({ ...provenance, sourceSha256: 'short' }).success, false);

  const era = DesignEraSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    eraId: 'era-2026',
    publicationName: 'FolioReview',
    label: 'Modern Era',
    startIssueNumber: 40,
    endIssueNumber: null,
    issueCount: 3,
    contributingIssueHashes: [SHA_A, SHA_B, SHA_C],
    baselineGeometry: {
      trimWidthMm: 210,
      trimHeightMm: 280,
      defaultColumns: 2,
      defaultMarginsMm: { top: 20, bottom: 24, inside: 18, outside: 18 },
    },
    baselineTypography: {
      primaryBodyFontFamily: 'Source Serif 4',
      primaryBodySizePt: 10,
      primaryLeadingPt: 14,
      primaryHeadlineFontFamily: 'Fraunces',
    },
    archetypeIds: ['arch-1'],
    status: 'active-current',
  });
  assert.equal(era.schemaVersion, '1.0.0');
  assert.equal(DesignEraSchema.safeParse({ ...era, schemaVersion: '2.0.0' }).success, false);

  const drift = StyleDriftReportSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    reportId: 'drift-1',
    fromEraId: 'era-2020',
    toEraId: 'era-2026',
    calculatedAt: ISO_NOW,
    classification: 'compatible-evolution',
    geometricDrift: 0.1,
    typographicDrift: 0.2,
    layoutDrift: 0.15,
    compositeDriftScore: 0.15,
    geometricShift: { pageSizeChanged: false, widthDeltaMm: 0, heightDeltaMm: 0, marginsChanged: false },
    gridShift: { columnCountChanged: false, fromColumns: 2, toColumns: 2, gutterDeltaMm: 0 },
    typographicShift: { bodyFontChanged: false, fromBodyFont: 'Source Serif 4', toBodyFont: 'Source Serif 4', sizeDeltaPt: 0, leadingDeltaPt: 0 },
    warnings: [],
  });
  assert.equal(drift.classification, 'compatible-evolution');

  const archetype = ProvenanceRichLayoutArchetypeSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    archetypeId: 'arch-1',
    designEraId: 'era-2026',
    label: 'Essay Spread',
    granularity: 'spread',
    pageCount: 2,
    contentRole: 'essay',
    provenance,
    grid: { columnCount: 2, baselineGridPt: 14 },
    metrics: { whitespaceRatio: 0.35, wordCapacityEstimate: 1200 },
    typography: { bodyFontFamily: 'Source Serif 4', bodyPointSizePt: 10, bodyLeadingPt: 14, appliedParagraphStyles: ['Body'], appliedCharacterStyles: [] },
    slots: [{ slotId: 'slot-1', role: 'body-flow', isRequired: true, relativeBounds: { top: 0.1, left: 0.1, bottom: 0.9, right: 0.9 } }],
    hardConstraints: { minWords: 400, maxWords: 2000, minImages: 0, maxImages: 2 },
    softConstraints: { optimalWords: 1200, preferredImageOrientation: 'any' },
    status: 'approved',
  });

  // Cross-era contamination barrier
  assert.doesNotThrow(() => assertNoCrossEraContamination('era-2026', archetype));
  assert.throws(
    () => assertNoCrossEraContamination('era-2020', archetype),
    /CROSS_ERA_CONTAMINATION_PREVENTED/
  );

  // Planning compat projection guard
  assert.ok(toOfflinePlanningArchetype(archetype));
  assert.equal(toOfflinePlanningArchetype({ ...archetype, status: 'rejected' }), null);

  // Library round-trip and retrieval schemas
  const store = new ArchetypeLibraryStore('lib-1', 'FolioReview');
  store.registerArchetype(archetype);
  store.registerRule({
    ruleId: 'rule-1',
    designEraId: 'era-2026',
    category: 'typography',
    title: 'Body Leading',
    rationale: 'Consistent baseline',
    enforcement: 'hard',
    predicate: { metricName: 'bodyLeadingPt', operator: 'equals', expectedValue: 14, unit: 'pt' },
    provenance,
    supportCount: 3,
    status: 'approved',
  });
  const json = store.toJSON();
  assert.equal(ArchetypeLibrarySchema.parse(json).archetypes.length, 1);
  assert.equal(ArchetypeLibraryStore.fromJSON(json).getArchetype('arch-1')?.label, 'Essay Spread');
  assert.equal(ArchetypeLibrarySchema.safeParse({ ...json, schemaVersion: '2.0.0' }).success, false);
  // Invalid SynthesizedDesignRule predicate unit fails ArchetypeLibrarySchema
  assert.equal(
    ArchetypeLibrarySchema.safeParse({
      ...json,
      rules: [{ ...json.rules[0]!, predicate: { ...json.rules[0]!.predicate, unit: 'px' } }],
    }).success,
    false
  );

  // IssueCompositionRoleStyleMappingSchema positive & empty-target negative
  assert.equal(
    IssueCompositionRoleStyleMappingSchema.safeParse({ role: 'body', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }).success,
    true
  );
  assert.equal(IssueCompositionRoleStyleMappingSchema.safeParse({ role: 'body' }).success, false);

  const req = ArchetypeRetrievalRequestSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    requestId: 'ret-1',
    targetDesignEraId: 'era-2026',
    editorialContentRole: 'essay',
    manuscriptMetrics: { wordCount: 1100, characterCount: 6500, paragraphCount: 12, imageCount: 1, tableCount: 0, footnoteCount: 0, hasSubtitle: true, hasByline: true },
    editorialPreferences: { targetPageBudget: 2 },
  });
  assert.equal(req.targetDesignEraId, 'era-2026');
  assert.equal(
    ArchetypeRetrievalResultSchema.safeParse({
      status: 'no-match',
      requestId: 'ret-1',
      targetDesignEraId: 'era-2026',
      diagnosticReasons: [{ code: 'NO_ARCHETYPES_IN_ERA', message: 'None found' }],
      closestDisqualifiedCandidates: [],
      recommendedAction: 'Review era',
    }).success,
    true
  );
});

// ---------------------------------------------------------------------------
// 7. C:FW-0.4.2>FW-4.1.1 & C:FW-0.4.2>FW-4.1.2 — Canonical Layout Model (Milestone E)
// ---------------------------------------------------------------------------

test('C:FW-0.4.2>FW-4.1.1 & FW-4.1.2: IDML inspection, story flow, section parity, version conflict, canonical digest & V2 record', async () => {
  const idmlBuffer = await buildSyntheticIdmlBuffer('threaded-story');
  const report = await inspectIdmlBuffer(idmlBuffer, {
    fileId: 'file-idml-1',
    fileName: 'threaded.idml',
    isSampleData: true,
  });
  assert.equal(IdmlInspectionReportSchema.parse(report).previewMode, 'approximate-structural-idml');
  assert.equal(IdmlInspectionReportSchema.safeParse({ ...report, previewMode: 'native-render' }).success, false);

  const flows = analyzeStoryFlows(report);
  assert.ok(flows.length > 0);
  for (const flow of flows) {
    assert.equal(StoryFlowAnalysisSchema.parse(flow).nativeLayoutVerified, false);
  }

  // Cyclic JSON must fail closed in safeParseNativeInspectionEnvelope
  const cyclic: Record<string, unknown> = { schemaVersion: SCHEMA_VERSION };
  cyclic.self = cyclic;
  assert.equal(safeParseNativeInspectionEnvelope(cyclic).success, false);

  // VersionedIssuePlan section parity & optimistic concurrency
  const plan: VersionedIssuePlan = VersionedIssuePlanSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    issueTitle: 'Issue 10',
    issueNumber: '10',
    version: 1,
    updatedAt: ISO_NOW,
    status: 'proposed',
    targetPageBudget: 16,
    sectionConstraints: [
      { sectionId: 'sec-1', sectionLabel: 'Essays', startPageParity: 'recto', lockedStartPage: 1, minPageBudget: 2, maxPageBudget: 6 },
    ],
    articles: [
      {
        articleId: 'art-1',
        position: 1,
        sectionId: 'sec-1',
        sectionLabel: 'Essays',
        archetypeCandidates: ['arch-1'],
        estimatedPages: { min: 2, max: 4, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
    ],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: true,
  });

  // Parity conflict (recto on even page 2) and nativeLayoutVerified: true must fail
  assert.equal(
    VersionedIssuePlanSchema.safeParse({
      ...plan,
      sectionConstraints: [{ sectionId: 'sec-1', sectionLabel: 'Essays', startPageParity: 'recto', lockedStartPage: 2 }],
    }).success,
    false
  );
  assert.equal(VersionedIssuePlanSchema.safeParse({ ...plan, nativeLayoutVerified: true }).success, false);

  const planContext = {
    knownArticleIds: new Set(['art-1']),
    knownArchetypeIds: new Set(['arch-1']),
    inspectedIdmlByFileId: new Map(),
  };
  assert.equal(validateIssuePlanProposal(plan, planContext).valid, true);

  // Stale expectedVersion must fail closed
  assert.throws(
    () => applyIssuePlanUpdate(plan, 99, { issueTitle: 'Updated' }, planContext),
    /VERSION_CONFLICT/
  );
  const updated = applyIssuePlanUpdate(plan, 1, { issueTitle: 'Updated' }, planContext);
  assert.equal(updated.plan.version, 2);

  // Canonical proposal digest stability & IssueCompositionRequest / RecordV2
  const propA = { planId: 'plan-1', version: 1, nested: { b: 2, a: 1 } };
  const propB = { nested: { a: 1, b: 2 }, version: 1, planId: 'plan-1' };
  assert.equal(canonicalizeIssueCompositionProposal(propA), canonicalizeIssueCompositionProposal(propB));
  assert.equal(await digestIssueCompositionProposal(propA), await digestIssueCompositionProposal(propB));
  assert.throws(() => canonicalizeIssueCompositionProposal({ bad: Number.NaN }), /finite/);

  const compReq = IssueCompositionRequestSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    projectId: 'proj-1',
    idmlSourceFileId: 'file-idml-1',
    idmlSourceSha256: SHA_A,
    planId: 'plan-1',
    planVersion: 1,
    mode: 'single',
    articles: [
      {
        articleId: 'art-1',
        docxFileId: 'file-docx-1',
        docxSha256: SHA_B,
        targetStoryId: 'u_active',
        roleStyleMappings: [{ role: 'body', paragraphStyleId: 'ParagraphStyle/Govde_Metin' }],
        blocks: [{ sourceBlockId: 'block-1', orderIndex: 0, role: 'body', preservationStatus: 'preserved' }],
      },
    ],
    idempotencyKey: 'idem-1',
  });
  assert.equal(compReq.mode, 'single');

  const compRecord = IssueCompositionRecordV2Schema.parse({
    schemaVersion: SCHEMA_VERSION,
    compositionId: 'comp-1',
    jobId: 'job-1',
    projectId: 'proj-1',
    planId: 'plan-1',
    planVersion: 1,
    idmlSourceFileId: 'file-idml-1',
    idmlSourceSha256: SHA_A,
    articles: [
      {
        articleId: 'art-1',
        docxFileId: 'file-docx-1',
        docxSha256: SHA_B,
        targetStoryId: 'u_active',
        blocks: [{ sourceBlockId: 'block-1', orderIndex: 0, role: 'body', preservationStatus: 'preserved' }],
      },
    ],
    requestDigest: SHA_C,
    lifecycleStatus: 'completed',
    derivativeArtifactId: 'art-deriv',
    derivativeSha256: SHA_D,
    qcArtifactId: 'art-qc',
    classification: 'structurally-composed',
    warnings: [],
    overset: 'not-measured',
    nativeLayoutVerified: false,
    createdAt: ISO_NOW,
    updatedAt: ISO_NOW,
  });
  assert.equal(isIssueCompositionRecordComplete(compRecord), true);
  assert.equal(
    IssueCompositionRecordV2Schema.safeParse({ ...compRecord, qcArtifactId: undefined }).success,
    false
  );
});

// ---------------------------------------------------------------------------
// 8. C:FW-0.4.2>FW-5.1.1 — QC Rule Taxonomy & Proof Attestation (Milestone F)
// ---------------------------------------------------------------------------

test('C:FW-0.4.2>FW-5.1.1: NativeAuditReport 10 checks, trust gating, ProofAttestation & structural QC', async () => {
  const source = { projectId: 'proj-1', documentId: 'doc-1', artifactId: 'src-1', sha256: SHA_A };
  const derivative = { ...source, artifactId: 'deriv-1', sha256: SHA_B };

  const cleanMeasurements: Record<(typeof NATIVE_AUDIT_REQUIRED_CHECKS)[number], Record<string, unknown>> = {
    'text-overset': { value: false },
    'font-integrity': { value: 'available' },
    'link-integrity': { value: 'linked' },
    'effective-image-resolution': { value: 300, unit: 'dpi', expectedValue: 300 },
    'color-print-compatibility': { value: 'CMYK', unit: 'profile', expectedValue: 'CMYK' },
    'unsupported-constructs': { value: 0, unit: 'count', expectedValue: 0 },
    'story-ledger-consistency': { value: true },
    'source-derivative-identity': { value: true },
    'pdf-export-provenance': { value: 'press-pdf-x4', unit: 'preset', expectedValue: 'press-pdf-x4' },
    'coverage-completeness': { value: 10, unit: 'count', expectedValue: 10 },
  };

  const checks = NATIVE_AUDIT_REQUIRED_CHECKS.map((category) => ({
    checkId: `preflight.${category}`,
    category,
    state: 'pass' as const,
    inspectionProfileVersion: 'print-v1',
    inspectionVersion: 'native-inspector-v1',
    evidence: {
      classification: 'native-observation' as const,
      sourceArtifactId: source.artifactId,
      sourceSha256: source.sha256,
      derivativeArtifactId: derivative.artifactId,
      derivativeSha256: derivative.sha256,
      evidenceArtifactId: `ev-${category}`,
      evidenceSha256: SHA_C,
    },
    measurement: cleanMeasurements[category],
    capabilityState: 'enabled' as const,
    severity: 'info' as const,
    blocking: false,
    findingCount: 0,
    occurrenceIds: [],
    observedCount: 1,
    expectedCount: 1,
    coverage: 'complete' as const,
    requiredCapabilities: [`inspect-${category}`],
    availableCapabilities: [`inspect-${category}`],
  }));

  const auditReport = NativeAuditReportSchema.parse({
    schemaVersion: '1.0.0',
    auditId: 'audit-1',
    createdAt: ISO_NOW,
    source,
    derivative,
    nativeDocumentId: 'native-doc-1',
    inspectionOutcome: 'completed',
    inspectionProfile: { profileId: 'print-v1', version: 'print-v1' },
    inspectionVersion: 'native-inspector-v1',
    humanReview: { status: 'approved', reviewerId: 'rev-1', reviewedOutputSha256: SHA_D },
    checks,
  });

  // Without trust callback, evaluateNativeAuditReport blocks even a schema-valid report
  assert.equal(evaluateNativeAuditReport(auditReport).disposition, 'blocked');
  assert.equal(evaluateNativeAuditReport(auditReport, { verifyNativeEvidence: () => true }).preflightClear, true);

  // Missing required check or contradictory clean value fails schema
  assert.equal(NativeAuditReportSchema.safeParse({ ...auditReport, checks: checks.slice(0, 9) }).success, false);
  assert.equal(
    NativeAuditReportSchema.safeParse({
      ...auditReport,
      checks: checks.map((c) => (c.category === 'text-overset' ? { ...c, measurement: { value: true } } : c)),
    }).success,
    false
  );
  assert.equal(NativeAuditReportSchema.safeParse({ ...auditReport, schemaVersion: '2.0.0' }).success, false);

  // Proof attestation trust gate
  const proofClaim = NativeProofAttestationSchema.parse({
    schemaVersion: '1.0.0',
    attestationId: 'att-1',
    createdAt: ISO_NOW,
    classification: 'native-app-verified',
    projectId: 'proj-1',
    documentId: 'doc-1',
    nativeDocumentId: 'native-doc-1',
    source: { artifactId: 'src-1', sha256: SHA_A, mediaType: 'application/vnd.adobe.indesign-idml-package' },
    derivative: { artifactId: 'deriv-1', sha256: SHA_B, mediaType: 'application/x-indesign' },
    output: { artifactId: 'out-1', sha256: SHA_D, kind: 'pdf' },
    job: { jobId: 'job-1', requestId: 'req-1', state: 'succeeded' },
    renderer: { rendererId: 'adobe-indesign-uxp-bridge', version: '1.0.0' },
    host: { application: 'InDesign', version: '20.0', machineId: 'm-1', evidenceDigest: SHA_C },
    inspectionProfile: { profileId: 'print-v1', version: 'print-v1' },
    exportPreset: { presetId: 'press-pdf-x4', version: '1.0', optionsSha256: SHA_C },
    audit: auditReport,
    humanReview: { status: 'approved', reviewerId: 'rev-1', reviewedAt: ISO_NOW, reviewedOutputSha256: SHA_D },
  });

  // Without host/artifact/audit/human verifiers, claimed native-app-verified is downgraded
  const untrustedProof = await evaluateProofAttestation(proofClaim);
  assert.equal(untrustedProof.verified, false);
  assert.equal(untrustedProof.classification, 'native-produced-unreviewed');

  const trustedProof = await evaluateProofAttestation(proofClaim, {
    verifyHostEvidence: () => true,
    verifyAuditEvidence: () => true,
    verifyArtifactProvenance: () => true,
    verifyHumanReview: () => true,
  });
  assert.equal(trustedProof.verified, true);
  assert.equal(trustedProof.classification, 'native-app-verified');

  // Structural QC rejects empty replacements
  const minimalIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  await assert.rejects(validateIssueCompositionOutput(minimalIdml, minimalIdml, []), /QC_TARGET_STORY_IDS_INVALID/);
});

// ---------------------------------------------------------------------------
// 9. C:FW-0.4.2>FW-5.3.1 — Preserved PR #83 v1.0.0-draft.2 + Alternative B
// ---------------------------------------------------------------------------

test('C:FW-0.4.2>FW-5.3.1: Preserves PR #83 AC01-AC08 & AC11-AC15 manifest/report integrity and orphan policy', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fw-compat-531-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalArtifactStore(root);
  await store.load();

  // AC01-AC02: Valid source and report audit cleanly
  const source = await store.putSource({ projectId: 'proj-1', bytes: Buffer.from('source-bytes') });
  const report = await store.putReport({
    projectId: 'proj-1',
    sourceArtifactId: source.artifactId,
    jobId: 'job-1',
    bytes: Buffer.from('report-bytes'),
  });
  assert.equal(NativeArtifactMetadataSchema.parse(report).schemaVersion, 1);
  assert.deepEqual(await store.audit(), { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] });

  // AC04: Tampered report -> corruptArtifactIds (bytes left unchanged)
  const reportBlob = join(root, 'objects', 'report', `${report.artifactId}.blob`);
  await writeFile(reportBlob, Buffer.from('tampered-report'));
  const afterTamper = await store.audit();
  assert.deepEqual(afterTamper.corruptArtifactIds, [report.artifactId]);
  assert.deepEqual(await readFile(reportBlob), Buffer.from('tampered-report'));

  // AC03: Missing report -> missingArtifactIds
  await unlink(reportBlob);
  const afterMissing = await store.audit();
  assert.deepEqual(afterMissing.missingArtifactIds, [report.artifactId]);

  // AC05/AC08: source and report orphans are enumerated lexicographically and preserved non-destructively on main
  const srcOrphanId = `art_${randomUUID()}`;
  const srcOrphanPath = join(root, 'objects', 'source', `${srcOrphanId}.blob`);
  await writeFile(srcOrphanPath, Buffer.from('orphan-src'));
  const rptOrphanId = `art_${randomUUID()}`;
  const rptOrphanPath = join(root, 'objects', 'report', `${rptOrphanId}.blob`);
  await writeFile(rptOrphanPath, Buffer.from('orphan-rpt'));
  const orphanAudit = await store.audit();
  assert.deepEqual(orphanAudit.orphanFileIds, [srcOrphanId, rptOrphanId].sort());
  assert.deepEqual(await readFile(rptOrphanPath), Buffer.from('orphan-rpt'));

  // AC12: Unsupported manifest version 2 fails closed
  const badRoot = await mkdtemp(join(tmpdir(), 'fw-compat-531-bad-'));
  t.after(() => rm(badRoot, { recursive: true, force: true }));
  await writeFile(join(badRoot, 'artifact-manifest-v1.json'), JSON.stringify({ schemaVersion: 2, artifacts: [] }));
  await assert.rejects(new LocalArtifactStore(badRoot).load());
});

// ---------------------------------------------------------------------------
// 10. C:FW-0.4.2>FW-6.1.1 — Production Corpus & Evaluation Protocol (Milestone G)
// ---------------------------------------------------------------------------

test('C:FW-0.4.2>FW-6.1.1: Production bundle, renderer adapters, and pilot probe lifetime bounds', async () => {
  const project = ProjectRecordSchema.parse({
    projectId: 'proj-1',
    name: 'Test Issue',
    publicationTitle: 'FolioReview',
    createdAt: ISO_NOW,
    isSampleData: true,
  });

  const layoutBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const layoutReport = await inspectIdmlBuffer(layoutBytes, {
    fileId: 'file-idml-1',
    fileName: 'layout.idml',
    isSampleData: true,
  });
  const layoutFile = UploadedFileRecordSchema.parse({
    fileId: 'file-idml-1',
    projectId: project.projectId,
    originalName: 'layout.idml',
    sanitizedName: 'layout.idml',
    kind: 'idml',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    sizeBytes: layoutBytes.byteLength,
    sha256: layoutReport.sha256,
    uploadedAt: ISO_NOW,
    status: 'parsed',
    proofKind: 'approximate-idml-preview',
    isSampleData: true,
  });

  const docxBytes = await buildSyntheticDocxBuffer('simple-article');
  const article = await parseDocxBuffer(docxBytes, {
    articleId: 'art-1',
    sourceFileId: 'file-docx-1',
    fileName: 'article.docx',
    isSampleData: true,
  });
  const plan: VersionedIssuePlan = VersionedIssuePlanSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: project.projectId,
    publicationId: 'pub-1',
    issueTitle: 'Issue 1',
    issueNumber: '1',
    version: 1,
    updatedAt: ISO_NOW,
    status: 'approved',
    targetPageBudget: 8,
    articles: [
      {
        articleId: 'art-1',
        position: 1,
        sectionLabel: 'Essay',
        archetypeCandidates: ['unassigned-archetype'],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
        targetIssueFileId: layoutFile.fileId,
        targetStoryId: layoutReport.stories.find((s) => s.isActive)?.storyId ?? null,
        bindingStatus: 'confirmed',
        locked: false,
        reviewRequired: false,
      },
    ],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: true,
  });

  const output = await buildIssueProductionOutput({
    projectId: project.projectId,
    plan,
    layoutFile,
    layoutBytes,
    layoutReport,
    articles: [article],
    sourceDocxBytesByFileId: new Map([[article.sourceFileId, docxBytes]]),
  });
  assert.equal(output.validationStatus, 'structural');
  assert.equal(output.provenance.nativeLayoutVerified, false);

  // DOCX SHA-256 mismatch must fail closed
  await assert.rejects(
    buildIssueProductionOutput({
      projectId: project.projectId,
      plan,
      layoutFile,
      layoutBytes,
      layoutReport,
      articles: [article],
      sourceDocxBytesByFileId: new Map([[article.sourceFileId, Buffer.from('tampered-docx')]]),
    }),
    /DOCX source hash mismatch/
  );

  // Honest renderer adapter status
  const dryRun = new DryRunStructuralRendererAdapter();
  const dryResult = await dryRun.render({
    projectId: project.projectId,
    issuePlanId: plan.planId,
    designProfileVersion: '1.0.0',
    approvedOperations: [],
    outputDirectoryId: 'out-1',
  });
  assert.equal(dryResult.status, 'structurally-validated');

  const uxp = new AdobeInDesignUxpRendererAdapter();
  const uxpResult = await uxp.render({
    projectId: project.projectId,
    issuePlanId: plan.planId,
    designProfileVersion: '1.0.0',
    approvedOperations: [],
    outputDirectoryId: 'out-1',
  });
  assert.equal(uxpResult.status, 'not-configured');

  // Pilot probe > 5 minutes must reject
  assert.equal(
    PilotProbeRequestSchema.safeParse({
      protocolVersion: 'folio-native-pilot-v1',
      projectId: 'proj-1',
      sourceArtifactId: 'src-1',
      sourceSha256: SHA_A,
      sourceSizeBytes: 100,
      sourceDevice: 1,
      sourceInode: 10,
      derivativeArtifactId: 'deriv-1',
      derivativeSha256: SHA_B,
      derivativeSizeBytes: 100,
      derivativeDevice: 1,
      derivativeInode: 11,
      materializationId: 'mat-1',
      jobId: 'job-1',
      issuePlanId: 'plan-1',
      issuePlanVersion: 1,
      issuePlanDigest: SHA_C,
      expectedPath: '/tmp/fw/deriv.idml',
      expectedProbeSha256: SHA_D,
      requestId: 'req-1',
      sessionId: 'a'.repeat(32),
      nonce: 'b'.repeat(64),
      issuedAt: '2026-12-23T12:00:00.000Z',
      expiresAt: '2026-12-23T12:06:00.000Z',
      probeVersion: '1.0.0',
      capabilities: ['discover-host', 'enumerate-open-documents', 'read-document-identity', 'read-document-state'],
    }).success,
    false
  );
});
