import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { createMessageRouter } from '../scripts/r67-codex-message-router.ts';
import { createProbeReceipt, runOwnedProbeProtocol, runIsolatedCodexProbe, validateR67SyntheticInputs, R67_BRIDGE_SHA256 } from '../scripts/r67-codex-app-server-probe.ts';
import { ProbeFailure, type R67Diagnostic } from '../scripts/r67-codex-probe-diagnostics.ts';
import { R67DiagnosticSchema } from '../scripts/r67-codex-probe-diagnostics.ts';
const fixture = {projectId:'project-1',jobId:'job-1',forbiddenProjectId:'project-2'};
const options = {serverName:'folio',expectedCommand:'bridge',expectedArgs:['shim'],fixture,timeoutMs:5000,stageTimeoutMs:800};
async function establishRouterThread(router: ReturnType<typeof createMessageRouter>, input: PassThrough) {
  const pending = router.request('thread','thread/start',{},1000);
  input.write(JSON.stringify({id:1,result:{thread:{id:'thread-1'}}})+'\n');
  await pending;
}
// The child only speaks a synthetic local protocol. Its secret appears in every
// response and stderr to detect accidental copying into receipts or errors.
function mock(stage = '', fault = '', stuck = false) {
  const program = `
    if (process.env.STUCK) setInterval(() => {}, 1000);
    const rl = require('node:readline').createInterface({input:process.stdin});
    const secret = 'CANARY_SECRET_/Users/private/token';
    rl.on('close', () => {
      if (process.env.FAULT === 'slow-shutdown' || process.env.FAULT === 'abort-shutdown') {
        if (process.env.FAULT === 'abort-shutdown') process.stderr.write('SHUTDOWN_READY');
        setTimeout(() => {}, 500);
      }
      if (process.env.FAULT === 'exit-nonzero') process.exitCode = 7;
      if (process.env.FAULT === 'exit-signal') process.kill(process.pid,'SIGTERM');
    });
    const thread = {id:'thread-1',sessionId:'session-1',ephemeral:true,cwd:'/synthetic/work',turns:[]};
    process.stderr.write(secret);
    const reply = (id,result) => process.stdout.write(JSON.stringify({id,result,secret})+'\\n');
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (process.env.FAULT === 'abort-late') process.stderr.write('REQUEST');
      if (m.method === 'initialized') return;
      let stage = ({initialize:'initialize','config/read':'config','thread/start':'thread','mcpServerStatus/list':'discovery'})[m.method];
      if (m.method === 'mcpServer/tool/call') {
        const tool = m.params.tool;
        stage = tool === 'system_status' ? 'status' : tool === 'list_projects' ? 'projects' :
          tool === 'get_job_status' ? 'job' : m.params.arguments.projectId === 'project-2' ? 'denial' : 'overview';
      }
      if (stage === process.env.STAGE) {
        switch (process.env.FAULT) {
          case 'timeout': return;
          case 'eof': return process.exit(3);
          case 'utf8': return process.stdout.write(Buffer.from([0xff,10]));
          case 'json': return process.stdout.write('{'+secret+'\\n');
          case 'frame': return process.stdout.write('x'.repeat(1048577));
          case 'id': return reply(999,{secret});
          case 'typed-id': return reply(String(m.id),{secret});
          case 'partial': process.stdout.write('{"id":'); return process.stdout.end();
          case 'duplicate': reply(m.id,{userAgent:'codex',codexHome:'/synthetic/home',platformFamily:'unix',platformOs:'macos'}); return reply(m.id,{secret});
          case 'late': return setTimeout(() => reply(m.id,{secret}),1200);
          case 'abort-late': process.stderr.write('READY'); return setTimeout(() => reply(m.id,{secret}),80);
          case 'bad-notification': return process.stdout.write(JSON.stringify({method:'thread/started',params:{thread:{id:secret}}})+'\\n');
          case 'mismatched-notification': process.stdout.write(JSON.stringify({method:'thread/started',params:{thread:{...thread,id:'other'}}})+'\\n'); return reply(m.id,{thread,approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:false}});
          case 'bad-config': return reply(m.id,{config:{mcp_servers:{folio:{command:'untrusted',args:['shim'],env_vars:['FW_READ_IPC_CONFIG']}}}});
          case 'bad-discovery': return reply(m.id,{data:[{name:'other',tools:{}}]});
          case 'bad-project': return reply(m.id,{isError:false,structuredContent:{result:{status:'OK',kind:'get_project_overview',data:{projectId:'other'}}}});
          case 'bad-denial': return reply(m.id,{isError:false,structuredContent:{result:{status:'OK',kind:'get_project_overview',data:{projectId:'project-2'}}}});
          case 'bad-policy': return reply(m.id,{thread,approvalPolicy:'on-request',sandbox:{type:'readOnly',networkAccess:false}});
          case 'bad-sandbox': return reply(m.id,{thread,approvalPolicy:'never',sandbox:{type:'dangerFullAccess'}});
          case 'rpc': return process.stdout.write(JSON.stringify({id:m.id,error:{message:secret}})+'\\n');
          case 'request': return process.stdout.write(JSON.stringify({id:9,method:secret})+'\\n');
          case 'notification': return process.stdout.write(JSON.stringify({method:secret})+'\\n');
          case 'shape': return reply(m.id,{secret});
          case 'budget': for (let i=0;i<9;i++) process.stdout.write(JSON.stringify({method:'thread/started',params:{secret}})+'\\n'); return;
          case 'version': return reply(m.id,{serverInfo:{version:{secret}}});
        }
      }
      if (stage === 'initialize') return reply(m.id,{userAgent:'codex',codexHome:'/synthetic/home',platformFamily:'unix',platformOs:'macos'});
      if (stage === 'config') return reply(m.id,{config:{mcp_servers:{folio:{command:'bridge',args:['shim'],env_vars:['FW_READ_IPC_CONFIG'],secret}}}});
      if (stage === 'thread') {
        process.stdout.write(JSON.stringify({method:'thread/started',params:{thread}})+'\\n');
        return reply(m.id,{thread,approvalPolicy:'never',sandbox:{type:'readOnly',networkAccess:false}});
      }
      if (stage === 'discovery') return reply(m.id,{data:[{name:'folio',tools:{system_status:{},list_projects:{},get_project_overview:{},get_job_status:{}}}]});
      const kinds = {status:'system_status',projects:'list_projects',overview:'get_project_overview',job:'get_job_status'};
      const data = {status:{readOnly:true},projects:[{projectId:'project-1'}],overview:{projectId:'project-1'},job:{jobId:'job-1'}};
      const result = stage === 'denial' ? {status:'ERROR',error:{code:'FORBIDDEN',secret}} :
        {status:'OK',kind:kinds[stage],data:data[stage]};
      reply(m.id,{isError:stage === 'denial',structuredContent:{result}});
    });
  `;
  return spawn(process.execPath,['-e',program],{detached:true,stdio:['pipe','pipe','pipe'],env:{STAGE:stage,FAULT:fault,STUCK:stuck ? '1' : ''}});
}

test('successful synthetic run exposes only bounded facts', async () => {
  const receipt = createProbeReceipt();
  const result = await runOwnedProbeProtocol(mock(),options,receipt);
  assert.equal(result.forbiddenVerified,true);
  assert.equal(receipt.cleanup,'closed');
  assert.equal(receipt.stage,'shutdown');
  assert.equal(receipt.lastCompletedStage,'shutdown');
  assert.equal(receipt.responseReceived,false);
  assert.doesNotMatch(JSON.stringify({result,receipt}),/CANARY_SECRET|project-1|job-1|thread-1|bridge|\/Users/);
});

for (const [fault, code] of [
  ['utf8','invalid_utf8'], ['json','invalid_json'], ['frame','frame_limit'],
  ['id','id_mismatch'], ['typed-id','id_mismatch'], ['rpc','rpc_error'],
  ['request','unexpected_request'], ['notification','unexpected_notification'],
  ['mismatched-notification','result_mismatch'], ['bad-policy','result_mismatch'],
  ['bad-sandbox','result_mismatch'], ['timeout','timeout'],
] as const) {
  test('synthetic probe rejects ' + fault, async () => {
    const stage = fault === 'mismatched-notification' || fault === 'bad-policy' || fault === 'bad-sandbox' ? 'thread' : 'initialize';
    const receipt = createProbeReceipt();
    await assert.rejects(runOwnedProbeProtocol(mock(stage,fault),options,receipt), (error: unknown) => {
      assert.ok(error instanceof ProbeFailure);
      assert.equal(error.code,code);
      assert.doesNotMatch(JSON.stringify({error,receipt}), /CANARY_SECRET|\/Users\/private/);
      return true;
    });
    assert.equal(receipt.cleanup,'closed');
  });
}
test('global deadline covers shutdown and cleanup still observes the child', async t => {
  // Freeze the probe clock until shutdown. Advancing it by 1100 ms exceeds
  // the 1000 ms global budget while staying below the separate 2000 ms cap.
  const baseline = performance.now();
  let elapsed = 0;
  t.mock.method(performance,'now',() => baseline + elapsed);
  const child = mock();
  // Register before the router's end listener so the clock advances before
  // the router observes EOF, independent of stream scheduling.
  child.stdout.once('end', () => { elapsed = 1100; });
  const receipt = createProbeReceipt();
  await assert.rejects(runOwnedProbeProtocol(child,
    {...options,timeoutMs:1000,stageTimeoutMs:800},receipt), (error: unknown) =>
      error instanceof ProbeFailure && error.stage === 'shutdown' && error.code === 'timeout');
  assert.equal(receipt.lastCompletedStage,'denial');
  assert.equal(receipt.cleanup,'closed');
});
test('abort during shutdown preserves cancellation through cleanup', async () => {
  const child = mock('','abort-shutdown');
  const controller = new AbortController();
  child.stderr.on('data', data => {
    if (String(data).includes('SHUTDOWN_READY')) controller.abort();
  });
  const receipt = createProbeReceipt();
  await assert.rejects(runOwnedProbeProtocol(child,{...options,signal:controller.signal},receipt),
    (error: unknown) => error instanceof ProbeFailure && error.stage === 'shutdown' && error.code === 'cancelled');
  assert.equal(receipt.lastCompletedStage,'denial');
  assert.equal(receipt.cleanup,'closed');
});
for (const [stage,fault,code] of [
  ['config','bad-config','config_mismatch'],
  ['discovery','bad-discovery','result_mismatch'],
  ['overview','bad-project','result_mismatch'],
  ['denial','bad-denial','result_mismatch'],
] as const) {
  test('rejects conflicting ' + stage + ' evidence', async () => {
    const receipt = createProbeReceipt();
    await assert.rejects(runOwnedProbeProtocol(mock(stage,fault),options,receipt), (error: unknown) => {
      assert.ok(error instanceof ProbeFailure);
      assert.equal(error.stage,stage);
      assert.equal(error.code,code);
      assert.doesNotMatch(JSON.stringify({error,receipt}),/CANARY_SECRET|\/Users\/private/);
      return true;
    });
    assert.equal(receipt.cleanup,'closed');
  });
}
test('cancelled request cannot be completed by a late response', async () => {
  const child = mock('initialize','abort-late');
  const controller = new AbortController();
  child.stderr.on('data', data => {
    if (String(data).includes('READY')) controller.abort();
  });
  const receipt = createProbeReceipt();
  await assert.rejects(runOwnedProbeProtocol(child,{...options,signal:controller.signal},receipt),
    (error: unknown) => error instanceof ProbeFailure && error.stage === 'initialize' && error.code === 'cancelled');
  assert.equal(receipt.cleanup,'closed');
  assert.equal(receipt.lastCompletedStage,'process_start');
});
test('timed out request cannot be completed by a late response', async () => {
  const receipt = createProbeReceipt();
  await assert.rejects(runOwnedProbeProtocol(mock('initialize','late'),{...options,stageTimeoutMs:300},receipt),
    (error: unknown) => error instanceof ProbeFailure && error.stage === 'initialize' && error.code === 'timeout');
  assert.equal(receipt.cleanup,'closed');
  assert.equal(receipt.lastCompletedStage,'process_start');
});
for (const fault of ['exit-nonzero','exit-signal']) {
  test('reports synthetic ' + fault + ' during shutdown', async () => {
    const receipt = createProbeReceipt();
    await assert.rejects(runOwnedProbeProtocol(mock('',fault),options,receipt),
      (error: unknown) => error instanceof ProbeFailure && error.stage === 'shutdown' && error.code === 'process_error');
    assert.equal(receipt.cleanup,'closed');
    assert.equal(receipt.lastCompletedStage,'denial');
    if (fault === 'exit-nonzero') assert.equal(receipt.exitCode,7);
    else assert.equal(receipt.signal,'SIGTERM');
  });
}
test('uncertain cleanup retains the primary failure without signalling the group', async () => {
  const child = mock('initialize','rpc',true);
  const receipt = createProbeReceipt();
  try {
    await assert.rejects(runOwnedProbeProtocol(child,options,receipt),
      (error: unknown) => error instanceof ProbeFailure && error.stage === 'initialize' && error.code === 'rpc_error');
    assert.equal(receipt.cleanup,'not_quiescent');
    assert.equal(child.signalCode,null);
    assert.equal(child.exitCode,null);
    assert.doesNotMatch(JSON.stringify(receipt),/CANARY_SECRET|\/Users\/private/);
  } finally {
    // This test created the synthetic child and owns its cleanup.
    if (child.exitCode === null && child.signalCode === null) {
      child.ref();
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
      child.kill('SIGKILL');
      await closed;
    }
  }
});

test('startup-status values are bounded diagnostics and do not change discovery results', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input,() => {},record => records.push(record));
  await establishRouterThread(router,input);
  const pending = router.request('discovery','mcpServerStatus/list',{threadId:'thread-1',serverName:'synthetic-server'},1000);
  for (const status of ['starting','ready','failed','cancelled','starting']) {
    input.write(JSON.stringify({method:'mcpServer/startupStatus/updated',params:{
      name:'synthetic-server',threadId:'thread-1',environmentId:null,status,durationMs:null,error:null,failureReason:null,
    }})+'\n');
  }
  input.write(JSON.stringify({id:2,result:{data:[{name:'synthetic-server',tools:{system_status:{}}}],opaque:'result-canary'}})+'\n');
  const result = await pending;
  assert.deepEqual(result.data,[{name:'synthetic-server',tools:{system_status:{}}}]);
  assert.equal(records.length,5);
  for (const record of records) {
    assert.equal(R67DiagnosticSchema.safeParse(record).success,true);
    assert.equal(record.category,'startup_status_diagnostic');
    assert.equal(record.lifecycle,'startup_status_updated');
    assert.equal(record.allowedInLifecycle,true);
    assert.equal(record.validation,'diagnostic_only');
    assert.equal(record.startupStatus?.classification,'VALID_PROTOCOL_POLICY_ALLOWED');
  }
  assert.doesNotMatch(JSON.stringify(records),/starting|ready|failed|cancelled|synthetic-server|thread-1|result-canary/);
  input.end();
});

test('startup status requires the narrow discovery lifecycle and matching identities', async () => {
  for (const [stage,method,params,field,reason] of [
    ['config','config/read',{threadId:'thread-1',serverName:'synthetic-server'},'lifecycle','lifecycle'],
    ['discovery','mcpServerStatus/list',{threadId:'other',serverName:'synthetic-server'},'threadId','identity_mismatch'],
    ['discovery','mcpServerStatus/list',{threadId:'thread-1',serverName:'other'},'name','identity_mismatch'],
  ] as const) {
    const input = new PassThrough();
    const records: R67Diagnostic[] = [];
    const router = createMessageRouter(input,() => {},record => records.push(record));
    await establishRouterThread(router,input);
    const pending = router.request(stage,method,params,1000);
    input.write(JSON.stringify({method:'mcpServer/startupStatus/updated',params:{
      name:'synthetic-server',threadId:'thread-1',environmentId:null,status:'ready',error:null,failureReason:null,
    }})+'\n');
    await assert.rejects(pending,(error: unknown) => error instanceof ProbeFailure && error.code === 'unexpected_notification');
    assert.equal(records.length,1);
    assert.equal(records[0].startupStatus?.classification,'VALID_PROTOCOL_POLICY_DENIED');
    assert.equal(records[0].startupStatus?.field,field);
    assert.equal(records[0].startupStatus?.reason,reason);
    assert.doesNotMatch(JSON.stringify(records),/synthetic-server|thread-1|other|ready/);
    input.end();
  }
});

test('startup status extras remain JSON-schema-valid but are locally denied and sanitized', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input,() => {},record => records.push(record));
  await establishRouterThread(router,input);
  const pending = router.request('discovery','mcpServerStatus/list',{threadId:'thread-1',serverName:'synthetic-server'},1000);
  input.write(JSON.stringify({method:'mcpServer/startupStatus/updated',params:{
    name:'synthetic-server',threadId:'thread-1',environmentId:null,status:'ready',durationMs:0,error:null,failureReason:null,SECRET_CANARY:'SECRET_CANARY',
  }})+'\n');
  await assert.rejects(pending,(error: unknown) => error instanceof ProbeFailure && error.code === 'unexpected_notification');
  const diagnostic = records[0].startupStatus;
  assert.equal(diagnostic?.classification,'VALID_PROTOCOL_POLICY_DENIED');
  assert.equal(diagnostic?.reason,'unexpected_field');
  assert.equal(diagnostic?.sourceJsonSchema.classification,'SOURCE_SHAPE_VALID');
  assert.equal(diagnostic?.sourceJsonSchema.additionalFieldCount,1);
  assert.doesNotMatch(JSON.stringify(records),/SECRET_CANARY|synthetic-server|thread-1|ready/);
  input.end();
});

test('startup envelope failure is separated from recognized method and params projections', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input,() => {},record => records.push(record));
  await establishRouterThread(router,input);
  const pending = router.request('discovery','mcpServerStatus/list',{threadId:'thread-1',serverName:'synthetic-server'},1000);
  input.write(JSON.stringify({method:'mcpServer/startupStatus/updated',unexpected:'secret'} )+'\n');
  await assert.rejects(pending,(error: unknown) => error instanceof ProbeFailure && error.code === 'unexpected_notification');
  assert.equal(records[0].method,'mcpServer/startupStatus/updated');
  assert.equal(records[0].startupStatus?.classification,'INVALID_PROTOCOL_SHAPE');
  assert.equal(records[0].startupStatus?.field,'envelope');
  assert.equal(records[0].startupStatus?.reason,'invalid_envelope');
  assert.equal(records[0].startupStatus?.sourceJsonSchema.classification,'SOURCE_SHAPE_INVALID');
  assert.doesNotMatch(JSON.stringify(records),/secret|synthetic-server|thread-1/);
  input.end();
});

test('valid startup diagnostics neither complete a request nor extend its deadline', async () => {
  const input = new PassThrough();
  const records: R67Diagnostic[] = [];
  const router = createMessageRouter(input,() => {},record => records.push(record));
  await establishRouterThread(router,input);
  const pending = router.request('discovery','mcpServerStatus/list',{threadId:'thread-1',serverName:'synthetic-server'},80);
  setTimeout(() => input.write(JSON.stringify({method:'mcpServer/startupStatus/updated',params:{
    name:'synthetic-server',threadId:'thread-1',environmentId:null,status:'ready',error:null,failureReason:null,
  }})+'\n'),20);
  await assert.rejects(pending,(error: unknown) => error instanceof ProbeFailure && error.code === 'timeout');
  assert.equal(records.length,2); // one status receipt and one timeout refusal
  assert.equal(records[0].validation,'diagnostic_only');
  input.end();
});
test('isolated launch rejects a forged attempt before accessing the host', async () => {
  const receipt = createProbeReceipt();
  const root = '/synthetic/never-opened';
  const journal = {root,runId:receipt.runId};
  await assert.rejects(runIsolatedCodexProbe({
    authorization:'R67_SYNTHETIC_ONLY',attempt: {} as never,
    root,journal:journal as never,receipt,fixture,ipcConfig:{},bridgeSha256:'0'.repeat(64),
  }), (error: unknown) => error instanceof Error && error.message === 'R67_RESERVATION_INVALID_CAPABILITY');
});
test('isolated launch rejects mismatched journal and receipt before consuming an attempt', async () => {
  const receipt = createProbeReceipt();
  await assert.rejects(runIsolatedCodexProbe({
    authorization:'R67_SYNTHETIC_ONLY',attempt:{} as never,
    root:'/synthetic/never-opened',journal:{root:'/synthetic/never-opened',runId:'different'} as never,
    receipt,fixture,ipcConfig:{},bridgeSha256:'0'.repeat(64),
  }), (error: unknown) => error instanceof ProbeFailure && error.code === 'preflight_failed');
});
test('synthetic input policy rejects changed bindings, fixture, socket and bridge digest', () => {
  const root = '/private/tmp/synthetic-root';
  const ipc = {socketPath:root + '/read.sock',sessionId:'session-1',secret:'A'.repeat(43),
    binding:{workspaceId:'workspace-1',serviceId:'service-1',runtimeVersion:'runtime-1',
      schemaVersion:'1.0.0',authorityGeneration:'generation-1'}};
  assert.deepEqual(validateR67SyntheticInputs(root,ipc,fixture,R67_BRIDGE_SHA256).fixture,fixture);
  for (const [config,scenario,digest] of [
    [{...ipc,sessionId:'other'},fixture,R67_BRIDGE_SHA256],
    [{...ipc,socketPath:root + '/other.sock'},fixture,R67_BRIDGE_SHA256],
    [{...ipc,binding:{...ipc.binding,workspaceId:'other'}},fixture,R67_BRIDGE_SHA256],
    [ipc,{...fixture,projectId:'other'},R67_BRIDGE_SHA256],
    [ipc,fixture,'0'.repeat(64)],
  ] as const) {
    assert.throws(() => validateR67SyntheticInputs(root,config,scenario,digest),
      (error: unknown) => error instanceof ProbeFailure && error.code === 'preflight_failed');
  }
});
test('probe propagates one sanitized refusal through the protocol options', async () => {
  const records: R67Diagnostic[] = [];
  const receipt = createProbeReceipt();
  await assert.rejects(runOwnedProbeProtocol(mock('initialize','notification'),
    {...options,onDiagnostic:record => records.push(record)},receipt),
    (error: unknown) => error instanceof ProbeFailure && error.code === 'unexpected_notification');
  assert.equal(records.length,1);
  assert.equal(records[0].method,'UNKNOWN');
  assert.equal(records[0].validation,'unknown_method');
  assert.equal(records[0].stage,'initialize');
  assert.doesNotMatch(JSON.stringify(records),/CANARY_SECRET|\/Users\/private/);
  assert.equal(receipt.cleanup,'closed');
});
