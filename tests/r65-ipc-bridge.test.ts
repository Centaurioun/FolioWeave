import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { forwardReadIpcStdio } from '../src/server/mcp/read-ipc-bridge.ts';
import { READ_IPC_MAX_FRAME, type ReadIpcFrameChannel } from '../src/server/mcp/read-ipc-contract.ts';

function channel() {
  const sent: unknown[] = [];
  let resolve: ((value: unknown) => void) | undefined;
  let reject: ((error: Error) => void) | undefined;
  let closed = false;
  const port: ReadIpcFrameChannel = {
    async send(value) { sent.push(value); },
    receive() { return new Promise((yes, no) => { resolve = yes; reject = no; }); },
    close() { closed = true; reject?.(new Error('closed')); },
  };
  return { port, sent, reply: (value: unknown) => resolve!(value), closed: () => closed };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('forwards fragmented requests and drains responses after input EOF', async () => {
  const c = channel(), input = new PassThrough(), output = new PassThrough();
  let received = '';
  output.on('data', b => { received += b.toString(); });
  const running = forwardReadIpcStdio(c.port, input, output);
  const request = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const line = JSON.stringify(request) + '\n';
  input.write(line.slice(0, 7));
  input.end(line.slice(7));
  await tick();
  assert.deepEqual(c.sent, [request]);
  const response = { jsonrpc: '2.0', id: 1, result: {} };
  c.reply(response);
  await running;
  assert.equal(received, JSON.stringify(response) + '\n');
  assert.equal(c.closed(), true);
});

test('rejects oversized and invalid IDs without forwarding', async () => {
  for (const line of ['x'.repeat(READ_IPC_MAX_FRAME + 1), JSON.stringify({ jsonrpc: '2.0', id: 'x'.repeat(129), method: 'ping' }) + '\n']) {
    const c = channel(), input = new PassThrough(), output = new PassThrough();
    const running = forwardReadIpcStdio(c.port, input, output);
    input.end(line);
    await assert.rejects(running);
    assert.deepEqual(c.sent, []);
    assert.equal(c.closed(), true);
  }
});
