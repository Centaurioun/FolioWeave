import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createReadOnlyMcpServer } from '../src/server/mcp/read-adapter.ts';
import { READ_MAX_BYTES, READ_SCHEMA_VERSION, ReadResultSchema } from '../src/server/mcp/read-contract.ts';

async function connect() {
  const server = createReadOnlyMcpServer({
    query: async () => ({
      schemaVersion: READ_SCHEMA_VERSION, observedAt: '2026-12-24T00:00:00.000Z',
      status: 'OK', kind: 'system_status', workspaceId: 'workspace-1', revision: 'rev-1',
      data: { readOnly: true },
    }),
  });
  const [transport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (value: Record<string, unknown>) => void>();
  transport.onmessage = (message: JSONRPCMessage) => {
    if ('id' in message && typeof message.id === 'number') {
      const resolve = pending.get(message.id);
      if (resolve) { pending.delete(message.id); resolve(message as unknown as Record<string, unknown>); }
    }
  };
  await server.connect(serverTransport);
  await transport.start();
  let id = 0;
  async function request(method: string, params: Record<string, unknown> = {}) {
    const current = ++id;
    const response = new Promise<Record<string, unknown>>(resolve => pending.set(current, resolve));
    await transport.send({ jsonrpc: '2.0', id: current, method, params });
    const message = await response;
    assert.equal('error' in message, false, JSON.stringify(message));
    return message.result as Record<string, unknown>;
  }
  async function initialize(version: string) {
    const result = await request('initialize', {
      protocolVersion: version, capabilities: {}, clientInfo: { name: 'raw-test', version: '1.0.0' },
    });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return result;
  }
  async function close() {
    await transport.close();
    await server.close();
  }
  return { transport, request, initialize, close };
}

test('raw SDK negotiation supports pinned versions and falls back for unknown versions', { timeout: 10000 }, async () => {
  for (const [requested, negotiated] of [
    ['2025-11-25', '2025-11-25'],
    ['2025-06-18', '2025-06-18'],
    ['2024-11-05', '2024-11-05'],
    ['2099-01-01', '2025-11-25'],
  ]) {
    const connection = await connect();
    try {
      const init = await connection.initialize(requested!);
      assert.equal(init.protocolVersion, negotiated);
      assert.equal((init.serverInfo as { name: string }).name, 'folioweave-read-only');
      const listed = await connection.request('tools/list');
      const tools = listed.tools as Array<{ name: string }>;
      assert.deepEqual(tools.map(t => t.name).sort(), [
        'get_job_status', 'get_project_overview', 'list_projects', 'system_status',
      ]);
      const response = await connection.request('tools/call', { name: 'system_status', arguments: {} });
      assert.ok(Buffer.byteLength(JSON.stringify(response)) <= READ_MAX_BYTES);
      const content = response.content as Array<{ type: string; text: string }>;
      assert.equal(content.length, 1);
      assert.equal(content[0]?.type, 'text');
      const parsed = ReadResultSchema.parse(JSON.parse(content[0]!.text));
      assert.equal(parsed.status, 'OK');
    } finally {
      await connection.close();
    }
    await assert.rejects(connection.transport.send({ jsonrpc: '2.0', method: 'ping' }));
  }
  // Each connection has a fresh initialization and can issue a call after prior disconnects.
  const restarted = await connect();
  try {
    assert.equal((await restarted.initialize('2025-11-25')).protocolVersion, '2025-11-25');
    assert.ok(Array.isArray((await restarted.request('tools/list')).tools));
  } finally { await restarted.close(); }
});

test('disconnect rejects a pending SDK call without retry and a fresh pair works', { timeout: 5000 }, async () => {
  let calls = 0;
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const success = {
    schemaVersion: READ_SCHEMA_VERSION, observedAt: '2026-12-24T00:00:00.000Z',
    status: 'OK' as const, kind: 'system_status' as const,
    workspaceId: 'workspace-1', revision: 'rev-1', data: { readOnly: true as const },
  };
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  async function pair(block: boolean) {
    const server = createReadOnlyMcpServer({
      query: async () => {
        calls++;
        if (block) { markStarted(); await blocked; }
        return success;
      },
    });
    const client = new Client({ name: 'pending-test', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    return { server, client };
  }
  const first = await pair(true);
  try {
    const pending = first.client.callTool({ name: 'system_status', arguments: {} });
    const rejected = assert.rejects(pending);
    await started;
    await first.client.close();
    await rejected;
    assert.equal(calls, 1);
  } finally {
    release();
    await first.client.close();
    await first.server.close();
  }
  const second = await pair(false);
  try {
    const response = await second.client.callTool({ name: 'system_status', arguments: {} });
    assert.notEqual(response.isError, true);
    assert.equal(calls, 2);
    const content = response.content as Array<{ text?: string }>;
    assert.equal(ReadResultSchema.parse(JSON.parse(content[0]?.text ?? '')).status, 'OK');
  } finally {
    await second.client.close();
    await second.server.close();
  }
});
