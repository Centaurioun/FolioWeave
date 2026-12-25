import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { forwardReadIpcStdio } from '../src/server/mcp/read-ipc-bridge.ts';
import { createReadIpcRpcTransport } from '../src/server/mcp/read-ipc-frames.ts';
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
