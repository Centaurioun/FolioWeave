import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import {
  READ_MAX_BYTES,
  READ_SCHEMA_VERSION,
  ReadResultSchema,
  type ReadBinding,
  type ReadSnapshotSource,
} from '../src/server/mcp/read-contract.ts';
import { connectReadIpc, listenReadIpc } from '../src/server/mcp/read-ipc-auth.ts';
import { MCP_IPC_DIR_NAME, MCP_IPC_SESSION_FILE_NAME, startHostReadIpcServer } from '../src/server/mcp/read-ipc-host.ts';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';

function makeTempDir(t: { after: (fn: () => void) => void }, prefix = 'fw-ipc-bv-'): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unable to reserve local test port');
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return address.port;
}

const STRIPPED_CHILD_ENV_KEYS = new Set([
  'FOLIOWEAVE_DATA_DIR',
  'FW_READ_IPC_CONFIG',
  'NODE_TEST_CONTEXT',
]);

function shouldKeepChildEnvEntry(
  key: string,
  value: string | undefined,
  extra: Record<string, string | undefined>,
): value is string {
  if (value === undefined) return false;
  if (key in extra) return true;
  return !STRIPPED_CHILD_ENV_KEYS.has(key);
}

function cleanChildEnv(extra: Record<string, string | undefined>): Record<string, string> {
  const merged: Record<string, string | undefined> = { ...process.env, ...extra };
  return Object.fromEntries(
    Object.entries(merged).filter(([key, value]) => shouldKeepChildEnvEntry(key, value, extra)),
  ) as Record<string, string>;
}

test('BV1: mcp:stdio against empty or missing directory creates zero directories, runs zero chmods, and writes no workspace-v1.json', (t) => {
  const base = makeTempDir(t);
  const emptyDir = path.join(base, 'empty');
  mkdirSync(emptyDir, { mode: 0o700 });
  chmodSync(emptyDir, 0o700);
  const beforeStat = lstatSync(emptyDir);

  const emptyRun = spawnSync(process.execPath, ['--import', 'tsx', 'src/server/mcp/stdio.ts'], {
    cwd: process.cwd(),
    env: cleanChildEnv({ FOLIOWEAVE_DATA_DIR: emptyDir }),
    input: '',
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.notEqual(emptyRun.status, 0);
  assert.equal(emptyRun.stdout, '');
  const emptyErr = JSON.parse(emptyRun.stderr.trim()) as { code: string; domainCode: string; message: string };
  assert.equal(emptyErr.code, 'UNAVAILABLE');
  assert.equal(emptyErr.domainCode, 'UNAVAILABLE');
  assert.equal(emptyErr.message.includes(emptyDir), false);
  assert.deepEqual(readdirSync(emptyDir), []);
  assert.equal(existsSync(path.join(emptyDir, 'projects-v1')), false);
  assert.equal(existsSync(path.join(emptyDir, 'projects-v1', 'workspace-v1.json')), false);
  assert.equal(lstatSync(emptyDir).mode, beforeStat.mode);

  const missingDir = path.join(base, 'missing', 'nested');
  const missingRun = spawnSync(process.execPath, ['--import', 'tsx', 'src/server/mcp/stdio.ts'], {
    cwd: process.cwd(),
    env: cleanChildEnv({ FOLIOWEAVE_DATA_DIR: missingDir }),
    input: '',
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.notEqual(missingRun.status, 0);
  assert.equal(missingRun.stdout, '');
  assert.equal(existsSync(path.join(base, 'missing')), false);
});

test('BV2: mcp:stdio connects to a live server.ts host holding acquireLocalDataLease and serves system_status, list_projects, and get_project_overview', { timeout: 30_000 }, async (t) => {
  const dataRoot = makeTempDir(t, 'fw-live-');
  const port = await unusedPort();
  const hostProc = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    env: cleanChildEnv({
      NODE_ENV: 'production',
      PORT: String(port),
      FOLIOWEAVE_DATA_DIR: dataRoot,
      FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY: '0',
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let hostStderr = '';
  hostProc.stderr.setEncoding('utf8').on('data', (chunk) => { hostStderr += chunk; });
  t.after(async () => {
    if (hostProc.exitCode === null && hostProc.signalCode === null) {
      hostProc.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          hostProc.kill('SIGKILL');
          resolve();
        }, 5_000);
        hostProc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
  });

  const sessionFile = path.join(dataRoot, MCP_IPC_DIR_NAME, MCP_IPC_SESSION_FILE_NAME);
  const tokenFile = path.join(dataRoot, 'local-api-token');
  let ready = false;
  for (let i = 0; i < 120; i += 1) {
    if (hostProc.exitCode !== null || hostProc.signalCode !== null) break;
    if (existsSync(sessionFile) && existsSync(tokenFile)) {
      const token = readFileSync(tokenFile, 'utf8').trim();
      const health = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { 'X-FolioWeave-Local-Token': token },
      }).catch(() => null);
      if (health?.ok) { ready = true; break; }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, `Live server.ts host did not become ready: ${hostStderr}`);

  const client = new Client({ name: 'bv2-live-host-client', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/server/mcp/stdio.ts'],
      cwd: process.cwd(),
      env: cleanChildEnv({ FOLIOWEAVE_DATA_DIR: dataRoot }),
      stderr: 'pipe',
    }),
    { timeout: 10_000 },
  );
  try {
    const statusRes = await client.callTool({ name: 'system_status', arguments: {} });
    const status = ReadResultSchema.parse(JSON.parse((statusRes.content as Array<{ text: string }>)[0]!.text));
    assert.equal(status.status, 'OK');
    assert.equal(status.kind, 'system_status');
    assert.equal(status.data.readOnly, true);

    const listRes = await client.callTool({ name: 'list_projects', arguments: {} });
    const listed = ReadResultSchema.parse(JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text));
    assert.equal(listed.status, 'OK');
    assert.equal(listed.kind, 'list_projects');
    assert.ok(listed.data.length >= 1, 'live host should expose at least the initialized project');

    const firstProjectId = listed.data[0]!.projectId;
    const overviewRes = await client.callTool({
      name: 'get_project_overview',
      arguments: { projectId: firstProjectId },
    });
    const overview = ReadResultSchema.parse(JSON.parse((overviewRes.content as Array<{ text: string }>)[0]!.text));
    assert.equal(overview.status, 'OK');
    assert.equal(overview.kind, 'get_project_overview');
    assert.equal(overview.data.projectId, firstProjectId);
  } finally {
    await client.close();
  }
});

test('BV2b: startHostReadIpcServer serves get_job_status from NativeJobStore through mcp:stdio', async (t) => {
  const dataRoot = makeTempDir(t, 'fw-job-');
  const repo = await createLeasedTestProjectRepository(dataRoot);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Job Project', publicationTitle: 'Job Issue' });
  const jobStore = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobStore.load();
  const job = await jobStore.create({
    projectId: project.projectId,
    mode: 'inspect',
    documentId: 'doc-bv2',
    sourceArtifactId: 'artifact-bv2',
    sourceSha256: 'b'.repeat(64),
    issuePlanId: 'plan-bv2',
    issuePlanVersion: 1,
    idempotencyKey: 'idem-job-bv2',
    requestDigest: 'a'.repeat(64),
  });

  const host = await startHostReadIpcServer({ dataRoot, repository: repo, jobStore });
  t.after(async () => { await host.close(); });

  const client = new Client({ name: 'bv2b-job-client', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/server/mcp/stdio.ts'],
      cwd: process.cwd(),
      env: cleanChildEnv({ FOLIOWEAVE_DATA_DIR: dataRoot }),
      stderr: 'pipe',
    }),
    { timeout: 10_000 },
  );
  try {
    const jobRes = await client.callTool({ name: 'get_job_status', arguments: { jobId: job.jobId } });
    const parsed = ReadResultSchema.parse(JSON.parse((jobRes.content as Array<{ text: string }>)[0]!.text));
    assert.equal(parsed.status, 'OK');
    assert.equal(parsed.kind, 'get_job_status');
    assert.equal(parsed.data.jobId, job.jobId);
    assert.equal(parsed.data.state, 'QUEUED');
  } finally {
    await client.close();
  }
});

test('BV3: group-readable (0750) or world-readable (0755) socket directory causes listenReadIpc, connectReadIpc, and startHostReadIpcServer to fail closed', async (t) => {
  const binding: ReadBinding = {
    workspaceId: 'ws-perm-test',
    serviceId: 'folioweave-host',
    runtimeVersion: '1.0.0',
    schemaVersion: READ_SCHEMA_VERSION,
    authorityGeneration: 'gen-perm-1',
  };
  const authority = createReadSessionAuthority({ binding });
  t.after(() => authority.close());
  const source: ReadSnapshotSource = { async read() { return null; } };
  const secret = randomBytes(32).toString('base64url');

  for (const mode of [0o750, 0o755]) {
    const root = makeTempDir(t, `fw-p${mode.toString(8)}-`);
    const ipcDir = path.join(root, MCP_IPC_DIR_NAME);
    mkdirSync(ipcDir, { mode: 0o700 });
    chmodSync(ipcDir, mode);
    const socketPath = path.join(ipcDir, 'read.sock');

    await assert.rejects(
      listenReadIpc({ socketPath, binding, authority, source, resolveSession: () => null }),
      /Read IPC authentication failed/,
    );
    await assert.rejects(
      connectReadIpc({ socketPath, binding, sessionId: 'sess-1', secret }),
      /Read IPC authentication failed/,
    );

    const repo = await createLeasedTestProjectRepository(root);
    await repo.ensureInitialized();
    await assert.rejects(
      startHostReadIpcServer({ dataRoot: root, repository: repo }),
      /0700/,
    );
  }
});

test('BV4: responses exceeding 32,768 bytes return fixed-size RESULT_TOO_LARGE without leaking record fields', async (t) => {
  const root = makeTempDir(t, 'fw-big-');
  const binding: ReadBinding = {
    workspaceId: 'ws-big',
    serviceId: 'folioweave-host',
    runtimeVersion: '1.0.0',
    schemaVersion: READ_SCHEMA_VERSION,
    authorityGeneration: 'gen-big-1',
  };
  const authority = createReadSessionAuthority({ binding });
  t.after(() => authority.close());

  const projectIds = Array.from({ length: 100 }, (_, i) => `proj-${i}`);
  const secretMarker = 'CONFIDENTIAL_OVERFLOW_TITLE_MARKER';
  const projects = projectIds.map((projectId) => ({
    projectId,
    name: `${secretMarker}-${'A'.repeat(200)}`,
    publicationTitle: `${secretMarker}-${'B'.repeat(200)}`,
    createdAt: '2026-12-24T00:00:00.000Z',
    isSampleData: false,
    fileCount: 1,
    issuePlanCount: 1,
  }));
  const source: ReadSnapshotSource = {
    async read(identity) {
      return { binding, actorId: identity.actorId, revision: 'rev-big', projects, jobs: [] };
    },
  };
  const readCredential = authority.issue(
    {
      binding,
      actorId: 'actor-big',
      capabilities: ['list_projects'],
      projectIds,
      jobIds: [],
    },
    60_000,
  );
  const secret = randomBytes(32).toString('base64url');
  const socketPath = path.join(root, 'read.sock');
  const host = await listenReadIpc({
    socketPath,
    binding,
    authority,
    source,
    resolveSession: (id) => (id === 'sess-big' ? { secret, readCredential } : null),
  });
  t.after(async () => { await host.close(); });

  const client = new Client({ name: 'bv4-oversize-client', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/server/mcp/stdio.ts'],
      cwd: process.cwd(),
      env: cleanChildEnv({
        FW_READ_IPC_CONFIG: JSON.stringify({ socketPath, binding, sessionId: 'sess-big', secret }),
      }),
      stderr: 'pipe',
    }),
    { timeout: 10_000 },
  );
  try {
    const res = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(res.isError, true);
    const serialized = JSON.stringify(res);
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= READ_MAX_BYTES);
    assert.equal(serialized.includes(secretMarker), false, 'oversized error must not leak record fields');
    const parsed = ReadResultSchema.parse(JSON.parse((res.content as Array<{ text: string }>)[0]!.text));
    assert.equal(parsed.status, 'ERROR');
    assert.equal(parsed.error.code, 'RESULT_TOO_LARGE');
  } finally {
    await client.close();
  }
});

test('BV5: internal exception or schema mismatch in projection returns redacted UNAVAILABLE or INVALID_PROJECTION without raw error.message or stack trace', async (t) => {
  const root = makeTempDir(t, 'fw-err-');
  const binding: ReadBinding = {
    workspaceId: 'ws-err',
    serviceId: 'folioweave-host',
    runtimeVersion: '1.0.0',
    schemaVersion: READ_SCHEMA_VERSION,
    authorityGeneration: 'gen-err-1',
  };
  const authority = createReadSessionAuthority({ binding });
  t.after(() => authority.close());

  let mode: 'throw' | 'malformed' = 'throw';
  const rawSecretError = 'SECRET_INTERNAL_SQL_PATH_/private/unpublished.json';
  const source: ReadSnapshotSource = {
    async read(identity) {
      if (mode === 'throw') throw new Error(rawSecretError);
      return {
        binding,
        actorId: identity.actorId,
        revision: 'rev-bad',
        projects: [{ projectId: 'bad id with spaces!', name: 'x', publicationTitle: 'y', createdAt: 'now', isSampleData: false, fileCount: -1, issuePlanCount: 0 } as never],
        jobs: [],
      };
    },
  };
  const readCredential = authority.issue(
    {
      binding,
      actorId: 'actor-err',
      capabilities: ['list_projects'],
      projectIds: ['proj-1'],
      jobIds: [],
    },
    60_000,
  );
  const secret = randomBytes(32).toString('base64url');
  const socketPath = path.join(root, 'read.sock');
  const host = await listenReadIpc({
    socketPath,
    binding,
    authority,
    source,
    resolveSession: (id) => (id === 'sess-err' ? { secret, readCredential } : null),
  });
  t.after(async () => { await host.close(); });

  const client = new Client({ name: 'bv5-error-client', version: '1.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/server/mcp/stdio.ts'],
      cwd: process.cwd(),
      env: cleanChildEnv({
        FW_READ_IPC_CONFIG: JSON.stringify({ socketPath, binding, sessionId: 'sess-err', secret }),
      }),
      stderr: 'pipe',
    }),
    { timeout: 10_000 },
  );
  try {
    mode = 'throw';
    const throwRes = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(throwRes.isError, true);
    const throwRaw = JSON.stringify(throwRes);
    assert.equal(throwRaw.includes(rawSecretError), false);
    assert.equal(throwRaw.includes('Error:'), false);
    const throwParsed = ReadResultSchema.parse(JSON.parse((throwRes.content as Array<{ text: string }>)[0]!.text));
    assert.equal(throwParsed.status, 'ERROR');
    assert.equal(throwParsed.error.code, 'UNAVAILABLE');

    mode = 'malformed';
    const badRes = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(badRes.isError, true);
    const badRaw = JSON.stringify(badRes);
    assert.equal(badRaw.includes('bad id with spaces'), false);
    const badParsed = ReadResultSchema.parse(JSON.parse((badRes.content as Array<{ text: string }>)[0]!.text));
    assert.equal(badParsed.status, 'ERROR');
    assert.equal(badParsed.error.code, 'INVALID_PROJECTION');
  } finally {
    await client.close();
  }
});

test('BV6: docs/security/mcp-services.md accurately documents host-bound IPC startup, containment, and updated tool surface', () => {
  const doc = readFileSync(path.resolve('docs/security/mcp-services.md'), 'utf8');
  for (const required of [
    'acquireLocalDataLease',
    'listenReadIpc',
    'connectReadIpc',
    '32_768',
    'RESULT_TOO_LARGE',
    'system_status',
    'list_projects',
    'get_project_overview',
    'get_job_status',
    'UNAVAILABLE',
    'UNAUTHENTICATED',
    '0700',
  ]) {
    assert.ok(doc.includes(required), `docs/security/mcp-services.md must document ${required}`);
  }
});
