import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalPairing } from '../src/server/local-pairing.ts';

const secret = 'local-pairing-secret-that-is-long-enough-123';

test('missing or weak configured secrets disable pairing', () => {
  assert.equal(new LocalPairing(undefined).enabled, false);
  assert.equal(new LocalPairing('x'.repeat(31)).enabled, false);
  assert.equal(new LocalPairing('x'.repeat(32)).enabled, true);
});

test('disabled, empty and wrong candidate secrets cannot pair', () => {
  assert.equal(new LocalPairing(undefined).pair(secret), null);
  const pairing = new LocalPairing(secret);
  assert.equal(pairing.pair(''), null);
  assert.equal(pairing.pair('wrong'), null);
});

test('correct pairing issues an opaque replayable session until expiry or revocation', () => {
  let now = 1_800_000_000_000;
  const pairing = new LocalPairing(secret, { now: () => now, sessionTtlMs: 10_000 });
  const result = pairing.pair(secret);
  assert.ok(result);
  assert.equal(result.identity.expiresAt, new Date(now + 10_000).toISOString());
  assert.deepEqual(pairing.authenticate(result.sessionToken), result.identity);
  assert.deepEqual(pairing.authenticate(result.sessionToken), result.identity);
  assert.equal(pairing.authenticate('forged'), null);
  now += 9_999;
  assert.deepEqual(pairing.authenticate(result.sessionToken), result.identity);
  now += 1;
  assert.equal(pairing.authenticate(result.sessionToken), null);
});

test('session revocation invalidates the token', () => {
  const pairing = new LocalPairing(secret);
  const result = pairing.pair(secret)!;
  pairing.revokeSession(result.sessionToken);
  assert.equal(pairing.authenticate(result.sessionToken), null);
});

test('re-pairing with a new manager preserves actor identity and issues a new token', () => {
  const firstManager = new LocalPairing(secret);
  const first = firstManager.pair(secret)!;
  const restartedManager = new LocalPairing(secret);
  const second = restartedManager.pair(secret)!;

  assert.equal(second.identity.actorId, first.identity.actorId);
  assert.notEqual(second.sessionToken, first.sessionToken);
});

test('failed attempts are bounded per window and recover after expiry', () => {
  let now = 1_800_000_000_000;
  const pairing = new LocalPairing(secret, { now: () => now, maxAttempts: 2, attemptWindowMs: 1_000 });
  assert.equal(pairing.pair('wrong'), null);
  assert.ok(pairing.pair(secret));
  assert.equal(pairing.pair('wrong'), null);
  assert.equal(pairing.pair('wrong'), null);
  assert.equal(pairing.pair(secret), null);
  now += 1_000;
  assert.ok(pairing.pair(secret));
});
