import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, realpathSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createProbeJournal, consumeProbeJournal, R67DiagnosticSchema, type R67Diagnostic } from '../scripts/r67-codex-probe-diagnostics.ts';
import { createMessageRouter } from '../scripts/r67-codex-message-router.ts';

function setup() {
  const input = new PassThrough();
  const sent: unknown[] = [];
  const router = createMessageRouter(input, message => sent.push(message));
  const emit = (value: unknown) => input.write(JSON.stringify(value) + '\n');
  return {input, sent, router, emit};
}
test('rejects a response after the monotonic deadline even before the timer runs', async t => {
  const start = performance.now();
  let elapsed = 0;
  t.mock.method(performance, 'now', () => start + elapsed);
  const {router, emit} = setup();
  const pending = router.request('initialize', 'initialize', {}, 1000);
  elapsed = 1001;
  emit({id:1,result:{ok:true}});
  await assert.rejects(pending, (error: any) => error.code === 'timeout');
});
test('routes an interleaved thread notification before its response', async () => {
  const {router, emit} = setup();
  const response = router.request('thread', 'thread/start', {}, 1000);
  emit({method:'thread/started',params:{thread:{id:'t',sessionId:'s',ephemeral:true,cwd:'/tmp',turns:[]}}});
  emit({id:1,result:{thread:{id:'t'}}});
  assert.deepEqual(await response, {thread:{id:'t'}});
  router.assertHealthy();
});
test('rejects a server request without answering or leaking peer data', async () => {
  const {router,emit,sent} = setup();
  const response = router.request('initialize','initialize',{},1000);
  emit({id:42,method:'secret/private',params:{secret:'PRIVATE'}});
  await assert.rejects(response, (error: any) => error.code === 'unexpected_request' && !JSON.stringify(error).includes('PRIVATE'));
  assert.equal(sent.length,1);
});
test('detects duplicate and idle frames after a response', async () => {
  const {router,emit} = setup();
  const response = router.request('initialize','initialize',{},1000);
  emit({id:1,result:{ok:true}});
  await response;
  emit({id:1,result:{ok:true}});
  assert.throws(() => router.assertHealthy(), (error: any) => error.code === 'id_mismatch');
});
test('rejects wrong thread identity and cancelled late responses', async () => {
  const {router,emit} = setup();
  const response = router.request('thread','thread/start',{},1000);
  emit({method:'thread/started',params:{thread:{id:'a',sessionId:'s',ephemeral:true,cwd:'/tmp',turns:[]}}});
  emit({id:1,result:{thread:{id:'b'}}});
  await assert.rejects(response, (error: any) => error.code === 'result_mismatch');
  const second = setup();
  const controller = new AbortController();
  const pending = second.router.request('initialize','initialize',{},1000,controller.signal);
  controller.abort();
  await assert.rejects(pending, (error: any) => error.code === 'cancelled');
  second.emit({id:1,result:{}});
  assert.throws(() => second.router.assertHealthy());
});
test('accepts a matching lifecycle status after thread response and rejects malformed status', async () => {
  const {router,emit} = setup();
  const response = router.request('thread','thread/start',{},1000);
  emit({id:1,result:{thread:{id:'t'}}});
  await response;
  emit({method:'thread/status/changed',params:{threadId:'t',status:{type:'idle'}}});
  router.assertHealthy();
  emit({method:'thread/status/changed',params:{threadId:'t',status:{type:'active',activeFlags:['secret']}}});
  assert.throws(() => router.assertHealthy(), (error: any) => error.code === 'unexpected_notification');
});
test('enforces framing, byte limits and fixed diagnostics', async () => {
  for (const [bytes, code] of [
    [Buffer.from([0xff,10]),'invalid_utf8'],
    [Buffer.from('{PRIVATE\n'),'invalid_json'],
    [Buffer.alloc(1024 * 1024 + 1, 120),'frame_limit'],
    [Buffer.from('null\n'),'invalid_frame'],
  ] as const) {
    const {router,input} = setup();
    const pending = router.request('initialize','initialize',{},1000);
    input.write(bytes);
    await assert.rejects(pending, (error: any) => error.code === code && !JSON.stringify(error).includes('PRIVATE'));
  }
});
test('reads through shutdown and rejects trailing responses', async () => {
  const {router,input,emit} = setup();
  const pending = router.request('initialize','initialize',{},1000);
  emit({id:1,result:{}});
  await pending;
  const finished = router.finish(1000);
  emit({id:1,result:{}});
  input.end();
  await assert.rejects(finished, (error: any) => error.code === 'id_mismatch');
});
test('accepts clean EOF only during shutdown', async () => {
  const {router,input} = setup();
  const pending = router.request('initialize','initialize',{},1000);
  input.end();
  await assert.rejects(pending, (error: any) => error.code === 'eof');
  const next = setup();
  const finished = next.router.finish(1000);
  next.input.end();
  await finished;
});
test('rejects a first thread/started notification after thread/start completed', async () => {
  const {router,emit} = setup();
  const thread = router.request('thread','thread/start',{},1000);
  emit({id:1,result:{thread:{id:'t'}}});
  await thread;
  emit({method:'thread/started',params:{thread:{id:'t',sessionId:'s',ephemeral:true,cwd:'/tmp',turns:[]}}});
  assert.throws(() => router.assertHealthy(), (error: any) => error.code === 'result_mismatch');
});
test('rejects unsafe thread statuses and repeated idle notifications', async () => {
  for (const status of [
    {type:'systemError'}, {type:'notLoaded'},
    {type:'active',activeFlags:['waitingOnApproval']},
    {type:'active',activeFlags:['waitingOnUserInput']},
    {type:'active',activeFlags:[]},
  ]) {
    const {router,emit} = setup();
    const thread = router.request('thread','thread/start',{},1000);
    emit({id:1,result:{thread:{id:'t'}}});
    await thread;
    emit({method:'thread/status/changed',params:{threadId:'t',status}});
    assert.throws(() => router.assertHealthy(), (error: any) => error.code === 'unexpected_notification');
  }
  const {router,emit} = setup();
  const thread = router.request('thread','thread/start',{},1000);
  emit({id:1,result:{thread:{id:'t'}}});
  await thread;
  const idle = {method:'thread/status/changed',params:{threadId:'t',status:{type:'idle'}}};
  emit(idle);
  router.assertHealthy();
  emit(idle);
  assert.throws(() => router.assertHealthy(), (error: any) => error.code === 'unexpected_notification');
});
test('rejects idle before thread identity and during shutdown', async () => {
  const early = setup();
  const pending = early.router.request('thread','thread/start',{},1000);
  early.emit({method:'thread/status/changed',params:{threadId:'t',status:{type:'idle'}}});
  await assert.rejects(pending, (error: any) => error.code === 'unexpected_notification');
  const late = setup();
  const thread = late.router.request('thread','thread/start',{},1000);
  late.emit({id:1,result:{thread:{id:'t'}}});
  await thread;
  const finished = late.router.finish(1000);
  late.emit({method:'thread/status/changed',params:{threadId:'t',status:{type:'idle'}}});
  await assert.rejects(finished, (error: any) => error.code === 'unexpected_notification');
  late.input.end();
});
test('shutdown observes cancellation including already aborted signals', async () => {
  for (const alreadyAborted of [false,true]) {
    const {router,input} = setup();
    const controller = new AbortController();
    if (alreadyAborted) controller.abort();
    const finished = router.finish(1000,controller.signal);
    if (!alreadyAborted) controller.abort();
    await assert.rejects(finished, (error: any) => error.stage === 'shutdown' && error.code === 'cancelled');
    input.end();
  }
});
test('shutdown deadline rejects a stream that does not close', async () => {
  const {router,input} = setup();
  await assert.rejects(router.finish(10), (error: any) => error.stage === 'shutdown' && error.code === 'timeout');
  input.end();
});
test('bounds fragmented frames and never echoes peer values', async () => {
  const {router,input} = setup();
  const pending = router.request('initialize','initialize',{},100);
  input.write('PRIVATE_CANARY');
  for (let i = 0; i < 4096; i++) input.write(Buffer.from('X'));
  await assert.rejects(pending, (error: any) => {
    assert.equal(error.code,'frame_limit');
    assert.doesNotMatch(String(error) + JSON.stringify(error), /PRIVATE_CANARY/);
    return true;
  });
  input.end();
});
test('decodes UTF-8 split across byte fragments', async () => {
  const {router,input} = setup();
  const pending = router.request('initialize','initialize',{},1000);
  const bytes = Buffer.from(JSON.stringify({id:1,result:{text:'é🙂'}}) + '\n');
  for (const byte of bytes) input.write(Buffer.from([byte]));
  assert.deepEqual(await pending,{text:'é🙂'});
  router.assertHealthy();
  input.end();
});
test('accepts a full sized frame and rejects an oversized frame across chunks', async () => {
  const valid = setup();
  const result = valid.router.request('initialize','initialize',{},1000);
  const prefix = '{"id":1,"result":{"text":"';
  const suffix = '"}}';
  const payload = 'x'.repeat(1024 * 1024 - Buffer.byteLength(prefix + suffix));
  valid.input.write(prefix);
  valid.input.write(payload);
  valid.input.write(suffix + '\n');
  assert.equal((await result).text,payload);
  valid.input.end();
  const invalid = setup();
  const rejected = invalid.router.request('initialize','initialize',{},1000);
  invalid.input.write('x'.repeat(1024 * 1024));
  invalid.input.write('x');
  await assert.rejects(rejected, (error: any) => error.code === 'frame_limit');
  invalid.input.end();
});
test('RPC errors disclose only the fixed failure fields', async () => {
  const {router,emit} = setup();
  const pending = router.request('initialize','initialize',{},1000);
  emit({id:1,error:{code:'PRIVATE_CANARY',message:'PRIVATE_CANARY',data:{path:'/PRIVATE_CANARY'}}});
  await assert.rejects(pending, (error: any) => {
    assert.equal(error.code,'rpc_error');
    assert.doesNotMatch([String(error),error.stack,JSON.stringify(error)].join(' '), /PRIVATE_CANARY/);
    assert.deepEqual(Object.keys(error.toJSON()).sort(), ['code','elapsedMs','method','requestId','stage']);
    return true;
  });
});
test('rejects every pinned server request without sending an approval or tool response', async () => {
  for (const method of [
    'item/commandExecution/requestApproval','item/fileChange/requestApproval',
    'item/tool/requestUserInput','mcpServer/elicitation/request',
    'item/permissions/requestApproval','item/tool/call','account/chatgptAuthTokens/refresh',
    'attestation/generate','applyPatchApproval','execCommandApproval',
  ]) {
    const {router,emit,sent} = setup();
    const pending = router.request('initialize','initialize',{},1000);
    emit({id:1,method,params:{secret:'PRIVATE_CANARY'}});
    await assert.rejects(pending, (error: any) =>
      error.code === 'unexpected_request' && !JSON.stringify(error).includes('PRIVATE_CANARY'));
    assert.equal(sent.length,1);
  }
});
test('rejects notification floods on the first disallowed event', async () => {
  const {router,input} = setup();
  const pending = router.request('initialize','initialize',{},1000);
  const line = JSON.stringify({method:'unknown/PRIVATE_CANARY',params:{}}) + '\n';
  input.write(line.repeat(1000));
  await assert.rejects(pending, (error: any) =>
    error.code === 'unexpected_notification' && !JSON.stringify(error).includes('PRIVATE_CANARY'));
  input.end();
});
test('journal capability rejects structural copies and can be consumed only once', () => {
  const parent = mkdtempSync(path.join(realpathSync(tmpdir()),'r67-journal-test-'));
  const runId = randomUUID();
  const root = path.join(parent,'fw-r66-codex-' + runId);
  mkdirSync(root,{mode:0o700});
  try {
    const journal = createProbeJournal(root,runId);
    assert.throws(() => consumeProbeJournal({...journal},root,runId), /R67_INVALID_PROBE_JOURNAL/);
    consumeProbeJournal(journal,root,runId);
    assert.throws(() => consumeProbeJournal(journal,root,runId), /R67_INVALID_PROBE_JOURNAL/);
  } finally { rmSync(parent,{recursive:true,force:true}); }
});
test('first refusal emits a bounded known method diagnostic without peer data', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input, () => {}, record => records.push(record));
  const pending = router.request('config','config/read',{},1000);
  const wire = JSON.stringify({method:'thread/status/changed',params:{threadId:'PRIVATE_CANARY',status:{type:'idle'}}});
  input.write(wire + '\n');
  input.write(JSON.stringify({method:'PRIVATE_CANARY',params:'PRIVATE_CANARY'}) + '\n');
  await assert.rejects(pending);
  assert.equal(records.length,1);
  assert.deepEqual(R67DiagnosticSchema.parse(records[0]), {
    stage:'config',category:'unexpected_notification',messageClass:'notification',method:'thread/status/changed',
    lifecycle:'thread_status_changed',allowedInLifecycle:false,parameterShape:'object',validation:'disallowed',
    encodedBytes:Buffer.byteLength(wire),correlation:'none',requestId:null,
  });
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE_CANARY/);
  input.end();
});
test('unknown methods, server requests and correlation never retain arbitrary values', async () => {
  for (const [message,expected] of [
    [{method:'PRIVATE_CANARY',params:['PRIVATE_CANARY']},{messageClass:'notification',method:'UNKNOWN',parameterShape:'array',validation:'unknown_method'}],
    [{method:'item/commandExecution/requestApproval',id:3,params:null},{messageClass:'server_request',method:'item/commandExecution/requestApproval',parameterShape:'null',validation:'disallowed'}],
    [{id:'PRIVATE_CANARY',result:{}},{messageClass:'response',method:'NONE',correlation:'unusable',requestId:null,validation:'identity_mismatch'}],
    [{id:8,result:{}},{messageClass:'response',method:'NONE',correlation:'mismatched',requestId:8,validation:'identity_mismatch'}],
  ] as const) {
    const input = new PassThrough();
    const records: R67Diagnostic[] = [];
    const router = createMessageRouter(input, () => {}, record => records.push(record));
    const pending = router.request('initialize','initialize',{},1000);
    input.write(JSON.stringify(message) + '\n');
    await assert.rejects(pending);
    assert.equal(records.length,1);
    for (const [key,value] of Object.entries(expected)) assert.equal(records[0][key as keyof R67Diagnostic],value);
    assert.doesNotMatch(JSON.stringify(records),/PRIVATE_CANARY/);
    input.end();
  }
});
test('malformed frames report only bounded metadata and observer failures cannot alter refusal', async () => {
  for (const [wire,category] of [[Buffer.from([0xff,10]),'invalid_utf8'],[Buffer.from('{PRIVATE_CANARY\n'),'invalid_json']] as const) {
    const input = new PassThrough();
    const records: R67Diagnostic[] = [];
    const router = createMessageRouter(input, () => {}, record => { records.push(record); throw new Error('observer'); });
    const pending = router.request('initialize','initialize',{},1000);
    input.write(wire);
    await assert.rejects(pending, (error: any) => error.code === category);
    assert.equal(records[0].category,category);
    assert.equal(records[0].messageClass,'invalid');
    assert.equal(records[0].validation,'invalid_encoding');
    assert.doesNotMatch(JSON.stringify(records),/PRIVATE_CANARY/);
    input.end();
  }
});
test('distinguishes lifecycle permission from malformed parameters', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input, () => {}, record => records.push(record));
  const pending = router.request('thread','thread/start',{},1000);
  input.write(JSON.stringify({method:'thread/started',params:{thread:{id:'PRIVATE_CANARY'}}}) + '\n');
  await assert.rejects(pending, (error: any) => error.code === 'result_mismatch');
  assert.equal(records[0].allowedInLifecycle,true);
  assert.equal(records[0].validation,'invalid_params');
  assert.doesNotMatch(JSON.stringify(records),/PRIVATE_CANARY/);
  input.end();
});
test('marks a known lifecycle method disallowed after its stage', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input, () => {}, record => records.push(record));
  const pending = router.request('thread','thread/start',{},1000);
  input.write(JSON.stringify({id:1,result:{thread:{id:'t'}}}) + '\n');
  await pending;
  input.write(JSON.stringify({method:'thread/started',params:{thread:{id:'t'}}}) + '\n');
  assert.throws(() => router.assertHealthy());
  assert.equal(records[0].allowedInLifecycle,false);
  assert.equal(records[0].method,'thread/started');
  input.end();
});
test('marks mismatched lifecycle identity disallowed without exposing it', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input, () => {}, record => records.push(record));
  const pending = router.request('thread','thread/start',{},1000);
  input.write(JSON.stringify({id:1,result:{thread:{id:'t'}}}) + '\n');
  await pending;
  input.write(JSON.stringify({method:'thread/status/changed',params:{threadId:'PRIVATE_CANARY',status:{type:'idle'}}}) + '\n');
  assert.throws(() => router.assertHealthy());
  assert.equal(records[0].allowedInLifecycle,false);
  assert.equal(records[0].validation,'identity_mismatch');
  assert.doesNotMatch(JSON.stringify(records),/PRIVATE_CANARY/);
  input.end();
});
const remoteParams = {status:'disabled',serverName:'PRIVATE_CANARY',installationId:'PRIVATE_INSTALLATION',environmentId:null};
test('permits one disabled remote status during config without retaining identity', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input, () => {}, record => records.push(record));
  const pending = router.request('config','config/read',{},1000);
  input.write(JSON.stringify({method:'remoteControl/status/changed',params:remoteParams}) + '\n');
  input.write(JSON.stringify({id:1,result:{config:{}}}) + '\n');
  assert.deepEqual(await pending,{config:{}});
  router.assertHealthy();
  assert.deepEqual(records,[]);
  input.end();
});
test('rejects remote status variants, extras, duplicates and requests', async () => {
  const method = 'remoteControl/status/changed';
  for (const message of [
    ...['connected','connecting','errored'].map(status => ({method,params:{...remoteParams,status}})),
    {method,params:{...remoteParams,environmentId:'PRIVATE_CANARY'}},
    {method,params:{...remoteParams,extra:'PRIVATE_CANARY'}},
    {method,params:{...remoteParams,serverName:''}},
    {method,params:{...remoteParams,installationId:'x'.repeat(257)}},
    {method,params:{...remoteParams,installationId:null}},
    {method,params:remoteParams,extra:'PRIVATE_CANARY'},
    {id:1,method,params:remoteParams},
  ]) {
    const input = new PassThrough();
    const records: R67Diagnostic[] = [];
    const router = createMessageRouter(input, () => {}, record => records.push(record));
    const pending = router.request('config','config/read',{},1000);
    input.write(JSON.stringify(message) + '\n');
    await assert.rejects(pending);
    assert.equal(records.length,1);
    assert.doesNotMatch(JSON.stringify(records),/PRIVATE_CANARY|PRIVATE_INSTALLATION/);
    input.end();
  }
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input, () => {}, record => records.push(record));
  const pending = router.request('config','config/read',{},1000);
  const wire = JSON.stringify({method,params:remoteParams}) + '\n';
  input.write(wire + wire);
  await assert.rejects(pending);
  assert.equal(records[0].allowedInLifecycle,false);
  input.end();
});
test('rejects remote status outside the pending config read', async () => {
  for (const [stage,method] of [['initialize','initialize'],['config','other']] as const) {
    const input = new PassThrough();
    const records: R67Diagnostic[] = [];
    const router = createMessageRouter(input, () => {}, record => records.push(record));
    const pending = router.request(stage,method,{},1000);
    input.write(JSON.stringify({method:'remoteControl/status/changed',params:remoteParams}) + '\n');
    await assert.rejects(pending);
    assert.equal(records[0].allowedInLifecycle,false);
    input.end();
  }
});
test('disabled remote status does not extend the config deadline', async t => {
  const start = performance.now();
  let elapsed = 0;
  t.mock.method(performance,'now',() => start + elapsed);
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input, () => {}, record => records.push(record));
  const pending = router.request('config','config/read',{},1000);
  elapsed = 900;
  input.write(JSON.stringify({method:'remoteControl/status/changed',params:remoteParams}) + '\n');
  elapsed = 1001;
  input.write(JSON.stringify({id:1,result:{config:{}}}) + '\n');
  await assert.rejects(pending, (error: any) => error.code === 'timeout');
  assert.equal(records.length,1);
  assert.doesNotMatch(JSON.stringify(records),/PRIVATE_CANARY|PRIVATE_INSTALLATION/);
  input.end();
});
test('remote diagnostic permission reflects stage and not payload validity', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input, () => {}, record => records.push(record));
  const pending = router.request('config','config/read',{},1000);
  input.write(JSON.stringify({method:'remoteControl/status/changed',params:{...remoteParams,status:'connected'}}) + '\n');
  await assert.rejects(pending);
  assert.equal(records[0].lifecycle,'remote_control_status_changed');
  assert.equal(records[0].allowedInLifecycle,true);
  assert.equal(records[0].validation,'invalid_params');
  assert.doesNotMatch(JSON.stringify(records),/PRIVATE_CANARY|PRIVATE_INSTALLATION|connected/);
  input.end();
});
test('rejects remote status after config response', async () => {
  const {router,emit} = setup();
  const pending = router.request('config','config/read',{},1000);
  emit({id:1,result:{config:{}}});
  await pending;
  emit({method:'remoteControl/status/changed',params:remoteParams});
  assert.throws(() => router.assertHealthy(), (error: any) => error.code === 'unexpected_notification');
});
