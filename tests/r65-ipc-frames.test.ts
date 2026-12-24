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
