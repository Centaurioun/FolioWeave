import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { mkdtemp, realpath, rm, writeFile, readFile, chmod, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { connectReadIpc, listenReadIpc } from '../src/server/mcp/read-ipc-auth.ts';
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
