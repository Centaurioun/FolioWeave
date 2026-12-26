import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import { DEFAULT_HOST_RUNTIME_JSX_PATH } from '../packages/native-bridge/src/appleevent-runner.ts';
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

test('rejects incomplete and duplicate requests and closes the channel', async () => {
  const request = JSON.stringify({ jsonrpc: '2.0', id: 'same', method: 'ping' });
  for (const body of [request, request + '\n' + request + '\n']) {
    const c = channel(), input = new PassThrough(), output = new PassThrough();
    const running = forwardReadIpcStdio(c.port, input, output);
    input.end(body);
    await assert.rejects(running);
    assert.equal(c.closed(), true);
    assert.ok(c.sent.length <= 1);
  }
});

test('rejects invalid channel messages without writing stdout', async () => {
  const c = channel(), input = new PassThrough(), output = new PassThrough();
  let received = '';
  output.on('data', b => { received += b.toString(); });
  const running = forwardReadIpcStdio(c.port, input, output);
  c.reply({ jsonrpc: '2.0', id: 1.25, result: {} });
  await assert.rejects(running);
  assert.equal(received, '');
  assert.equal(c.closed(), true);
});

test('forwards notifications and ends without waiting for a reply', async () => {
  const c = channel(), input = new PassThrough(), output = new PassThrough();
  const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };
  const running = forwardReadIpcStdio(c.port, input, output);
  input.end(JSON.stringify(notification) + '\n');
  await running;
  assert.deepEqual(c.sent, [notification]);
  assert.equal(c.closed(), true);
});

test('preserves raw U+2028, U+2029, surrogate pairs, and Turkish text across stdio IPC and ExtendScript ES3 JSON parser', async () => {
  const c = channel(), input = new PassThrough(), output = new PassThrough();
  let received = '';
  output.on('data', b => { received += b.toString(); });
  const running = forwardReadIpcStdio(c.port, input, output);
  const request = {
    jsonrpc: '2.0',
    id: 'tr-ipc-1',
    method: 'tools/call',
    params: {
      text: 'Satır\u2028sonu ve Paragraf\u2029ayırıcı — Çğıİöşü 😀',
    },
  };
  input.end(JSON.stringify(request) + '\n');
  await tick();
  assert.deepEqual(c.sent, [request]);
  const response = {
    jsonrpc: '2.0',
    id: 'tr-ipc-1',
    result: { text: 'İstanbul\u2028ılık\u2029öğle 😀' },
  };
  c.reply(response);
  await running;
  assert.equal(received, JSON.stringify(response) + '\n');

  // Verify the ExtendScript host runtime ES3 JSON parser in an isolated VM context without global JSON.
  const jsxSource = readFileSync(DEFAULT_HOST_RUNTIME_JSX_PATH, 'utf8');
  const maxDepthMatch = jsxSource.match(/var MAX_JSON_DEPTH = \d+;/);
  const isFiniteMatch = jsxSource.match(/function isFiniteNum\(v\) \{[\s\S]*?\n  \}/);
  const parserStart = jsxSource.indexOf('  function parseJsonEs3(text) {');
  const parserEnd = jsxSource.indexOf('  function readUtf8File(filePath) {');
  assert.ok(maxDepthMatch && isFiniteMatch && parserStart >= 0 && parserEnd > parserStart);

  const es3JsonParse = runInNewContext(
    ['(function () {', maxDepthMatch[0], isFiniteMatch[0], jsxSource.slice(parserStart, parserEnd), 'return jsonParse;', '})();'].join('\n'),
    {
      JSON: undefined,
      eval: () => { throw new Error('eval-must-not-be-called'); },
      Number,
      String,
      Array,
      Object,
      Error,
      isNaN,
      isFinite,
    },
    { timeout: 2000 },
  ) as (text: string) => unknown;

  const decoded = structuredClone(es3JsonParse(received.trim())) as typeof response;
  assert.deepEqual(decoded, response);
  assert.equal(es3JsonParse('"\\uD83D\\uDE00 Çğıİöşü\u2028\u2029"'), '😀 Çğıİöşü\u2028\u2029');
  assert.throws(() => es3JsonParse('{"bad": [1, 2,]}'), /json-/);
  assert.throws(() => es3JsonParse('{"a":'.repeat(33) + '1' + '}'.repeat(33)), /json-max-depth-exceeded/);
});
