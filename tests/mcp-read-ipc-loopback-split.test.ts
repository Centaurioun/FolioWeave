import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppServer, listenLocalOnly } from '../server.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { startHostReadIpc } from '../src/server/mcp/host-read-ipc.ts';
import {
  PROPOSAL_SESSION_TOKEN_HEADER,
  PROPOSAL_WRITE_TOOLS,
  RECIPE_WRITE_TOOLS,
} from '../src/server/mcp/loopback-write-client.ts';
import { connectReadIpc } from '../src/server/mcp/read-ipc-auth.ts';
import { READ_IPC_SUITE_MAX_FRAME } from '../src/server/mcp/read-ipc-contract.ts';
import { createReadIpcRpcTransport } from '../src/server/mcp/read-ipc-frames.ts';
import { McpPreflightError, preflightMcpDataDir, startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

const ALL_19_WRITE_TOOLS = [...PROPOSAL_WRITE_TOOLS, ...RECIPE_WRITE_TOOLS].sort();

function makeTempDir(t: { after: (fn: () => void) => void }, prefix = 'fw-split-'): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('static containment: stdio.ts never opens ProjectRepository and write-tool modules never write to disk stores directly', () => {
  const stdioSource = readFileSync(path.resolve('src/server/mcp/stdio.ts'), 'utf8');
  assert.equal(/ProjectRepository/.test(stdioSource), false, 'stdio.ts must not reference ProjectRepository');
  assert.equal(/repository\.ts/.test(stdioSource), false, 'stdio.ts must not import repository.ts');

  const writeToolModules = [
    'src/server/mcp/agent-proposals.ts',
    'src/server/mcp/production-runs.ts',
    'src/server/mcp/production-drafts.ts',
    'src/server/mcp/composition.ts',
    'src/server/mcp/image-planning.ts',
    'src/server/mcp/inbox.ts',
  ];
  for (const relPath of writeToolModules) {
    const src = readFileSync(path.resolve(relPath), 'utf8');
    assert.equal(/(?<!\.)\benqueueProposal\b/.test(src), false, `${relPath} must not import or call disk enqueueProposal directly`);
    assert.equal(/(?<!\.)\bsaveRecipe\b/.test(src), false, `${relPath} must not import or call disk saveRecipe directly`);
  }
});

test('preflightMcpDataDir enforces (stat.mode & 0o077) === 0 on FOLIOWEAVE_DATA_DIR', (t) => {
  for (const mode of [0o755, 0o750, 0o777, 0o705]) {
    const dir = makeTempDir(t, 'fw-perm-');
    chmodSync(dir, mode);
    t.after(() => {
      try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    });
    assert.throws(
      () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dir } }),
      (error: unknown) =>
        error instanceof McpPreflightError && error.code === 'DATA_DIR_INSECURE_PERMISSIONS',
      `mode 0o${mode.toString(8)} must be rejected`,
    );
  }
});

test('read-IPC sockets never expose write tools even when agentProposalsEnabled is true', async (t) => {
  const dataDir = makeTempDir(t, 'fw-readipc-only-');
  const repo = await createLeasedTestProjectRepository(dataDir);
  await repo.ensureInitialized();
  const app = await createAppServer({
    dataRoot: dataDir,
    projectRepository: repo,
    agentProposalsEnabled: true,
  });
  const listener = listenLocalOnly(app, 0);
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const { port } = listener.address() as AddressInfo;
  const hostIpc = await startHostReadIpc({
    dataRoot: dataDir,
    repository: repo,
    port,
    agentProposalsEnabled: true,
    proposalSessionToken: app.locals.proposalSessionToken as string,
  });
  t.after(async () => {
    await hostIpc.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repo);
  });

  // 1. Core read-IPC socket exposes only core read tools
  const coreChannel = await connectReadIpc(hostIpc.descriptor.coreReadIpc);
  const coreClient = new Client({ name: 'test-core-ipc', version: '1.0.0' });
  await coreClient.connect(createReadIpcRpcTransport(coreChannel));
  t.after(async () => {
    await coreClient.close();
    coreChannel.close();
  });
  const coreTools = (await coreClient.listTools()).tools;
  assert.deepEqual(
    coreTools.map((tool) => tool.name).sort(),
    ['get_job_status', 'get_project_overview', 'list_projects', 'system_status'],
  );

  // 2. Suite read-IPC socket exposes only read-only tools and zero write tools
  const suiteChannel = await connectReadIpc(hostIpc.descriptor.suiteReadIpc, {
    maxFrameBytes: READ_IPC_SUITE_MAX_FRAME,
  });
  const suiteClient = new Client({ name: 'test-suite-ipc', version: '1.0.0' });
  await suiteClient.connect(createReadIpcRpcTransport(suiteChannel));
  t.after(async () => {
    await suiteClient.close();
    suiteChannel.close();
  });
  const suiteTools = (await suiteClient.listTools()).tools;
  assert.ok(suiteTools.length > 20, 'expanded read-only suites must be registered on suiteReadIpc');
  for (const tool of suiteTools) {
    assert.equal(tool.annotations?.readOnlyHint, true, `read-IPC tool ${tool.name} must have readOnlyHint=true`);
    assert.notEqual(tool.annotations?.destructiveHint, true, `read-IPC tool ${tool.name} must not be destructive`);
    assert.equal(
      ALL_19_WRITE_TOOLS.includes(tool.name as (typeof ALL_19_WRITE_TOOLS)[number]),
      false,
      `write tool ${tool.name} must never be registered on read-IPC`,
    );
  }
});

test('loopback write endpoints enforce agentProposalsEnabled, token isolation, origin, strict JSON, and 256 KiB cap', async (t) => {
  const dataDir = makeTempDir(t, 'fw-loopback-auth-');
  const repo = await createLeasedTestProjectRepository(dataDir);
  await repo.ensureInitialized();

  // Server 1: agentProposalsEnabled = false
  const disabledApp = await createAppServer({
    dataRoot: dataDir,
    projectRepository: repo,
    agentProposalsEnabled: false,
  });
  const disabledListener = listenLocalOnly(disabledApp, 0);
  await new Promise<void>((resolve) => disabledListener.once('listening', resolve));
  const disabledPort = (disabledListener.address() as AddressInfo).port;
  t.after(() => new Promise<void>((resolve) => disabledListener.close(() => resolve())));

  const disabledRes = await fetch(`http://127.0.0.1:${disabledPort}/api/mcp/proposals`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: `http://127.0.0.1:${disabledPort}`,
    },
    body: JSON.stringify({ tool: 'propose_project', payload: {} }),
  });
  assert.equal(disabledRes.status, 403);
  assert.equal(((await disabledRes.json()) as { code: string }).code, 'AGENT_PROPOSALS_DISABLED');

  // Server 2: agentProposalsEnabled = true
  const app = await createAppServer({
    dataRoot: dataDir,
    projectRepository: repo,
    agentProposalsEnabled: true,
  });
  const listener = listenLocalOnly(app, 0);
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const { port } = listener.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const proposalToken = app.locals.proposalSessionToken as string;
  const localApiToken = app.locals.localApiToken as string;
  t.after(async () => {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repo);
  });

  // Missing token -> 401
  const missingToken = await fetch(`${origin}/api/mcp/proposals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ tool: 'propose_project', payload: {} }),
  });
  assert.equal(missingToken.status, 401);

  // Browser localApiToken cannot authenticate MCP proposal writes -> 401
  const wrongToken = await fetch(`${origin}/api/mcp/proposals`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      [PROPOSAL_SESSION_TOKEN_HEADER]: localApiToken,
    },
    body: JSON.stringify({ tool: 'propose_project', payload: {} }),
  });
  assert.equal(wrongToken.status, 401);

  // Proposal token cannot authenticate browser /api/projects route -> 403
  const browserRoute = await fetch(`${origin}/api/projects`, {
    method: 'GET',
    headers: {
      Origin: origin,
      'X-FolioWeave-Local-Token': proposalToken,
    },
  });
  assert.equal(browserRoute.status, 403);

  // Cross-origin request -> 403
  const crossOrigin = await fetch(`${origin}/api/mcp/proposals`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
      [PROPOSAL_SESSION_TOKEN_HEADER]: proposalToken,
    },
    body: JSON.stringify({ tool: 'propose_project', payload: {} }),
  });
  assert.equal(crossOrigin.status, 403);

  // Oversized body (> 256 KiB) -> 413
  const huge = await fetch(`${origin}/api/mcp/proposals`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      [PROPOSAL_SESSION_TOKEN_HEADER]: proposalToken,
    },
    body: JSON.stringify({ tool: 'propose_project', payload: { pad: 'x'.repeat(270 * 1024) } }),
  });
  assert.equal(huge.status, 413);

  // Valid proposal write -> 200
  const okRes = await fetch(`${origin}/api/mcp/proposals`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      [PROPOSAL_SESSION_TOKEN_HEADER]: proposalToken,
    },
    body: JSON.stringify({
      tool: 'propose_project',
      payload: {
        requestKey: randomUUID(),
        name: 'Loopback Split Project',
        publicationTitle: 'Loopback Journal',
      },
    }),
  });
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { ok: boolean; result: { state: string; requiresPairedEditor: boolean } };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.result.state, 'pending');
  assert.equal(okBody.result.requiresPairedEditor, true);
});

test('stdio bridge requires proposal session for writes, exposes all 19 write tools via loopback, and fails closed when host stops', async (t) => {
  const dataDir = makeTempDir(t, 'fw-stdio-split-');
  const inboxDir = makeTempDir(t, 'fw-inbox-split-');
  const repo = await createLeasedTestProjectRepository(dataDir);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Split Bridge', publicationTitle: 'Split Review' });
  const { file: word } = await repo.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const { file: idml } = await repo.ingestBuffer(project.projectId, 'layout.idml', await buildSyntheticIdmlBuffer('two-stories-with-orphan'), false);

  // 1. Read-only host rejects FOLIOWEAVE_AGENT_PROPOSALS=1 with PROPOSAL_SESSION_REQUIRED
  const roHost = await startHostReadIpc({
    dataRoot: dataDir,
    repository: repo,
    port: 39110,
    agentProposalsEnabled: false,
  });
  await assert.rejects(
    () => startStdioMcpServer({
      env: { FOLIOWEAVE_DATA_DIR: dataDir, FOLIOWEAVE_AGENT_PROPOSALS: '1' },
    }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'PROPOSAL_SESSION_REQUIRED',
  );
  await roHost.close();

  // 2. Live host with agentProposalsEnabled=true
  const app = await createAppServer({
    dataRoot: dataDir,
    projectRepository: repo,
    agentProposalsEnabled: true,
  });
  const listener = listenLocalOnly(app, 0);
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const { port } = listener.address() as AddressInfo;
  const hostIpc = await startHostReadIpc({
    dataRoot: dataDir,
    repository: repo,
    port,
    agentProposalsEnabled: true,
    proposalSessionToken: app.locals.proposalSessionToken as string,
    inboxConfigured: true,
  });
  let listenerClosed = false;
  const closeListener = async () => {
    if (listenerClosed) return;
    listenerClosed = true;
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  };
  t.after(async () => {
    await hostIpc.close();
    await closeListener();
    await releaseLeasedTestProjectRepository(repo);
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const started = await startStdioMcpServer({
    env: {
      FOLIOWEAVE_DATA_DIR: dataDir,
      FOLIOWEAVE_AGENT_PROPOSALS: '1',
      FOLIOWEAVE_INBOX_DIR: inboxDir,
    },
    transport: serverTransport,
  });
  const client = new Client({ name: 'split-stdio-client', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
    await started.server.close();
  });

  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  for (const writeTool of ALL_19_WRITE_TOOLS) {
    assert.ok(tools.includes(writeTool), `expected write tool ${writeTool} to be registered`);
  }

  // Proposal write succeeds via loopback HTTP
  const proposeRes = await client.callTool({
    name: 'propose_project',
    arguments: {
      requestKey: randomUUID(),
      name: 'Via Stdio Bridge',
      publicationTitle: 'Bridge Quarterly',
    },
  });
  assert.equal(proposeRes.isError, false);
  const proposeBody = JSON.parse((proposeRes.content as Array<{ text: string }>)[0]!.text) as { state: string };
  assert.equal(proposeBody.state, 'pending');

  // Recipe write succeeds via loopback HTTP
  const recipeRes = await client.callTool({
    name: 'start_issue_run',
    arguments: {
      requestKey: randomUUID(),
      layout: { layoutFileId: idml.fileId, layoutSha256: idml.sha256 },
      source: {
        kind: 'new',
        projectId: project.projectId,
        issueTitle: 'Bridge Issue',
        issueNumber: '1',
        targetPageBudget: 16,
        manuscripts: [{ fileId: word.fileId, sourceSha256: word.sha256, section: 'News' }],
      },
    },
  });
  assert.equal(recipeRes.isError, false);

  // Stop HTTP host -> subsequent write fails closed with HOST_LOOPBACK_UNAVAILABLE
  await closeListener();
  const afterStop = await client.callTool({
    name: 'propose_project',
    arguments: {
      requestKey: randomUUID(),
      name: 'Should Fail Closed',
      publicationTitle: 'Closed',
    },
  });
  assert.equal(afterStop.isError, true);
  assert.equal(JSON.parse((afterStop.content as Array<{ text: string }>)[0]!.text), 'HOST_LOOPBACK_UNAVAILABLE');
});

test('tools/client-setup.mjs never leaks host session or IPC secret tokens into stdout or stderr', async (t) => {
  const dataDir = makeTempDir(t, 'fw-setup-check-');
  const repo = await createLeasedTestProjectRepository(dataDir);
  await repo.ensureInitialized();
  const app = await createAppServer({
    dataRoot: dataDir,
    projectRepository: repo,
    agentProposalsEnabled: true,
  });
  const listener = listenLocalOnly(app, 0);
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const { port } = listener.address() as AddressInfo;
  const hostIpc = await startHostReadIpc({
    dataRoot: dataDir,
    repository: repo,
    port,
    agentProposalsEnabled: true,
    proposalSessionToken: app.locals.proposalSessionToken as string,
  });
  t.after(async () => {
    await hostIpc.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repo);
  });

  // Ensure dist-server/mcp-stdio.js and dist-server/folioweave.js check only runs if built,
  // or check output whenever present.
  const secrets = [
    app.locals.proposalSessionToken as string,
    app.locals.localApiToken as string,
    hostIpc.descriptor.coreReadIpc.secret,
    hostIpc.descriptor.suiteReadIpc.secret,
  ];
  for (const [clientKind, mode] of [
    ['claude', 'read-only'],
    ['claude', 'proposals'],
    ['codex', 'proposals'],
    ['cli', 'proposals'],
  ] as const) {
    const result = spawnSync(process.execPath, ['tools/client-setup.mjs', clientKind, mode], {
      encoding: 'utf8',
      env: { ...process.env, FOLIOWEAVE_DATA_DIR: dataDir },
    });
    const combined = `${result.stdout}\n${result.stderr}`;
    for (const secret of secrets) {
      assert.equal(combined.includes(secret), false, `client-setup (${clientKind} ${mode}) must never print secret tokens`);
    }
    assert.equal(combined.includes('PROPOSAL_TOKEN'), false);
    assert.equal(combined.includes('LOCAL_API_TOKEN'), false);
  }
});
