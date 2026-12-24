import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { runProbeProtocol, runIsolatedCodexProbe } from '../scripts/r65-codex-app-server-probe.ts';

function mockChild(mode: string) {
  const program = `
    const readline = require('node:readline');
    const rl = readline.createInterface({input:process.stdin});
    const reply = (id,result) => process.stdout.write(JSON.stringify({id,result})+'\\n');
    rl.on('line', line => {
      const m = JSON.parse(line);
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
      if (m.method === 'mcpServerStatus/list') return reply(m.id,{data:[{name:'folio',tools:{system_status:{name:'system_status'}},authStatus:'none'}],nextCursor:null});
      if (m.method === 'mcpServer/tool/call') return reply(m.id,{content:[],structuredContent:{result:{status:'OK',kind:'system_status',data:{readOnly:true}}}});
      process.exit(8);
    });
  `;
  return spawn(process.execPath, ['-e', program], {env:{MODE:mode},stdio:['pipe','pipe','pipe']});
}

test('probe uses explicit methods and returns only allowed facts', async () => {
  const result = await runProbeProtocol(mockChild('good'), {serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], timeoutMs:2000});
  assert.equal(result.discovery, true);
  assert.equal(result.readOnlyStatus, true);
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_EMIT/);
});

test('probe fails closed on unexpected configuration', async () => {
  await assert.rejects(runProbeProtocol(mockChild('bad'), {serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], timeoutMs:2000}));
});

test('isolated launcher requires explicit opt-in', async () => {
  await assert.rejects(runIsolatedCodexProbe({} as never), /OPT_IN_REQUIRED/);
});

for (const mode of ['hang', 'oversize', 'request']) {
  test('probe rejects ' + mode + ' without returning raw data', async () => {
    await assert.rejects(runProbeProtocol(mockChild(mode), {
      serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], timeoutMs:500,
    }), /PROBE_PROTOCOL_FAILED/);
  });
}

for (const mode of ['wrong-env', 'extra-server', 'wrong-args', 'inline-env', 'http']) {
  test('rejects effective MCP configuration: ' + mode, async () => {
    await assert.rejects(runProbeProtocol(mockChild(mode), {
      serverName:'folio', expectedCommand:'bridge', expectedArgs:['shim'], timeoutMs:2000,
    }), /PROBE_PROTOCOL_FAILED/);
  });
}
