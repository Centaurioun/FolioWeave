import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { mkdtemp, realpath, rm, writeFile, readFile, chmod, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { connectReadIpc, listenReadIpc, READ_IPC_MAX_LOOKUP_QUEUE } from '../src/server/mcp/read-ipc-auth.ts';
import { READ_IPC_MAX_CONNECTIONS } from '../src/server/mcp/read-ipc-contract.ts';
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

test('burst of 16 concurrent RPCs smooths through the bounded FIFO lookup queue', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const credential = authority.issue({ binding, actorId: 'actor', capabilities: ['system_status'],
    projectIds: [], jobIds: [] }, 60_000);
  const secret = randomBytes(32).toString('base64url');
  let active = 0;
  let maxActive = 0;
  let delayLookups = false;
  const host = await listenReadIpc({ socketPath, binding, authority,
    async resolveSession(id) {
      if (id !== 'session') return null;
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        if (delayLookups) await new Promise(resolve => setTimeout(resolve, 15));
        return { secret, readCredential: credential };
      } finally {
        active--;
      }
    },
    source: { async read(identity) { return { binding, actorId: identity.actorId,
      revision: 'r1', projects: [], jobs: [] }; } },
  });
  const client = new Client({ name: 'test', version: '1' });
  try {
    const channel = await connectReadIpc({ socketPath, binding, sessionId: 'session', secret });
    await client.connect(createReadIpcRpcTransport(channel));
    delayLookups = true;
    const responses = await Promise.all(
      Array.from({ length: 16 }, () => client.callTool({ name: 'system_status', arguments: {} })),
    );
    assert.equal(responses.length, 16);
    for (const response of responses) {
      assert.equal((response.structuredContent as { result: { status: string } }).result.status, 'OK');
    }
    assert.equal(maxActive, READ_IPC_MAX_CONNECTIONS);
  } finally {
    await client.close();
    await host.close();
    authority.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('lookup queue overflow returns retryable UNAVAILABLE while queued RPCs succeed', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const credential = authority.issue({ binding, actorId: 'actor', capabilities: ['system_status'],
    projectIds: [], jobIds: [] }, 60_000);
  const secret = randomBytes(32).toString('base64url');
  let gated = false;
  let gatedCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const host = await listenReadIpc({ socketPath, binding, authority,
    async resolveSession(id) {
      if (id !== 'session') return null;
      if (gated) {
        gatedCalls++;
        await gate;
      }
      return { secret, readCredential: credential };
    },
    source: { async read(identity) { return { binding, actorId: identity.actorId,
      revision: 'r1', projects: [], jobs: [] }; } },
  });
  const clients = [
    new Client({ name: 'c1', version: '1' }),
    new Client({ name: 'c2', version: '1' }),
    new Client({ name: 'c3', version: '1' }),
  ];
  try {
    for (const client of clients) {
      const channel = await connectReadIpc({ socketPath, binding, sessionId: 'session', secret });
      await client.connect(createReadIpcRpcTransport(channel));
    }
    gated = true;
    const expectedOverflow = (clients.length * 16) - READ_IPC_MAX_CONNECTIONS - READ_IPC_MAX_LOOKUP_QUEUE;
    assert.ok(expectedOverflow > 0);
    const earlyErrors: Array<{ code: string; retryable: boolean }> = [];
    let notifyOverflow!: () => void;
    const overflowReached = new Promise<void>(resolve => { notifyOverflow = resolve; });
    const allCalls = clients.flatMap(client =>
      Array.from({ length: 16 }, () => client.callTool({ name: 'system_status', arguments: {} }).then(response => {
        const result = (response.structuredContent as { result: { status: string; error?: { code: string; retryable: boolean } } }).result;
        if (result.status === 'ERROR' && result.error) {
          earlyErrors.push(result.error);
          if (earlyErrors.length === expectedOverflow) notifyOverflow();
        }
        return result;
      })),
    );
    await Promise.race([
      overflowReached,
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('overflow errors not observed')), 1500);
        timer.unref();
      }),
    ]);
    assert.equal(gatedCalls, READ_IPC_MAX_CONNECTIONS);
    assert.equal(earlyErrors.length, expectedOverflow);
    for (const err of earlyErrors) {
      assert.equal(err.code, 'UNAVAILABLE');
      assert.equal(err.retryable, true);
    }
    gated = false;
    release();
    const results = await Promise.all(allCalls);
    const okCount = results.filter(r => r.status === 'OK').length;
    const unavailableCount = results.filter(r => r.status === 'ERROR' && r.error?.code === 'UNAVAILABLE' && r.error?.retryable === true).length;
    assert.equal(okCount, READ_IPC_MAX_CONNECTIONS + READ_IPC_MAX_LOOKUP_QUEUE);
    assert.equal(unavailableCount, expectedOverflow);
  } finally {
    gated = false;
    release();
    await Promise.allSettled(clients.map(c => c.close()));
    await host.close();
    authority.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('queued revalidation waiter timeout returns retryable UNAVAILABLE without invoking resolveSession', { timeout: 8000 }, async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const credential = authority.issue({ binding, actorId: 'actor', capabilities: ['system_status'],
    projectIds: [], jobIds: [] }, 60_000);
  const secret = randomBytes(32).toString('base64url');
  let gated = false;
  let gatedCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiters: (() => void)[] = [];
  const host = await listenReadIpc({ socketPath, binding, authority,
    async resolveSession(id) {
      if (id !== 'session') return null;
      if (gated) {
        gatedCalls++;
        for (const notify of waiters.splice(0)) notify();
        await gate;
      }
      return { secret, readCredential: credential };
    },
    source: { async read(identity) { return { binding, actorId: identity.actorId,
      revision: 'r1', projects: [], jobs: [] }; } },
  });
  const client = new Client({ name: 'test', version: '1' });
  try {
    const channel = await connectReadIpc({ socketPath, binding, sessionId: 'session', secret });
    await client.connect(createReadIpcRpcTransport(channel));
    gated = true;
    const activeCalls = Array.from({ length: READ_IPC_MAX_CONNECTIONS }, () =>
      client.callTool({ name: 'system_status', arguments: {} }));
    while (gatedCalls < READ_IPC_MAX_CONNECTIONS) {
      await Promise.race([
        new Promise<void>(resolve => waiters.push(resolve)),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('active slots not filled')), 1500);
          timer.unref();
        }),
      ]);
    }
    const timedOutResponse = await client.callTool({ name: 'system_status', arguments: {} });
    const timedOutResult = (timedOutResponse.structuredContent as {
      result: { status: string; error?: { code: string; retryable: boolean } };
    }).result;
    assert.equal(timedOutResult.status, 'ERROR');
    assert.equal(timedOutResult.error?.code, 'UNAVAILABLE');
    assert.equal(timedOutResult.error?.retryable, true);
    assert.equal(gatedCalls, READ_IPC_MAX_CONNECTIONS);
    gated = false;
    release();
    const activeResults = await Promise.all(activeCalls);
    for (const response of activeResults) {
      assert.equal((response.structuredContent as { result: { status: string } }).result.status, 'OK');
    }
  } finally {
    gated = false;
    release();
    await client.close();
    await host.close();
    authority.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('canceled queued handshakes do not invoke resolveSession while remaining queued handshakes proceed', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const seenIds: string[] = [];
  let release!: () => void;
  const gate = new Promise<null>(resolve => { release = () => resolve(null); });
  const waiters: (() => void)[] = [];
  const host = await listenReadIpc({ socketPath, binding, authority,
    resolveSession(id) {
      seenIds.push(id);
      for (const notify of waiters.splice(0)) notify();
      return gate;
    },
    source: { async read() { return null; } },
  });
  const channels: ReturnType<typeof createReadIpcFrameChannel>[] = [];
  async function open(sessionId: string) {
    const socket = createConnection(socketPath);
    socket.on('error', () => {});
    const channel = createReadIpcFrameChannel(socket);
    channels.push(channel);
    await channel.send({ type: 'hello', version: 1, binding, sessionId,
      clientNonce: randomBytes(32).toString('base64url') });
    return channel;
  }
  async function waitForSeen(predicate: () => boolean) {
    while (!predicate()) {
      await Promise.race([
        new Promise<void>(resolve => waiters.push(resolve)),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('lookup not reached')), 1500);
          timer.unref();
        }),
      ]);
    }
  }
  try {
    for (let i = 1; i <= READ_IPC_MAX_CONNECTIONS; i++) {
      const channel = await open(`held-${i}`);
      await waitForSeen(() => seenIds.length >= i);
      channel.close();
    }
    const canceled = await open('canceled-handshake');
    const kept = await open('kept-handshake');
    await new Promise(resolve => setTimeout(resolve, 50));
    canceled.close();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(seenIds.length, READ_IPC_MAX_CONNECTIONS);
    release();
    await waitForSeen(() => seenIds.includes('kept-handshake'));
    await assert.rejects(kept.receive());
    assert.equal(seenIds.includes('canceled-handshake'), false);
    assert.equal(seenIds.includes('kept-handshake'), true);
  } finally {
    release();
    for (const channel of channels) channel.close();
    await host.close();
    authority.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('listener close rejects queued waiters immediately without starting resolveSession', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-')));
  const socketPath = path.join(dir, 'read.sock');
  const authority = createReadSessionAuthority({ binding });
  const seenIds: string[] = [];
  let release!: () => void;
  const gate = new Promise<null>(resolve => { release = () => resolve(null); });
  const waiters: (() => void)[] = [];
  const host = await listenReadIpc({ socketPath, binding, authority,
    resolveSession(id) {
      seenIds.push(id);
      for (const notify of waiters.splice(0)) notify();
      return gate;
    },
    source: { async read() { return null; } },
  });
  const channels: ReturnType<typeof createReadIpcFrameChannel>[] = [];
  async function open(sessionId: string) {
    const socket = createConnection(socketPath);
    socket.on('error', () => {});
    const channel = createReadIpcFrameChannel(socket);
    channels.push(channel);
    await channel.send({ type: 'hello', version: 1, binding, sessionId,
      clientNonce: randomBytes(32).toString('base64url') });
    return channel;
  }
  try {
    for (let i = 1; i <= READ_IPC_MAX_CONNECTIONS; i++) {
      const channel = await open(`held-${i}`);
      while (seenIds.length < i) {
        await Promise.race([
          new Promise<void>(resolve => waiters.push(resolve)),
          new Promise<never>((_, reject) => {
            const timer = setTimeout(() => reject(new Error('lookup not reached')), 1500);
            timer.unref();
          }),
        ]);
      }
      channel.close();
    }
    const queued = await open('queued-before-close');
    await new Promise(resolve => setTimeout(resolve, 50));
    const closing = host.close();
    await assert.rejects(queued.receive());
    release();
    await closing;
    assert.equal(seenIds.includes('queued-before-close'), false);
    assert.equal(seenIds.length, READ_IPC_MAX_CONNECTIONS);
  } finally {
    release();
    for (const channel of channels) channel.close();
    await host.close().catch(() => {});
    authority.close();
    await rm(dir, { recursive: true, force: true });
  }
});
