import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createReadOnlyMcpServer } from '../src/server/mcp/read-adapter.ts';
import { READ_MAX_BYTES, READ_SCHEMA_VERSION, ReadResultSchema } from '../src/server/mcp/read-contract.ts';

function result(count: number) {
  return ReadResultSchema.parse({
    schemaVersion: READ_SCHEMA_VERSION, observedAt: '2026-12-24T00:00:00.000Z',
    status: 'OK', kind: 'list_projects', workspaceId: 'workspace-1', revision: 'rev-1',
    data: Array.from({ length: count }, (_, i) => ({
      projectId: 'p' + i, name: '"İ🙂\\\n'.repeat(22), publicationTitle: 'Synthetic',
      createdAt: '2026-12-24T00:00:00.000Z', isSampleData: true, fileCount: 1, issuePlanCount: 1,
    })),
  });
}

function anticipatedBytes(count: number) {
  const value = result(count);
  return Buffer.byteLength(JSON.stringify({
    content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: { result: value },
  }));
}

test('SDK wire envelope is bounded with escaped UTF-8, and domain failures set isError', async () => {
  let count = 1;
  while (count < 100 && anticipatedBytes(count + 1) <= READ_MAX_BYTES - 128) count++;
  assert.ok(count > 1 && count < 100);
  assert.ok(anticipatedBytes(count) > READ_MAX_BYTES * 0.9);
  const server = createReadOnlyMcpServer({ query: async () => result(count) });
  const client = new Client({ name: 'wire-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const tools = await client.listTools();
    const ok = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.ok(Buffer.byteLength(JSON.stringify(ok)) <= READ_MAX_BYTES);
    assert.notEqual(ok.isError, true);
    const content = ok.content as Array<{ type: string; text?: string }>;
    assert.equal(content.length, 1);
    const parsed = ReadResultSchema.parse(JSON.parse(content[0]?.text ?? ''));
    const okStructured = ok.structuredContent as Record<string, unknown> | undefined;
    assert.equal(parsed.status, 'OK');

    count += 2;
    assert.ok(anticipatedBytes(count) > READ_MAX_BYTES);
    const oversized = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(oversized.isError, true);
    assert.ok(Buffer.byteLength(JSON.stringify(oversized)) <= READ_MAX_BYTES);
    const failure = ReadResultSchema.parse(JSON.parse((oversized.content as Array<{ text?: string }>)[0]?.text ?? ''));
    assert.equal(failure.status, 'ERROR');
    if (failure.status === 'ERROR') assert.equal(failure.error.code, 'RESULT_TOO_LARGE');
    assert.deepEqual(okStructured, { result: parsed });
    assert.deepEqual(oversized.structuredContent, { result: failure });
    assert.ok(tools.tools.find(tool => tool.name === 'list_projects')?.outputSchema);
  } finally {
    await client.close();
    await server.close();
  }
});

test('domain failures from a trusted client are exposed as MCP errors', async () => {
  const failure = ReadResultSchema.parse({
    schemaVersion: READ_SCHEMA_VERSION, observedAt: '2026-12-24T00:00:00.000Z',
    status: 'ERROR', error: { code: 'FORBIDDEN', retryable: false },
  });
  const server = createReadOnlyMcpServer({ query: async () => failure });
  const client = new Client({ name: 'wire-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const response = await client.callTool({ name: 'system_status', arguments: {} });
    assert.equal(response.isError, true);
    assert.deepEqual(response.structuredContent, { result: failure });
    assert.deepEqual(JSON.parse((response.content as Array<{ text?: string }>)[0]?.text ?? ''), failure);
  } finally {
    await client.close();
    await server.close();
  }
});
