import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { mkdtemp, realpath, rm, writeFile, readFile, chmod, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { connectReadIpc, listenReadIpc } from '../src/server/mcp/read-ipc-auth.ts';
import { READ_IPC_MAX_CONNECTIONS, READ_IPC_MAX_PENDING, READ_IPC_MAX_REVALIDATION_LOOKUPS } from '../src/server/mcp/read-ipc-contract.ts';
import { createReadIpcFrameChannel, createReadIpcRpcTransport } from '../src/server/mcp/read-ipc-frames.ts';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';

const binding = { workspaceId: 'ws', serviceId: 'svc', runtimeVersion: 'test',
  schemaVersion: '1.0.0' as const, authorityGeneration: 'gen1' };

async function fixture() {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const credential = authority.issue({ binding, actorId: 'actor', capabilities: ['system_status'],
    projectIds: [], jobIds: [] }, 60_000);
  const secret = randomBytes(32).toString('base64url');
  let active = true;
  const host = await listenReadIpc({ socketPath, binding, authority,
    resolveSession: id => active && id === 'session' ? { secret, readCredential: credential } : null,
    source: { async read(identity) { return { binding, actorId: identity.actorId,
      revision: 'r1', projects: [], jobs: [] }; } },
  });
  return { dir, socketPath, authority, credential, secret, host, revoke() { active = false; },
    config: { socketPath, binding, sessionId: 'session', secret },
    async cleanup() { await host.close(); authority.close(); await rm(dir, { recursive: true, force: true }); } };
}

test('authenticated MCP reads recheck session and credential revocation', async () => {
  const f = await fixture();
  const client = new Client({ name: 'test', version: '1' });
  try {
    const channel = await connectReadIpc(f.config);
    await client.connect(createReadIpcRpcTransport(channel));
    const result = await client.callTool({ name: 'system_status', arguments: {} });
    assert.equal((result.structuredContent as { result: { status: string } }).result.status, 'OK');
    f.revoke();
    const denied = await client.callTool({ name: 'system_status', arguments: {} });
    assert.equal((denied.structuredContent as { result: { error: { code: string } } }).result.error.code, 'UNAUTHENTICATED');
  } finally { await client.close(); await f.cleanup(); }
});

test('wrong secret, binding and revoked credential cannot connect', async () => {
  const f = await fixture();
  try {
    await assert.rejects(connectReadIpc({ ...f.config, secret: randomBytes(32).toString('base64url') }));
    await assert.rejects(connectReadIpc({ ...f.config, binding: { ...binding, authorityGeneration: 'other' } }));
    await assert.rejects(connectReadIpc({ ...f.config, sessionId: 'missing' }));
    f.authority.revoke(f.credential);
    await assert.rejects(connectReadIpc(f.config));
  } finally { await f.cleanup(); }
});

test('unsafe directories and existing paths are rejected without deleting files', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const options = { socketPath, binding, authority, resolveSession: () => null,
    source: { async read() { return null; } } };
  try {
    await writeFile(socketPath, 'preserve');
    await assert.rejects(listenReadIpc(options));
    assert.equal(await readFile(socketPath, 'utf8'), 'preserve');
    await chmod(dir, 0o755);
    await assert.rejects(listenReadIpc(options));
  } finally { authority.close(); await rm(dir, { recursive: true, force: true }); }
});

test('closing does not unlink a replacement at the published socket path', async () => {
  const f = await fixture();
  try {
    await unlink(f.socketPath);
    await writeFile(f.socketPath, 'replacement');
    await f.host.close();
    assert.equal(await readFile(f.socketPath, 'utf8'), 'replacement');
  } finally { await f.cleanup(); }
});

test('server rejects a client proof replayed against a fresh challenge', async () => {
  const f = await fixture();
  const clientNonce = randomBytes(32).toString('base64url');
  const channels: ReturnType<typeof createReadIpcFrameChannel>[] = [];
  async function challenge() {
    const socket = createConnection(f.socketPath);
    socket.on('error', () => {});
    const channel = createReadIpcFrameChannel(socket);
    channels.push(channel);
    await channel.send({ type: 'hello', version: 1, binding, sessionId: 'session', clientNonce });
    return { channel, response: await channel.receive() as { serverNonce: string; proof: string } };
  }
  function proof(role: string, serverNonce: string) {
    return createHmac('sha256', Buffer.from(f.secret, 'base64url'))
      .update(JSON.stringify(['fw-read-ipc-v1', role, binding, 'session', clientNonce, serverNonce]))
      .digest('base64url');
  }
  try {
    const first = await challenge();
    assert.equal(first.response.proof, proof('server', first.response.serverNonce));
    const second = await challenge();
    assert.notEqual(first.response.serverNonce, second.response.serverNonce);
    await second.channel.send({ type: 'proof', proof: proof('client', first.response.serverNonce) });
    await assert.rejects(second.channel.receive());
  } finally { for (const channel of channels) channel.close(); await f.cleanup(); }
});

test('pending session resolutions stay bounded after disconnected handshakes', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<null>(resolve => { release = () => resolve(null); });
  const waiters: (() => void)[] = [];
  const host = await listenReadIpc({ socketPath, binding, authority,
    resolveSession() { calls++; for (const notify of waiters.splice(0)) notify(); return gate; },
    source: { async read() { return null; } },
  });
  const channels: ReturnType<typeof createReadIpcFrameChannel>[] = [];
  async function open() {
    const socket = createConnection(socketPath);
    socket.on('error', () => {});
    const channel = createReadIpcFrameChannel(socket);
    channels.push(channel);
    await channel.send({ type: 'hello', version: 1, binding, sessionId: 'session',
      clientNonce: randomBytes(32).toString('base64url') });
    return channel;
  }
  async function waitForCalls(count: number) {
    while (calls < count) await Promise.race([
      new Promise<void>(resolve => waiters.push(resolve)),
      new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('lookup not reached')), 1500); timer.unref(); }),
    ]);
  }
  try {
    for (let i = 1; i <= 8; i++) {
      const channel = await open();
      await waitForCalls(i);
      channel.close();
    }
    const extra = await open();
    await assert.rejects(extra.receive());
    assert.equal(calls, 8);
  } finally {
    release();
    for (const channel of channels) channel.close();
    await host.close();
    authority.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('close reports unresolved session work after its bounded deadline', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const gate = new Promise<null>(resolve => { release = () => resolve(null); });
  const host = await listenReadIpc({ socketPath, binding, authority,
    resolveSession() { started(); return gate; }, source: { async read() { return null; } },
  });
  const socket = createConnection(socketPath);
  socket.on('error', () => {});
  const channel = createReadIpcFrameChannel(socket);
  try {
    await channel.send({ type: 'hello', version: 1, binding, sessionId: 'session',
      clientNonce: randomBytes(32).toString('base64url') });
    await entered;
    await assert.rejects(host.close(), /unresolved|pending|quiescen/i);
  } finally {
    release();
    channel.close();
    await host.close().catch(() => {});
    authority.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('hung unauthenticated handshakes do not starve an active authenticated session', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const credential = authority.issue({ binding, actorId: 'actor', capabilities: ['system_status'],
    projectIds: [], jobIds: [] }, 60_000);
  const secret = randomBytes(32).toString('base64url');
  let hungCalls = 0;
  let release!: () => void;
  const gate = new Promise<null>(resolve => { release = () => resolve(null); });
  const waiters: (() => void)[] = [];
  const host = await listenReadIpc({ socketPath, binding, authority,
    resolveSession(id) {
      if (id === 'active') return { secret, readCredential: credential };
      hungCalls++;
      for (const notify of waiters.splice(0)) notify();
      return gate;
    },
    source: { async read(identity) { return { binding, actorId: identity.actorId,
      revision: 'r1', projects: [], jobs: [] }; } },
  });
  const client = new Client({ name: 'active-client', version: '1' });
  const channels: ReturnType<typeof createReadIpcFrameChannel>[] = [];
  async function openHung() {
    const socket = createConnection(socketPath);
    socket.on('error', () => {});
    const channel = createReadIpcFrameChannel(socket);
    channels.push(channel);
    await channel.send({ type: 'hello', version: 1, binding, sessionId: 'hung',
      clientNonce: randomBytes(32).toString('base64url') });
    return channel;
  }
  async function waitForHung(count: number) {
    while (hungCalls < count) await Promise.race([
      new Promise<void>(resolve => waiters.push(resolve)),
      new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('lookup not reached')), 1500); timer.unref(); }),
    ]);
  }
  try {
    const activeChannel = await connectReadIpc({ socketPath, binding, sessionId: 'active', secret });
    await client.connect(createReadIpcRpcTransport(activeChannel));
    for (let i = 1; i <= READ_IPC_MAX_CONNECTIONS; i++) {
      const ch = await openHung();
      await waitForHung(i);
      ch.close();
    }
    const extra = await openHung();
    await assert.rejects(extra.receive());
    assert.equal(hungCalls, READ_IPC_MAX_CONNECTIONS);

    const result = await client.callTool({ name: 'system_status', arguments: {} });
    assert.equal((result.structuredContent as { result: { status: string } }).result.status, 'OK');
  } finally {
    release();
    for (const ch of channels) ch.close();
    await client.close();
    await host.close();
    authority.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('16 concurrent RPCs coalesce in-flight revalidation, preserve mid-read revocation, and recover from lookup errors', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const credential = authority.issue({ binding, actorId: 'actor', capabilities: ['system_status'],
    projectIds: [], jobIds: [] }, 60_000);
  const secret = randomBytes(32).toString('base64url');

  let mode: 'ok' | 'gate' | 'fail' | 'revoked' = 'ok';
  let revalidationCalls = 0;
  let releaseGate: (() => void) | undefined;
  let blockSource = false;
  let sourceEntered!: () => void;
  const onSourceEntered = new Promise<void>(resolve => { sourceEntered = resolve; });
  let releaseSource!: () => void;
  const sourceGate = new Promise<void>(resolve => { releaseSource = resolve; });

  const host = await listenReadIpc({ socketPath, binding, authority,
    resolveSession(id) {
      if (id !== 'session') return null;
      if (mode === 'revoked') { revalidationCalls++; return null; }
      if (mode === 'fail') { revalidationCalls++; return Promise.reject(new Error('transient resolver failure')); }
      if (mode === 'gate') {
        revalidationCalls++;
        return new Promise(resolve => {
          releaseGate = () => resolve({ secret, readCredential: credential });
        });
      }
      revalidationCalls++;
      return { secret, readCredential: credential };
    },
    source: { async read(identity) {
      if (blockSource) { sourceEntered(); await sourceGate; }
      return { binding, actorId: identity.actorId, revision: 'r1', projects: [], jobs: [] };
    } },
  });
  const client = new Client({ name: 'concurrent-client', version: '1' });
  try {
    const channel = await connectReadIpc({ socketPath, binding, sessionId: 'session', secret });
    await client.connect(createReadIpcRpcTransport(channel));
    assert.equal(revalidationCalls, 1); // handshake lookup only

    // Hold the pre-read revalidation lookup open while all 16 concurrent RPCs arrive.
    mode = 'gate';
    revalidationCalls = 0;
    const calls = Array.from({ length: READ_IPC_MAX_PENDING }, () =>
      client.callTool({ name: 'system_status', arguments: {} }));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(revalidationCalls, 1);
    mode = 'ok';
    releaseGate?.();
    const results = await Promise.all(calls);
    for (const res of results) {
      assert.equal((res.structuredContent as { result: { status: string } }).result.status, 'OK');
    }
    // Post-read revalidation must have run fresh lookups after pre-read settled.
    assert.ok(revalidationCalls >= 2);

    // Rejected revalidation lookup returns retryable UNAVAILABLE and does not poison subsequent RPCs.
    mode = 'fail';
    const failed = await client.callTool({ name: 'system_status', arguments: {} });
    const failedResult = (failed.structuredContent as { result: { status: string; error: { code: string; retryable: boolean } } }).result;
    assert.equal(failedResult.status, 'ERROR');
    assert.equal(failedResult.error.code, 'UNAVAILABLE');
    assert.equal(failedResult.error.retryable, true);

    mode = 'ok';
    const recovered = await client.callTool({ name: 'system_status', arguments: {} });
    assert.equal((recovered.structuredContent as { result: { status: string } }).result.status, 'OK');

    // Mid-read revocation must still block disclosure via fresh post-read revalidation.
    blockSource = true;
    const midReadCall = client.callTool({ name: 'system_status', arguments: {} });
    await onSourceEntered;
    mode = 'revoked';
    releaseSource();
    const revoked = await midReadCall;
    const revokedResult = (revoked.structuredContent as { result: { status: string; error: { code: string; retryable: boolean } } }).result;
    assert.equal(revokedResult.status, 'ERROR');
    assert.equal(revokedResult.error.code, 'UNAUTHENTICATED');
    assert.equal(revokedResult.error.retryable, false);
  } finally {
    releaseGate?.();
    releaseSource();
    await client.close();
    await host.close();
    authority.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('revalidation pool saturation returns retryable UNAVAILABLE without invoking resolveSession', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const credential = authority.issue({ binding, actorId: 'actor', capabilities: ['system_status'],
    projectIds: [], jobIds: [] }, 60_000);
  const secret = randomBytes(32).toString('base64url');

  const seenHandshakes = new Set<string>();
  let hungRevalidations = 0;
  let freshCalls = 0;
  let release!: () => void;
  const gate = new Promise<null>(resolve => { release = () => resolve(null); });
  const waiters: (() => void)[] = [];

  const host = await listenReadIpc({ socketPath, binding, authority,
    resolveSession(id) {
      if (id === 'fresh') {
        freshCalls++;
        return { secret, readCredential: credential };
      }
      if (!seenHandshakes.has(id)) {
        seenHandshakes.add(id);
        return { secret, readCredential: credential };
      }
      hungRevalidations++;
      for (const notify of waiters.splice(0)) notify();
      return gate;
    },
    source: { async read(identity) { return { binding, actorId: identity.actorId,
      revision: 'r1', projects: [], jobs: [] }; } },
  });

  async function waitForHung(count: number) {
    while (hungRevalidations < count) await Promise.race([
      new Promise<void>(resolve => waiters.push(resolve)),
      new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('revalidation not reached')), 1500); timer.unref(); }),
    ]);
  }

  const freshClient = new Client({ name: 'fresh-client', version: '1' });
  try {
    for (let i = 1; i <= READ_IPC_MAX_REVALIDATION_LOOKUPS; i++) {
      const client = new Client({ name: `sat-${i}`, version: '1' });
      const ch = await connectReadIpc({ socketPath, binding, sessionId: `sat-${i}`, secret });
      await client.connect(createReadIpcRpcTransport(ch));
      const pending = client.callTool({ name: 'system_status', arguments: {} }).catch(() => {});
      await waitForHung(i);
      await client.close();
      await pending;
    }
    assert.equal(hungRevalidations, READ_IPC_MAX_REVALIDATION_LOOKUPS);

    // Handshake pool is isolated and empty, so a fresh client still connects.
    const freshChannel = await connectReadIpc({ socketPath, binding, sessionId: 'fresh', secret });
    await freshClient.connect(createReadIpcRpcTransport(freshChannel));
    assert.equal(freshCalls, 1);

    const overloaded = await freshClient.callTool({ name: 'system_status', arguments: {} });
    const overloadedResult = (overloaded.structuredContent as { result: { status: string; error: { code: string; retryable: boolean } } }).result;
    assert.equal(overloadedResult.status, 'ERROR');
    assert.equal(overloadedResult.error.code, 'UNAVAILABLE');
    assert.equal(overloadedResult.error.retryable, true);
    assert.equal(freshCalls, 1);
  } finally {
    release();
    await freshClient.close();
    await host.close();
    authority.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('close drains both handshake and revalidation lookup pools and reports unresolved revalidation work', async () => {
  // Part 1: close waits for both in-flight handshake and revalidation lookups to settle before resolving.
  {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
    const socketPath = path.join(dir, 'read.sock');
    const authority = createReadSessionAuthority({ binding });
    const credential = authority.issue({ binding, actorId: 'actor', capabilities: ['system_status'],
      projectIds: [], jobIds: [] }, 60_000);
    const secret = randomBytes(32).toString('base64url');
    let handshakeEntered!: () => void;
    const onHandshake = new Promise<void>(resolve => { handshakeEntered = resolve; });
    let revalEntered!: () => void;
    const onReval = new Promise<void>(resolve => { revalEntered = resolve; });
    let releaseHandshake!: () => void;
    let releaseReval!: () => void;
    let handshakeDone = false;
    let revalDone = false;
    let activeConnected = false;

    const host = await listenReadIpc({ socketPath, binding, authority,
      resolveSession(id) {
        if (id === 'active') {
          if (!activeConnected) { activeConnected = true; return { secret, readCredential: credential }; }
          revalEntered();
          return new Promise<null>(resolve => { releaseReval = () => { revalDone = true; resolve(null); }; });
        }
        handshakeEntered();
        return new Promise<null>(resolve => { releaseHandshake = () => { handshakeDone = true; resolve(null); }; });
      },
      source: { async read(identity) { return { binding, actorId: identity.actorId,
        revision: 'r1', projects: [], jobs: [] }; } },
    });
    const client = new Client({ name: 'drain-client', version: '1' });
    let rawChannel: ReturnType<typeof createReadIpcFrameChannel> | undefined;
    try {
      const ch = await connectReadIpc({ socketPath, binding, sessionId: 'active', secret });
      await client.connect(createReadIpcRpcTransport(ch));
      const pendingCall = client.callTool({ name: 'system_status', arguments: {} }).catch(() => {});
      await onReval;

      const socket = createConnection(socketPath);
      socket.on('error', () => {});
      rawChannel = createReadIpcFrameChannel(socket);
      await rawChannel.send({ type: 'hello', version: 1, binding, sessionId: 'hung-hs',
        clientNonce: randomBytes(32).toString('base64url') });
      await onHandshake;

      let closed = false;
      const closing = host.close().then(() => { closed = true; });
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(closed, false);

      releaseHandshake();
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(handshakeDone, true);
      assert.equal(closed, false);

      releaseReval();
      await closing;
      assert.equal(revalDone, true);
      assert.equal(closed, true);
      await pendingCall;
    } finally {
      releaseHandshake?.();
      releaseReval?.();
      rawChannel?.close();
      await client.close();
      await host.close().catch(() => {});
      authority.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  // Part 2: close rejects after bounded deadline if a revalidation lookup remains unresolved.
  {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
    const socketPath = path.join(dir, 'read.sock');
    const authority = createReadSessionAuthority({ binding });
    const credential = authority.issue({ binding, actorId: 'actor', capabilities: ['system_status'],
      projectIds: [], jobIds: [] }, 60_000);
    const secret = randomBytes(32).toString('base64url');
    let revalEntered!: () => void;
    const onReval = new Promise<void>(resolve => { revalEntered = resolve; });
    let releaseReval!: () => void;
    const gate = new Promise<null>(resolve => { releaseReval = () => resolve(null); });
    let connected = false;

    const host = await listenReadIpc({ socketPath, binding, authority,
      resolveSession() {
        if (!connected) { connected = true; return { secret, readCredential: credential }; }
        revalEntered();
        return gate;
      },
      source: { async read(identity) { return { binding, actorId: identity.actorId,
        revision: 'r1', projects: [], jobs: [] }; } },
    });
    const client = new Client({ name: 'timeout-client', version: '1' });
    try {
      const ch = await connectReadIpc({ socketPath, binding, sessionId: 'session', secret });
      await client.connect(createReadIpcRpcTransport(ch));
      const pendingCall = client.callTool({ name: 'system_status', arguments: {} }).catch(() => {});
      await onReval;
      await assert.rejects(host.close(), /unresolved|pending|quiescen/i);
      releaseReval();
      await pendingCall;
    } finally {
      releaseReval();
      await client.close();
      await host.close().catch(() => {});
      authority.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
});
