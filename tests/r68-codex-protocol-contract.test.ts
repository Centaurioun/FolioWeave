import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { classifyRemoteControlStatus } from '../scripts/r68-codex-protocol-contract.ts';
import { classifyMcpServerStartupStatus, projectMcpServerStartupStatusJsonSchema, projectMcpServerStartupStatusTypescript } from '../scripts/r67-codex-protocol-contract.ts';
import { createMessageRouter } from '../scripts/r67-codex-message-router.ts';
import { R67DiagnosticSchema, type R67Diagnostic } from '../scripts/r67-codex-probe-diagnostics.ts';

const base = { status: 'disabled', serverName: 'synthetic', installationId: 'synthetic-id', environmentId: null };
const startup = {name:'synthetic-server',threadId:'thread-1',environmentId:null,status:'starting',durationMs:null,error:null,failureReason:null};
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
test('startup-status JSON-valid but incomplete notification is denied and sanitized', async () => {
  // JSON Schema permits extras and nullable omissions, while the generated TS
  // projection requires its nullable fields. The common policy denies here.
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input, () => {}, record => records.push(record));
  const pending = router.request('discovery','mcpServerStatus/list',{threadId:'thread-1',serverName:'synthetic-server'},1000);
  input.write(JSON.stringify({
    method:'mcpServer/startupStatus/updated',
    params:{name:'synthetic-server',environmentId:null,status:'starting',durationMs:null,error:null,failureReason:null,SECRET_CANARY:'SECRET_CANARY'},
  })+'\n');
  await assert.rejects(pending, (error: any) => error.code === 'unexpected_notification');
  assert.equal(records.length,1);
  assert.equal(R67DiagnosticSchema.safeParse(records[0]).success,true);
  assert.equal(records[0].method,'mcpServer/startupStatus/updated');
  assert.equal(records[0].lifecycle,'startup_status_updated');
  assert.equal(records[0].allowedInLifecycle,false);
  assert.equal(records[0].validation,'disallowed');
  assert.equal(records[0].startupStatus?.classification,'VALID_PROTOCOL_POLICY_DENIED');
  assert.equal(records[0].startupStatus?.sourceJsonSchema.classification,'SOURCE_SHAPE_VALID');
  assert.equal(records[0].startupStatus?.reason,'source_projection_mismatch');
  assert.doesNotMatch(JSON.stringify(records),/SECRET_CANARY/);
  input.end();
});

test('startup status preserves distinct TypeScript and JSON Schema projections', () => {
  const ts = projectMcpServerStartupStatusTypescript(startup);
  const json = projectMcpServerStartupStatusJsonSchema(startup);
  assert.equal(ts.classification,'SOURCE_SHAPE_VALID');
  assert.equal(json.classification,'SOURCE_SHAPE_VALID');
  assert.equal(ts.fields.threadId,'valid');
  assert.equal(json.fields.threadId,'valid');

  for (const field of ['threadId','environmentId','error','failureReason'] as const) {
    const omitted = {...startup};
    delete (omitted as Record<string,unknown>)[field];
    const tsOmitted = projectMcpServerStartupStatusTypescript(omitted);
    const jsonOmitted = projectMcpServerStartupStatusJsonSchema(omitted);
    assert.equal(tsOmitted.classification,'SOURCE_SHAPE_INVALID',field);
    assert.equal(tsOmitted.field,field);
    assert.equal(tsOmitted.fields[field],'absent');
    assert.equal(jsonOmitted.classification,'SOURCE_SHAPE_VALID',field);
    assert.equal(jsonOmitted.fields[field],'absent');
    const common = classifyMcpServerStartupStatus(omitted,{expectedName:'synthetic-server',expectedThreadId:'thread-1'});
    assert.equal(common.classification,'VALID_PROTOCOL_POLICY_DENIED');
    assert.equal(common.reason,'source_projection_mismatch');
    assert.equal(common.sourceJsonSchema.classification,'SOURCE_SHAPE_VALID');
  }
  const nulls = {...startup,threadId:null,environmentId:null,error:null,failureReason:null};
  assert.equal(projectMcpServerStartupStatusTypescript(nulls).classification,'SOURCE_SHAPE_VALID');
  assert.equal(projectMcpServerStartupStatusJsonSchema(nulls).classification,'SOURCE_SHAPE_VALID');
  assert.equal(projectMcpServerStartupStatusTypescript({...startup,name:null}).fields.name,'null');
  assert.equal(projectMcpServerStartupStatusTypescript({...startup,name:null}).reason,'nullability');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,status:null}).fields.status,'null');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,status:null}).reason,'nullability');
  const multiInvalid = {...startup,name:null,durationMs:'bad',error:7};
  const tsMulti = projectMcpServerStartupStatusTypescript(multiInvalid);
  const jsonMulti = projectMcpServerStartupStatusJsonSchema(multiInvalid);
  for (const projection of [tsMulti,jsonMulti]) {
    assert.equal(projection.field,'name');
    assert.equal(projection.reason,'nullability');
    assert.equal(projection.fields.name,'null');
    assert.equal(projection.fields.threadId,'valid');
    assert.equal(projection.fields.environmentId,'null');
    assert.equal(projection.fields.durationMs,'invalid');
    assert.equal(projection.fields.error,'invalid');
    assert.equal(projection.fields.failureReason,'null');
  }
  assert.equal(projectMcpServerStartupStatusTypescript({...startup,threadId:7}).reason,'type');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,threadId:7}).reason,'type');
  assert.equal(projectMcpServerStartupStatusTypescript({...startup,failureReason:'secret'}).reason,'enum');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,failureReason:'secret'}).reason,'enum');
});

test('startup duration separates source validity, numeric uncertainty, and local policy', () => {
  assert.equal(projectMcpServerStartupStatusTypescript({...startup,durationMs:1.5}).classification,'SOURCE_SHAPE_VALID');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,durationMs:1.5}).reason,'integer');
  assert.equal(projectMcpServerStartupStatusTypescript({...startup,durationMs:-1}).classification,'SOURCE_SHAPE_VALID');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,durationMs:-1}).reason,'minimum');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,durationMs:1}).classification,'SOURCE_SHAPE_VALID');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,durationMs:Number.MAX_SAFE_INTEGER}).classification,'SOURCE_SHAPE_VALID');
  assert.equal(projectMcpServerStartupStatusTypescript({...startup,durationMs:Number.MAX_SAFE_INTEGER + 1}).classification,'SOURCE_SHAPE_VALID');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,durationMs:Number.MAX_SAFE_INTEGER + 1}).classification,'SOURCE_PRECISION_UNCERTAIN');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,durationMs:Number.MAX_SAFE_INTEGER + 1}).fields.durationMs,'uncertain');
  assert.equal(classifyMcpServerStartupStatus({...startup,durationMs:Number.MAX_SAFE_INTEGER + 1},{expectedName:'synthetic-server',expectedThreadId:'thread-1'}).reason,'precision_uncertain');
  assert.equal(projectMcpServerStartupStatusTypescript({...startup,durationMs:null}).fields.durationMs,'null');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,durationMs:null}).fields.durationMs,'null');
  assert.equal(projectMcpServerStartupStatusTypescript({...startup,durationMs:'1'}).reason,'type');
  assert.equal(projectMcpServerStartupStatusJsonSchema({...startup,durationMs:'1'}).reason,'type');
});

test('serialized startup durations retain source, precision, policy, and routing outcomes', async () => {
  const cases = [
    {label:'omitted',field:'',shape:'SOURCE_SHAPE_VALID',reason:'none',decision:'VALID_PROTOCOL_POLICY_ALLOWED',route:'accepted'},
    {label:'null',field:',"durationMs":null',shape:'SOURCE_SHAPE_VALID',reason:'none',decision:'VALID_PROTOCOL_POLICY_ALLOWED',route:'accepted'},
    {label:'zero',field:',"durationMs":0',shape:'SOURCE_SHAPE_VALID',reason:'none',decision:'VALID_PROTOCOL_POLICY_ALLOWED',route:'accepted'},
    {label:'ordinary integer',field:',"durationMs":240',shape:'SOURCE_SHAPE_VALID',reason:'none',decision:'VALID_PROTOCOL_POLICY_ALLOWED',route:'accepted'},
    {label:'negative integer',field:',"durationMs":-1',shape:'SOURCE_SHAPE_INVALID',reason:'minimum',decision:'INVALID_PROTOCOL_SHAPE',route:'rejected'},
    {label:'fraction',field:',"durationMs":1.5',shape:'SOURCE_SHAPE_INVALID',reason:'integer',decision:'INVALID_PROTOCOL_SHAPE',route:'rejected'},
    {label:'MAX_SAFE_INTEGER',field:',"durationMs":9007199254740991',shape:'SOURCE_SHAPE_VALID',reason:'none',decision:'VALID_PROTOCOL_POLICY_ALLOWED',route:'accepted'},
    {label:'MAX_SAFE_INTEGER plus one',field:',"durationMs":9007199254740992',shape:'SOURCE_PRECISION_UNCERTAIN',reason:'precision',decision:'VALID_PROTOCOL_POLICY_DENIED',route:'rejected'},
    {label:'rounded MAX_SAFE_INTEGER plus two',field:',"durationMs":9007199254740993',shape:'SOURCE_PRECISION_UNCERTAIN',reason:'precision',decision:'VALID_PROTOCOL_POLICY_DENIED',route:'rejected'},
    {label:'uint64 maximum',field:',"durationMs":18446744073709551615',shape:'SOURCE_PRECISION_UNCERTAIN',reason:'precision',decision:'VALID_PROTOCOL_POLICY_DENIED',route:'rejected'},
    {label:'uint64 maximum plus one',field:',"durationMs":18446744073709551616',shape:'SOURCE_PRECISION_UNCERTAIN',reason:'precision',decision:'VALID_PROTOCOL_POLICY_DENIED',route:'rejected'},
    {label:'positive numeric overflow',field:',"durationMs":1e309',shape:'SOURCE_SHAPE_INVALID',reason:'uint64',decision:'INVALID_PROTOCOL_SHAPE',route:'rejected'},
    {label:'negative numeric overflow',field:',"durationMs":-1e309',shape:'SOURCE_SHAPE_INVALID',reason:'minimum',decision:'INVALID_PROTOCOL_SHAPE',route:'rejected'},
    {label:'nonnumeric string',field:',"durationMs":"1"',shape:'SOURCE_SHAPE_INVALID',reason:'type',decision:'INVALID_PROTOCOL_SHAPE',route:'rejected'},
  ] as const;

  for (const item of cases) {
    const paramsJson = `{"name":"synthetic-server","threadId":"thread-1","environmentId":null,"status":"ready"${item.field},"error":null,"failureReason":null}`;
    const parsed = JSON.parse(paramsJson) as Record<string,unknown>;
    const sourceTs = projectMcpServerStartupStatusTypescript(parsed);
    const sourceJson = projectMcpServerStartupStatusJsonSchema(parsed);
    const decision = classifyMcpServerStartupStatus(parsed,{expectedName:'synthetic-server',expectedThreadId:'thread-1'});
    assert.equal(sourceTs.classification,item.label === 'nonnumeric string' ? 'SOURCE_SHAPE_INVALID' : 'SOURCE_SHAPE_VALID',item.label);
    assert.equal(sourceJson.classification,item.shape,item.label);
    assert.equal(sourceJson.reason,item.reason,item.label);
    assert.equal(decision.classification,item.decision,item.label);

    const input = new PassThrough();
    const records: R67Diagnostic[] = [];
    const router = createMessageRouter(input,() => {},record => records.push(record));
    const start = router.request('thread','thread/start',{},1000);
    input.write('{"id":1,"result":{"thread":{"id":"thread-1"}}}\n');
    await start;
    const discovery = router.request('discovery','mcpServerStatus/list',{threadId:'thread-1',serverName:'synthetic-server'},1000);
    const observed = discovery.then(value => ({ok:true as const,value}), error => ({ok:false as const,error}));
    input.write(`{"method":"mcpServer/startupStatus/updated","params":${paramsJson}}\n`);
    input.write('{"id":2,"result":{"data":[{"name":"synthetic-server","opaque":"response-canary"}]}}\n');
    const routed = await observed;
    if (item.route === 'accepted') {
      if (!routed.ok) assert.fail(`${item.label}: routed outcome was rejected`);
      assert.deepEqual(routed.value.data,[{name:'synthetic-server',opaque:'response-canary'}],item.label);
      assert.equal(records.length,1,item.label);
      assert.equal(records[0].validation,'diagnostic_only',item.label);
      assert.equal(records[0].startupStatus?.classification,'VALID_PROTOCOL_POLICY_ALLOWED',item.label);
    } else {
      if (routed.ok) assert.fail(`${item.label}: routed outcome was accepted`);
      assert.equal(records.some(record => record.category === 'startup_status_diagnostic'),false,item.label);
      assert.doesNotMatch(JSON.stringify(records),/1844674407370955161|9007199254740993/);
    }
    input.end();
  }
});

test('JSON-schema-permitted extras stay source-valid and are denied only by local policy', () => {
  const withExtra = {...startup,SECRET_CANARY:'SECRET_CANARY'};
  const ts = projectMcpServerStartupStatusTypescript(withExtra);
  const json = projectMcpServerStartupStatusJsonSchema(withExtra);
  const common = classifyMcpServerStartupStatus(withExtra,{expectedName:'synthetic-server',expectedThreadId:'thread-1'});
  assert.equal(ts.classification,'SOURCE_SHAPE_VALID');
  assert.equal(json.classification,'SOURCE_SHAPE_VALID');
  assert.equal(json.additionalFieldCount,1);
  assert.equal(common.classification,'VALID_PROTOCOL_POLICY_DENIED');
  assert.equal(common.field,'unknown');
  assert.doesNotMatch(JSON.stringify(common),/SECRET_CANARY/);
});

test('startup diagnostic policy checks bounded server and thread identity', () => {
  assert.equal(classifyMcpServerStartupStatus(startup,{expectedName:'other',expectedThreadId:'thread-1'}).reason,'identity_mismatch');
  assert.equal(classifyMcpServerStartupStatus({...startup,threadId:null},{expectedName:'synthetic-server',expectedThreadId:'thread-1'}).reason,'identity_mismatch');
  assert.equal(classifyMcpServerStartupStatus({...startup,name:'x'.repeat(257)},{expectedName:'x'.repeat(257),expectedThreadId:'thread-1'}).reason,'length');
  for (const status of ['starting','ready','failed','cancelled']) {
    assert.equal(classifyMcpServerStartupStatus({...startup,status},{expectedName:'synthetic-server',expectedThreadId:'thread-1'}).classification,'VALID_PROTOCOL_POLICY_ALLOWED');
  }
  assert.equal(classifyMcpServerStartupStatus({...startup,status:'secret'},{expectedName:'synthetic-server',expectedThreadId:'thread-1'}).classification,'INVALID_PROTOCOL_SHAPE');
});
