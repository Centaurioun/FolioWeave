import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect, type Socket } from 'node:net';
import { once } from 'node:events';
import { createReadIpcFrameChannel, createReadIpcRpcTransport } from '../src/server/mcp/read-ipc-frames.ts';
import { READ_IPC_MAX_FRAME } from '../src/server/mcp/read-ipc-contract.ts';

async function pair() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const accepted = once(server, 'connection');
  const client = connect(address.port, '127.0.0.1');
  const [peer] = await accepted as [Socket];
  server.close();
  return { client, peer };
}
function frame(bytes: Buffer) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}
test('frames handle fragmented headers, UTF-8 and multiple messages', async () => {
  const { client, peer } = await pair();
  const channel = createReadIpcFrameChannel(peer);
  try {
    const bytes = Buffer.concat([frame(Buffer.from('"Türkçe"')), frame(Buffer.from('{"a":1}'))]);
    client.write(bytes.subarray(0, 2));
    client.write(bytes.subarray(2));
    assert.equal(await channel.receive(), 'Türkçe');
    assert.deepEqual(await channel.receive(), { a: 1 });
    const reply = createReadIpcFrameChannel(client);
    await channel.send({ ok: true });
    assert.deepEqual(await reply.receive(), { ok: true });
    reply.close();
  } finally { channel.close(); client.destroy(); }
});
test('rejects oversized headers, malformed UTF-8 and invalid JSON', async () => {
  const oversized = Buffer.alloc(4);
  oversized.writeUInt32BE(READ_IPC_MAX_FRAME + 1);
  for (const bytes of [oversized, frame(Buffer.from([0x22, 0xff, 0x22])), frame(Buffer.from('{'))]) {
    const { client, peer } = await pair();
    const channel = createReadIpcFrameChannel(peer);
    try {
      const received = channel.receive();
      client.write(bytes);
      await assert.rejects(received);
    } finally { channel.close(); client.destroy(); }
  }
});
test('rejects oversized outbound frames and concurrent readers', async () => {
  const { client, peer } = await pair();
  const channel = createReadIpcFrameChannel(peer);
  try {
    const first = channel.receive();
    const firstRejected = assert.rejects(first);
    await assert.rejects(channel.receive());
    await assert.rejects(channel.send('x'.repeat(READ_IPC_MAX_FRAME)));
    await firstRejected;
  } finally { channel.close(); client.destroy(); }
});
test('RPC transport rejects invalid IDs and closes exactly once', async () => {
  const { client, peer } = await pair();
  const transport = createReadIpcRpcTransport(createReadIpcFrameChannel(peer));
  let closes = 0;
  transport.onclose = () => { closes++; };
  try {
    await transport.start();
    await assert.rejects(transport.send({ jsonrpc: '2.0', method: 'x', id: 'x'.repeat(129) }));
    await transport.close();
    assert.equal(closes, 1);
  } finally { await transport.close(); client.destroy(); }
});

test('bounds queued frames and rejects unsafe numeric IDs', async () => {
  const first = await pair();
  const channel = createReadIpcFrameChannel(first.peer);
  try {
    first.client.write(Buffer.concat(Array.from({ length: 17 }, () => frame(Buffer.from('null')))));
    await once(first.peer, 'close');
    await assert.rejects(channel.receive());
  } finally { channel.close(); first.client.destroy(); }
  const second = await pair();
  const transport = createReadIpcRpcTransport(createReadIpcFrameChannel(second.peer));
  try {
    await transport.start();
    await assert.rejects(transport.send({ jsonrpc: '2.0', method: 'x', id: Number.MAX_SAFE_INTEGER + 1 }));
  } finally { await transport.close(); second.client.destroy(); }
});

test('limits outstanding requests', async () => {
  const { client, peer } = await pair();
  const transport = createReadIpcRpcTransport(createReadIpcFrameChannel(peer));
  try {
    await transport.start();
    for (let id = 0; id < 16; id++) await transport.send({ jsonrpc: '2.0', method: 'x', id });
    await assert.rejects(transport.send({ jsonrpc: '2.0', method: 'x', id: 16 }));
  } finally { await transport.close(); client.destroy(); }
});

test('matches responses and preserves bidirectional SDK messages', async () => {
  const { client, peer } = await pair();
  const left = createReadIpcRpcTransport(createReadIpcFrameChannel(client));
  const right = createReadIpcRpcTransport(createReadIpcFrameChannel(peer));
  let resolveResponse!: () => void;
  const response = new Promise<void>(resolve => { resolveResponse = resolve; });
  right.onmessage = message => {
    if ('method' in message && 'id' in message) {
      void right.send({ jsonrpc: '2.0', id: message.id, result: { ok: true } });
    }
  };
  left.onmessage = message => {
    assert.deepEqual(message, { jsonrpc: '2.0', id: 'request', result: { ok: true } });
    resolveResponse();
  };
  try {
    await left.start();
    await right.start();
    await left.send({ jsonrpc: '2.0', method: 'x', id: 'request' });
    await response;
  } finally { await left.close(); await right.close(); }
});

test('round trips null values in handshake and RPC payloads', async () => {
  const { client, peer } = await pair();
  const left = createReadIpcFrameChannel(client);
  const right = createReadIpcFrameChannel(peer);
  try {
    const value = { authorityGeneration: null, result: [null, { value: null }] };
    await left.send(value);
    assert.deepEqual(await right.receive(), value);
  } finally { left.close(); right.close(); }
});
