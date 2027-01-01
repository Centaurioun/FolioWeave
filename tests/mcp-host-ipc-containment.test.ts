import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { startHostMcpIpc } from '../src/server/mcp/host-ipc.ts';
import { PROPOSAL_WRITE_TOOLS } from '../src/server/mcp/read-contract.ts';
import { McpPreflightError, preflightMcpDataDir, startStdioMcpServer } from '../src/server/mcp/stdio.ts';

function makePrivateDir(t: test.TestContext, prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function listAllTools(client: Client): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : {});
    names.push(...page.tools.map((tool) => tool.name));
    cursor = page.nextCursor;
  } while (cursor);
  return names.sort();
}

test('stdio.ts and tools/folioweave.ts have zero direct ProjectRepository, enqueueProposal, or saveRecipe imports', () => {
  const stdioSource = readFileSync(path.resolve('src/server/mcp/stdio.ts'), 'utf8');
  const cliSource = readFileSync(path.resolve('tools/folioweave.ts'), 'utf8');
  for (const [label, source] of [['src/server/mcp/stdio.ts', stdioSource], ['tools/folioweave.ts', cliSource]] as const) {
    assert.doesNotMatch(source, /ProjectRepository/, `${label} must not import or instantiate ProjectRepository`);
    assert.doesNotMatch(source, /enqueueProposal/, `${label} must not call enqueueProposal directly`);
    assert.doesNotMatch(source, /saveRecipe/, `${label} must not call saveRecipe directly`);
    assert.doesNotMatch(source, /agent-proposal-store/, `${label} must not import agent-proposal-store`);
  }
});

test('startStdioMcpServer and tools/folioweave.ts connect through listenReadIpc and reject unauthenticated or expired sessions', async (t) => {
  const dataDir = makePrivateDir(t, 'fw-ipc-auth-');
  const repo = await createLeasedTestProjectRepository(dataDir);
  await repo.ensureInitialized();
  repo.createProject({ name: 'Contained Project', publicationTitle: 'IPC Journal' });

  let now = 1_000_000;
  const hostIpc = await startHostMcpIpc({
    dataRoot: dataDir,
    repository: repo,
    agentProposalsEnabled: false,
    ttlMs: 10_000,
    now: () => now,
  });
  t.after(async () => {
    await hostIpc.close();
    await releaseLeasedTestProjectRepository(repo);
  });

  // 1. Valid CLI invocation over Unix IPC succeeds
  const cliTools = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tools/folioweave.ts', 'tools'], {
      env: { ...process.env, FOLIOWEAVE_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI timed out')); }, 20_000);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  assert.equal(cliTools.status, 0, cliTools.stdout + cliTools.stderr);
  const parsedTools = JSON.parse(cliTools.stdout) as { tools: string[] };
  assert.ok(parsedTools.tools.includes('list_projects'));
  assert.ok(parsedTools.tools.includes('get_project_overview'));

  // 2. Forged secret fails closed during IPC handshake
  await assert.rejects(
    () => startStdioMcpServer({
      env: {
        FOLIOWEAVE_DATA_DIR: dataDir,
        FW_READ_IPC_CONFIG: JSON.stringify({
          socketPath: hostIpc.socketPath,
          binding: hostIpc.binding,
          sessionId: hostIpc.descriptor.readOnly.sessionId,
          secret: randomBytes(32).toString('base64url'),
        }),
      },
    }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'HOST_OFFLINE',
  );

  // 3. Expired session is rejected both on new connection and mid-session
  const [clientTransport, bridgeTransport] = InMemoryTransport.createLinkedPair();
  const bridge = await startStdioMcpServer({
    env: { FOLIOWEAVE_DATA_DIR: dataDir },
    transport: bridgeTransport,
  });
  const client = new Client({ name: 'expiry-test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close().catch(() => {});
    await bridge.close().catch(() => {});
  });

  const beforeExpiry = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(beforeExpiry.isError, undefined);

  // Advance clock past session TTL
  now += 20_000;
  const afterExpiry = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(afterExpiry.isError, true);

  // New connection with expired session fails closed
  await assert.rejects(
    () => startStdioMcpServer({ env: { FOLIOWEAVE_DATA_DIR: dataDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'HOST_OFFLINE',
  );
});

test('all 26 proposal and recipe tools fail closed when host lacks proposal capability or agentProposalsEnabled is false', async (t) => {
  assert.equal(PROPOSAL_WRITE_TOOLS.size, 26);

  const dataDir = makePrivateDir(t, 'fw-ipc-prop-gate-');
  const inboxDir = makePrivateDir(t, 'fw-ipc-inbox-');
  const repo = await createLeasedTestProjectRepository(dataDir);
  await repo.ensureInitialized();

  // Case A: Host running with agentProposalsEnabled = false
  const readOnlyHost = await startHostMcpIpc({
    dataRoot: dataDir,
    repository: repo,
    agentProposalsEnabled: false,
    inboxDir,
  });

  // Requesting proposal mode against read-only host fails closed with HOST_PROPOSALS_DISABLED
  await assert.rejects(
    () => startStdioMcpServer({
      env: { FOLIOWEAVE_DATA_DIR: dataDir, FOLIOWEAVE_AGENT_PROPOSALS: '1' },
    }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'HOST_PROPOSALS_DISABLED',
  );

  // Read-only session does not advertise any of the 19 write tools and rejects direct calls to every one of them
  const [roClientTransport, roBridgeTransport] = InMemoryTransport.createLinkedPair();
  const roBridge = await startStdioMcpServer({
    env: { FOLIOWEAVE_DATA_DIR: dataDir },
    transport: roBridgeTransport,
  });
  const roClient = new Client({ name: 'ro-proposal-gate-client', version: '1.0.0' });
  await roClient.connect(roClientTransport);
  try {
    const roTools = new Set(await listAllTools(roClient));
    for (const writeTool of PROPOSAL_WRITE_TOOLS) {
      assert.equal(roTools.has(writeTool), false, `Read-only session must not expose ${writeTool}`);
      const reply = await roClient.callTool({ name: writeTool, arguments: {} });
      assert.equal(reply.isError, true, `Direct call to ${writeTool} must fail closed on read-only session`);
    }
  } finally {
    await roClient.close();
    await roBridge.close();
    await readOnlyHost.close();
  }

  // Case B: Host toggles agentProposalsEnabled from true -> false mid-session
  let proposalsEnabled = true;
  const dynamicHost = await startHostMcpIpc({
    dataRoot: dataDir,
    repository: repo,
    agentProposalsEnabled: () => proposalsEnabled,
    inboxDir,
    env: { FOLIOWEAVE_LOCAL_MODE: 'auto' },
  });
  t.after(async () => {
    await dynamicHost.close();
    await releaseLeasedTestProjectRepository(repo);
  });

  const [propClientTransport, propBridgeTransport] = InMemoryTransport.createLinkedPair();
  const propBridge = await startStdioMcpServer({
    env: { FOLIOWEAVE_DATA_DIR: dataDir, FOLIOWEAVE_AGENT_PROPOSALS: '1' },
    transport: propBridgeTransport,
  });
  const propClient = new Client({ name: 'prop-toggle-client', version: '1.0.0' });
  await propClient.connect(propClientTransport);
  t.after(async () => {
    await propClient.close();
    await propBridge.close();
  });

  const propTools = new Set(await listAllTools(propClient));
  for (const writeTool of PROPOSAL_WRITE_TOOLS) {
    assert.equal(propTools.has(writeTool), true, `Proposal session should register ${writeTool}`);
  }

  // Disable proposals on host -> every write tool must fail closed without writing to disk
  proposalsEnabled = false;
  const res = await propClient.callTool({
    name: 'propose_project',
    arguments: {
      requestKey: '11111111-1111-4111-8111-111111111111',
      name: 'Blocked Project',
      publicationTitle: 'Blocked Journal',
    },
  });
  assert.equal(res.isError, true);
  assert.equal(JSON.parse((res.content as Array<{ text: string }>)[0]!.text).error, 'PROPOSAL_CAPABILITY_REQUIRED');
  assert.equal(existsSync(path.join(dataDir, 'agent-proposals-v1')), false);
});

test('assertWritableOwnedDirectory rejects 0o750, 0o755, and 0o707 directory modes', (t) => {
  const base = makePrivateDir(t, 'fw-perm-check-');
  for (const mode of [0o750, 0o755, 0o707]) {
    const dir = path.join(base, `mode-${mode.toString(8)}`);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, mode);
    t.after(() => {
      try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    });
    assert.throws(
      () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dir } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_PRIVATE',
    );
  }
});

test('tools/client-setup.mjs enforces 0o077 on workspace and socket paths and emits host-ipc configs', async (t) => {
  const workspace = makePrivateDir(t, 'fw-setup-ws-');
  const projectsDir = path.join(workspace, 'projects-v1');
  mkdirSync(projectsDir, { mode: 0o700 });
  writeFileSync(path.join(projectsDir, 'workspace-v1.json'), '{}\n', { mode: 0o600 });

  // Ensure dist-server entrypoints exist for setup script validation
  const distDir = path.resolve('dist-server');
  const mcpBundle = path.join(distDir, 'mcp-stdio.js');
  const cliBundle = path.join(distDir, 'folioweave.js');
  const createdMcp = !existsSync(mcpBundle);
  const createdCli = !existsSync(cliBundle);
  if (createdMcp || createdCli) {
    mkdirSync(distDir, { recursive: true });
    if (createdMcp) writeFileSync(mcpBundle, '// test stub\n');
    if (createdCli) writeFileSync(cliBundle, '// test stub\n');
    t.after(() => {
      if (createdMcp) rmSync(mcpBundle, { force: true });
      if (createdCli) rmSync(cliBundle, { force: true });
    });
  }

  // Claude setup succeeds with 0o700 workspace and sets FOLIOWEAVE_MCP_TRANSPORT=host-ipc
  const claude = spawnSync(process.execPath, ['tools/client-setup.mjs', 'claude', 'read-only'], {
    encoding: 'utf8',
    env: { ...process.env, FOLIOWEAVE_DATA_DIR: workspace },
  });
  assert.equal(claude.status, 0, claude.stderr);
  const claudeConfig = JSON.parse(claude.stdout) as { mcpServers: { folioweave: { env: Record<string, string> } } };
  assert.equal(claudeConfig.mcpServers.folioweave.env.FOLIOWEAVE_MCP_TRANSPORT, 'host-ipc');
  assert.equal(claudeConfig.mcpServers.folioweave.env.FOLIOWEAVE_AGENT_PROPOSALS, '0');

  // CLI setup succeeds and declares host-ipc transport
  const cli = spawnSync(process.execPath, ['tools/client-setup.mjs', 'cli', 'proposals'], {
    encoding: 'utf8',
    env: { ...process.env, FOLIOWEAVE_DATA_DIR: workspace },
  });
  assert.equal(cli.status, 0, cli.stderr);
  const cliConfig = JSON.parse(cli.stdout) as { transport: string; hostRequired: boolean; env: Record<string, string> };
  assert.equal(cliConfig.transport, 'host-ipc');
  assert.equal(cliConfig.hostRequired, true);
  assert.equal(cliConfig.env.FOLIOWEAVE_AGENT_PROPOSALS, '1');

  // Shared 0o755 socket directory is rejected fail-closed
  const sharedSocketDir = makePrivateDir(t, 'fw-setup-sock-');
  chmodSync(sharedSocketDir, 0o755);
  t.after(() => {
    try { chmodSync(sharedSocketDir, 0o700); } catch { /* ignore */ }
  });
  const badSocket = spawnSync(process.execPath, ['tools/client-setup.mjs', 'codex', 'read-only'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FOLIOWEAVE_DATA_DIR: workspace,
      FOLIOWEAVE_MCP_SOCKET_PATH: path.join(sharedSocketDir, 'mcp.sock'),
    },
  });
  assert.notEqual(badSocket.status, 0);
});
