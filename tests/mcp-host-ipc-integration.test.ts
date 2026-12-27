import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { READ_MAX_BYTES, ReadResultSchema } from '../src/server/mcp/read-contract.ts';
import { ReadIpcClientConfigSchema } from '../src/server/mcp/read-ipc-contract.ts';
import {
  MCP_READ_SESSION_FILENAME,
  READ_IPC_MAX_SOCKET_PATH_BYTES,
  startHostReadIpc,
} from '../src/server/mcp/read-ipc-host.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

function makeTempDir(t: { after: (fn: () => void) => void }, prefix = 'fw-mcp-host-'): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  t.after(() => {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to bind ephemeral port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 15_000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function buildBridgeEnv(dataDir: string): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'NODE_TEST_CONTEXT' || value === undefined) continue;
    childEnv[key] = value;
  }
  childEnv.FOLIOWEAVE_DATA_DIR = dataDir;
  return childEnv;
}

test('startHostReadIpc serves all four host-bound read tools through mcp:stdio bridge and cleans up on close', { timeout: 25_000 }, async (t) => {
  // Create a deep dataDir (> 85 bytes) to also prove socketPath and 17-byte bindPath stay <= 100 bytes.
  const base = makeTempDir(t, 'fw-deep-');
  const dataDir = path.join(
    base,
    'deep-user-home-segment-alpha',
    'deep-user-home-segment-beta',
    'folioweave-workspace-data',
  );
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  assert.ok(Buffer.byteLength(dataDir, 'utf8') > 85, 'Test dataDir should exceed 85 bytes to exercise fallback');

  const repository = await createLeasedTestProjectRepository(dataDir);
  await repository.ensureInitialized();
  const project = repository.createProject({
    name: 'Host IPC Read Project',
    publicationTitle: 'FolioWeave Host Journal',
  });
  await repository.ingestBuffer(project.projectId, 'secret-manuscript.docx', await buildSyntheticDocxBuffer('plain-article'), false);

  const jobStore = new NativeJobStore(path.join(dataDir, 'native-jobs-v1'));
  await jobStore.load();
  const createdJob = await jobStore.create({
    projectId: project.projectId,
    idempotencyKey: 'mcp-host-test-job-1',
    requestDigest: 'a'.repeat(64),
    mode: 'inspect',
    documentId: 'doc-synthetic-1',
    sourceArtifactId: 'art-synthetic-1',
    sourceSha256: 'b'.repeat(64),
    issuePlanId: 'plan-synthetic-1',
    issuePlanVersion: 1,
  });

  const projectsRoot = path.join(dataDir, 'projects-v1');
  const manifestPath = path.join(projectsRoot, 'workspace-v1.json');
  const manifestBeforeHash = crypto.createHash('sha256').update(readFileSync(manifestPath)).digest('hex');

  const host = await startHostReadIpc({ dataRoot: dataDir, repository, jobStore });
  const client = new Client({ name: 'host-ipc-integration-client', version: '1.0.0' });

  try {
    // Verify socket directory and session descriptor permissions and 100-byte socket/bind path bounds
    assert.ok(Buffer.byteLength(host.socketPath, 'utf8') <= READ_IPC_MAX_SOCKET_PATH_BYTES);
    assert.ok(Buffer.byteLength(path.join(host.socketDir, `.${'0'.repeat(16)}`), 'utf8') <= READ_IPC_MAX_SOCKET_PATH_BYTES);
    assert.equal(lstatSync(host.socketDir).mode & 0o777, 0o700);
    assert.equal(lstatSync(host.sessionDescriptorPath).mode & 0o777, 0o600);
    const descriptorConfig = ReadIpcClientConfigSchema.parse(JSON.parse(readFileSync(host.sessionDescriptorPath, 'utf8')));
    assert.equal(descriptorConfig.socketPath, host.socketPath);

    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['--import', 'tsx', 'src/server/mcp/stdio.ts'],
        cwd: process.cwd(),
        env: buildBridgeEnv(dataDir),
        stderr: 'pipe',
      }),
      { timeout: 8_000 },
    );

    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(tools, ['get_job_status', 'get_project_overview', 'list_projects', 'system_status']);

    const statusResp = await client.callTool({ name: 'system_status', arguments: {} });
    const statusParsed = ReadResultSchema.parse(JSON.parse((statusResp.content as Array<{ text: string }>)[0]!.text));
    assert.equal(statusParsed.status, 'OK');
    if (statusParsed.status === 'OK' && statusParsed.kind === 'system_status') {
      assert.equal(statusParsed.data.readOnly, true);
    }

    const listResp = await client.callTool({ name: 'list_projects', arguments: {} });
    const listText = (listResp.content as Array<{ text: string }>)[0]!.text;
    assert.ok(Buffer.byteLength(listText, 'utf8') <= READ_MAX_BYTES);
    const listParsed = ReadResultSchema.parse(JSON.parse(listText));
    assert.equal(listParsed.status, 'OK');
    if (listParsed.status === 'OK' && listParsed.kind === 'list_projects') {
      assert.ok(listParsed.data.some((item) => item.projectId === project.projectId && item.name === 'Host IPC Read Project'));
    }

    const overviewResp = await client.callTool({
      name: 'get_project_overview',
      arguments: { projectId: project.projectId },
    });
    const overviewText = (overviewResp.content as Array<{ text: string }>)[0]!.text;
    const overviewParsed = ReadResultSchema.parse(JSON.parse(overviewText));
    assert.equal(overviewParsed.status, 'OK');
    if (overviewParsed.status === 'OK' && overviewParsed.kind === 'get_project_overview') {
      assert.equal(overviewParsed.data.projectId, project.projectId);
      assert.equal(overviewParsed.data.fileCount, 1);
    }
    assert.equal(overviewText.includes('secret-manuscript.docx'), false);
    assert.equal(overviewText.includes('İstanbul kıyısında'), false);

    const jobResp = await client.callTool({
      name: 'get_job_status',
      arguments: { jobId: createdJob.jobId },
    });
    const jobParsed = ReadResultSchema.parse(JSON.parse((jobResp.content as Array<{ text: string }>)[0]!.text));
    assert.equal(jobParsed.status, 'OK');
    if (jobParsed.status === 'OK' && jobParsed.kind === 'get_job_status') {
      assert.equal(jobParsed.data.jobId, createdJob.jobId);
      assert.equal(jobParsed.data.state, 'QUEUED');
    }

    // Boundary rejections: unknown tool and malformed arguments fail closed via createReadBoundaryTransport
    await assert.rejects(() => client.callTool({ name: 'run_command', arguments: { command: 'pwd' } }));
    await assert.rejects(() => client.callTool({ name: 'get_project_overview', arguments: { projectId: '../escape' } }));

    // Manifest untouched
    const manifestAfterHash = crypto.createHash('sha256').update(readFileSync(manifestPath)).digest('hex');
    assert.equal(manifestAfterHash, manifestBeforeHash);
  } finally {
    await client.close().catch(() => {});
    await host.close();
    await releaseLeasedTestProjectRepository(repository);
  }

  // Shutdown cleanup verified: session descriptor, socket, and per-boot socket dir removed
  assert.equal(existsSync(host.sessionDescriptorPath), false);
  assert.equal(existsSync(host.socketPath), false);
  assert.equal(existsSync(host.socketDir), false);
});

test('server.ts startServer hosts read IPC, updates on project creation, and tears down cleanly on SIGTERM', { timeout: 30_000 }, async (t) => {
  const dataDir = makeTempDir(t, 'fw-srv-ipc-');
  const port = await getFreePort();
  const descriptorPath = path.join(dataDir, MCP_READ_SESSION_FILENAME);
  const tokenPath = path.join(dataDir, 'local-api-token');

  const serverEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'NODE_TEST_CONTEXT' || value === undefined) continue;
    serverEnv[key] = value;
  }
  serverEnv.NODE_ENV = 'production';
  serverEnv.PORT = String(port);
  serverEnv.FOLIOWEAVE_DATA_DIR = dataDir;

  const serverChild = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverStderr = '';
  serverChild.stderr.on('data', (chunk) => { serverStderr += chunk.toString('utf8'); });
  t.after(() => {
    if (serverChild.exitCode === null && serverChild.signalCode === null) {
      serverChild.kill('SIGKILL');
    }
  });

  await waitForCondition(() => existsSync(descriptorPath) && existsSync(tokenPath), 15_000);
  assert.equal(lstatSync(descriptorPath).mode & 0o777, 0o600);
  const initialConfig = ReadIpcClientConfigSchema.parse(JSON.parse(readFileSync(descriptorPath, 'utf8')));
  assert.ok(existsSync(initialConfig.socketPath));

  // Create a project via the running HTTP host API so onReadScopeChange refreshes MCP grants
  const apiToken = readFileSync(tokenPath, 'utf8').trim();
  const createRes = await fetch(`http://127.0.0.1:${port}/api/projects`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: `http://127.0.0.1:${port}`,
      'X-FolioWeave-Local-Token': apiToken,
    },
    body: JSON.stringify({
      name: 'Live Server MCP Project',
      publicationTitle: 'Live Host Quarterly',
    }),
  });
  assert.equal(createRes.status, 201, `Expected 201 creating project, stderr=${serverStderr}`);
  const { project } = (await createRes.json()) as { project: { projectId: string } };

  // Wait for descriptor refresh to rotate sessionId with the newly created project grant
  await waitForCondition(() => {
    try {
      const latest = ReadIpcClientConfigSchema.parse(JSON.parse(readFileSync(descriptorPath, 'utf8')));
      return latest.sessionId !== initialConfig.sessionId;
    } catch {
      return false;
    }
  }, 5_000);

  // Connect mcp:stdio bridge to the running server.ts host
  const bridgeProcess = spawn(process.execPath, ['--import', 'tsx', 'src/server/mcp/stdio.ts'], {
    cwd: process.cwd(),
    env: buildBridgeEnv(dataDir),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let bridgeStderr = '';
  bridgeProcess.stderr.on('data', (chunk) => { bridgeStderr += chunk.toString('utf8'); });
  t.after(() => {
    if (bridgeProcess.exitCode === null && bridgeProcess.signalCode === null) {
      bridgeProcess.kill('SIGKILL');
    }
  });

  // Also test full MCP SDK client against the live host
  const client = new Client({ name: 'live-server-client', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/server/mcp/stdio.ts'],
      cwd: process.cwd(),
      env: buildBridgeEnv(dataDir),
      stderr: 'pipe',
    }),
    { timeout: 8_000 },
  );
  try {
    const listResp = await client.callTool({ name: 'list_projects', arguments: {} });
    const listParsed = ReadResultSchema.parse(JSON.parse((listResp.content as Array<{ text: string }>)[0]!.text));
    assert.equal(listParsed.status, 'OK');
    if (listParsed.status === 'OK' && listParsed.kind === 'list_projects') {
      assert.ok(listParsed.data.some((p) => p.projectId === project.projectId));
    }

    const overviewResp = await client.callTool({
      name: 'get_project_overview',
      arguments: { projectId: project.projectId },
    });
    const overviewParsed = ReadResultSchema.parse(JSON.parse((overviewResp.content as Array<{ text: string }>)[0]!.text));
    assert.equal(overviewParsed.status, 'OK');
  } finally {
    await client.close().catch(() => {});
  }

  // Now send SIGTERM to server.ts while bridgeProcess is connected and verify graceful shutdown + bridge exit
  const serverExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    serverChild.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const bridgeExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    bridgeProcess.once('exit', (code, signal) => resolve({ code, signal }));
  });

  serverChild.kill('SIGTERM');
  const [srvResult, brgResult] = await Promise.all([serverExit, bridgeExit]);
  assert.equal(srvResult.signal, 'SIGTERM');
  assert.equal(brgResult.code, 1);
  assert.equal(existsSync(descriptorPath), false, 'Session descriptor must be removed on SIGTERM');
  assert.equal(existsSync(initialConfig.socketPath), false, 'IPC socket must be removed on SIGTERM');
  assert.equal(readdirSync(dataDir).includes(MCP_READ_SESSION_FILENAME), false);

  const stderrLines = bridgeStderr.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(stderrLines.length, 1);
  const stderrPayload = JSON.parse(stderrLines[0]!) as { error: string; code: string; message: string };
  assert.equal(stderrPayload.error, 'MCP_STDIO_PREFLIGHT_FAILED');
  assert.equal(stderrPayload.code, 'MCP_INIT_FAILED');
  assert.equal(stderrPayload.message.includes(initialConfig.secret), false);
});
