import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { idmlInddLineageScopeDigest } from '../packages/native-bridge/src/idml-indd-lineage.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';

const sha = (letter: string) => letter.repeat(64);
const scope = {
  projectId: 'project-1', sourceArtifactId: 'source-1', sourceSha256: sha('a'), sourceSizeBytes: 100,
  sourcePath: '/private/folio/source.idml', sourceDevice: 10, sourceInode: 11,
  derivativeArtifactId: 'derivative-1', derivativeSha256: sha('b'), derivativeSizeBytes: 200,
  materializationId: 'mat_00000000-0000-4000-8000-000000000001', materializedPath: '/private/folio/materialized/input.idml',
  materializedDevice: 10, materializedInode: 12, issuePlanId: 'plan-1', issuePlanVersion: 7, issuePlanDigest: sha('c'),
  operationDigest: sha('d'), outputArtifactId: 'output-1', outputRoot: '/private/folio/outputs', outputPath: '/private/folio/outputs/issue-1.indd',
};
const currentPlan = () => ({ issuePlanId: scope.issuePlanId, issuePlanVersion: scope.issuePlanVersion, issuePlanDigest: scope.issuePlanDigest });
function snapshot(filePath: string, hash: string, sizeBytes: number, device: number, inode: number, capturedAt: string) {
  return { path: filePath, sha256: hash, sizeBytes, device, inode, linkCount: 1 as const, capturedAt };
}
function lineage(jobId: string) {
  return {
    schemaVersion: 1 as const, classification: 'idml-to-indd-lineage-host-reported-untrusted-v1' as const, jobId, scope,
    approval: { approvalId: 'approval-1', actorId: 'owner-1', scopeDigest: idmlInddLineageScopeDigest(scope), approvedAt: '2026-10-25T11:59:00.000Z', expiresAt: '2026-10-25T12:05:00.000Z', consumedAt: '2026-10-25T11:59:30.000Z' },
    startedAt: '2026-10-25T11:59:40.000Z',
    hostObservation: { classification: 'host-reported-untrusted' as const, host: 'InDesign' as const, hostVersion: '21.6.0', hostDocumentId: 'native-doc-42', openedPath: scope.materializedPath, openedAt: '2026-10-25T11:59:42.000Z', savedAsPath: scope.outputPath, saveObservedAt: '2026-10-25T11:59:50.000Z' },
    integrity: {
      sourceBefore: snapshot(scope.sourcePath, scope.sourceSha256, scope.sourceSizeBytes, scope.sourceDevice, scope.sourceInode, '2026-10-25T11:59:35.000Z'),
      sourceAfter: snapshot(scope.sourcePath, scope.sourceSha256, scope.sourceSizeBytes, scope.sourceDevice, scope.sourceInode, '2026-10-25T11:59:55.000Z'),
      materializedIdmlBefore: snapshot(scope.materializedPath, scope.derivativeSha256, scope.derivativeSizeBytes, scope.materializedDevice, scope.materializedInode, '2026-10-25T11:59:35.000Z'),
      materializedIdmlAfter: snapshot(scope.materializedPath, scope.derivativeSha256, scope.derivativeSizeBytes, scope.materializedDevice, scope.materializedInode, '2026-10-25T11:59:55.000Z'),
      outputBefore: { path: scope.outputPath, exists: false as const, capturedAt: '2026-10-25T11:59:35.000Z' },
      outputAfter: snapshot(scope.outputPath, sha('e'), 300, 10, 13, '2026-10-25T11:59:54.000Z'),
    },
    output: { artifactId: scope.outputArtifactId, path: scope.outputPath, format: 'indd' as const, sha256: sha('e'), sizeBytes: 300 },
  };
}

async function setup(t: test.TestContext, options: ConstructorParameters<typeof NativeJobStore>[1] = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'folio-idml-indd-lineage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new NativeJobStore(root, { now: () => Date.parse('2026-10-25T12:00:00.000Z'), ...options });
  await store.load();
  const job = await store.create({
    projectId: scope.projectId, idempotencyKey: 'request-1', requestDigest: sha('1'), mode: 'mutate',
    documentId: 'document-1', sourceArtifactId: scope.sourceArtifactId, sourceSha256: scope.sourceSha256,
    issuePlanId: scope.issuePlanId, issuePlanVersion: scope.issuePlanVersion, operationDigest: scope.operationDigest,
    approvalId: 'approval-1',
  });
  await store.transition(job.jobId, 'running');
  const succeeded = await store.transition(job.jobId, 'succeeded');
  return { root, store, job: succeeded };
}

test('successful job accepts one lineage event and replay retains the exact untrusted record', async (t) => {
  const { root, store, job } = await setup(t);
  const record = lineage(job.jobId);
  const updated = await store.recordIdmlInddLineage(job.jobId, record, currentPlan());
  assert.deepEqual(updated.idmlInddLineage, record);
  assert.equal(updated.jobVersion, job.jobVersion + 1);
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, record, currentPlan()), /already|immutable|lineage/i);

  const reopened = new NativeJobStore(root, { now: () => Date.parse('2026-10-25T12:00:00.000Z') });
  await reopened.load();
  assert.deepEqual((await reopened.get(job.jobId))?.idmlInddLineage, record);
});

test('lineage event binds job identity and requires a succeeded job', async (t) => {
  const { store, job } = await setup(t);
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, { ...lineage(job.jobId), jobId: 'another-job' }, currentPlan()), /identity|job/i);
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, { ...lineage(job.jobId), scope: { ...scope, sourceSha256: sha('9') } }, currentPlan()), /identity|source/i);
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, lineage(job.jobId), { ...currentPlan(), issuePlanDigest: sha('9') }), /stale-issue-plan/i);

  const running = await store.create({
    projectId: scope.projectId, idempotencyKey: 'request-2', requestDigest: sha('2'), mode: 'mutate',
    documentId: 'document-1', sourceArtifactId: scope.sourceArtifactId, sourceSha256: scope.sourceSha256,
    issuePlanId: scope.issuePlanId, issuePlanVersion: scope.issuePlanVersion, operationDigest: scope.operationDigest,
    approvalId: 'approval-1',
  });
  await store.transition(running.jobId, 'running');
  await assert.rejects(store.recordIdmlInddLineage(running.jobId, lineage(running.jobId), currentPlan()), /succeeded/i);
});

test('journal sync failure never acknowledges lineage durability and poisons further writes', async (t) => {
  let fail = false;
  const { store, job } = await setup(t, { fault: (point) => { if (fail && point === 'journal-sync') throw new Error('injected lineage journal sync failure'); } });
  fail = true;
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, lineage(job.jobId), currentPlan()), /sync failure/i);
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, lineage(job.jobId), currentPlan()), /poison/i);
});

test('stale journal projection cannot append a second lineage sequence', async (t) => {
  const { root, store, job } = await setup(t);
  const stale = new NativeJobStore(root, { now: () => Date.parse('2026-10-25T12:00:00.000Z') });
  await stale.load();
  await store.recordIdmlInddLineage(job.jobId, lineage(job.jobId), currentPlan());
  await assert.rejects(stale.recordIdmlInddLineage(job.jobId, lineage(job.jobId), currentPlan()), /stale|head/i);
});
