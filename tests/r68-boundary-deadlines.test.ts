import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { createReadIpcFrameChannel, createReadIpcRequestWindow } from '../src/server/mcp/read-ipc-frames.ts';
import { createReadBoundaryTransport } from '../src/server/mcp/read-boundary.ts';
import { READ_IPC_REQUEST_MS } from '../src/server/mcp/read-ipc-contract.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const ping = (id: number) => ({ jsonrpc: '2.0' as const, id, method: 'ping' });
const reply = (id: number) => ({ jsonrpc: '2.0' as const, id, result: {} });

test('socket write times out and destroys the socket', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false,
    write() { return false; },
    destroy() { this.destroyed = true; },
  });
  const channel = createReadIpcFrameChannel(socket as unknown as Socket);
  let rejected = false;
  const observed = channel.send(ping(1)).catch(() => { rejected = true; });
  t.mock.timers.tick(READ_IPC_REQUEST_MS + 1);
  await tick();
  try { assert.equal(rejected, true); assert.equal(socket.destroyed, true); }
  finally { channel.close(); await observed; }
});

for (const kind of ['response', 'error'] as const) {
  test('boundary closes on stalled raw ' + kind + ' send', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let closed = false;
    let release!: () => void;
    const raw: Transport = {
      async start() {}, async close() { closed = true; },
      send: () => new Promise<void>(resolve => { release = resolve; }),
    };
    const boundary = createReadBoundaryTransport(raw);
    boundary.onmessage = () => {};
    await boundary.start();
    if (kind === 'response') raw.onmessage?.(ping(1));
    else raw.onmessage?.({ jsonrpc: '2.0', id: 1, method: 'unknown' });
    const observed = kind === 'response' ? boundary.send(reply(1)).catch(() => {}) : Promise.resolve();
    t.mock.timers.tick(READ_IPC_REQUEST_MS + 1);
    await tick();
    try { assert.equal(closed, true); }
    finally { release?.(); await boundary.close(); await observed; }
  });
}

test('completed IPC IDs cannot be reused by a later request', () => {
  const window = createReadIpcRequestWindow(() => {});
  try {
    window.start(1);
    assert.equal(window.complete(1), true);
    assert.equal(window.complete(1), false);
    assert.throws(() => window.start(1));
  } finally { window.clear(); }
});
