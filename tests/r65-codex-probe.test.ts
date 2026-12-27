import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { promisify } from 'node:util';
import path from 'node:path';
import { runProbeProtocol, runIsolatedCodexProbe, PINNED_NODE_RUNTIME_PATH, buildSandboxProfile, formatSandboxProfile, runSandboxPreflight, runOwnedProbeProtocol } from '../scripts/r65-codex-app-server-probe.ts';

const fixture = {projectId:'project-1', jobId:'job-1', forbiddenProjectId:'project-other'};

test('sandbox profile binds the verified pinned Node runtime instead of the test host', async () => {
  const profile = await buildSandboxProfile('/private/tmp/root', '/private/tmp/root/read.sock', '/Users/example');
  assert.ok(profile.includes(JSON.stringify(PINNED_NODE_RUNTIME_PATH)));
});

function mockChild(mode: string, detached = false) {
  const program = `
    const readline = require('node:readline');
    if (process.env.MODE === 'stubborn') {
      setInterval(() => {}, 1000);
      process.stderr.write('ready\\n');
    }
    const rl = readline.createInterface({input:process.stdin});
    const reply = (id,result) => process.stdout.write(JSON.stringify({id,result})+'\\n');
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (process.env.MODE === 'stubborn') return;
      if (process.env.MODE === 'hang') return;
      if (process.env.MODE === 'oversize') return process.stdout.write('x'.repeat(1048577));
      if (process.env.MODE === 'request') return process.stdout.write(JSON.stringify({id:99,method:'account/login/start'})+'\\n');
      if (m.method === 'initialize') return reply(m.id,{});
      if (m.method === 'initialized') return;
      if (process.env.MODE === 'bad') return reply(m.id,{secret:'DO_NOT_EMIT'});
      if (m.method === 'config/read') {
        const folio = {command:'bridge',args:['shim'],env_vars:['FW_READ_IPC_CONFIG']};
        const servers = {folio};
        if (process.env.MODE === 'wrong-env') folio.env_vars = ['FW_R65_BRIDGE_SECRET'];
        if (process.env.MODE === 'extra-server') servers.other = {command:'evil'};
        if (process.env.MODE === 'wrong-args') folio.args = ['other'];
        if (process.env.MODE === 'inline-env') folio.env = {TOKEN:'DO_NOT_EMIT'};
        if (process.env.MODE === 'http') folio.url = 'http://localhost';
        return reply(m.id,{config:{mcp_servers:servers,secret:'DO_NOT_EMIT'}});
      }
      if (m.method === 'thread/start') return reply(m.id,{thread:{id:'thread-1',ephemeral:true}});
      if (m.method === 'mcpServerStatus/list') {
        const tools = {system_status:{name:'system_status'},list_projects:{name:'list_projects'},get_project_overview:{name:'get_project_overview'},get_job_status:{name:'get_job_status'}};
        if (process.env.MODE === 'extra-tool') tools.mutate_project = {name:'mutate_project'};
        return reply(m.id,{data:[{name:'folio',tools,authStatus:'none'}],nextCursor:null});
      }
      if (m.method === 'mcpServer/tool/call') {
        const {tool,arguments:args} = m.params;
        let result;
        if (tool === 'system_status') result = {status:'OK',kind:tool,data:{readOnly:true}};
        else if (tool === 'list_projects') result = {status:'OK',kind:tool,data:[{projectId:'project-1'}]};
        else if (tool === 'get_project_overview' && args.projectId === 'project-1')
          result = {status:'OK',kind:tool,data:{projectId:process.env.MODE === 'wrong-project' ? 'other' : 'project-1'}};
        else if (tool === 'get_project_overview' && args.projectId === 'project-other')
          return reply(m.id,{isError:true,content:[],structuredContent:{result:{status:'ERROR',error:{code:'FORBIDDEN'}}}});
        else if (tool === 'get_job_status' && args.jobId === 'job-1')
          result = {status:'OK',kind:tool,data:{jobId:'job-1'}};
        else process.exit(9);
        return reply(m.id,{content:[],structuredContent:{result}});
      }
      process.exit(8);
    });
  `;
  return spawn(process.execPath, ['-e', program], {env:{MODE:mode},stdio:['pipe','pipe','pipe'],detached});
}

test('probe uses explicit methods and returns only allowed facts', async () => {
  const result = await runProbeProtocol(mockChild('good'), {serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], fixture, timeoutMs:2000});
  assert.equal(result.discovery, true);
  assert.equal(result.readOnlyStatus, true);
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_EMIT/);
});

test('probe fails closed on unexpected configuration', async () => {
  await assert.rejects(runProbeProtocol(mockChild('bad'), {serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], fixture, timeoutMs:2000}));
});

test('isolated launcher requires explicit opt-in', async () => {
  await assert.rejects(runIsolatedCodexProbe({} as never), /OPT_IN_REQUIRED/);
});

for (const mode of ['hang', 'oversize', 'request']) {
  test('probe rejects ' + mode + ' without returning raw data', async () => {
    await assert.rejects(runProbeProtocol(mockChild(mode), {
      serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], fixture, timeoutMs:500,
    }), /PROBE_PROTOCOL_FAILED/);
  });
}

for (const mode of ['wrong-env', 'extra-server', 'wrong-args', 'inline-env', 'http']) {
  test('rejects effective MCP configuration: ' + mode, async () => {
    await assert.rejects(runProbeProtocol(mockChild(mode), {
      serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], fixture, timeoutMs:2000,
    }), /PROBE_PROTOCOL_FAILED/);
  });
}

test('sandbox permits only the exact outbound socket and isolated writes', () => {
  const profile = formatSandboxProfile('/private/tmp/root', '/private/tmp/root/read.sock', '/Users/example', '/synthetic/node');
  assert.match(profile, /deny network-inbound/);
  assert.match(profile, /deny network-outbound \(require-not \(remote unix-socket \(path "\/private\/tmp\/root\/read.sock"/);
  assert.match(profile, /deny file-write\* \(require-all \(require-not \(subpath "\/private\/tmp\/root"/);
  assert.doesNotMatch(profile, /\(deny network\*\)/);
  assert.match(profile, /deny file-read-data/);
  assert.match(profile, /\(deny appleevent-send\)/);
  assert.match(profile, /deny process-exec/);
  assert.match(profile, /deny mach-lookup \(require-not/);
  assert.doesNotMatch(profile, /\(subpath "\/opt\/homebrew"\)/);
});

test('sandbox escapes quotes in path literals', () => {
  const profile = formatSandboxProfile('/private/tmp/root', '/private/tmp/root/a"b', '/Users/example', '/synthetic/node');
  assert.ok(profile.includes(JSON.stringify('/private/tmp/root/a"b')));
});

test('macOS sandbox permits synthetic socket and root writes while denying IP and protected reads', {
  skip: process.platform !== 'darwin',
}, async () => {
  const base = await realpath(await mkdtemp('/private/tmp/fw65-'));
  const root = base;
  const protectedHome = path.join(base, 'protected');
  const socket = path.join(root, 'read.sock');
  const servers: Server[] = [];
  try {
    await mkdir(protectedHome, {mode:0o700});
    await writeFile(path.join(protectedHome, 'canary'), 'synthetic');
    const unix = createServer(c => c.end());
    const tcp = createServer(c => c.end());
    servers.push(unix, tcp);
    await new Promise<void>((resolve, reject) => { unix.once('error', reject); unix.listen(socket, resolve); });
    await new Promise<void>((resolve, reject) => { tcp.once('error', reject); tcp.listen(0, '127.0.0.1', resolve); });
    await assert.rejects(runSandboxPreflight(protectedHome, socket, protectedHome), /SANDBOX_PREFLIGHT_FAILED/);
    await runSandboxPreflight(base, socket, protectedHome);
    const address = tcp.address();
    assert.ok(address && typeof address !== 'string');
    const program = `
      const fs = require('node:fs');
      const net = require('node:net');
      const [root, socket, protectedHome, port] = process.argv.slice(1);
      function connect(options) {
        return new Promise(resolve => {
          const c = net.connect(options);
          c.once('connect', () => { c.destroy(); resolve(true); });
          c.once('error', () => resolve(false));
          c.setTimeout(1000, () => { c.destroy(); resolve(false); });
        });
      }
      function attempt(fn) { try { fn(); return true; } catch { return false; } }
      (async () => {
        const write = attempt(() => fs.writeFileSync(root + '/allowed', 'synthetic'));
        const read = attempt(() => fs.readFileSync(protectedHome + '/canary'));
        const unix = await connect({path:socket});
        const ip = await connect({host:'127.0.0.1',port:Number(port)});
        process.stdout.write(JSON.stringify({write,read,unix,ip}));
      })().catch(() => process.exit(1));
    `;
    const profile = await buildSandboxProfile(root, socket, protectedHome);
    assert.ok(profile.includes(JSON.stringify(PINNED_NODE_RUNTIME_PATH)));
    const {stdout} = await promisify(execFile)('/usr/bin/sandbox-exec', [
      '-p', profile, PINNED_NODE_RUNTIME_PATH, '-e', program,
      root, socket, protectedHome, String(address.port),
    ], {timeout:5000, env:{PATH:'/usr/bin:/bin',OPENSSL_CONF:'/dev/null'}});
    assert.deepEqual(JSON.parse(stdout), {write:true,read:false,unix:true,ip:false});
  } finally {
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await rm(base, {recursive:true,force:true});
  }
});

test('probe verifies scoped synthetic tool results without returning IDs', async () => {
  const result = await runProbeProtocol(mockChild('good'), {
    serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], fixture, timeoutMs:2000,
  });
  assert.equal(result.projectsVerified, true);
  assert.equal(result.projectVerified, true);
  assert.equal(result.jobVerified, true);
  assert.equal(result.forbiddenVerified, true);
  assert.doesNotMatch(JSON.stringify(result), /project-1|job-1|project-other/);
});

test('probe rejects a mismatched project projection', async () => {
  await assert.rejects(runProbeProtocol(mockChild('wrong-project'), {
    serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], fixture, timeoutMs:2000,
  }), /PROBE_PROTOCOL_FAILED/);
});

test('owned probe waits for its detached process group to stop', async () => {
  const child = mockChild('good', true);
  const pid = child.pid!;
  const result = await runOwnedProbeProtocol(child, {
    serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], fixture, timeoutMs:2000,
  });
  assert.equal(result.jobVerified, true);
  assert.throws(() => process.kill(-pid, 0), /ESRCH/);
});

test('owned probe stops its process group on timeout', async () => {
  const child = mockChild('hang', true);
  const pid = child.pid!;
  await assert.rejects(runOwnedProbeProtocol(child, {
    serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], fixture, timeoutMs:200,
  }), /PROBE_PROTOCOL_FAILED/);
  assert.throws(() => process.kill(-pid, 0), /ESRCH/);
});

test('owned probe preserves an unresponsive group and reports its PID', async () => {
  const child = mockChild('stubborn', true);
  const pid = child.pid!;
  try {
    await once(child.stderr, 'data', { signal: AbortSignal.timeout(10_000) });
    await assert.rejects(runOwnedProbeProtocol(child, {
      serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], fixture, timeoutMs:200,
    }), new RegExp('PROBE_PROCESS_GROUP_NOT_QUIESCENT.*' + pid));
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  } finally {
    // This test created and owns this synthetic child.
    if (child.exitCode === null && child.signalCode === null) {
      // The probe releases its handles when a group is not quiescent. Keep
      // this test's own child referenced until its exit has been observed.
      child.ref();
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill('SIGKILL');
      await exited;
    }
  }
});

test('probe rejects an additional discovered tool', async () => {
  await assert.rejects(runProbeProtocol(mockChild('extra-tool'), {
    serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], fixture, timeoutMs:2000,
  }), /PROBE_PROTOCOL_FAILED/);
});
