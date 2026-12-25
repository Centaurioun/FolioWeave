import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { NativeJobStore, IdempotencyConflictError } from '../src/server/native-job-store.ts';
import { consumeTrustedResolvedNativeTarget } from '../packages/native-bridge/src/target-resolver.ts';

const digest = (character: string) => character.repeat(64);
const pairingSecret = 'synthetic-fixture-secret-with-32-bytes-minimum';
const scope = () => ({
  projectId: 'project-synthetic',
  documentId: 'document-synthetic',
  sourceSha256: digest('a'),
  documentFingerprint: 'fingerprint-synthetic-v1',
  operationDigest: digest('b'),
  planId: 'plan-synthetic',
  planVersion: 1,
  capabilities: ['replace-story-content'],
});

async function approvalFixture(t: test.TestContext, now: { value: number }) {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-authority-threat-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalApprovalStore(path.join(root, 'approvals.json'), { now: () => now.value });
  await store.load();
  const record = await store.create(scope(), 'actor-synthetic', new Date(now.value + 60_000).toISOString());
  return { store, record };
}

test('FW-1.1.2 current component case: pairing is disabled without any configured secret', () => {
  const pairing = new LocalPairing(undefined, { now: () => 1_000 });
  assert.equal(pairing.enabled, false);
  assert.equal(pairing.pair(pairingSecret), null);
});

test('FW-1.1.2 current component case: configured invalid-length secret fails closed', () => {
  const pairing = new LocalPairing('short-synthetic-secret', { now: () => 1_000 });
  assert.equal(pairing.enabled, false);
  assert.equal(pairing.pair('short-synthetic-secret'), null);
});

test('FW-1.1.2 historical fixture TN02: incorrect pairing secret does not issue a session', () => {
  const pairing = new LocalPairing(pairingSecret, { now: () => 1_000 });
  assert.equal(pairing.pair('wrong-synthetic-secret'), null);
});

test('FW-1.1.2 historical fixture TN03: unknown session token cannot authenticate', () => {
  const pairing = new LocalPairing(pairingSecret, { now: () => 1_000 });
  assert.equal(pairing.authenticate('forged-session-token'), null);
});

test('FW-1.1.2 historical fixture TN04: expired paired session is rejected', () => {
  let now = 1_000;
  const pairing = new LocalPairing(pairingSecret, { now: () => now, sessionTtlMs: 100 });
  const paired = pairing.pair(pairingSecret);
  assert.ok(paired);
  now = 1_100;
  assert.equal(pairing.authenticate(paired.sessionToken), null);
});

test('FW-1.1.2 historical fixture TN05: approval cannot be verified by a different actor', async (t) => {
  const now = { value: 1_700_000_000_000 };
  const { store, record } = await approvalFixture(t, now);
  assert.equal(await store.verify(record.approvalId, scope(), 'other-actor'), false);
});

test('FW-1.1.2 historical fixture TN06: approval scope mismatch is rejected', async (t) => {
  const now = { value: 1_700_000_000_000 };
  const { store, record } = await approvalFixture(t, now);
  assert.equal(await store.verify(record.approvalId, { ...scope(), operationDigest: digest('c') }, 'actor-synthetic'), false);
});

test('FW-1.1.2 historical fixture TN07: expired approval cannot be verified or consumed', async (t) => {
  const now = { value: 1_700_000_000_000 };
  const { store, record } = await approvalFixture(t, now);
  now.value += 60_000;
  assert.equal(await store.verify(record.approvalId, scope(), 'actor-synthetic'), false);
  await assert.rejects(store.consume(record.approvalId, scope(), 'actor-synthetic'), /APPROVAL_EXPIRED/);
});

test('FW-1.1.2 historical fixture TN08: revoked approval cannot be verified or consumed', async (t) => {
  const now = { value: 1_700_000_000_000 };
  const { store, record } = await approvalFixture(t, now);
  await store.revoke(record.approvalId, 'actor-synthetic');
  assert.equal(await store.verify(record.approvalId, scope(), 'actor-synthetic'), false);
  await assert.rejects(store.consume(record.approvalId, scope(), 'actor-synthetic'), /APPROVAL_REVOKED/);
});

test('FW-1.1.2 historical fixture TN09: consumed approval cannot be consumed a second time', async (t) => {
  const now = { value: 1_700_000_000_000 };
  const { store, record } = await approvalFixture(t, now);
  const consumed = await store.consume(record.approvalId, scope(), 'actor-synthetic');
  assert.ok(consumed.consumedAt);
  await assert.rejects(store.consume(record.approvalId, scope(), 'actor-synthetic'), /APPROVAL_ALREADY_CONSUMED/);
});

test('FW-1.1.2 historical fixture TN10: job idempotency key rejects a different request digest', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-job-threat-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jobs = new NativeJobStore(root);
  await jobs.load();
  const input = {
    projectId: 'project-synthetic', idempotencyKey: 'same-key', requestDigest: digest('c'), mode: 'inspect' as const,
    documentId: 'document-synthetic', sourceArtifactId: 'artifact-synthetic', sourceSha256: digest('a'),
    issuePlanId: 'plan-synthetic', issuePlanVersion: 1,
  };
  await jobs.create(input);
  await assert.rejects(jobs.create({ ...input, requestDigest: digest('d') }), (error: unknown) => error instanceof IdempotencyConflictError);
});

test('FW-1.1.2 historical fixture TN11: malformed approval scope is rejected by the production store', async (t) => {
  const now = { value: 1_700_000_000_000 };
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-scope-threat-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new LocalApprovalStore(path.join(root, 'approvals.json'), { now: () => now.value });
  await store.load();
  await assert.rejects(store.create({ ...scope(), sourceSha256: 'not-a-sha256' }, 'actor-synthetic', new Date(now.value + 60_000).toISOString()), /INVALID_APPROVAL_SOURCESHA256/);
});

test('FW-1.1.2 historical fixture TN12: plain object cannot be consumed as a trusted resolved target capability', () => {
  assert.equal(consumeTrustedResolvedNativeTarget({ request: {}, target: {} }), false);
});

test('FW-1.1.2 positive control: valid pairing session authenticates until expiry', () => {
  const pairing = new LocalPairing(pairingSecret, { now: () => 1_000, sessionTtlMs: 100 });
  const paired = pairing.pair(pairingSecret);
  assert.ok(paired);
  assert.equal(pairing.authenticate(paired.sessionToken)?.actorId, paired.identity.actorId);
});

test('FW-1.1.2 positive control: exact-scope approval verifies and is consumed once', async (t) => {
  const now = { value: 1_700_000_000_000 };
  const { store, record } = await approvalFixture(t, now);
  assert.equal(await store.verify(record.approvalId, scope(), 'actor-synthetic'), true);
  assert.ok((await store.consume(record.approvalId, scope(), 'actor-synthetic')).consumedAt);
});

test('FW-1.1.2 positive control: same job idempotency key and digest returns the original record', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-job-positive-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const jobs = new NativeJobStore(root);
  await jobs.load();
  const input = {
    projectId: 'project-synthetic', idempotencyKey: 'same-key', requestDigest: digest('e'), mode: 'inspect' as const,
    documentId: 'document-synthetic', sourceArtifactId: 'artifact-synthetic', sourceSha256: digest('a'),
    issuePlanId: 'plan-synthetic', issuePlanVersion: 1,
  };
  const first = await jobs.create(input);
  const retry = await jobs.create(input);
  assert.equal(retry.jobId, first.jobId);
  assert.equal(retry.state, 'queued');
});
