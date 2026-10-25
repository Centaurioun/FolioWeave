import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { idmlInddLineageScopeDigest } from '../packages/native-bridge/src/idml-indd-lineage.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';

const baseScope = {
  projectId: 'project-1', documentId: 'document-1', sourceSha256: 'a'.repeat(64), documentFingerprint: 'fingerprint-1',
  operationDigest: 'b'.repeat(64), planId: 'plan-1', planVersion: 1, capabilities: ['native-export'],
};
const lineageScope = {
  projectId: 'project-1', sourceArtifactId: 'source-1', sourceSha256: 'a'.repeat(64), sourceSizeBytes: 10,
  sourcePath: '/private/source.idml', sourceDevice: 1, sourceInode: 2, derivativeArtifactId: 'derivative-1',
  derivativeSha256: 'b'.repeat(64), derivativeSizeBytes: 11, materializationId: 'mat_00000000-0000-4000-8000-000000000001',
  materializedPath: '/private/materialized.idml', materializedDevice: 1, materializedInode: 3,
  issuePlanId: 'plan-1', issuePlanVersion: 1, issuePlanDigest: 'c'.repeat(64), operationDigest: 'b'.repeat(64),
  outputArtifactId: 'output-1', outputRoot: '/private/out', outputPath: '/private/out/file.indd',
};

test('approval store preserves legacy scopes and binds optional lineage scope digests exactly', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-lineage-approval-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalApprovalStore(path.join(root, 'approvals.json'), { now: () => Date.parse('2026-10-25T12:00:00Z') });
  const legacy = await store.create(baseScope, 'owner-1', '2026-10-25T12:05:00Z');
  assert.equal(await store.verify(legacy.approvalId, baseScope, 'owner-1'), true);

  const scope: ApprovalScope = { ...baseScope, idmlInddLineageScopeDigest: idmlInddLineageScopeDigest(lineageScope) };
  const approved = await store.create(scope, 'owner-1', '2026-10-25T12:05:00Z');
  assert.equal(await store.verify(approved.approvalId, scope, 'owner-1'), true);
  assert.equal(await store.verify(approved.approvalId, { ...scope, idmlInddLineageScopeDigest: 'd'.repeat(64) }, 'owner-1'), false);
  assert.equal(await store.verify(approved.approvalId, baseScope, 'owner-1'), false);

  const expected = {
    approvalId: approved.approvalId, actorId: 'owner-1', approvedAt: approved.createdAt,
    expiresAt: approved.expiresAt, consumedAt: '2026-10-25T12:00:00.000Z', scope,
  };
  assert.equal(await store.verifyConsumedLineageApproval(expected), false, 'an unconsumed approval cannot validate lineage');
  await store.consume(approved.approvalId, scope, 'owner-1');
  assert.equal(await store.verifyConsumedLineageApproval(expected), true);
  assert.equal(await store.verifyConsumedLineageApproval({ ...expected, scope: { ...scope, capabilities: ['inspect-read-only'] } }), false);
  assert.equal(await store.verifyConsumedLineageApproval({ ...expected, actorId: 'other-owner' }), false);
  assert.equal(await store.verifyConsumedLineageApproval({ ...expected, consumedAt: '2026-10-25T12:00:01.000Z' }), false);
  assert.equal(await store.verifyConsumedLineageApproval({ ...expected, scope: { ...scope, idmlInddLineageScopeDigest: 'd'.repeat(64) } }), false);
  assert.equal(await store.verifyConsumedLineageApproval({ ...expected, scope: { ...scope, documentId: 'other-document' } }), false);
  assert.equal(await store.verifyConsumedLineageApproval({ ...expected, scope: { ...scope, operationDigest: 'f'.repeat(64) } }), false);
  assert.equal(await store.verifyConsumedLineageApproval({ ...expected, scope: { ...scope, planVersion: 2 } }), false);
  assert.equal(await store.verifyConsumedLineageApproval({ ...expected, approvedAt: '2026-10-25T11:59:00.000Z' }), false);
});
