import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { idmlInddLineageApprovalScopeDigest, idmlInddLineageScopeDigest } from '../packages/native-bridge/src/idml-indd-lineage.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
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
const approvalScope = {
  projectId: scope.projectId, documentId: 'document-1', sourceSha256: scope.sourceSha256,
  documentFingerprint: 'fingerprint-1', operationDigest: scope.operationDigest,
  planId: scope.issuePlanId, planVersion: scope.issuePlanVersion, capabilities: ['native-export'],
  idmlInddLineageScopeDigest: idmlInddLineageScopeDigest(scope),
};
const currentPlan = () => ({ issuePlanId: scope.issuePlanId, issuePlanVersion: scope.issuePlanVersion, issuePlanDigest: scope.issuePlanDigest });
function snapshot(filePath: string, hash: string, sizeBytes: number, device: number, inode: number, capturedAt: string) {
  return { path: filePath, sha256: hash, sizeBytes, device, inode, linkCount: 1 as const, capturedAt };
}
function lineage(jobId: string, approvalId = 'approval-1') {
  return {
    schemaVersion: 1 as const, classification: 'idml-to-indd-lineage-host-reported-untrusted-v1' as const, jobId, scope,
    approval: { approvalId, actorId: 'owner-1', scope: approvalScope, approvalScopeDigest: idmlInddLineageApprovalScopeDigest(approvalScope), scopeDigest: idmlInddLineageScopeDigest(scope), approvedAt: '2026-10-25T11:59:00.000Z', expiresAt: '2026-10-25T12:05:00.000Z', consumedAt: '2026-10-25T11:59:30.000Z' },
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
  let nowMs = Date.parse('2026-10-25T11:59:00.000Z');
  const approvalStore = new LocalApprovalStore(path.join(root, 'approvals.json'), { now: () => nowMs });
  await approvalStore.load();
  const approval = await approvalStore.create(approvalScope, 'owner-1', '2026-10-25T12:05:00.000Z');
  nowMs = Date.parse('2026-10-25T11:59:30.000Z');
  await approvalStore.consume(approval.approvalId, approvalScope, 'owner-1');
  nowMs = Date.parse('2026-10-25T12:00:00.000Z');
  const store = new NativeJobStore(root, { now: () => Date.parse('2026-10-25T12:00:00.000Z'), ...options });
  await store.load();
  const job = await store.create({
    projectId: scope.projectId, idempotencyKey: 'request-1', requestDigest: sha('1'), mode: 'mutate',
    documentId: 'document-1', sourceArtifactId: scope.sourceArtifactId, sourceSha256: scope.sourceSha256,
    issuePlanId: scope.issuePlanId, issuePlanVersion: scope.issuePlanVersion, operationDigest: scope.operationDigest,
    approvalId: approval.approvalId,
  });
  await store.transition(job.jobId, 'running');
  const succeeded = await store.transition(job.jobId, 'succeeded');
  return { root, store, approvalStore, approval, job: succeeded };
}

test('successful job accepts one lineage event and replay retains the exact untrusted record', async (t) => {
  const { root, store, approvalStore, approval, job } = await setup(t);
  const record = lineage(job.jobId, approval.approvalId);
  const updated = await store.recordIdmlInddLineage(job.jobId, record, currentPlan(), approvalStore);
  assert.deepEqual(updated.idmlInddLineage, record);
  assert.equal(updated.jobVersion, job.jobVersion + 1);
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, record, currentPlan(), approvalStore), /already|immutable|lineage/i);

  const reopened = new NativeJobStore(root, { now: () => Date.parse('2026-10-25T12:00:00.000Z') });
  await reopened.load();
  assert.deepEqual((await reopened.get(job.jobId))?.idmlInddLineage, record);
});

test('lineage attachment refuses approval claims when no persisted approval store is supplied', async (t) => {
  const { store, approval, job } = await setup(t);
  await assert.rejects(
    store.recordIdmlInddLineage(job.jobId, lineage(job.jobId, approval.approvalId), currentPlan()),
    /persisted consumed lineage approval/i,
  );
});

test('lineage approval claims must exactly match a persisted consumed approval', async (t) => {
  const { store, approvalStore, approval, job } = await setup(t);
  const valid = lineage(job.jobId, approval.approvalId);
  const forged = [
    { ...valid, approval: { ...valid.approval, actorId: 'other-owner' } },
    { ...valid, approval: { ...valid.approval, approvedAt: '2026-10-25T11:58:00.000Z' } },
    { ...valid, approval: { ...valid.approval, expiresAt: '2026-10-25T12:06:00.000Z' } },
    { ...valid, approval: { ...valid.approval, consumedAt: '2026-10-25T11:59:31.000Z' } },
    { ...valid, approval: { ...valid.approval, scopeDigest: 'f'.repeat(64) } },
    { ...valid, approval: { ...valid.approval, scope: { ...approvalScope, capabilities: ['inspect-read-only'] } } },
    { ...valid, approval: { ...valid.approval, scope: { ...approvalScope, documentFingerprint: 'other-fingerprint' } } },
  ];
  for (const candidate of forged) {
    await assert.rejects(store.recordIdmlInddLineage(job.jobId, candidate, currentPlan(), approvalStore), /persisted consumed lineage approval|approval-scope-mismatch|approval scope (does not match|digest mismatch)/i);
  }
  assert.equal((await store.get(job.jobId))?.idmlInddLineage, undefined, 'rejected claims must not append a lineage event');
});

test('journal replay rejects a lineage approval scope changed after append', async (t) => {
  const { root, store, approvalStore, approval, job } = await setup(t);
  await store.recordIdmlInddLineage(job.jobId, lineage(job.jobId, approval.approvalId), currentPlan(), approvalStore);
  const journalPath = path.join(root, 'jobs.journal');
  const events = (await readFile(journalPath, 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
  const event = events.at(-1)!;
  event.job.idmlInddLineage.approval.scope.capabilities = ['inspect-read-only'];
  const { digest: _digest, ...body } = event;
  event.digest = createHash('sha256').update(canonicalJson(body)).digest('hex');
  events[events.length - 1] = event;
  await writeFile(journalPath, `${events.map((row) => JSON.stringify(row)).join('\n')}\n`);

  const reopened = new NativeJobStore(root, { now: () => Date.parse('2026-10-25T12:00:00.000Z') });
  await assert.rejects(reopened.load(), /invalid, duplicate or job-unbound IDML-to-INDD lineage event/i);
});

test('lineage event binds job identity and requires a succeeded job', async (t) => {
  const { store, approvalStore, approval, job } = await setup(t);
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, { ...lineage(job.jobId, approval.approvalId), jobId: 'another-job' }, currentPlan(), approvalStore), /identity|job/i);
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, { ...lineage(job.jobId, approval.approvalId), scope: { ...scope, sourceSha256: sha('9') } }, currentPlan(), approvalStore), /identity|source/i);
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, lineage(job.jobId, approval.approvalId), { ...currentPlan(), issuePlanDigest: sha('9') }, approvalStore), /stale-issue-plan/i);

  const running = await store.create({
    projectId: scope.projectId, idempotencyKey: 'request-2', requestDigest: sha('2'), mode: 'mutate',
    documentId: 'document-1', sourceArtifactId: scope.sourceArtifactId, sourceSha256: scope.sourceSha256,
    issuePlanId: scope.issuePlanId, issuePlanVersion: scope.issuePlanVersion, operationDigest: scope.operationDigest,
    approvalId: 'approval-1',
  });
  await store.transition(running.jobId, 'running');
  await assert.rejects(store.recordIdmlInddLineage(running.jobId, lineage(running.jobId, approval.approvalId), currentPlan(), approvalStore), /succeeded/i);
});

test('journal sync failure never acknowledges lineage durability and poisons further writes', async (t) => {
  let fail = false;
  const { store, approvalStore, approval, job } = await setup(t, { fault: (point) => { if (fail && point === 'journal-sync') throw new Error('injected lineage journal sync failure'); } });
  fail = true;
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, lineage(job.jobId, approval.approvalId), currentPlan(), approvalStore), /sync failure/i);
  await assert.rejects(store.recordIdmlInddLineage(job.jobId, lineage(job.jobId, approval.approvalId), currentPlan(), approvalStore), /poison/i);
});

test('stale journal projection cannot append a second lineage sequence', async (t) => {
  const { root, store, approvalStore, approval, job } = await setup(t);
  const stale = new NativeJobStore(root, { now: () => Date.parse('2026-10-25T12:00:00.000Z') });
  await stale.load();
  await store.recordIdmlInddLineage(job.jobId, lineage(job.jobId, approval.approvalId), currentPlan(), approvalStore);
  await assert.rejects(stale.recordIdmlInddLineage(job.jobId, lineage(job.jobId, approval.approvalId), currentPlan(), approvalStore), /stale|head/i);
});

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
