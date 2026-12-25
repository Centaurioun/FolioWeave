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
test('all pinned enum values and nullable JSON combinations are classified', () => {
  for (const status of ['disabled','connecting','connected','errored']) {
    const result = classifyRemoteControlStatus({...base,status});
    assert.equal(result.classification,status === 'disabled' ? 'VALID_PROTOCOL_POLICY_ALLOWED' : 'VALID_PROTOCOL_POLICY_DENIED');
  }
  const {environmentId: _omitted, ...withoutEnvironment} = base;
  for (const params of [withoutEnvironment, {...base,environmentId:'private'}]) {
    assert.deepEqual(classifyRemoteControlStatus(params), {
      classification:'VALID_PROTOCOL_POLICY_DENIED',field:'environmentId',reason:'nullability',unknownFieldCount:0
    });
  }
  assert.equal(classifyRemoteControlStatus({...base,environmentId:7}).classification,'INVALID_PROTOCOL_SHAPE');
  assert.equal(classifyRemoteControlStatus({...base,status:'unknown'}).reason,'enum');
  for (const field of ['status','serverName','installationId'] as const) {
    const copy: Record<string, unknown> = {...base};
    delete copy[field];
    assert.equal(classifyRemoteControlStatus(copy).reason,'missing');
    assert.equal(classifyRemoteControlStatus({...base,[field]:null}).reason,'nullability');
  }
  for (const value of ['', 'x'.repeat(257)]) {
    assert.equal(classifyRemoteControlStatus({...base,serverName:value}).reason,'length');
  }
  const extra = Object.fromEntries(Array.from({length:50},(_,i) => ['private'+i,'secret']));
  const result = classifyRemoteControlStatus({...base,...extra});
  assert.equal(result.unknownFieldCount,32);
  assert.doesNotMatch(JSON.stringify(result),/private|secret/);
  for (const value of [null,[],1,'secret']) assert.equal(classifyRemoteControlStatus(value).reason,'invalid_envelope');
});
