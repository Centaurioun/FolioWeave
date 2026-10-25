import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HOST_DISCOVERY_CLASSIFICATION } from '../packages/native-bridge/src/host-discovery-protocol.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { NativeChannelSessionManager } from '../src/server/native-channel-session.ts';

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
  const f = await setup(t); const tickets = [];
  for (let index = 0; index < 5; index += 1) tickets.push(await f.store.activate('21.0.0', '8.0.0'));
  await assert.rejects(f.store.activate('21.0.0', '8.0.0'), /rate-limited/i);
  const result = await f.store.accept(tickets[0]!.credential, Buffer.alloc(8193)); assert.equal(result.status, 'refused');
  assert.equal((await f.store.status(tickets[0]!.sessionId))?.state, 'refused');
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
