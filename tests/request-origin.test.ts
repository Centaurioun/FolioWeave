import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeLocalMutationRequest } from '../src/server/request-origin.ts';

test('local mutation origin policy accepts loopback same-origin and origin-less local clients', () => {
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'PATCH', fetchSite: 'same-origin' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'POST' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: '127.0.0.1:3000' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: '127.0.0.1:3000', fetchSite: 'same-origin' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: '127.0.0.1:3000', fetchSite: 'none' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'HEAD', host: '127.0.0.1:3000' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'OPTIONS', host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' }), true);
});

test('local mutation origin policy rejects cross-origin browser requests and non-loopback read hosts', () => {
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: '127.0.0.1:3000', origin: 'https://attacker.example', fetchSite: 'cross-site' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'DELETE', host: 'localhost:3000', origin: 'http://127.0.0.1:3000', fetchSite: 'same-site' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: '127.0.0.1:3000', origin: 'https://attacker.example' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: 'attacker.example:3000' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', origin: 'https://attacker.example' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: 'evil.example:3000' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: 'localhost:3000' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: '127.0.0.1:3000', fetchSite: 'cross-site' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'HEAD', host: '127.0.0.1:3000', origin: 'https://attacker.example' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'OPTIONS', host: 'evil.example:3000' }), false);
});
