import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { SCHEMA_VERSION, type ProjectRecord, type UploadedFileRecord } from '../packages/contracts/src/common.ts';
import type { VersionedIssuePlan } from '../packages/contracts/src/issue-plan.ts';
import type { NativeArtifactMetadata, NativeJobRecord } from '../packages/contracts/src/native-authority.ts';
import { TrustedNativeCatalog, type CatalogArtifactAccess, type CatalogJobAccess } from '../src/server/trusted-native-catalog.ts';

const bytes = Buffer.from('synthetic IDML bytes');
const sha = createHash('sha256').update(bytes).digest('hex');
const project: ProjectRecord = { projectId: 'project-1', name: 'Synthetic', publicationTitle: 'Synthetic', createdAt: '2026-10-24T00:00:00.000Z', isSampleData: true };
const file: UploadedFileRecord = { fileId: 'file-1', projectId: project.projectId, originalName: 'synthetic.idml', sanitizedName: 'synthetic.idml', kind: 'idml', mimeType: 'application/zip', sizeBytes: bytes.length, sha256: sha, uploadedAt: '2026-10-24T00:00:00.000Z', status: 'parsed', proofKind: 'approximate-idml-preview', isSampleData: true };
const plan: VersionedIssuePlan = { schemaVersion: SCHEMA_VERSION, planId: 'plan-1', projectId: project.projectId, publicationId: 'pub-1', issueTitle: 'Synthetic', issueNumber: '1', version: 2, updatedAt: '2026-10-24T00:00:00.000Z', status: 'proposed', targetPageBudget: 1, articles: [], createdBy: 'sample-seed', nativeLayoutVerified: false, isSampleData: true };
const source: NativeArtifactMetadata = { schemaVersion: 1, artifactId: 'art_00000000-0000-4000-8000-000000000001', kind: 'source', sha256: sha, sizeBytes: bytes.length, createdAt: '2026-10-24T00:00:00.000Z', projectId: project.projectId, validationStatus: 'structural', cleanupState: 'active', cleanupEligible: false };

function fixture(overrides: { currentPlan?: VersionedIssuePlan | null; files?: UploadedFileRecord[]; artifacts?: NativeArtifactMetadata[]; jobs?: NativeJobRecord[]; onLookup?: (count: number) => VersionedIssuePlan | null } = {}) {
  const current = { plan: overrides.currentPlan === undefined ? plan : overrides.currentPlan, files: overrides.files ?? [file] };
  let dispatches = 0;
  let lookups = 0;
  const artifacts: CatalogArtifactAccess = {
    async list() { return overrides.artifacts ?? [source]; },
    async get(id) { return (overrides.artifacts ?? [source]).find((item) => item.artifactId === id) ?? null; },
    async read(id) { assert.equal(id, source.artifactId); return Buffer.from(bytes); },
  };
  const jobs: CatalogJobAccess = {
    async findIdempotent(projectId, idempotencyKey) { return (overrides.jobs ?? []).find((job) => job.projectId === projectId && job.idempotencyKey === idempotencyKey) ?? null; },
    async get(id) { return (overrides.jobs ?? []).find((job) => job.jobId === id) ?? null; },
  };
  const catalog = new TrustedNativeCatalog({
    artifacts, jobs,
    lookupCurrent: async (projectId) => { lookups += 1; const selectedPlan = overrides.onLookup ? overrides.onLookup(lookups) : current.plan; return projectId === project.projectId && selectedPlan ? { project, files: current.files, plans: [selectedPlan] } : null; },
    dispatch: async () => { dispatches += 1; return { worker: 'mock' }; },
  });
  return { catalog, current, dispatchCount: () => dispatches };
}

const request = { projectId: project.projectId, fileId: file.fileId, sourceArtifactId: source.artifactId, issuePlanId: plan.planId, expectedIssuePlanVersion: plan.version, idempotencyKey: 'readiness-1' };

test('catalog resolves application-owned source and plan authority before synthetic dispatch', async () => {
  const f = fixture();
  const result = await f.catalog.dispatch(request);
  assert.equal(f.dispatchCount(), 1);
  assert.equal(result.nativeInspectionAvailable, false);
  assert.equal(result.nativeMutationEnabled, false);
  assert.equal(result.sourceSha256, sha);
});

test('stale, missing and ambiguous project state refuse with zero dispatches', async () => {
  for (const f of [
    fixture({ currentPlan: { ...plan, version: 3 } }),
    fixture({ currentPlan: null }),
    fixture({ files: [file, { ...file, fileId: 'file-2' }] }),
    fixture({ artifacts: [source, { ...source, artifactId: 'art_00000000-0000-4000-8000-000000000002' }] }),
  ]) {
    await assert.rejects(f.catalog.dispatch(request));
    assert.equal(f.dispatchCount(), 0);
  }
});

test('caller supplied path or evidence fields are rejected before dispatch', async () => {
  const f = fixture();
  await assert.rejects(f.catalog.dispatch({ ...request, path: '/tmp/evil.idml' } as never));
  await assert.rejects(f.catalog.dispatch({ ...request, evidence: { verified: true } } as never));
  assert.equal(f.dispatchCount(), 0);
});

test('plan changes between resolution and dispatch fail closed', async () => {
  const f = fixture({ onLookup: (count) => count === 1 ? plan : { ...plan, issueTitle: 'Changed after resolution' } });
  await assert.rejects(f.catalog.dispatch(request));
  assert.equal(f.dispatchCount(), 0);
});

test('a replayed idempotency key returns existing state with zero dispatches', async () => {
  const first = fixture();
  const digest = (await first.catalog.resolve(request)).requestDigest;
  const existing = { jobId: 'job-1', requestDigest: digest, state: 'queued', jobVersion: 1, projectId: request.projectId,
    idempotencyKey: request.idempotencyKey, sourceArtifactId: request.sourceArtifactId, issuePlanId: request.issuePlanId,
    issuePlanVersion: request.expectedIssuePlanVersion, mode: 'inspect' } as NativeJobRecord;
  const f = fixture({ jobs: [existing] });
  const replay = await f.catalog.dispatch(request);
  assert.equal(replay.status, 'existing-job');
  assert.equal(replay.job?.jobId, existing.jobId);
  assert.equal(f.dispatchCount(), 0);
});
