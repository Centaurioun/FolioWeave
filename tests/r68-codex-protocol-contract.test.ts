import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { classifyRemoteControlStatus } from '../scripts/r68-codex-protocol-contract.ts';
import { createMessageRouter } from '../scripts/r67-codex-message-router.ts';
import { R67DiagnosticSchema, type R67Diagnostic } from '../scripts/r67-codex-probe-diagnostics.ts';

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
test('router exposes only bounded field classifications for refused notifications', async () => {
  for (const [params,classification,field,reason] of [
    [{...base,status:'connected'},'VALID_PROTOCOL_POLICY_DENIED','status','policy_state'],
    [{...base,serverName:null},'INVALID_PROTOCOL_SHAPE','serverName','nullability'],
    [{...base,installationId:123},'INVALID_PROTOCOL_SHAPE','installationId','type'],
    [{...base,status:'SECRET_CANARY'},'INVALID_PROTOCOL_SHAPE','status','enum'],
    [{...base,SECRET_CANARY:'SECRET_CANARY'},'VALID_PROTOCOL_POLICY_DENIED','unknown','unexpected_field'],
  ] as const) {
    const input = new PassThrough();
    const records: R67Diagnostic[] = [];
    const router = createMessageRouter(input, () => {}, record => records.push(record));
    const pending = router.request('config','config/read',{},1000);
    input.write(JSON.stringify({method:'remoteControl/status/changed',params})+'\n');
    await assert.rejects(pending);
    assert.equal(records.length,1);
    assert.equal(R67DiagnosticSchema.safeParse(records[0]).success,true);
    assert.equal(records[0].contract?.classification,classification);
    assert.equal(records[0].contract?.field,field);
    assert.equal(records[0].contract?.reason,reason);
    assert.doesNotMatch(JSON.stringify(records),/SECRET_CANARY|synthetic-id|connected/);
    input.end();
  }
});
test('remote envelope cannot smuggle additional fields', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input, () => {}, record => records.push(record));
  const pending = router.request('config','config/read',{},1000);
  input.write(JSON.stringify({method:'remoteControl/status/changed',params:base,SECRET_CANARY:1})+'\n');
  await assert.rejects(pending);
  assert.equal(records[0].contract?.field,'envelope');
  assert.equal(records[0].contract?.reason,'invalid_envelope');
  assert.doesNotMatch(JSON.stringify(records),/SECRET_CANARY/);
  input.end();
});
