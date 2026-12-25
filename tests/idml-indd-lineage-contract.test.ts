import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IdmlInddLineageRecordSchema } from '../packages/contracts/src/native-authority.ts';
import { idmlInddLineageApprovalScopeDigest, idmlInddLineageScopeDigest, evaluateIdmlInddLineage } from '../packages/native-bridge/src/idml-indd-lineage.ts';

const now = Date.parse('2026-10-25T12:00:00.000Z');
const sha = (letter: string) => letter.repeat(64);

const scope = {
  projectId: 'project-1',
  sourceArtifactId: 'source-1', sourceSha256: sha('a'), sourceSizeBytes: 100,
  sourcePath: '/private/folio/source.idml', sourceDevice: 10, sourceInode: 11,
  derivativeArtifactId: 'derivative-1', derivativeSha256: sha('b'), derivativeSizeBytes: 200,
  materializationId: 'mat_00000000-0000-4000-8000-000000000001',
  materializedPath: '/private/folio/materialized/input.idml', materializedDevice: 10, materializedInode: 12,
  issuePlanId: 'plan-1', issuePlanVersion: 7, issuePlanDigest: sha('c'),
  operationDigest: sha('d'), outputArtifactId: 'output-1',
  outputRoot: '/private/folio/outputs', outputPath: '/private/folio/outputs/issue-1.indd',
};

function snapshot(path: string, hash: string, sizeBytes: number, device: number, inode: number, capturedAt: string) {
  return { path, sha256: hash, sizeBytes, device, inode, linkCount: 1 as const, capturedAt };
}

const approvalScope = {
  projectId: scope.projectId, documentId: 'document-1', sourceSha256: scope.sourceSha256,
  documentFingerprint: 'fingerprint-1', operationDigest: scope.operationDigest,
  planId: scope.issuePlanId, planVersion: scope.issuePlanVersion, capabilities: ['native-export'],
  idmlInddLineageScopeDigest: idmlInddLineageScopeDigest(scope),
};

const record = {
  schemaVersion: 1 as const,
  classification: 'idml-to-indd-lineage-host-reported-untrusted-v1' as const,
  jobId: 'job-1',
  scope,
  approval: {
    approvalId: 'approval-1', actorId: 'owner-1', scope: approvalScope,
    approvalScopeDigest: idmlInddLineageApprovalScopeDigest(approvalScope), scopeDigest: '',
    approvedAt: '2026-10-25T11:59:00.000Z', expiresAt: '2026-10-25T12:05:00.000Z', consumedAt: '2026-10-25T11:59:30.000Z',
  },
  startedAt: '2026-10-25T11:59:40.000Z',
  hostObservation: {
    classification: 'host-reported-untrusted' as const,
    host: 'InDesign' as const, hostVersion: '21.6.0', hostDocumentId: 'native-doc-42',
    openedPath: scope.materializedPath, openedAt: '2026-10-25T11:59:42.000Z',
    savedAsPath: scope.outputPath, saveObservedAt: '2026-10-25T11:59:50.000Z',
  },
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
record.approval.scopeDigest = idmlInddLineageScopeDigest(scope);

const context = {
  now,
  currentIssuePlanId: scope.issuePlanId,
  currentIssuePlanVersion: scope.issuePlanVersion,
  currentIssuePlanDigest: scope.issuePlanDigest,
};

test('strict IDML-to-INDD lineage schema accepts the bounded record and rejects unknown fields', () => {
  assert.equal(IdmlInddLineageRecordSchema.safeParse(record).success, true);
  assert.equal(IdmlInddLineageRecordSchema.safeParse({ ...record, fileBytes: 'must-not-be-carried' }).success, false);
  assert.equal(IdmlInddLineageRecordSchema.safeParse({ ...record, hostObservation: { ...record.hostObservation, sourceBytes: 'forged' } }).success, false);
});

test('valid record remains an untrusted lineage observation with no live or proof capability', () => {
  const result = evaluateIdmlInddLineage(record, context);
  assert.equal(result.status, 'valid-untrusted-lineage');
  assert.equal(result.nativeProofAllowed, false);
  assert.equal(result.liveMutationAllowed, false);
});

test('approval scope digest and current issue-plan binding are exact and freshness checked', () => {
  const wrongApprovalScope = structuredClone(record);
  wrongApprovalScope.scope.outputPath = '/private/folio/outputs/other.indd';
  assert.equal(evaluateIdmlInddLineage(wrongApprovalScope, context).status, 'blocked');

  const stalePlan = evaluateIdmlInddLineage(record, { ...context, currentIssuePlanVersion: 8 });
  assert.equal(stalePlan.status === 'blocked' ? stalePlan.reason : 'unexpected-valid', 'stale-issue-plan');
  const expired = structuredClone(record);
  expired.approval.expiresAt = '2026-10-25T11:59:52.000Z';
  expired.approval.scopeDigest = idmlInddLineageScopeDigest(expired.scope);
  const expiredResult = evaluateIdmlInddLineage(expired, context);
  assert.equal(expiredResult.status === 'blocked' ? expiredResult.reason : 'unexpected-valid', 'approval-expired');
});

test('source and materialized IDML before/after hashes, sizes and filesystem identities must not drift', () => {
  const cases = [
    { integrity: { ...record.integrity, sourceAfter: { ...record.integrity.sourceAfter, sha256: sha('f') } } },
    { integrity: { ...record.integrity, sourceAfter: { ...record.integrity.sourceAfter, sizeBytes: 101 } } },
    { integrity: { ...record.integrity, sourceAfter: { ...record.integrity.sourceAfter, device: 99 } } },
    { integrity: { ...record.integrity, sourceAfter: { ...record.integrity.sourceAfter, inode: 99 } } },
    { integrity: { ...record.integrity, materializedIdmlAfter: { ...record.integrity.materializedIdmlAfter, sha256: sha('f') } } },
    { integrity: { ...record.integrity, materializedIdmlAfter: { ...record.integrity.materializedIdmlAfter, inode: 99 } } },
  ];
  for (const change of cases) assert.equal(evaluateIdmlInddLineage({ ...record, ...change }, context).status, 'blocked');
  assert.equal(evaluateIdmlInddLineage({ ...record, scope: { ...scope, derivativeSha256: sha('f') } }, context).status, 'blocked');
});

test('output must be absent before the operation and unique by artifact, path and filesystem identity', () => {
  const preexisting = evaluateIdmlInddLineage({ ...record, integrity: { ...record.integrity, outputBefore: { ...record.integrity.outputBefore, exists: true } } }, context);
  assert.deepEqual(preexisting, { status: 'blocked', reason: 'output-preexisted', nativeProofAllowed: false, liveMutationAllowed: false });
  assert.equal(evaluateIdmlInddLineage({ ...record, output: { ...record.output, artifactId: scope.sourceArtifactId } }, context).status, 'blocked');
  assert.equal(evaluateIdmlInddLineage({ ...record, integrity: { ...record.integrity, outputAfter: { ...record.integrity.outputAfter, path: scope.materializedPath } } }, context).status, 'blocked');
  assert.equal(evaluateIdmlInddLineage({ ...record, integrity: { ...record.integrity, outputAfter: { ...record.integrity.outputAfter, inode: scope.materializedInode } } }, context).status, 'blocked');
  assert.equal(evaluateIdmlInddLineage({ ...record, integrity: { ...record.integrity, outputAfter: { ...record.integrity.outputAfter, linkCount: 2 } } }, context).status, 'blocked');
  const mismatch = { status: 'blocked', reason: 'output-integrity-mismatch', nativeProofAllowed: false, liveMutationAllowed: false };
  assert.deepEqual(evaluateIdmlInddLineage({ ...record, output: { ...record.output, sha256: sha('f') } }, context), mismatch);
  assert.deepEqual(evaluateIdmlInddLineage({ ...record, output: { ...record.output, sizeBytes: 301 } }, context), mismatch);
  const invalidPathScope = { ...scope, sourcePath: '/private/folio/../source.idml' };
  assert.deepEqual(evaluateIdmlInddLineage({ ...record, scope: invalidPathScope,
    approval: { ...record.approval, scopeDigest: idmlInddLineageScopeDigest(invalidPathScope) } }, context),
    { ...mismatch, reason: 'invalid-paths' });
  const collisionScope = { ...scope, derivativeArtifactId: scope.sourceArtifactId };
  assert.deepEqual(evaluateIdmlInddLineage({ ...record, scope: collisionScope,
    approval: { ...record.approval, scopeDigest: idmlInddLineageScopeDigest(collisionScope) } }, context),
    { ...mismatch, reason: 'output-identity-collision' });
});

test('host path and timestamp claims must match the approved file lineage without gaining trust', () => {
  assert.equal(evaluateIdmlInddLineage({ ...record, hostObservation: { ...record.hostObservation, openedPath: '/other/input.idml' } }, context).status, 'blocked');
  assert.equal(evaluateIdmlInddLineage({ ...record, hostObservation: { ...record.hostObservation, savedAsPath: '/other/output.indd' } }, context).status, 'blocked');
  assert.equal(evaluateIdmlInddLineage({ ...record, startedAt: '2026-10-25T12:06:00.000Z' }, context).status, 'blocked');
});
