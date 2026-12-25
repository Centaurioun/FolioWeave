import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRemoteControlStatus } from '../scripts/r68-codex-protocol-contract.ts';

const base = { status: 'disabled', serverName: 'synthetic', installationId: 'synthetic-id', environmentId: null };
test('protocol shape and offline policy are separate', () => {
  assert.deepEqual(classifyRemoteControlStatus(base), {
    classification:'VALID_PROTOCOL_POLICY_ALLOWED', field:'none', reason:'none', unknownFieldCount:0
  });
  assert.deepEqual(classifyRemoteControlStatus({ ...base, status:'connected' }), {
    classification:'VALID_PROTOCOL_POLICY_DENIED', field:'status', reason:'policy_state', unknownFieldCount:0
  });
});
test('invalid protocol field and additional property remain distinct', () => {
  assert.deepEqual(classifyRemoteControlStatus({ ...base, status:123 }), {
    classification:'INVALID_PROTOCOL_SHAPE', field:'status', reason:'type', unknownFieldCount:0
  });
  assert.deepEqual(classifyRemoteControlStatus({ ...base, secretInjectedName:'secret' }), {
    classification:'VALID_PROTOCOL_POLICY_DENIED', field:'unknown', reason:'unexpected_field', unknownFieldCount:1
  });
});
