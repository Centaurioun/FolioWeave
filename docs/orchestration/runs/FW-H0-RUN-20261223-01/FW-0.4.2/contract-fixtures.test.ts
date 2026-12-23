import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NativeArtifactMetadataSchema, NativeJobRecordSchema, SCHEMA_VERSION, type NativeArtifactMetadata, type NativeInspectionRequest, type VersionedIssuePlan } from '../../../../../packages/contracts/src/index.ts';
import { LocalArtifactStore } from '../../../../../src/server/artifact-store.ts';
import { resolveNativeTarget, type TrustedTargetEvidence } from '../../../../../packages/native-bridge/src/target-resolver.ts';

const metadata = {
  schemaVersion: 1,
  artifactId: 'artifact-synthetic',
  kind: 'source',
  sha256: 'a'.repeat(64),
  sizeBytes: 7,
  createdAt: '2026-12-23T00:00:00.000Z',
  projectId: 'project-synthetic',
  validationStatus: 'unverified',
};

const job = {
  schemaVersion: 1,
  jobId: 'job-synthetic',
  projectId: 'project-synthetic',
  idempotencyKey: 'request-synthetic',
  requestDigest: 'b'.repeat(64),
  mode: 'inspect',
  documentId: 'document-synthetic',
  sourceArtifactId: 'artifact-synthetic',
  sourceSha256: 'a'.repeat(64),
  issuePlanId: 'plan-synthetic',
  issuePlanVersion: 1,
  state: 'queued',
  jobVersion: 1,
  createdAt: '2026-12-23T00:00:00.000Z',
  updatedAt: '2026-12-23T00:00:00.000Z',
};

test('artifact metadata: valid payload and serialized round-trip', () => {
  const parsed = NativeArtifactMetadataSchema.parse(metadata);
  assert.deepEqual(NativeArtifactMetadataSchema.parse(JSON.parse(JSON.stringify(parsed))), parsed);
});

test('artifact metadata: missing required field is rejected', () => {
  const { sha256: _sha256, ...missing } = metadata;
  assert.equal(NativeArtifactMetadataSchema.safeParse(missing).success, false);
});

test('artifact metadata: wrong field type and unsupported version are rejected', () => {
  assert.equal(NativeArtifactMetadataSchema.safeParse({ ...metadata, sizeBytes: '7' }).success, false);
  assert.equal(NativeArtifactMetadataSchema.safeParse({ ...metadata, schemaVersion: 2 }).success, false);
});

test('native job: valid payload and missing/type/version negatives', () => {
  assert.equal(NativeJobRecordSchema.parse(job).jobId, 'job-synthetic');
  const { projectId: _projectId, ...missing } = job;
  assert.equal(NativeJobRecordSchema.safeParse(missing).success, false);
  assert.equal(NativeJobRecordSchema.safeParse({ ...job, issuePlanVersion: '1' }).success, false);
  assert.equal(NativeJobRecordSchema.safeParse({ ...job, schemaVersion: 2 }).success, false);
});

test('native target consumer rejects evidence bound to another project', async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'fw-042-target-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceBytes = Buffer.from('synthetic source');
  const derivativeBytes = Buffer.from('synthetic derivative');
  const sourcePath = join(root, 'source.idml');
  const derivativePath = join(root, 'derivative.idml');
  await writeFile(sourcePath, sourceBytes);
  await writeFile(derivativePath, derivativeBytes);
  const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const projectId = 'project-synthetic';
  const source: NativeArtifactMetadata = {
    schemaVersion: 1, artifactId: 'source-synthetic', kind: 'source', sha256: digest(sourceBytes),
    sizeBytes: sourceBytes.byteLength, createdAt: '2026-12-23T00:00:00.000Z', projectId,
    validationStatus: 'unverified', cleanupEligible: false,
  };
  const derivative: TrustedTargetEvidence['derivative'] = {
    schemaVersion: 1, artifactId: 'derivative-synthetic', kind: 'derivative', sha256: digest(derivativeBytes),
    sizeBytes: derivativeBytes.byteLength, createdAt: '2026-12-23T00:00:00.000Z', projectId,
    validationStatus: 'unverified', cleanupEligible: false,
    sourceArtifactId: source.artifactId, jobId: 'job-synthetic', canonicalPath: derivativePath, nativeEligible: true,
  };
  const request: NativeInspectionRequest = {
    schemaVersion: SCHEMA_VERSION, projectId: 'different-project', sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256, derivativeArtifactId: derivative.artifactId, derivativeSha256: derivative.sha256,
    expectedIssuePlanId: 'plan-synthetic', expectedIssuePlanVersion: 1, requestId: 'request-synthetic',
    opaqueTargetId: 'opaque-synthetic', nativeDocumentId: 'document-synthetic', mode: 'inspect',
    capabilities: ['inspect-geometry'],
  };
  const issuePlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION, planId: 'plan-synthetic', projectId, publicationId: 'publication-synthetic',
    issueTitle: 'Synthetic', issueNumber: '1', version: 1, updatedAt: '2026-12-23T00:00:00.000Z',
    status: 'proposed', targetPageBudget: 1, articles: [], createdBy: 'user-authored',
    nativeLayoutVerified: false, isSampleData: true,
  };
  const evidence: TrustedTargetEvidence = {
    projectId, source, sourceCanonicalPath: sourcePath, derivative,
    issuePlan,
    documents: [{ documentId: 'document-synthetic', canonicalPath: derivativePath, state: 'open-saved', opaqueTargetId: 'opaque-synthetic' }],
  };
  const result = await resolveNativeTarget(request, evidence);
  assert.equal('code' in result ? result.code : undefined, 'IDENTITY_MISMATCH');
});

test('artifact store persists bytes and metadata across reload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fw-042-contract-'));
  try {
    const bytes = Buffer.from('synthetic-source');
    const first = new LocalArtifactStore(root);
    await first.load();
    const written = await first.putSource({ projectId: 'project-synthetic', bytes });

    const reopened = new LocalArtifactStore(root);
    await reopened.load();
    const listed = (await reopened.list()).find((item) => item.artifactId === written.artifactId);
    assert.ok(listed);
    assert.deepEqual(await reopened.read(written.artifactId), bytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
