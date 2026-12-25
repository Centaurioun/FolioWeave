import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeJobRecordSchema, NativeJobStateSchema, isAllowedNativeJobTransition } from '../packages/contracts/src/native-authority.ts';

const record = {
  schemaVersion: 1,
  jobId: 'job-1',
  projectId: 'project-1',
  idempotencyKey: 'request-1',
  requestDigest: 'a'.repeat(64),
  mode: 'inspect',
  documentId: 'document-1',
  sourceArtifactId: 'source-1',
  sourceSha256: 'b'.repeat(64),
  issuePlanId: 'plan-1',
  issuePlanVersion: 2,
  state: 'queued',
  jobVersion: 1,
  createdAt: '2026-10-24T00:00:00.000Z',
  updatedAt: '2026-10-24T00:00:00.000Z',
};

test('native job schema accepts bounded, versioned job records and rejects unknown fields', () => {
  assert.equal(NativeJobRecordSchema.parse(record).jobId, 'job-1');
  assert.equal(NativeJobRecordSchema.safeParse({ ...record, untrustedPath: '/tmp/x' }).success, false);
  assert.equal(NativeJobRecordSchema.safeParse({ ...record, sourceSha256: 'not-a-digest' }).success, false);
  assert.equal(NativeJobRecordSchema.safeParse({ ...record, issuePlanVersion: 0 }).success, false);
});

test('native job states accept only declared states and transition rules fail closed', () => {
  assert.equal(NativeJobStateSchema.parse('reconciliation-required'), 'reconciliation-required');
  assert.equal(NativeJobStateSchema.safeParse('cancelled').success, false);
  assert.equal(isAllowedNativeJobTransition('queued', 'running'), true);
  assert.equal(isAllowedNativeJobTransition('running', 'succeeded'), true);
  assert.equal(isAllowedNativeJobTransition('running', 'queued'), false);
  assert.equal(isAllowedNativeJobTransition('succeeded', 'running'), false);
});
