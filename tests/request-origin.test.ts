import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeLocalMutationRequest } from '../src/server/request-origin.ts';

test('local mutation origin policy accepts loopback same-origin and origin-less local clients', () => {
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'PATCH', fetchSite: 'same-origin' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'POST' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: '127.0.0.1:3000' }), true);
});

test('local mutation origin policy rejects cross-origin browser requests', () => {
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: '127.0.0.1:3000', origin: 'https://attacker.example', fetchSite: 'cross-site' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'DELETE', host: 'localhost:3000', origin: 'http://127.0.0.1:3000', fetchSite: 'same-site' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: '127.0.0.1:3000', origin: 'https://attacker.example' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'GET', host: 'attacker.example:3000' }), false);
});
