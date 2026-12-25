import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, readdirSync, readFileSync, lstatSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createConnection } from 'node:net';
import { createReadIpcFrameChannel } from '../src/server/mcp/read-ipc-frames.ts';
import { READ_IPC_VERSION } from '../src/server/mcp/read-ipc-contract.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { READ_SCHEMA_VERSION, ReadResultSchema, type ReadBinding, type ReadIdentity, type ReadSnapshotSource } from '../src/server/mcp/read-contract.ts';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';
import { listenReadIpc } from '../src/server/mcp/read-ipc-auth.ts';

const binding: ReadBinding = {
  workspaceId: 'workspace-1', serviceId: 'service-1', runtimeVersion: 'runtime-1',
  schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'generation-1',
};
const secret = () => randomBytes(32).toString('base64url');
const project = (id: string) => ({
  projectId: id, name: 'Synthetic ' + id, publicationTitle: 'Synthetic issue',
  createdAt: '2026-01-01T00:00:00.000Z', isSampleData: true, fileCount: 1, issuePlanCount: 0,
});

function tree(root: string): unknown[] {
  const result: unknown[] = [];
  function visit(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const stat = lstatSync(file);
      result.push({ path: path.relative(root, file), mode: stat.mode, mtimeMs: stat.mtimeMs,
        hash: stat.isFile() ? createHash('sha256').update(readFileSync(file)).digest('hex') : null });
      if (stat.isDirectory()) visit(file);
    }
  }
  visit(root);
  return result;
}

async function fixture() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fw-r65-')));
  const protectedRoot = path.join(root, 'protected');
  mkdirSync(protectedRoot);
  writeFileSync(path.join(protectedRoot, 'synthetic-manuscript.txt'), 'Synthetic authored text');
  const socketPath = path.join(root, 'read.sock');
  let now = 1000;
  const authority = createReadSessionAuthority({ binding, now: () => now });
  const sessions = new Map<string, { secret: string; readCredential: string }>();
  function issue(actorId: string, projectId: string, ttl = 60_000) {
    const identity: ReadIdentity = { binding, actorId,
      capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
      projectIds: [projectId], jobIds: ['job-' + actorId] };
    const readCredential = authority.issue(identity, ttl);
    const sessionId = 'session-' + actorId;
    const ipcSecret = secret();
    sessions.set(sessionId, { secret: ipcSecret, readCredential });
    return { socketPath, binding, sessionId, secret: ipcSecret, readCredential };
  }
  const source: ReadSnapshotSource = { async read(identity) {
    return { binding, actorId: identity.actorId, revision: 'revision-1',
      projects: identity.projectIds.map(project),
      jobs: identity.jobIds.map(jobId => ({ jobId, projectId: identity.projectIds[0]!, ownerActorId: identity.actorId, state: 'SUCCEEDED' as const })) };
  } };
  const options = { socketPath, binding, authority, source, resolveSession: (id: string) => sessions.get(id) ?? null };
  const host = await listenReadIpc(options);
  const clients: Client[] = [];
  async function connect(config: object) {
    const client = new Client({ name: 'r65-synthetic-client', version: '1.0.0' });
    clients.push(client);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--experimental-strip-types', path.resolve('scripts/r65-read-ipc-bridge.ts')],
      env: { ...process.env, FW_READ_IPC_CONFIG: JSON.stringify(config) } as Record<string, string>,
      stderr: 'pipe',
    });
    await client.connect(transport, { timeout: 5000 });
    return client;
  }
  return { root, protectedRoot, authority, sessions, options, host, issue, connect,
    advance: (ms: number) => { now += ms; },
    async close() {
      for (const client of clients) await client.close().catch(() => {});
      await host.close();
      authority.close();
      rmSync(root, { recursive: true, force: true });
    } };
}

async function call(client: Client, name: string, args: Record<string, string> = {}) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 6000 });
  const text = (response.content as Array<{ text?: string }>)[0]?.text;
  const result = ReadResultSchema.parse(JSON.parse(text ?? ''));
  return { response, result };
}

test('R65 real stdio SDK bridge discovers and executes four scoped read tools without protected writes', { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const alice = f.issue('alice', 'project-a');
    const bob = f.issue('bob', 'project-b');
    const before = tree(f.protectedRoot);
    const { readCredential: _a, ...ac } = alice;
    const { readCredential: _b, ...bc } = bob;
    const [a, b] = await Promise.all([f.connect(ac), f.connect(bc)]);
    assert.equal(a.getServerVersion()?.name, 'folioweave-read-only');
    assert.equal(a.getServerVersion()?.version, '1.0.0');
    const tools = await a.listTools(undefined, { timeout: 5000 });
    assert.deepEqual(tools.tools.map(t => t.name).sort(), ['get_job_status', 'get_project_overview', 'list_projects', 'system_status']);
    for (const [client, name, args] of [
      [a, 'system_status', {}], [a, 'list_projects', {}],
      [a, 'get_project_overview', { projectId: 'project-a' }],
      [a, 'get_job_status', { jobId: 'job-alice' }],
      [b, 'get_project_overview', { projectId: 'project-b' }],
    ] as const) {
      const { result } = await call(client, name, args);
      assert.equal(result.status, 'OK');
      if (result.status === 'OK') assert.equal(result.kind, name);
    }
    const denied = await call(b, 'get_project_overview', { projectId: 'project-a' });
    assert.equal(denied.result.status, 'ERROR');
    if (denied.result.status === 'ERROR') assert.equal(denied.result.error.code, 'FORBIDDEN');
    assert.equal(JSON.stringify(denied.response).includes('Synthetic project-a'), false);
    assert.deepEqual(tree(f.protectedRoot), before);
  } finally { await f.close(); }
});

test('R65 rejects incorrect secrets and binding or generation mismatches', { timeout: 25000 }, async () => {
  const f = await fixture();
  try {
    const session = f.issue('alice', 'project-a');
    // Strip host-only credentials from the bridge configuration.
    const { readCredential: _credential, ...config } = session;
    for (const invalid of [
      { ...config, secret: secret() },
      { ...config, sessionId: 'unknown-session' },
      { ...config, binding: { ...binding, workspaceId: 'other-workspace' } },
      { ...config, binding: { ...binding, authorityGeneration: 'generation-2' } },
    ]) {
      await assert.rejects(async () => {
        const client = await f.connect(invalid);
        const result = await call(client, 'system_status');
        if (result.result.status === 'ERROR') throw new Error('Denied');
        assert.fail('invalid handshake produced a successful read');
      }, error => !(error instanceof assert.AssertionError));
    }
  } finally { await f.close(); }
});

test('R65 rechecks authority on existing connections after revoke and expiry', { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const alice = f.issue('alice', 'project-a');
    const bob = f.issue('bob', 'project-b', 10);
    const { readCredential: _a, ...ac } = alice;
    const { readCredential: _b, ...bc } = bob;
    const [a, b] = await Promise.all([f.connect(ac), f.connect(bc)]);
    assert.equal((await call(a, 'system_status')).result.status, 'OK');
    assert.equal((await call(b, 'system_status')).result.status, 'OK');
    f.authority.revoke(alice.readCredential);
    f.advance(10);
    for (const client of [a, b]) {
      const { result } = await call(client, 'system_status');
      assert.equal(result.status, 'ERROR');
      if (result.status === 'ERROR') assert.ok(['UNAUTHENTICATED', 'IDENTITY_MISMATCH'].includes(result.error.code));
    }
  } finally { await f.close(); }
});

test('R65 disconnect does not prevent a fresh independent client from reading', { timeout: 20000 }, async () => {
  const f = await fixture();
  try {
    const { readCredential: _credential, ...config } = f.issue('alice', 'project-a');
    const first = await f.connect(config);
    assert.equal((await call(first, 'system_status')).result.status, 'OK');
    await first.close();
    const second = await f.connect(config);
    assert.equal((await call(second, 'system_status')).result.status, 'OK');
  } finally { await f.close(); }
});

test('R65 rejects replayed client proof against a fresh server nonce', { timeout: 12000 }, async () => {
  const f = await fixture();
  const sockets: ReturnType<typeof createConnection>[] = [];
  try {
    const config = f.issue('alice', 'project-a');
    const clientNonce = secret();
    function clientProof(serverNonce: string) {
      return createHmac('sha256', Buffer.from(config.secret, 'base64url'))
        .update(JSON.stringify(['fw-read-ipc-v1', 'client', binding, config.sessionId, clientNonce, serverNonce]))
        .digest('base64url');
    }
    async function challenge() {
      const socket = createConnection(config.socketPath);
      sockets.push(socket);
      socket.on('error', () => {});
      const channel = createReadIpcFrameChannel(socket);
      await channel.send({ type: 'hello', version: READ_IPC_VERSION, binding, sessionId: config.sessionId, clientNonce });
      const message = await channel.receive() as { type: string; serverNonce: string };
      assert.equal(message.type, 'challenge');
      return { channel, message };
    }
    const first = await challenge();
    const capturedProof = clientProof(first.message.serverNonce);
    await first.channel.send({ type: 'proof', proof: capturedProof });
    const ready = await first.channel.receive() as { type: string };
    assert.equal(ready.type, 'ready');
    first.channel.close();
    const second = await challenge();
    assert.notEqual(second.message.serverNonce, first.message.serverNonce);
    await second.channel.send({ type: 'proof', proof: capturedProof });
    await assert.rejects(second.channel.receive());
  } finally {
    for (const socket of sockets) socket.destroy();
    await f.close();
  }
});

test('R65 host restart permits a new connection and closes the old one', { timeout: 20000 }, async () => {
  const f = await fixture();
  let restarted: Awaited<ReturnType<typeof listenReadIpc>> | undefined;
  try {
    const { readCredential: _credential, ...config } = f.issue('alice', 'project-a');
    const first = await f.connect(config);
    assert.equal((await call(first, 'system_status')).result.status, 'OK');
    await f.host.close();
    await assert.rejects(() => call(first, 'system_status'));
    restarted = await listenReadIpc(f.options);
    const second = await f.connect(config);
    assert.equal((await call(second, 'system_status')).result.status, 'OK');
  } finally {
    await restarted?.close();
    await f.close();
  }
});

test('R65 idle handshake is closed within the handshake deadline', { timeout: 8000 }, async () => {
  const f = await fixture();
  const socket = createConnection(f.options.socketPath);
  socket.on('error', () => {});
  const channel = createReadIpcFrameChannel(socket);
  try {
    await assert.rejects(channel.receive());
  } finally {
    channel.close();
    await f.close();
  }
});
