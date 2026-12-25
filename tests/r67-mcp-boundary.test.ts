import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createReadOnlyMcpServer } from '../src/server/mcp/read-adapter.ts';
import { createReadBoundaryTransport } from '../src/server/mcp/read-boundary.ts';

test('boundary rejects unknown tools and malformed arguments without querying or leaking input', async () => {
  let calls = 0;
  const server = createReadOnlyMcpServer({ query: async () => { calls++; throw new Error('private'); } });
  const [client, raw] = InMemoryTransport.createLinkedPair();
  const replies: JSONRPCMessage[] = [];
  client.onmessage = m => replies.push(m);
  await server.connect(createReadBoundaryTransport(raw));
  await client.start();
  async function send(m: JSONRPCMessage) {
    const count = replies.length;
    await client.send(m);
    for (let i = 0; i < 100 && replies.length === count; i++) await new Promise(r => setTimeout(r, 2));
    assert.equal(replies.length, count + 1);
    return replies[count]!;
  }
  try {
    await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const unknown = await send({ jsonrpc: '2.0', id: 99, method: 'PRIVATE_SENTINEL' });
    assert.ok('error' in unknown && unknown.error.code === -32601);
    assert.equal(JSON.stringify(unknown).includes('PRIVATE_SENTINEL'), false);
    for (const [id, name, args] of [
      [2, '__proto__', {}], [3, 'missing', { secret: 'PRIVATE_SENTINEL' }],
      [4, 'get_project_overview', { projectId: 'bad space' }],
      [5, 'system_status', { secret: 'PRIVATE_SENTINEL' }],
      [6, 'get_job_status', { jobId: 'x'.repeat(5000) }],
    ] as const) {
      const reply = await send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
      assert.ok('error' in reply);
      assert.equal(JSON.stringify(reply).includes('PRIVATE_SENTINEL'), false);
      assert.ok(Buffer.byteLength(JSON.stringify(reply)) < 512);
      assert.equal(reply.id, id);
    }
    assert.equal(calls, 0);
  } finally { await client.close(); await server.close(); }
});

import { PassThrough } from 'node:stream';
import { createReadBoundaryStdio } from '../src/server/mcp/read-boundary-stdio.ts';
import { boundedReadJson, READ_BOUNDARY } from '../src/server/mcp/read-boundary.ts';

test('bounded JSON rejects cycles, accessors, depth, items and escaped expansion', () => {
  const cycle: unknown[] = []; cycle.push(cycle);
  let touched = false;
  const accessor = Object.defineProperty({}, 'secret', { enumerable: true, get() { touched = true; return 'x'; } });
  let nested: unknown = {};
  for (let i = 0; i < READ_BOUNDARY.depth + 2; i++) nested = [nested];
  for (const value of [cycle, accessor, nested, Array(3000).fill(0), '\n'.repeat(100)])
    assert.equal(boundedReadJson(value, 150), false);
  assert.equal(touched, false);
  assert.equal(boundedReadJson({ ok: '✓' }, 100), true);
});

test('stdio bounds partial frames and rejects invalid UTF-8 before dispatch', async () => {
  for (const chunks of [
    [Buffer.alloc(READ_BOUNDARY.frameBytes, 65), Buffer.from('A')],
    [Buffer.from([0xff, 10])],
    [Buffer.from('{bad}\n')],
  ]) {
    const input = new PassThrough(), output = new PassThrough();
    const transport = createReadBoundaryStdio(input, output);
    let messages = 0, errors = 0, closes = 0;
    transport.onmessage = () => { messages++; };
    transport.onerror = error => { errors++; assert.equal(error.message, 'Invalid read transport'); };
    transport.onclose = () => { closes++; };
    await transport.start();
    for (const chunk of chunks) input.write(chunk);
    assert.equal(messages, 0); assert.equal(errors, 1); assert.equal(closes, 1);
    input.destroy(); output.destroy();
  }
});

test('bounded stdio and host wrapper preserve discovery and valid calls', async () => {
  const input = new PassThrough(), output = new PassThrough();
  const server = createReadOnlyMcpServer({ query: async () => ({
    schemaVersion: '1.0.0', observedAt: '2026-12-24T00:00:00.000Z', status: 'OK',
    kind: 'system_status', workspaceId: 'w', revision: 'r', data: { readOnly: true },
  }) });
  const replies: Record<string, unknown>[] = [];
  output.on('data', chunk => replies.push(JSON.parse(chunk.toString())));
  const boundary = createReadBoundaryTransport(createReadBoundaryStdio(input, output));
  await server.connect(boundary);
  async function request(message: unknown) {
    const n = replies.length;
    input.write(JSON.stringify(message) + '\n');
    for (let i = 0; i < 100 && replies.length === n; i++) await new Promise(r => setTimeout(r, 2));
    assert.equal(replies.length, n + 1);
    return replies[n]!;
  }
  try {
    await request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const list = await request({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(((list.result as { tools: unknown[] }).tools).length, 4);
    const result = await request({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'system_status', arguments: {} } });
    assert.ok(result.result);
  } finally { await server.close(); input.destroy(); output.destroy(); }
});

import { ReadResultSchema } from '../src/server/mcp/read-contract.ts';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

test('bounded correlation, cancellation, concurrency and error containment', async () => {
  const sent: JSONRPCMessage[] = [], forwarded: JSONRPCMessage[] = [];
  let closed = 0;
  const raw: Transport = {
    async start() {}, async close() { closed++; }, async send(m) { sent.push(m); },
  };
  const boundary = createReadBoundaryTransport(raw);
  boundary.onmessage = m => forwarded.push(m);
  await boundary.start();
  const receive = (m: JSONRPCMessage) => raw.onmessage?.(m);
  const init: JSONRPCMessage = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  } };
  receive(init);
  await boundary.send({ jsonrpc: '2.0', id: 1, result: {
    protocolVersion: '2025-11-25', serverInfo: { name: 'folioweave-read-only', version: '1.0.0' },
    capabilities: { tools: { listChanged: true } },
  } });
  receive({ jsonrpc: '2.0', method: 'notifications/initialized' });
  for (let id = 2; id < 18; id++) receive({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'system_status', arguments: {} } });
  const count = forwarded.length;
  receive({ jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'system_status', arguments: {} } });
  assert.equal(forwarded.length, count);
  assert.ok('error' in sent.at(-1)!);
  receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  const before = sent.length;
  await boundary.send({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'PRIVATE_SENTINEL' } });
  assert.equal(sent.length, before);
  await boundary.send({ jsonrpc: '2.0', id: 2, result: { data: 'x'.repeat(50000) } });
  assert.equal(sent.length, before);
  await boundary.send({ jsonrpc: '2.0', id: 3, error: { code: -32603, message: 'PRIVATE_SENTINEL', data: 'secret' } });
  assert.equal(JSON.stringify(sent.at(-1)).includes('PRIVATE_SENTINEL'), false);
  await boundary.send({ jsonrpc: '2.0', id: 4, result: { data: 'x'.repeat(50000) } });
  assert.ok('error' in sent.at(-1)!);
  assert.ok(Buffer.byteLength(JSON.stringify(sent.at(-1))) <= READ_BOUNDARY.errorBytes);
  await boundary.send({ jsonrpc: '2.0', id: 5, error: { code: -32602, message: 'private' } });
  const last = sent.at(-1)!;
  assert.ok('id' in last && last.id === 5);
  assert.equal(closed, 0);
  receive({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'system_status', arguments: {} } });
  assert.equal(closed, 1);
  await boundary.close();
});

test('uninitialized calls, spoofed notifications and unknown tools never reach query', async () => {
  let calls = 0;
  const server = createReadOnlyMcpServer({ query: async () => { calls++; throw new Error('secret'); } });
  const [client, raw] = InMemoryTransport.createLinkedPair();
  const replies: JSONRPCMessage[] = [];
  client.onmessage = m => replies.push(m);
  await server.connect(createReadBoundaryTransport(raw));
  await client.start();
  try {
    await client.send({ jsonrpc: '2.0', id: 'before', method: 'tools/call', params: { name: 'system_status', arguments: {} } });
    await new Promise(r => setImmediate(r));
    assert.ok(replies.some(m => 'id' in m && m.id === 'before' && 'error' in m));
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await new Promise(r => setImmediate(r));
    assert.equal(calls, 0);
  } finally { await client.close(); await server.close(); }
});

test('successful tool replies discard all non-contract envelope fields', async () => {
  const sent: JSONRPCMessage[] = [];
  const raw: Transport = { async start() {}, async close() {}, async send(m) { sent.push(m); } };
  const boundary = createReadBoundaryTransport(raw);
  await boundary.start();
  raw.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  } });
  await boundary.send({ jsonrpc: '2.0', id: 1, result: {
    protocolVersion: '2025-11-25', serverInfo: { name: 'folioweave-read-only', version: '1.0.0' },
    capabilities: { tools: { listChanged: true } },
  } });
  raw.onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized' });
  raw.onmessage?.({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'system_status', arguments: {} } });
  const projection = ReadResultSchema.parse({ schemaVersion: '1.0.0', observedAt: '2026-12-24T00:00:00.000Z',
    status: 'OK', kind: 'system_status', workspaceId: 'w', revision: 'r', data: { readOnly: true } });
  const response = { jsonrpc: '2.0', id: 2, extra: 'PRIVATE_SENTINEL', result: {
    extra: 'PRIVATE_SENTINEL', structuredContent: { result: projection, extra: 'PRIVATE_SENTINEL' },
    content: [{ type: 'text', text: JSON.stringify(projection), extra: 'PRIVATE_SENTINEL' }],
  } };
  await boundary.send(response as JSONRPCMessage);
  const last = sent.at(-1)!;
  assert.equal(JSON.stringify(last).includes('PRIVATE_SENTINEL'), false);
  assert.deepEqual(last, { jsonrpc: '2.0', id: 2, result: {
    structuredContent: { result: projection }, content: [{ type: 'text', text: JSON.stringify(projection) }],
  } });
  await boundary.close();
});

test('non-tool responses cannot carry outer extensions or ping data', async () => {
  const sent: JSONRPCMessage[] = [];
  const raw: Transport = { async start() {}, async close() {}, async send(m) { sent.push(m); } };
  const boundary = createReadBoundaryTransport(raw);
  await boundary.start();
  raw.onmessage?.({ jsonrpc: '2.0', id: 7, method: 'ping' });
  await boundary.send({ jsonrpc: '2.0', id: 7, result: { secret: 'PRIVATE_SENTINEL' }, extra: 'PRIVATE_SENTINEL' } as JSONRPCMessage);
  assert.deepEqual(sent[0], { jsonrpc: '2.0', id: 7, result: {} });
  await boundary.close();
});

for (const requestId of [0, 2]) test('SDK cancellation aborts request ' + requestId + ' and suppresses its late reply', async () => {
  let started!: () => void, aborted!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  const abort = new Promise<void>(resolve => { aborted = resolve; });
  async function within(work: Promise<void>, label: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + ' timed out')), 1_000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }
  let calls = 0;
  const server = createReadOnlyMcpServer({ query: async (_request, signal) => {
    calls++;
    started();
    await new Promise<void>(resolve => {
      if (signal?.aborted) { aborted(); resolve(); }
      else signal?.addEventListener('abort', () => { aborted(); resolve(); }, { once: true });
    });
    throw new Error('PRIVATE_SENTINEL');
  } });
  const [client, raw] = InMemoryTransport.createLinkedPair();
  const replies: JSONRPCMessage[] = [];
  client.onmessage = m => replies.push(m);
  await server.connect(createReadBoundaryTransport(raw));
  await client.start();
  async function waitFor(id: number) {
    for (let i = 0; i < 100 && !replies.some(m => 'id' in m && m.id === id); i++)
      await new Promise(r => setTimeout(r, 2));
    assert.ok(replies.some(m => 'id' in m && m.id === id));
  }
  try {
    await client.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
    } });
    await waitFor(1);
    await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await client.send({ jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { name: 'system_status', arguments: {} } });
    await within(start, 'Query start');
    await client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'test' } });
    await within(abort, 'Query abort');
    await client.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    await waitFor(3);
    assert.equal(calls, 1);
    assert.equal(replies.some(m => 'id' in m && m.id === requestId), false);
    assert.equal(JSON.stringify(replies).includes('PRIVATE_SENTINEL'), false);
  } finally { await client.close(); await server.close(); }
});

test('zero ID response is restored', async () => {
  const server = createReadOnlyMcpServer({ query: async () => { throw new Error('unexpected'); } });
  const [client, raw] = InMemoryTransport.createLinkedPair();
  const replies: JSONRPCMessage[] = [];
  client.onmessage = m => replies.push(m);
  await server.connect(createReadBoundaryTransport(raw));
  await client.start();
  try {
    await client.send({ jsonrpc: '2.0', id: 0, method: 'ping' });
    for (let i = 0; i < 100 && !replies.length; i++) await new Promise(r => setTimeout(r, 2));
    assert.deepEqual(replies[0], { jsonrpc: '2.0', id: 0, result: {} });
  } finally { await client.close(); await server.close(); }
});

test('private SDK ID cannot be reused by a concurrent wire request', async () => {
  const sent: JSONRPCMessage[] = [], forwarded: JSONRPCMessage[] = [];
  const raw: Transport = { async start() {}, async close() {}, async send(m) { sent.push(m); } };
  const boundary = createReadBoundaryTransport(raw);
  boundary.onmessage = m => forwarded.push(m);
  await boundary.start();
  raw.onmessage?.({ jsonrpc: '2.0', id: 0, method: 'ping' });
  const internal = forwarded[0]!;
  assert.ok('id' in internal && typeof internal.id === 'number' && internal.id !== 0);
  raw.onmessage?.({ jsonrpc: '2.0', id: internal.id, method: 'ping' });
  assert.equal(forwarded.length, 1);
  assert.ok('error' in sent[0]!);
  await boundary.send({ jsonrpc: '2.0', id: internal.id, result: {} });
  assert.deepEqual(sent[1], { jsonrpc: '2.0', id: 0, result: {} });
  await boundary.close();
});
