import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { forwardReadIpcStdio } from '../src/server/mcp/read-ipc-bridge.ts';
import { createReadBoundaryTransport } from '../src/server/mcp/read-boundary.ts';
import { READ_IPC_REQUEST_MS, type ReadIpcFrameChannel } from '../src/server/mcp/read-ipc-contract.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const ping = (id: number) => ({ jsonrpc: '2.0' as const, id, method: 'ping' });
const reply = (id: number) => ({ jsonrpc: '2.0' as const, id, result: {} });

test('stalled channel send is bounded even for a notification at EOF', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = new PassThrough(), output = new PassThrough();
  let closed = false, release!: () => void;
  const channel: ReadIpcFrameChannel = {
    send: () => new Promise<void>(resolve => { release = resolve; }),
    receive: () => new Promise(() => {}),
    close() { closed = true; },
  };
  const running = forwardReadIpcStdio(channel, input, output);
  let settled = false;
  const observed = running.then(() => { settled = true; }, () => { settled = true; });
  input.end(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await tick();
  t.mock.timers.tick(READ_IPC_REQUEST_MS + 1);
  await tick();
  try { assert.equal(settled, true); assert.equal(closed, true); }
  finally { release?.(); await observed; }
});

test('stalled stdout remains bounded after response completes its request timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = new PassThrough();
  let release!: () => void, deliver!: (v: unknown) => void, closed = false;
  const output = new Writable({ write(_c, _e, cb) { release = cb; } });
  const channel: ReadIpcFrameChannel = {
    async send() {},
    receive: () => new Promise(resolve => { deliver = resolve; }),
    close() { closed = true; },
  };
  const running = forwardReadIpcStdio(channel, input, output);
  let settled = false;
  const observed = running.then(() => { settled = true; }, () => { settled = true; });
  input.end(JSON.stringify(ping(1)) + '\n');
  await tick(); deliver(reply(1)); await tick();
  t.mock.timers.tick(READ_IPC_REQUEST_MS + 1);
  await tick();
  try { assert.equal(settled, true); assert.equal(closed, true); }
  finally { release?.(); await observed; }
});

test('a late SDK reply cannot match a later wire ID after zero translation', async () => {
  const forwarded: unknown[] = [], sent: unknown[] = [];
  const raw: Transport = { async start() {}, async close() {}, async send(m) { sent.push(m); } };
  const boundary = createReadBoundaryTransport(raw);
  boundary.onmessage = m => forwarded.push(m);
  await boundary.start();
  try {
    raw.onmessage?.(ping(0));
    const internal = (forwarded[0] as { id: number }).id;
    await boundary.send(reply(internal));
    raw.onmessage?.(ping(internal));
    await boundary.send(reply(internal)).catch(() => {});
    assert.equal(forwarded.length, 1);
    assert.deepEqual(sent.filter(m => JSON.stringify(m) === JSON.stringify(reply(internal))), []);
  } finally { await boundary.close(); }
});

test('completed wire IDs cannot be reused for a later request', async () => {
  const forwarded: unknown[] = [], sent: unknown[] = [];
  let closes = 0;
  const raw: Transport = { async start() {}, async close() { closes++; }, async send(m) { sent.push(m); } };
  const boundary = createReadBoundaryTransport(raw);
  boundary.onmessage = m => forwarded.push(m);
  await boundary.start();
  raw.onmessage?.(ping(7));
  await boundary.send(reply(7));
  raw.onmessage?.(ping(7));
  assert.equal(forwarded.length, 1);
  assert.equal(closes, 1);
  await assert.rejects(boundary.send(reply(7)));
  assert.deepEqual(sent, [reply(7)]);
  await boundary.close();
});
