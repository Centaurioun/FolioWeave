import assert from 'node:assert/strict';
import { lstat, mkdtemp, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HOST_DISCOVERY_CLASSIFICATION } from '../packages/native-bridge/src/host-discovery-protocol.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { NativeChannelSessionManager } from '../src/server/native-channel-session.ts';
import { acquireProjectWriterLease, getLeaseWriterFenceToken } from '../src/server/writer-authority.ts';

async function setup(t: import('node:test').TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-discovery-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'journal.json'); let now = Date.now();
  const store = new NativeDiscoverySessionStore(file, { enabled: true, now: () => now }); await store.load();
  return { file, store, now: () => now, advance: (ms: number) => { now += ms; } };
}
function body(ticket: { protocolVersion: string; capability: string; sessionId: string; requestId: string; issuedAt: string }) {
  return Buffer.from(JSON.stringify({ protocolVersion: ticket.protocolVersion, capability: ticket.capability, classification: HOST_DISCOVERY_CLASSIFICATION,
    sessionId: ticket.sessionId, requestId: ticket.requestId, capturedAt: ticket.issuedAt, host: { name: 'InDesign', version: '21.0.0' },
    uxpRuntimeVersion: '8.0.0', openDocumentCount: 0, transportOutcome: 'request-sent',
    evidenceLimits: ['Host and runtime values are untrusted claims.', 'Native document inspection was not performed.', 'Native proof is not available.'] }));
}
test('discovery credential is digest-only and one-use', async (t) => {
  const f = await setup(t); const ticket = await f.store.activate('21.0.0', '8.0.0');
  const journal = await readFile(f.file, 'utf8'); assert.ok(!journal.includes(ticket.credential)); assert.ok(journal.includes('credentialDigest'));
  assert.equal((await f.store.accept(ticket.credential, body(ticket))).status, 'accepted-untrusted');
  assert.equal((await readFile(f.file, 'utf8')).includes('openDocumentCount'), false);
  assert.equal((await f.store.accept(ticket.credential, body(ticket))).status, 'refused');
});
test('restart converts an active credential to reconciliation-required', async (t) => {
  const f = await setup(t); const ticket = await f.store.activate('21.0.0', '8.0.0');
  const restarted = new NativeDiscoverySessionStore(f.file, { enabled: true }); await restarted.load();
  assert.equal((await restarted.status(ticket.sessionId))?.state, 'reconciliation-required');
  await assert.rejects(restarted.activate('21.0.0', '8.0.0'), /unresolved/i);
  assert.equal((await restarted.accept(ticket.credential, body(ticket))).status, 'refused');
});
test('restart preserves the exact raw UXP runtime claim in a durable discovery record', async (t) => {
  const f = await setup(t); const rawVersion = 'uxp-9.3.0-local';
  const ticket = await f.store.activate('21.6.0', rawVersion);
  const durable = JSON.parse(await readFile(f.file, 'utf8')) as { records: Array<{ expectedUxpVersion: string }> };
  assert.equal(durable.records[0]?.expectedUxpVersion, rawVersion);
  const restarted = new NativeDiscoverySessionStore(f.file, { enabled: true }); await restarted.load();
  assert.equal((await restarted.status(ticket.sessionId))?.state, 'reconciliation-required');
});
test('disabled or corrupt journal cannot activate or accept', async (t) => {
  const f = await setup(t); const disabled = new NativeDiscoverySessionStore(path.join(path.dirname(f.file), 'off.json'));
  await disabled.load(); await assert.rejects(disabled.activate('21.0.0', '8.0.0'), /disabled/i);
  await (await import('node:fs/promises')).writeFile(f.file, '{broken');
  const corrupt = new NativeDiscoverySessionStore(f.file, { enabled: true }); await corrupt.load();
  await assert.rejects(corrupt.activate('21.0.0', '8.0.0'));
  await (await import('node:fs/promises')).writeFile(f.file, '{"version":1,"version":1,"records":[]}');
  const duplicate = new NativeDiscoverySessionStore(f.file, { enabled: true }); await duplicate.load();
  await assert.rejects(duplicate.activate('21.0.0', '8.0.0'));
});
test('symlinked discovery journal fails closed', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-discovery-link-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'target.json'); const link = path.join(dir, 'journal.json');
  const { writeFile, symlink } = await import('node:fs/promises'); await writeFile(target, '{"version":1,"records":[]}', { mode: 0o600 }); await symlink(target, link);
  const store = new NativeDiscoverySessionStore(link, { enabled: true }); await store.load(); await assert.rejects(store.activate('21.0.0', '8.0.0'));
});
test('Stage 1 bearer cannot activate Stage 0, and Stage 0 bearer is unknown to Stage 1', async (t) => {
  const f = await setup(t); const discovery = await f.store.activate('21.0.0', '8.0.0');
  const stage1 = new NativeChannelSessionManager(() => f.now()).issue({ projectId: 'p', fileId: 'f', sourceArtifactId: 's', sourceSha256: 'a'.repeat(64),
    derivativeArtifactId: 'd', derivativeSha256: 'b'.repeat(64), jobId: 'j', issuePlanId: 'i', issuePlanVersion: 1, issuePlanDigest: 'c'.repeat(64),
    materializationId: 'm', expectedPath: '/tmp/synthetic.idml' }, 'd'.repeat(64), '21.0.0', '8.0.0');
  assert.equal((await f.store.accept(stage1.credential, body(discovery))).status, 'refused');
  const otherStage1 = new NativeChannelSessionManager(() => f.now());
  assert.equal(otherStage1.consumeCredential(discovery.credential).status, 'unknown');
});
test('racing duplicate requests produce one accepted result and one replay refusal', async (t) => {
  const f = await setup(t); const ticket = await f.store.activate('21.0.0', '8.0.0');
  const results = await Promise.all([f.store.accept(ticket.credential, body(ticket)), f.store.accept(ticket.credential, body(ticket))]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['accepted-untrusted', 'refused']);
});
test('activation is bounded per minute and an oversized authenticated report consumes the ticket', async (t) => {
  const f = await setup(t); const ticket = await f.store.activate('21.0.0', '8.0.0');
  await assert.rejects(f.store.activate('21.0.0', '8.0.0'), /unresolved/i);
  const result = await f.store.accept(ticket.credential, Buffer.alloc(8193)); assert.equal(result.status, 'refused');
  assert.equal((await f.store.status(ticket.sessionId))?.state, 'refused');
  for (let index = 0; index < 4; index += 1) {
    const next = await f.store.activate('21.0.0', '8.0.0');
    await f.store.revoke(next.sessionId);
  }
  await assert.rejects(f.store.activate('21.0.0', '8.0.0'), /rate-limited/i);
});

test('activation is single-flight and owner listing never returns bearer material', async (t) => {
  const f = await setup(t);
  const outcomes = await Promise.allSettled([
    f.store.activate('21.0.0', '8.0.0'),
    f.store.activate('21.0.0', '8.0.0'),
  ]);
  assert.equal(outcomes.filter((item) => item.status === 'fulfilled').length, 1);
  const ticket = outcomes.find((item): item is PromiseFulfilledResult<Awaited<ReturnType<typeof f.store.activate>>> => item.status === 'fulfilled')!.value;
  const sessions = await f.store.list();
  assert.deepEqual(sessions, [{ sessionId: ticket.sessionId, state: 'active', expiresAt: ticket.expiresAt }]);
  assert.equal(JSON.stringify(sessions).includes(ticket.credential), false);
  await assert.rejects(f.store.activate('21.0.0', '8.0.0'), /unresolved/i);
});

test('separate store instances sharing one journal cannot issue concurrent active tickets', async (t) => {
  const f = await setup(t);
  const second = new NativeDiscoverySessionStore(f.file, { enabled: true, now: f.now }); await second.load();
  const outcomes = await Promise.allSettled([f.store.activate('21.0.0', '8.0.0'), second.activate('21.0.0', '8.0.0')]);
  assert.equal(outcomes.filter((item) => item.status === 'fulfilled').length, 1);
  const ticket = outcomes.find((item): item is PromiseFulfilledResult<Awaited<ReturnType<typeof f.store.activate>>> => item.status === 'fulfilled')!.value;
  assert.equal((await f.store.list()).length, 1);
  assert.equal((await second.list()).length, 1, 'the other store must refresh its view from the durable journal');
  await assert.rejects(second.activate('21.0.0', '8.0.0'), /unresolved/i);
  assert.equal((await f.store.status(ticket.sessionId))?.state, 'active');
});

test('pre-existing activation lock fails closed and is never unlinked automatically', async (t) => {
  const f = await setup(t);
  const lockPath = `${f.file}.activation-lock`;
  const { writeFile, stat } = await import('node:fs/promises');
  await writeFile(lockPath, JSON.stringify({ pid: 2_147_483_647, nonce: 'a'.repeat(32) }), { mode: 0o600 });
  assert.equal(await f.store.activationReady(), false);
  await assert.rejects(f.store.activate('21.0.0', '8.0.0'), /activation-lock-unavailable/i);
  assert.equal((await stat(lockPath).then(() => true, () => false)), true);
  assert.equal((await f.store.list()).length, 0);
});

test('request-dispatched session remains unresolved after expiry and blocks a second ticket', async (t) => {
  const f = await setup(t); const ticket = await f.store.activate('21.0.0', '8.0.0');
  await f.store.rejectInput(ticket.credential, true);
  f.advance(120_000);
  assert.equal((await f.store.status(ticket.sessionId))?.state, 'reconciliation-required');
  await assert.rejects(f.store.activate('21.0.0', '8.0.0'), /unresolved/i);
});
test('expiry and owner revocation both refuse one-use tokens', async (t) => {
  const f = await setup(t); const expired = await f.store.activate('21.0.0', '8.0.0'); f.advance(60_001);
  assert.equal((await f.store.status(expired.sessionId))?.state, 'expired');
  assert.equal((await f.store.accept(expired.credential, body(expired))).status, 'refused');
  const active = await f.store.activate('21.0.0', '8.0.0'); assert.equal(await f.store.revoke(active.sessionId), true);
  assert.equal((await f.store.accept(active.credential, body(active))).status, 'refused');
});
test('uncertain journal write blocks acceptance and restart reconciles the pending request', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-discovery-uncertain-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'journal.json'); let writes = 0;
  const store = new NativeDiscoverySessionStore(file, { enabled: true, fault: (point) => { if (point === 'before-journal-rename' && ++writes === 2) throw new Error('simulated-disk-failure'); } });
  await store.load(); const ticket = await store.activate('21.0.0', '8.0.0');
  assert.equal((await store.accept(ticket.credential, body(ticket))).status, 'refused');
  const restarted = new NativeDiscoverySessionStore(file, { enabled: true }); await restarted.load();
  assert.equal((await restarted.status(ticket.sessionId))?.state, 'reconciliation-required');
});
test('conflicting report after accepted completion cannot alter terminal state', async (t) => {
  const f = await setup(t); const ticket = await f.store.activate('21.0.0', '8.0.0');
  assert.equal((await f.store.accept(ticket.credential, body(ticket))).status, 'accepted-untrusted');
  const conflicting = JSON.parse(body(ticket).toString()); conflicting.openDocumentCount = 1;
  assert.equal((await f.store.accept(ticket.credential, Buffer.from(JSON.stringify(conflicting)))).status, 'refused');
  assert.equal((await f.store.status(ticket.sessionId))?.state, 'accepted-untrusted');
});
test('old terminal records are pruned after replay retention while new credentials remain active', async (t) => {
  const f = await setup(t); const done = await f.store.activate('21.0.0', '8.0.0');
  assert.equal((await f.store.accept(done.credential, body(done))).status, 'accepted-untrusted');
  f.advance(120_001); const next = await f.store.activate('21.0.0', '8.0.0');
  assert.equal(await f.store.status(done.sessionId), null); assert.equal((await f.store.status(next.sessionId))?.state, 'active');
});

test('discovery store aborts journal rename, activation-lock creation, and lock unlink on writer lease invalidation', async (t) => {
  const replaceLock = async (root: string) => {
    const lockPath = path.join(path.dirname(root), `.${path.basename(root)}.folioweave-active.lock`);
    await unlink(lockPath);
    await writeFile(lockPath, JSON.stringify({ pid: 999999, hostname: 'replacement', acquiredAt: new Date().toISOString() }), { mode: 0o600 });
  };

  // 1. Invalidate before .activation-lock creation -> zero lockfile or journal created.
  {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-discovery-fence-lock-')));
    const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
    t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
    const discoveryDir = path.join(root, 'native-discovery-v1');
    const journalPath = path.join(discoveryDir, 'journal.json');
    const store = new NativeDiscoverySessionStore(journalPath, {
      enabled: true,
      fenceToken: getLeaseWriterFenceToken(lease),
      fault: async (point) => {
        if (point === 'before-activation-lock-create') await replaceLock(root);
      },
    });
    await store.load();
    await assert.rejects(store.activate('21.0.0', '8.0.0'), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
    await assert.rejects(lstat(`${journalPath}.activation-lock`), { code: 'ENOENT' });
    await assert.rejects(lstat(journalPath), { code: 'ENOENT' });
  }

  // 2. Invalidate right before journal rename -> original journal intact, no temp files.
  {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-discovery-fence-rename-')));
    const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
    t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
    const discoveryDir = path.join(root, 'native-discovery-v1');
    const journalPath = path.join(discoveryDir, 'journal.json');
    let inject = false;
    const store = new NativeDiscoverySessionStore(journalPath, {
      enabled: true,
      fenceToken: getLeaseWriterFenceToken(lease),
      fault: async (point) => {
        if (inject && point === 'before-journal-rename') await replaceLock(root);
      },
    });
    await store.load();
    const ticket = await store.activate('21.0.0', '8.0.0');
    const beforeJournal = await readFile(journalPath, 'utf8');

    inject = true;
    await assert.rejects(store.revoke(ticket.sessionId), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
    assert.equal(await readFile(journalPath, 'utf8'), beforeJournal, 'journal must not be mutated after fenced abort');
    const entries = await readdir(discoveryDir);
    assert.equal(entries.some((name) => name.endsWith('.tmp')), false, 'temp journal must be cleaned up');
  }

  // 3. Invalidate right before .activation-lock unlink -> throws authority error without unlinking lockfile.
  {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-discovery-fence-unlink-')));
    const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
    t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
    const discoveryDir = path.join(root, 'native-discovery-v1');
    const journalPath = path.join(discoveryDir, 'journal.json');
    const store = new NativeDiscoverySessionStore(journalPath, {
      enabled: true,
      fenceToken: getLeaseWriterFenceToken(lease),
      fault: async (point) => {
        if (point === 'before-activation-lock-unlink') await replaceLock(root);
      },
    });
    await store.load();
    await assert.rejects(store.activate('21.0.0', '8.0.0'), /PROJECT_WRITER_AUTHORITY_INVALIDATED/);
    await stat(`${journalPath}.activation-lock`);
  }
});

test('status() and list() return projected expired state without modifying journal.json even after lease release', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-discovery-readonly-get-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const journalPath = path.join(root, 'native-discovery-v1', 'journal.json');
  let now = Date.now();
  const store = new NativeDiscoverySessionStore(journalPath, {
    enabled: true,
    now: () => now,
    fenceToken: getLeaseWriterFenceToken(lease),
  });
  await store.load();
  const ticket = await store.activate('21.0.0', '8.0.0');
  const beforeBytes = await readFile(journalPath, 'utf8');
  const beforeStat = await stat(journalPath);

  // Release writer lease and advance clock past 60s ticket TTL (within 60s post-expiry retention window).
  await lease.release();
  now += 60_001;

  const statusResult = await store.status(ticket.sessionId);
  assert.equal(statusResult?.state, 'expired');
  const listResult = await store.list();
  assert.deepEqual(listResult, [{ sessionId: ticket.sessionId, state: 'expired', expiresAt: ticket.expiresAt }]);

  const afterBytes = await readFile(journalPath, 'utf8');
  const afterStat = await stat(journalPath);
  assert.equal(afterBytes, beforeBytes, 'read-only status/list must not modify journal.json');
  assert.equal(afterStat.ino, beforeStat.ino, 'read-only status/list must not replace journal.json inode');
});
