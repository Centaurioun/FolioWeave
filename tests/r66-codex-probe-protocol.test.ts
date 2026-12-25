import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, statSync, rmSync, realpathSync, writeFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createProbeReceipt, runOwnedProbeProtocol, runProbeProtocol, spawnSyntheticProbeGate, isSupportedProbeGate } from '../scripts/r66-codex-app-server-probe.ts';
import { createProbeJournal, ProbeFailure, type ProbeStage } from '../scripts/r66-codex-probe-diagnostics.ts';

const fixture = {projectId:'project-1',jobId:'job-1',forbiddenProjectId:'project-2'};
const options = {serverName:'folio',expectedCommand:'bridge',expectedArgs:['shim'],fixture,timeoutMs:5000,stageTimeoutMs:800};
// The child only speaks a synthetic local protocol. Its secret appears in every
// response and stderr to detect accidental copying into receipts or errors.
function mock(stage = '', fault = '', stuck = false) {
  const program = `
    if (process.env.STUCK) setInterval(() => {}, 1000);
    const rl = require('node:readline').createInterface({input:process.stdin});
    const secret = 'CANARY_SECRET_/Users/private/token';
    rl.on('close', () => {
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

const stages: ProbeStage[] = ['initialize','config','thread','discovery','status','projects','overview','job','denial'];
for (const stage of stages) {
  for (const [fault,code] of [
    ['timeout','timeout'],['eof','eof'],['utf8','invalid_utf8'],['json','invalid_json'],
    ['frame','frame_limit'],['id','id_mismatch'],['rpc','rpc_error'],
    ['request','unexpected_request'],['notification','unexpected_notification'],
    ['shape',stage === 'initialize' ? 'version_mismatch' : stage === 'config' ? 'config_mismatch' : 'result_mismatch'],
  ] as const) {

    test(stage + ' reports ' + fault + ' without leaking data', async () => {
      const receipt = createProbeReceipt();
      await assert.rejects(runOwnedProbeProtocol(mock(stage,fault),options,receipt), (error: unknown) => {
        assert.ok(error instanceof ProbeFailure);
        assert.equal(error.stage,stage);
        assert.equal(error.code,code);
        assert.ok(error.requestId && error.requestId > 0);
        assert.doesNotMatch(JSON.stringify({failure:error.toJSON(),receipt}),/CANARY_SECRET|\/Users|project-1|job-1/);
        return true;
      });
      assert.equal(receipt.cleanup,'closed');
      assert.equal(receipt.lastCompletedStage, stages.indexOf(stage) === 0 ? 'process_start' : stages[stages.indexOf(stage)-1]);
      assert.equal(receipt.responseReceived, fault === 'rpc' || fault === 'shape');
    });
  }
}
test('rejects an incompatible initialize version shape', async () => {
  await assert.rejects(runOwnedProbeProtocol(mock('initialize','version'),options), (e: unknown) =>
    e instanceof ProbeFailure && e.stage === 'initialize' && e.code === 'version_mismatch');
});

test('malformed notification is rejected on the allowed stage', async () => {
  await assert.rejects(runOwnedProbeProtocol(mock('thread','budget'),options), (e: unknown) =>
    e instanceof ProbeFailure && e.stage === 'thread' && e.code === 'result_mismatch');
});
test('uncertain shutdown does not replace primary failure', async () => {
  const child = mock('config','rpc',true);
  const receipt = createProbeReceipt();
  try {
    await assert.rejects(runOwnedProbeProtocol(child,options,receipt), (e: unknown) =>
      e instanceof ProbeFailure && e.stage === 'config' && e.code === 'rpc_error');
    assert.equal(receipt.cleanup,'not_quiescent');
    assert.equal(receipt.stage,'config');
    assert.equal(receipt.lastCompletedStage,'initialize');
    assert.equal(receipt.responseReceived,true);
    assert.doesNotMatch(JSON.stringify(receipt), /CANARY_SECRET|Users|project-1/);
  } finally {
    // This test owns the synthetic child and can terminate it directly.
    if (child.exitCode === null && child.signalCode === null) {
      child.ref();
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
      child.kill('SIGKILL');
      await closed;
    }
  }
});

test('unowned protocol never signals a surviving synthetic process', async () => {
  const child = mock('initialize','rpc',true);
  const receipt = createProbeReceipt();
  try {
    await assert.rejects(runProbeProtocol(child,options,false,receipt), (e: unknown) =>
      e instanceof ProbeFailure && e.code === 'rpc_error');
    assert.equal(receipt.cleanup,'unobserved');
    assert.equal(child.signalCode,null);
    assert.equal(child.exitCode,null);
    assert.doesNotThrow(() => process.kill(child.pid!,0));
  } finally {
    // Only the test owns this synthetic process.
    if (child.exitCode === null && child.signalCode === null) {
      child.ref();
      const exit = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill('SIGKILL');
      await exit;
    }
  }
});
test('successful protocol with a surviving group reports shutdown uncertainty', async () => {
  const child = mock('','',true);
  const receipt = createProbeReceipt();
  try {
    await assert.rejects(runOwnedProbeProtocol(child,options,receipt), (e: unknown) =>
      e instanceof ProbeFailure && e.stage === 'shutdown' && e.code === 'not_quiescent');
    assert.equal(receipt.cleanup,'not_quiescent');
    assert.equal(receipt.lastCompletedStage,'denial');
    assert.equal(receipt.stage,'shutdown');
    assert.equal(receipt.responseReceived,false);
    assert.equal(child.signalCode,null);
    assert.doesNotThrow(() => process.kill(child.pid!,0));
  } finally {
    // Only the test owns this synthetic process.
    if (child.exitCode === null && child.signalCode === null) {
      child.ref();
      const exit = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill('SIGKILL');
      await exit;
    }
  }
});

for (const [fault,code] of [
  ['typed-id','id_mismatch'], ['partial','invalid_frame'], ['duplicate','id_mismatch'],
  ['late','timeout'],
] as const) {
  test('rejects ' + fault + ' response deterministically', async () => {
    // Duplicate initialize responses are encountered by the following config request.
    await assert.rejects(runOwnedProbeProtocol(mock('initialize',fault),options), (e: unknown) =>
      e instanceof ProbeFailure && e.code === code && e.stage === (fault === 'duplicate' ? 'config' : 'initialize'));
  });
}
for (const [fault,code] of [
  ['bad-notification','result_mismatch'], ['mismatched-notification','result_mismatch'],
  ['bad-policy','result_mismatch'], ['bad-sandbox','result_mismatch'],
] as const) {
  test('rejects thread ' + fault, async () => {
    await assert.rejects(runOwnedProbeProtocol(mock('thread',fault),options), (e: unknown) =>
      e instanceof ProbeFailure && e.stage === 'thread' && e.code === code);
  });
}

test('cancellation aborts the in-flight request and ignores its late response without retry', async () => {
  const child = mock('initialize','abort-late');
  const controller = new AbortController();
  const receipt = createProbeReceipt();
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += String(chunk);
    if (stderr.includes('READY')) controller.abort('CANARY_SECRET');
  });
  await assert.rejects(runOwnedProbeProtocol(child,{...options,signal:controller.signal},receipt), (e: unknown) =>
    e instanceof ProbeFailure && e.stage === 'initialize' && e.code === 'cancelled');
  assert.equal(receipt.cleanup,'closed');
  assert.equal(receipt.responseReceived,false);
  assert.equal(receipt.lastCompletedStage,'process_start');
  assert.equal(stderr.split('REQUEST').length - 1,1);
  assert.doesNotMatch(JSON.stringify(receipt),/CANARY_SECRET/);
});
test('already cancelled requests are never sent', async () => {
  const child = mock('initialize','abort-late');
  const controller = new AbortController();
  controller.abort();
  const receipt = createProbeReceipt();
  await assert.rejects(runOwnedProbeProtocol(child,{...options,signal:controller.signal},receipt), (e: unknown) =>
    e instanceof ProbeFailure && e.code === 'cancelled');
  assert.equal(receipt.cleanup,'closed');
});

for (const fault of ['exit-nonzero','exit-signal']) {
  test('successful protocol rejects ' + fault + ' at shutdown', async () => {
    const receipt = createProbeReceipt();
    await assert.rejects(runOwnedProbeProtocol(mock('',fault),options,receipt), (e: unknown) =>
      e instanceof ProbeFailure && e.stage === 'shutdown' && e.code === 'process_error');
    assert.equal(receipt.cleanup,'closed');
    assert.equal(receipt.lastCompletedStage,'denial');
    assert.equal(receipt.exitCode, fault === 'exit-nonzero' ? 7 : null);
    assert.equal(receipt.signal, fault === 'exit-signal' ? 'SIGTERM' : null);
  });
}
test('private journal retains identity and location on an uncertain group', async () => {
  const runId = randomUUID();
  const parent = mkdtempSync(path.join(realpathSync(tmpdir()),'fw-r66-test-'));
  const root = path.join(parent,'fw-r66-codex-' + runId);
  mkdirSync(root,{mode:0o700});
  const child = mock('config','rpc',true);
  try {
    const journal = createProbeJournal(root,runId);
    const index = journal.intent('preflight',[path.join(root,'synthetic-canary')]);
    const receipt = createProbeReceipt();
    // The journal is keyed to the same local run ID in production.
    await assert.rejects(runOwnedProbeProtocol(child,options,receipt,journal,index), (e: unknown) =>
      e instanceof ProbeFailure && e.stage === 'config' && e.code === 'rpc_error');
    const file = path.join(parent,'fw-r66-evidence-' + runId,'probe-recovery.json');
    assert.equal(statSync(path.dirname(file)).mode & 0o777,0o700);
    assert.ok(!file.startsWith(root + path.sep));
    const privateData = JSON.parse(readFileSync(file,'utf8'));
    assert.equal(statSync(file).mode & 0o777,0o600);
    assert.equal(privateData.root,root);
    assert.equal(privateData.runId,runId);
    assert.equal(privateData.groups[0].pid,child.pid);
    assert.equal(privateData.groups[0].pgid,child.pid);
    assert.equal(privateData.groups[0].state,'not_quiescent');
    assert.ok(privateData.groups[0].startSha256);
    assert.ok(privateData.groups[0].executableSha256);
    assert.doesNotMatch(JSON.stringify(privateData),/CANARY_SECRET|project-1/);
    assert.doesNotMatch(JSON.stringify(receipt),/Users|synthetic-canary|fw-r66-codex/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.ref();
      const exit = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill('SIGKILL'); await exit;
    }
    rmSync(parent,{recursive:true,force:true});
  }
});
test('journal creation fails closed for a reused or incorrectly named root', () => {
  const parent = mkdtempSync(path.join(realpathSync(tmpdir()),'fw-r66-test-'));
  try {
    assert.throws(() => createProbeJournal(parent,randomUUID()));
    const runId = randomUUID();
    const root = path.join(parent,'fw-r66-codex-' + runId);
    mkdirSync(root,{mode:0o700});
    createProbeJournal(root,runId);
    assert.throws(() => createProbeJournal(root,runId));
  } finally { rmSync(parent,{recursive:true,force:true}); }
});

test('journal persistence failure preserves a live child without signalling it', async () => {
  const runId = randomUUID();
  const parent = mkdtempSync(path.join(realpathSync(tmpdir()),'fw-r66-test-'));
  const root = path.join(parent,'fw-r66-codex-' + runId);
  mkdirSync(root,{mode:0o700});
  const child = mock('initialize','hang',true);
  try {
    const journal = createProbeJournal(root,runId);
    const index = journal.intent('app_server');
    const failed = {...journal, spawned() { throw new Error('CANARY_SECRET'); }};
    const receipt = createProbeReceipt();
    await assert.rejects(runOwnedProbeProtocol(child,options,receipt,failed,index), (e: unknown) =>
      e instanceof ProbeFailure && e.code === 'not_quiescent');
    assert.equal(receipt.cleanup,'not_quiescent');
    assert.equal(child.signalCode,null);
    assert.doesNotThrow(() => process.kill(child.pid!,0));
    const privateData = JSON.parse(readFileSync(path.join(parent,'fw-r66-evidence-' + runId,'probe-recovery.json'),'utf8'));
    assert.equal(privateData.groups[0].state,'intent');
    assert.doesNotMatch(JSON.stringify(receipt),/CANARY_SECRET|fw-r66-codex/);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.ref();
      const exit = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill('SIGKILL'); await exit;
    }
    rmSync(parent,{recursive:true,force:true});
  }
});

test('gate exits without executing target when post-spawn persistence fails', {skip: !isSupportedProbeGate() && 'requires pinned macOS shell'}, async () => {
  const runId = randomUUID();
  const parent = mkdtempSync(path.join(realpathSync(tmpdir()),'fw-r66-test-'));
  const root = path.join(parent,'fw-r66-codex-' + runId);
  mkdirSync(root,{mode:0o700});
  try {
    const journal = createProbeJournal(root,runId);
    const index = journal.intent('app_server');
    const {child,gate} = spawnSyntheticProbeGate();
    let output = '';
    child.stdout.on('data',chunk => { output += String(chunk); });
    const failed = {...journal, spawned() { throw new Error('CANARY_SECRET'); }};
    const receipt = createProbeReceipt();
    await assert.rejects(runOwnedProbeProtocol(child,options,receipt,failed,index,gate), (e: unknown) =>
      e instanceof ProbeFailure && e.stage === 'process_start' && e.code === 'not_quiescent');
    assert.equal(child.exitCode,125);
    assert.equal(child.signalCode,null);
    assert.equal(output,'');
    assert.equal(receipt.cleanup,'not_quiescent');
    const data = JSON.parse(readFileSync(path.join(parent,'fw-r66-evidence-' + runId,'probe-recovery.json'),'utf8'));
    assert.equal(data.groups[0].state,'intent');
  } finally { rmSync(parent,{recursive:true,force:true}); }
});
test('journal refuses a replaced recovery file', () => {
  const runId = randomUUID();
  const parent = mkdtempSync(path.join(realpathSync(tmpdir()),'fw-r66-test-'));
  const root = path.join(parent,'fw-r66-codex-' + runId);
  mkdirSync(root,{mode:0o700});
  try {
    const journal = createProbeJournal(root,runId);
    const file = path.join(parent,'fw-r66-evidence-' + runId,'probe-recovery.json');
    // Replacing the file changes its inode even when mode and contents match.
    const original = readFileSync(file);
    rmSync(file);
    writeFileSync(file,original,{mode:0o600});
    // On filesystems that immediately recycle the inode, hard links still
    // violate the single-link invariant.
    linkSync(file,file + '.link');
    assert.throws(() => journal.intent('app_server'));
  } finally { rmSync(parent,{recursive:true,force:true}); }
});
