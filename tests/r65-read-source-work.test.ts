import test from 'node:test';
import assert from 'node:assert/strict';
import { createReadQueryService, createReadSourceWorkGroup, READ_MAX_SOURCE_WORK } from '../src/server/mcp/read-service.ts';
import { ReadIpcLookupBusyError } from '../src/server/mcp/read-ipc-auth.ts';
import { READ_SCHEMA_VERSION, type ReadIdentity, type ReadSnapshot } from '../src/server/mcp/read-contract.ts';

const binding = { workspaceId:'workspace', serviceId:'service', runtimeVersion:'1',
  schemaVersion:READ_SCHEMA_VERSION, authorityGeneration:null };
const identity: ReadIdentity = { binding, actorId:'actor', capabilities:['system_status'], projectIds:[], jobIds:[] };
const snapshot: ReadSnapshot = { binding, actorId:'actor', revision:'1', projects:[], jobs:[] };
const channel = { async resolveIdentity() { return identity; } };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function heldSource() {
  let release!: (v: ReadSnapshot) => void;
  let calls = 0;
  const held = new Promise<ReadSnapshot>(resolve => { release = resolve; });
  return { source:{ async read() { calls++; return held; } }, release:() => release(snapshot), calls:() => calls };
}

test('noncooperative reads retain global capacity across abort and new sessions', async () => {
  const held = heldSource();
  const first = createReadQueryService({ binding, channel, source:held.source });
  const second = createReadQueryService({ binding, channel, source:held.source });
  const controller = new AbortController();
  const requests = Array.from({length:READ_MAX_SOURCE_WORK}, () =>
    first.query({kind:'system_status'}, controller.signal));
  try {
    await tick();
    assert.equal(held.calls(), READ_MAX_SOURCE_WORK);
    controller.abort();
    const results = await Promise.race([
      Promise.all(requests),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('abort did not settle')), 300)),
    ]);
    assert.ok(results.every(r => r.status === 'ERROR' && r.error.code === 'UNAVAILABLE'));
    const blocked = await second.query({kind:'system_status'});
    assert.equal(blocked.status, 'ERROR');
    assert.equal(held.calls(), READ_MAX_SOURCE_WORK);
    held.release();
    await tick();
    assert.equal((await second.query({kind:'system_status'})).status, 'OK');
  } finally { held.release(); }
});

test('closing a work group reports unresolved work and remains closed to admission', async () => {
  const held = heldSource();
  const work = createReadSourceWorkGroup();
  const service = createReadQueryService({ binding, channel, source:held.source, work });
  const request = service.query({kind:'system_status'});
  await tick();
  try {
    await assert.rejects(work.close(), /unresolved source work/);
    assert.equal(work.status().pending, 1);
    assert.equal((await service.query({kind:'system_status'})).status, 'ERROR');
  } finally { held.release(); await request; }
  await tick();
  assert.equal(work.status().pending, 0);
  await work.close();
});

test('oversized grants and projections are rejected before unbounded validation', async () => {
  const hugeIdentity = { ...identity, projectIds:Array.from({length:100_000}, (_, i) => 'p' + i) };
  let reads = 0;
  const source = { async read() { reads++; return { ...snapshot, projects:Array(100_000).fill({}) }; } };
  const first = createReadQueryService({ binding, channel:{async resolveIdentity() { return hugeIdentity; }}, source });
  assert.equal((await first.query({kind:'system_status'})).status, 'ERROR');
  assert.equal(reads, 0);
  const second = createReadQueryService({ binding, channel, source });
  const result = await second.query({kind:'system_status'});
  assert.equal(result.status === 'ERROR' && result.error.code, 'INVALID_PROJECTION');
});

test('listener close reports noncooperative source after its client disconnects', { timeout: 8000 }, async () => {
  const { mkdtemp, realpath, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { randomBytes } = await import('node:crypto');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { connectReadIpc, listenReadIpc } = await import('../src/server/mcp/read-ipc-auth.ts');
  const { createReadIpcRpcTransport } = await import('../src/server/mcp/read-ipc-frames.ts');
  const { createReadSessionAuthority } = await import('../src/server/mcp/read-session-authority.ts');
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-work-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const credential = authority.issue(identity, 60_000);
  const secret = randomBytes(32).toString('base64url');
  let release!: (v: ReadSnapshot) => void;
  let started!: () => void;
  const starting = new Promise<void>(resolve => { started = resolve; });
  const held = new Promise<ReadSnapshot>(resolve => { release = resolve; });
  const host = await listenReadIpc({ socketPath, binding, authority,
    resolveSession: () => ({ secret, readCredential: credential }),
    source: { async read() { started(); return held; } },
  });
  const client = new Client({ name:'test', version:'1' });
  try {
    await client.connect(createReadIpcRpcTransport(await connectReadIpc({
      socketPath, binding, sessionId:'session', secret,
    })));
    const call = client.callTool({name:'system_status', arguments:{}}).catch(() => null);
    await starting;
    await client.close();
    await call;
    await assert.rejects(host.close(), /unresolved source work/);
  } finally {
    release(snapshot);
    await client.close();
    await host.close().catch(() => {});
    authority.close();
    await rm(dir, { recursive:true, force:true });
  }
});

test('ReadIpcLookupBusyError maps to retryable UNAVAILABLE while null stays UNAUTHENTICATED', async () => {
  let reads = 0;
  const source = { async read() { reads++; return snapshot; } };

  const preBusy = createReadQueryService({
    binding,
    channel: { async resolveIdentity() { throw new ReadIpcLookupBusyError('queue full'); } },
    source,
  });
  const preBusyResult = await preBusy.query({ kind: 'system_status' });
  assert.equal(preBusyResult.status, 'ERROR');
  if (preBusyResult.status === 'ERROR') {
    assert.equal(preBusyResult.error.code, 'UNAVAILABLE');
    assert.equal(preBusyResult.error.retryable, true);
  }
  assert.equal(reads, 0);

  let postBusyCalls = 0;
  const postBusy = createReadQueryService({
    binding,
    channel: {
      async resolveIdentity() {
        postBusyCalls++;
        if (postBusyCalls === 1) return identity;
        throw new ReadIpcLookupBusyError('wait timed out');
      },
    },
    source,
  });
  const postBusyResult = await postBusy.query({ kind: 'system_status' });
  assert.equal(postBusyResult.status, 'ERROR');
  if (postBusyResult.status === 'ERROR') {
    assert.equal(postBusyResult.error.code, 'UNAVAILABLE');
    assert.equal(postBusyResult.error.retryable, true);
  }
  assert.equal(reads, 1);

  const preNull = createReadQueryService({
    binding,
    channel: { async resolveIdentity() { return null; } },
    source,
  });
  const preNullResult = await preNull.query({ kind: 'system_status' });
  assert.equal(preNullResult.status, 'ERROR');
  if (preNullResult.status === 'ERROR') {
    assert.equal(preNullResult.error.code, 'UNAUTHENTICATED');
    assert.equal(preNullResult.error.retryable, false);
  }

  let postNullCalls = 0;
  const postNull = createReadQueryService({
    binding,
    channel: {
      async resolveIdentity() {
        postNullCalls++;
        return postNullCalls === 1 ? identity : null;
      },
    },
    source,
  });
  const postNullResult = await postNull.query({ kind: 'system_status' });
  assert.equal(postNullResult.status, 'ERROR');
  if (postNullResult.status === 'ERROR') {
    assert.equal(postNullResult.error.code, 'UNAUTHENTICATED');
    assert.equal(postNullResult.error.retryable, false);
  }
});
