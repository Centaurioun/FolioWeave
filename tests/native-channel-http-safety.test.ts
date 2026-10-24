import assert from 'node:assert/strict';
import test from 'node:test';
import { isLoopbackHostAndOrigin, parseUniqueJsonObject } from '../src/server/strict-json-object.ts';

test('bounded JSON object parser rejects duplicate keys including escaped-equivalent keys', () => {
  assert.throws(() => parseUniqueJsonObject(Buffer.from('{"requestId":"first","requestId":"second"}')), /duplicate/i);
  assert.throws(() => parseUniqueJsonObject(Buffer.from('{"requestId":"first","\\u0072equestId":"second"}')), /duplicate/i);
  const parsed = parseUniqueJsonObject(Buffer.from('{"items":[1,true,null],"safe":"value"}'));
  assert.equal(Object.getPrototypeOf(parsed), null, 'parsed JSON must not inherit setters or constructors');
  assert.deepEqual(parsed.items, [1, true, null]);
  assert.equal(parsed.safe, 'value');
});

test('bounded JSON parser rejects oversized, deeply nested, invalid UTF-8, malformed and non-object roots', () => {
  assert.throws(() => parseUniqueJsonObject(Buffer.alloc(17, 0x20), { maxBytes: 16 }), /limit/i);
  assert.throws(() => parseUniqueJsonObject(Buffer.from('{"a":{"b":{"c":1}}}'), { maxDepth: 1 }), /limit/i);
  assert.throws(() => parseUniqueJsonObject(Buffer.from([0xc3, 0x28]), { maxBytes: 8 }), /UTF-8/i);
  assert.throws(() => parseUniqueJsonObject(Buffer.from('{"a":}')), /invalid|value/i);
  assert.throws(() => parseUniqueJsonObject(Buffer.from('[1,2]')), /root/i);
});

test('loopback Host and Origin checks reject rebinding names and cross-origin browser traffic', () => {
  assert.equal(isLoopbackHostAndOrigin('127.0.0.1:3000', 'http://127.0.0.1:3000'), true);
  assert.equal(isLoopbackHostAndOrigin('127.0.0.1:3000', undefined), true);
  assert.equal(isLoopbackHostAndOrigin('attacker.example:3000', 'http://attacker.example:3000'), false);
  assert.equal(isLoopbackHostAndOrigin('127.0.0.1:3000', 'http://attacker.example:3000'), false);
  assert.equal(isLoopbackHostAndOrigin('localhost:3000', 'http://localhost:3000'), false);
});
