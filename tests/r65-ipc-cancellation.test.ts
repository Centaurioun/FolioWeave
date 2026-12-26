import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { forwardReadIpcStdio } from '../src/server/mcp/read-ipc-bridge.ts';
import { createReadIpcRpcTransport, createReadIpcRequestWindow } from '../src/server/mcp/read-ipc-frames.ts';
import type { ReadIpcFrameChannel } from '../src/server/mcp/read-ipc-contract.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const request = (id: string | number) => ({ jsonrpc: '2.0' as const, id, method: 'ping' });
const cancel = (requestId: string | number) => ({
  jsonrpc: '2.0' as const, method: 'notifications/cancelled', params: { requestId },
});
const response = (id: string | number) => ({ jsonrpc: '2.0' as const, id, result: {} });

function channel() {
  const sent: unknown[] = [];
  let resolve: ((v: unknown) => void) | undefined;
  let reject: ((e: Error) => void) | undefined;
  const port: ReadIpcFrameChannel = {
    async send(v) { sent.push(v); },
    receive() { return new Promise((yes, no) => { resolve = yes; reject = no; }); },
    close() { reject?.(new Error('closed')); },
  };
  return { port, sent, async deliver(v: unknown) { assert.ok(resolve); resolve(v); await tick(); } };
}

test('stdio retires canceled requests, drops late replies and rejects reused IDs', async () => {
  const c = channel(), input = new PassThrough(), output = new PassThrough();
  const received: string[] = [];
  output.on('data', b => received.push(b.toString()));
  const running = forwardReadIpcStdio(c.port, input, output);
  const rejected = assert.rejects(running);
  const line = (v: unknown) => JSON.stringify(v) + '\n';
  input.write(line(request(1)) + line(cancel(1)));
  await tick();
  assert.deepEqual(c.sent, [request(1), cancel(1)]);
  await c.deliver(response(1));
  assert.deepEqual(received, []);
  input.write(line(request(1)));
  await rejected;
});

test('RPC transport retires outgoing and incoming IDs and suppresses late responses', async () => {
  const c = channel(), transport = createReadIpcRpcTransport(c.port);
  const delivered: unknown[] = [];
  transport.onmessage = m => delivered.push(m);
  await transport.start();
  await transport.send(request(1));
  await transport.send(cancel(1));
  await c.deliver(response(1));
  assert.deepEqual(delivered, []);
  await c.deliver(request('in'));
  await c.deliver(cancel('in'));
  await transport.send(response('in'));
  assert.deepEqual(delivered, [request('in'), cancel('in')]);
  assert.deepEqual(c.sent, [request(1), cancel(1)]);
  await assert.rejects(transport.send(request(1)));
  await transport.close();
});

test('EOF waits for the final response write to finish', async () => {
  const c = channel(), input = new PassThrough();
  let release: (() => void) | undefined;
  const output = new Writable({ write(_chunk, _encoding, callback) { release = callback; } });
  let finished = false;
  const running = forwardReadIpcStdio(c.port, input, output).then(() => { finished = true; });
  input.end(JSON.stringify(request(1)) + '\n');
  await tick();
  await c.deliver(response(1));
  assert.ok(release);
  assert.equal(finished, false);
  release();
  await running;
});

test('canceled IDs remain retired and bounded while distinct ID types remain independent', () => {
  const window = createReadIpcRequestWindow(() => {});
  try {
    window.start(1);
    window.start('1');
    assert.equal(window.cancel(1), true);
    assert.equal(window.complete(1), false);
    assert.equal(window.complete('1'), true);
    assert.throws(() => window.start(1));
    for (let id = 2; id <= 255; id++) { window.start(id); window.cancel(id); }
    // Both completed and canceled IDs consume the retirement budget.
    assert.throws(() => window.start(257));
  } finally { window.clear(); }
});

test('cancel releases the EOF drain without waiting for a response', async () => {
  const c = channel(), input = new PassThrough(), output = new PassThrough();
  const running = forwardReadIpcStdio(c.port, input, output);
  input.end([request(1), cancel(1)].map(v => JSON.stringify(v) + '\n').join(''));
  await running;
  assert.deepEqual(c.sent, [request(1), cancel(1)]);
});

test('cancellation cannot retire a different typed ID or a future request', async () => {
  const c = channel(), transport = createReadIpcRpcTransport(c.port);
  await transport.start();
  await transport.send(request(1));
  await transport.send(cancel('1'));
  assert.deepEqual(c.sent, [request(1)]);
  await transport.send(request('1'));
  await transport.send(cancel('1'));
  const delivered: unknown[] = [];
  transport.onmessage = m => delivered.push(m);
  await c.deliver(response('1'));
  await c.deliver(response(1));
  assert.deepEqual(delivered, [response(1)]);
  await transport.close();
});

test('malformed cancellation closes the transport', async () => {
  const c = channel(), transport = createReadIpcRpcTransport(c.port);
  await transport.start();
  await assert.rejects(transport.send({
    jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1.5 },
  }));
  await transport.close();
});

for (const id of [''] as const) {
  test('rejects unsupported cancellation ID ' + JSON.stringify(id) + ' at stdio ingress', async () => {
    const c = channel(), input = new PassThrough(), output = new PassThrough();
    const running = forwardReadIpcStdio(c.port, input, output);
    const rejected = assert.rejects(running);
    input.end([request(id), cancel(id)].map(v => JSON.stringify(v) + '\n').join(''));
    await rejected;
    assert.deepEqual(c.sent, [request(id)]);
  });

  test('rejects unsupported cancellation ID ' + JSON.stringify(id) + ' in RPC transport', async () => {
    const c = channel(), transport = createReadIpcRpcTransport(c.port);
    await transport.start();
    await transport.send(request(id));
    await assert.rejects(transport.send(cancel(id)));
    assert.deepEqual(c.sent, [request(id)]);
    await transport.close();
  });
}

test('ordinary request ID zero remains valid', async () => {
  const c = channel(), transport = createReadIpcRpcTransport(c.port);
  const delivered: unknown[] = [];
  transport.onmessage = m => delivered.push(m);
  await transport.start();
  const initialize = { jsonrpc: '2.0' as const, id: 0, method: 'initialize', params: {} };
  await transport.send(initialize);
  await c.deliver(response(0));
  assert.deepEqual(c.sent, [initialize]);
  assert.deepEqual(delivered, [response(0)]);
  await transport.close();
});

for (const id of [''] as const) {
  test('rejects unsupported incoming cancellation ID ' + JSON.stringify(id), async () => {
    const c = channel(), transport = createReadIpcRpcTransport(c.port);
    const delivered: unknown[] = [];
    let closed = false;
    transport.onmessage = m => delivered.push(m);
    transport.onclose = () => { closed = true; };
    await transport.start();
    await c.deliver(request(id));
    await c.deliver(cancel(id));
    assert.deepEqual(delivered, [request(id)]);
    assert.equal(closed, true);
    await transport.close();
  });
}

test('numeric zero cancellation traverses IPC and retires its request', async () => {
  const c = channel(), transport = createReadIpcRpcTransport(c.port);
  const delivered: unknown[] = [];
  transport.onmessage = m => delivered.push(m);
  await transport.start();
  await c.deliver(request(0));
  await c.deliver(cancel(0));
  assert.deepEqual(delivered, [request(0), cancel(0)]);
  await transport.send(response(0));
  assert.deepEqual(c.sent, []);
  await transport.close();
});
