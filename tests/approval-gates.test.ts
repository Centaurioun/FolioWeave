import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { LocalApprovalStore } from '../src/server/approval-store.ts';

const future = (seconds = 300) => new Date(Date.now() + seconds * 1000).toISOString();
const scope = (overrides: Record<string, unknown> = {}) => ({
  projectId: 'project-a',
  documentId: 'file-a',
  sourceSha256: 'a'.repeat(64),
  documentFingerprint: 'fp-a',
  operationDigest: 'b'.repeat(64),
  planId: 'plan-a',
  planVersion: 3,
  capabilities: ['replace-story-content'],
  ...overrides,
});

async function withStore(
  run: (store: LocalApprovalStore, storagePath: string) => Promise<void>,
  now?: () => number
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-approval-'));
  const storagePath = path.join(directory, 'approvals.json');
  try {
    await run(new LocalApprovalStore(storagePath, { now }), storagePath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('new store starts empty and caller supplies verified actor identity', async () => {
  await withStore(async (store) => {
    assert.deepEqual(await store.load(), []);
    const record = await store.create(scope(), 'verified-local-user', future());
    assert.equal(record.actorId, 'verified-local-user');
    assert.equal(record.revokedAt, null);
    assert.equal(record.consumedAt, null);
  });
});

test('approval survives store reconstruction and binds the complete scope', async () => {
  await withStore(async (store, storagePath) => {
    const approval = await store.create(scope(), 'paired-user-1', future());
    const restarted = new LocalApprovalStore(storagePath);
    const restored = await restarted.get(approval.approvalId);
    assert.deepEqual(restored, approval);
  });
});

test('verify is read-only and refuses each invalid approval condition', async () => {
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  await withStore(async (store) => {
    const expected = scope();
    const approval = await store.create(expected, 'paired-user-1', new Date(nowMs + 1000).toISOString());
    assert.equal(await store.verify(approval.approvalId, expected, 'paired-user-1'), true);
    assert.equal((await store.get(approval.approvalId))?.consumedAt, null, 'verify must not consume');
    assert.equal(await store.verify('missing-approval', expected, 'paired-user-1'), false);
    assert.equal(await store.verify(approval.approvalId, expected, 'other-user'), false);
    assert.equal(await store.verify(approval.approvalId, scope({ planVersion: 4 }), 'paired-user-1'), false);

    const revoked = await store.create(scope({ operationDigest: 'd'.repeat(64) }), 'paired-user-1', new Date(nowMs + 5000).toISOString());
    await store.revoke(revoked.approvalId, 'paired-user-1');
    assert.equal(await store.verify(revoked.approvalId, scope({ operationDigest: 'd'.repeat(64) }), 'paired-user-1'), false);

    const consumed = await store.create(scope({ operationDigest: 'e'.repeat(64) }), 'paired-user-1', new Date(nowMs + 5000).toISOString());
    await store.consume(consumed.approvalId, scope({ operationDigest: 'e'.repeat(64) }), 'paired-user-1');
    assert.equal(await store.verify(consumed.approvalId, scope({ operationDigest: 'e'.repeat(64) }), 'paired-user-1'), false);

    const expiresAt = new Date(nowMs + 1000).toISOString();
    const expiring = await store.create(scope({ operationDigest: 'f'.repeat(64) }), 'paired-user-1', expiresAt);
    nowMs += 1000;
    assert.equal(await store.verify(expiring.approvalId, scope({ operationDigest: 'f'.repeat(64) }), 'paired-user-1'), false);
  }, () => nowMs);
});

test('consume requires exact scope and actor, then rejects replay', async () => {
  await withStore(async (store) => {
    const approval = await store.create(scope(), 'paired-user-1', future());
    await assert.rejects(
      store.consume(approval.approvalId, scope({ sourceSha256: 'c'.repeat(64) }), 'paired-user-1'),
      /SCOPE_MISMATCH/
    );
    await assert.rejects(
      store.consume(approval.approvalId, scope(), 'different-user'),
      /ACTOR_MISMATCH/
    );
    const consumed = await store.consume(approval.approvalId, scope(), 'paired-user-1');
    assert.ok(consumed.consumedAt);
    await assert.rejects(
      store.consume(approval.approvalId, scope(), 'paired-user-1'),
      /ALREADY_CONSUMED/
    );
  });
});

test('expiry is enforced at the exact deadline and revoked approvals cannot be consumed', async () => {
  let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
  await withStore(async (store) => {
    const expiry = new Date(nowMs + 1000).toISOString();
    const expired = await store.create(scope(), 'paired-user-1', expiry);
    nowMs += 1000;
    await assert.rejects(
      store.consume(expired.approvalId, scope(), 'paired-user-1'),
      /EXPIRED/
    );
    const revoked = await store.create(scope({ operationDigest: 'd'.repeat(64) }), 'paired-user-1', new Date(nowMs + 60_000).toISOString());
    await store.revoke(revoked.approvalId, 'paired-user-1');
    await assert.rejects(
      store.consume(revoked.approvalId, scope({ operationDigest: 'd'.repeat(64) }), 'paired-user-1'),
      /REVOKED/
    );
  }, () => nowMs);
});

test('corrupt or unsupported approval state fails closed', async () => {
  await withStore(async (_store, storagePath) => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(storagePath, '{not-json', { mode: 0o600 });
    const restarted = new LocalApprovalStore(storagePath);
    await assert.rejects(restarted.load(), /corrupt|invalid/i);
    await assert.rejects(restarted.create(scope(), 'paired-user-1', future()), /corrupt|invalid/i);
  });
});

test('approval store refuses an existing file with group or world permissions', async () => {
  await withStore(async (_store, storagePath) => {
    const { chmod, writeFile } = await import('node:fs/promises');
    await writeFile(storagePath, JSON.stringify({ schemaVersion: 1, records: [] }), { mode: 0o600 });
    await chmod(storagePath, 0o644);
    await assert.rejects(new LocalApprovalStore(storagePath).load(), /PERMISSIONS_TOO_BROAD/);
  });
});

test('invalid scopes and missing caller identity are refused', async () => {
  await withStore(async (store) => {
    await assert.rejects(store.create(scope({ capabilities: [] }), 'paired-user-1', future()));
    await assert.rejects(store.create(scope(), '  ', future()));
    await assert.rejects(store.create(scope({ operationDigest: 'not-a-digest' }), 'paired-user-1', future()));
  });
});
