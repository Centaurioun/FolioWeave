import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  options: { now?: () => number } = {}
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-approval-'));
  const storagePath = path.join(directory, 'approvals.json');
  try {
    await run(new LocalApprovalStore(storagePath, options), storagePath);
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

test('legacy approval cannot verify or consume a native-publish scope', async () => {
  await withStore(async (store) => {
    const legacy = await store.create(scope(), 'paired-user-1', future());
    const nativeScope = scope({
      capabilities: ['replace-story-content', 'native-publish'],
      nativePublish: true,
      nativeCompositionId: 'composition-a',
      nativeSourceDocxSha256: 'c'.repeat(64),
      nativeComposedIdmlSha256: 'd'.repeat(64),
      nativeRunId: 'native-run-a',
      nativePdfExportPreset: '[High Quality Print]',
    });
    assert.equal(await store.verify(legacy.approvalId, nativeScope, 'paired-user-1'), false);
    await assert.rejects(store.consume(legacy.approvalId, nativeScope, 'paired-user-1'), /APPROVAL_SCOPE_MISMATCH/);
  });
});

test('native-publish capability cannot appear without an explicit native scope', async () => {
  await withStore(async (store) => {
    await assert.rejects(
      store.create(scope({ capabilities: ['replace-story-content', 'native-publish'] }), 'paired-user-1', future()),
      /INVALID_APPROVAL_NATIVE_PUBLISH_SCOPE/,
    );
  });
});

test('native approval verify and consume bind composition, run, and preset exactly', async () => {
  await withStore(async (store) => {
    const nativeScope = scope({
      capabilities: ['replace-story-content', 'native-publish'],
      nativePublish: true,
      nativeCompositionId: 'composition-a',
      nativeSourceDocxSha256: 'c'.repeat(64),
      nativeComposedIdmlSha256: 'd'.repeat(64),
      nativeRunId: 'native-run-a',
      nativePdfExportPreset: '[High Quality Print]',
    });
    const approval = await store.create(nativeScope, 'paired-user-1', future());
    for (const changed of [
      { nativePublish: false },
      { nativeCompositionId: 'composition-b' },
      { nativeSourceDocxSha256: 'e'.repeat(64) },
      { nativeComposedIdmlSha256: 'f'.repeat(64) },
      { nativeRunId: 'native-run-b' },
      { nativePdfExportPreset: '[Press Quality]' },
    ]) {
      const mismatched = { ...nativeScope, ...changed };
      assert.equal(await store.verify(approval.approvalId, mismatched, 'paired-user-1'), false);
      await assert.rejects(store.consume(approval.approvalId, mismatched, 'paired-user-1'), /APPROVAL_(SCOPE_MISMATCH|NATIVE_PUBLISH_SCOPE)/);
    }
    assert.equal(await store.verify(approval.approvalId, nativeScope, 'paired-user-1'), true);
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
  }, { now: () => nowMs });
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
  }, { now: () => nowMs });
});

test('failed create, revoke, and consume keep memory aligned with the durable snapshot', async () => {
  await withStore(async (_store, storagePath) => {
    const failBeforeCommit = async () => { throw new Error('SIMULATED_WRITE_FAILURE'); };
    const failingCreateStore = new LocalApprovalStore(storagePath, { persistenceHook: failBeforeCommit });
    await assert.rejects(failingCreateStore.create(scope(), 'paired-user-1', future()), /SIMULATED_WRITE_FAILURE/);
    assert.equal(await failingCreateStore.load().then((rows) => rows.length), 0);
    assert.deepEqual(await new LocalApprovalStore(storagePath).load(), []);

    const creator = new LocalApprovalStore(storagePath);
    const approval = await creator.create(scope(), 'paired-user-1', future());
    const failingRevokeStore = new LocalApprovalStore(storagePath, { persistenceHook: failBeforeCommit });
    await assert.rejects(failingRevokeStore.revoke(approval.approvalId, 'paired-user-1'), /SIMULATED_WRITE_FAILURE/);
    assert.equal((await failingRevokeStore.get(approval.approvalId))?.revokedAt, null);
    assert.equal(await failingRevokeStore.verify(approval.approvalId, approval.scope, 'paired-user-1'), true);
    assert.equal(await new LocalApprovalStore(storagePath).verify(approval.approvalId, approval.scope, 'paired-user-1'), true);

    const failingConsumeStore = new LocalApprovalStore(storagePath, { persistenceHook: failBeforeCommit });
    await assert.rejects(failingConsumeStore.consume(approval.approvalId, approval.scope, 'paired-user-1'), /SIMULATED_WRITE_FAILURE/);
    assert.equal((await failingConsumeStore.get(approval.approvalId))?.consumedAt, null);
    assert.equal(await failingConsumeStore.verify(approval.approvalId, approval.scope, 'paired-user-1'), true);
    assert.equal(await new LocalApprovalStore(storagePath).verify(approval.approvalId, approval.scope, 'paired-user-1'), true);
  });
});

test('consume state remains consumed after a post-commit persistence error and restart', async () => {
  await withStore(async (_store, storagePath) => {
    const creator = new LocalApprovalStore(storagePath);
    const approval = await creator.create(scope(), 'paired-user-1', future());
    const failAfterCommit = async (commit: () => Promise<void>) => {
      await commit();
      throw new Error('SIMULATED_POST_COMMIT_FAILURE');
    };
    const failingStore = new LocalApprovalStore(storagePath, { persistenceHook: failAfterCommit });
    await assert.rejects(failingStore.consume(approval.approvalId, approval.scope, 'paired-user-1'), /SIMULATED_POST_COMMIT_FAILURE/);
    assert.ok((await failingStore.get(approval.approvalId))?.consumedAt);
    assert.equal(await failingStore.verify(approval.approvalId, approval.scope, 'paired-user-1'), false);
    assert.equal(await new LocalApprovalStore(storagePath).verify(approval.approvalId, approval.scope, 'paired-user-1'), false);
  });
});

test('create and revoke reconcile post-commit persistence errors with the durable snapshot', async () => {
  await withStore(async (_store, storagePath) => {
    const failAfterCommit = async (commit: () => Promise<void>) => {
      await commit();
      throw new Error('SIMULATED_POST_COMMIT_FAILURE');
    };

    const creatingStore = new LocalApprovalStore(storagePath, { persistenceHook: failAfterCommit });
    await assert.rejects(creatingStore.create(scope(), 'paired-user-1', future()), /SIMULATED_POST_COMMIT_FAILURE/);
    const createdRows = await creatingStore.load();
    assert.equal(createdRows.length, 1);
    const created = createdRows[0]!;
    assert.equal(await new LocalApprovalStore(storagePath).verify(created.approvalId, created.scope, 'paired-user-1'), true);

    const revokingStore = new LocalApprovalStore(storagePath, { persistenceHook: failAfterCommit });
    await assert.rejects(revokingStore.revoke(created.approvalId, 'paired-user-1'), /SIMULATED_POST_COMMIT_FAILURE/);
    assert.ok((await revokingStore.get(created.approvalId))?.revokedAt);
    assert.equal(await revokingStore.verify(created.approvalId, created.scope, 'paired-user-1'), false);
    assert.equal(await new LocalApprovalStore(storagePath).verify(created.approvalId, created.scope, 'paired-user-1'), false);
  });
});

test('unreadable state after an ambiguous write poisons the store until restart', async () => {
  await withStore(async (_store, storagePath) => {
    const corruptAfterCommitFailure = async () => {
      await writeFile(storagePath, '{unreadable', { mode: 0o600 });
      throw new Error('SIMULATED_AMBIGUOUS_WRITE_FAILURE');
    };
    const uncertainStore = new LocalApprovalStore(storagePath, { persistenceHook: corruptAfterCommitFailure });
    await assert.rejects(
      uncertainStore.create(scope(), 'paired-user-1', future()),
      /SIMULATED_AMBIGUOUS_WRITE_FAILURE/
    );
    await assert.rejects(uncertainStore.load(), /APPROVAL_STORE_UNCERTAIN_STATE/);
    await assert.rejects(uncertainStore.get('anything'), /APPROVAL_STORE_UNCERTAIN_STATE/);
    await assert.rejects(
      uncertainStore.verify('anything', scope(), 'paired-user-1'),
      /APPROVAL_STORE_UNCERTAIN_STATE/
    );
    await assert.rejects(
      uncertainStore.create(scope(), 'paired-user-1', future()),
      /APPROVAL_STORE_UNCERTAIN_STATE/
    );
    await assert.rejects(
      uncertainStore.consume('anything', scope(), 'paired-user-1'),
      /APPROVAL_STORE_UNCERTAIN_STATE/
    );
    await assert.rejects(
      new LocalApprovalStore(storagePath).load(),
      /APPROVAL_STORE_CORRUPT_JSON/
    );
  });
});

test('rename-to-directory-sync failures poison revoke and consume and restarted stores refuse replay', async () => {
  await withStore(async (_store, storagePath) => {
    const creator = new LocalApprovalStore(storagePath);
    const revocationApproval = await creator.create(scope(), 'paired-user-1', future());
    const uncertainAfterRename = async () => { throw new Error('SIMULATED_DIRECTORY_SYNC_FAILURE'); };
    const revoker = new LocalApprovalStore(storagePath, { afterRenameHook: uncertainAfterRename });
    await assert.rejects(revoker.revoke(revocationApproval.approvalId, 'paired-user-1'), /SIMULATED_DIRECTORY_SYNC_FAILURE/);
    await assert.rejects(revoker.verify(revocationApproval.approvalId, revocationApproval.scope, 'paired-user-1'), /APPROVAL_STORE_UNCERTAIN_STATE/);
    assert.equal(await new LocalApprovalStore(storagePath).verify(revocationApproval.approvalId, revocationApproval.scope, 'paired-user-1'), false);

    const consumptionApproval = await new LocalApprovalStore(storagePath).create(scope({ operationDigest: 'c'.repeat(64) }), 'paired-user-1', future());
    const consumer = new LocalApprovalStore(storagePath, { afterRenameHook: uncertainAfterRename });
    await assert.rejects(consumer.consume(consumptionApproval.approvalId, consumptionApproval.scope, 'paired-user-1'), /SIMULATED_DIRECTORY_SYNC_FAILURE/);
    await assert.rejects(consumer.verify(consumptionApproval.approvalId, consumptionApproval.scope, 'paired-user-1'), /APPROVAL_STORE_UNCERTAIN_STATE/);
    assert.equal(await new LocalApprovalStore(storagePath).verify(consumptionApproval.approvalId, consumptionApproval.scope, 'paired-user-1'), false);
  });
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
