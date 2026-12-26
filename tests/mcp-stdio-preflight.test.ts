import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { READ_SCHEMA_VERSION, ReadResultSchema } from '../src/server/mcp/read-contract.ts';
import { startHostReadIpcServer } from '../src/server/mcp/read-ipc-host.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import {
  formatPreflightError,
  McpPreflightError,
  preflightMcpDataDir,
  startStdioMcpServer,
  type McpStdioErrorPayload,
} from '../src/server/mcp/stdio.ts';

function makeTempDir(t: { after: (fn: () => void) => void }, prefix = 'fw-mcp-pre-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  chmodSync(dir, 0o700);
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function runStdioSubprocess(env: Record<string, string | undefined>) {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'FOLIOWEAVE_DATA_DIR' || key === 'FW_READ_IPC_CONFIG' || key === 'NODE_TEST_CONTEXT') continue;
    if (value !== undefined) childEnv[key] = value;
  }
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[key];
    else childEnv[key] = value;
  }
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/server/mcp/stdio.ts'], {
    cwd: process.cwd(),
    env: childEnv,
    input: '',
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function parseStderrError(stderr: string): McpStdioErrorPayload {
  const lines = stderr.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 1, `Expected structured stderr line, got empty stderr`);
  return JSON.parse(lines[lines.length - 1]!) as McpStdioErrorPayload;
}

test('preflightMcpDataDir accepts a valid existing 0700 temp directory without mutating it', (t) => {
  const dataDir = makeTempDir(t);
  const result = preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dataDir } });
  assert.equal(result.source, 'env');
  assert.equal(result.dataDir, dataDir);
  assert.equal(result.ipcDir, path.join(result.canonicalDataDir, 'mcp-ipc'));
  assert.equal(existsSync(result.ipcDir), false);
  assert.deepEqual(readdirSync(dataDir), []);
});

test('preflightMcpDataDir supports default HOME fallback when initialized and fails closed when missing', (t) => {
  const homeDir = makeTempDir(t, 'fw-mcp-home-');
  const expectedDefault = path.join(homeDir, '.local', 'share', 'folioweave');

  assert.throws(
    () => preflightMcpDataDir({ env: { HOME: homeDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_FOUND' && error.source === 'default',
  );
  assert.equal(existsSync(path.join(homeDir, '.local')), false);

  mkdirSync(expectedDefault, { recursive: true, mode: 0o700 });
  chmodSync(expectedDefault, 0o700);
  const result = preflightMcpDataDir({ env: { HOME: homeDir } });
  assert.equal(result.source, 'default');
  assert.equal(result.dataDir, expectedDefault);
  assert.equal(result.ipcDir, path.join(result.canonicalDataDir, 'mcp-ipc'));
});

test('preflightMcpDataDir rejects empty, whitespace, control-character, backslash, and traversal paths', (t) => {
  const base = makeTempDir(t);
  const malformedInputs = [
    '',
    '   ',
    ` ${base}`,
    `${base} `,
    `${base}\0evil`,
    `${base}\nevil`,
    '/',
    '\\tmp\\data',
    `${base}/../other`,
    `${base}/./nested`,
    `${base}//nested`,
  ];

  for (const input of malformedInputs) {
    assert.throws(
      () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: input } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_MALFORMED',
      `Expected DATA_DIR_MALFORMED for ${JSON.stringify(input)}`,
    );
  }
});

test('preflightMcpDataDir rejects non-absolute and relative paths', () => {
  const relativeInputs = ['relative/path', './data', '../data', '.', '~', '~/folioweave'];
  for (const input of relativeInputs) {
    assert.throws(
      () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: input } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_ABSOLUTE',
      `Expected DATA_DIR_NOT_ABSOLUTE for ${JSON.stringify(input)}`,
    );
  }
});

test('preflightMcpDataDir rejects missing targets and non-existent parents without creating directories', (t) => {
  const base = makeTempDir(t);
  const missingTarget = path.join(base, 'missing-target');
  const missingParent = path.join(base, 'missing-parent', 'data');

  for (const target of [missingTarget, missingParent]) {
    assert.throws(
      () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: target } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_FOUND',
    );
  }
  assert.equal(existsSync(missingTarget), false);
  assert.equal(existsSync(path.join(base, 'missing-parent')), false);
});

test('preflightMcpDataDir rejects a regular file as data dir or parent component', (t) => {
  const base = makeTempDir(t);
  const filePath = path.join(base, 'not-a-dir');
  writeFileSync(filePath, 'plain-file', 'utf8');

  assert.throws(
    () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: filePath } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_DIRECTORY',
  );
  assert.throws(
    () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: path.join(filePath, 'nested') } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_DIRECTORY',
  );
});

test('preflightMcpDataDir rejects symlink data dir and symlink parent escape', (t) => {
  const base = makeTempDir(t);
  const outsideTarget = makeTempDir(t, 'fw-mcp-out-');
  const nestedReal = path.join(outsideTarget, 'nested');
  mkdirSync(nestedReal, { mode: 0o700 });

  const symlinkLeaf = path.join(base, 'symlink-leaf');
  symlinkSync(outsideTarget, symlinkLeaf);
  assert.throws(
    () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: symlinkLeaf } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_SYMLINK',
  );

  assert.throws(
    () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: path.join(symlinkLeaf, 'nested') } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_SYMLINK',
  );
});

test('preflightMcpDataDir rejects group-readable (0750), world-readable (0755), and 0555 directories', (t) => {
  const base = makeTempDir(t);
  for (const mode of [0o750, 0o755, 0o555]) {
    const dir = path.join(base, `dir-${mode.toString(8)}`);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, mode);
    t.after(() => {
      try { chmodSync(dir, 0o700); } catch { /* ignore cleanup error */ }
    });
    assert.throws(
      () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dir } }),
      (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_PERMISSIONS_INVALID',
      `Expected DATA_DIR_PERMISSIONS_INVALID for mode ${mode.toString(8)}`,
    );
  }
});

test('formatPreflightError redacts raw error.message and filesystem paths', () => {
  const secretPath = '/Users/private-editor/unpublished-magazine/secret-workspace';
  const preflightFormatted = formatPreflightError(
    new McpPreflightError('DATA_DIR_SYMLINK', `Symlink blocked at ${secretPath}`, 'env'),
  );
  assert.equal(preflightFormatted.error, 'MCP_STDIO_PREFLIGHT_FAILED');
  assert.equal(preflightFormatted.code, 'DATA_DIR_SYMLINK');
  assert.equal(preflightFormatted.domainCode, 'UNAVAILABLE');
  assert.equal(preflightFormatted.message.includes(secretPath), false);
  assert.equal(preflightFormatted.message.includes('Symlink blocked'), false);

  const rawFormatted = formatPreflightError(new Error(`EACCES: open ${secretPath}/workspace-v1.json`));
  assert.equal(rawFormatted.error, 'MCP_STDIO_PREFLIGHT_FAILED');
  assert.equal(rawFormatted.code, 'UNAVAILABLE');
  assert.equal(rawFormatted.domainCode, 'UNAVAILABLE');
  assert.equal(rawFormatted.message.includes(secretPath), false);
  assert.equal(rawFormatted.message.includes('EACCES'), false);
});

test('startStdioMcpServer fails closed on missing or empty directories without creating files', async (t) => {
  const base = makeTempDir(t);
  const missing = path.join(base, 'does-not-exist');
  await assert.rejects(
    () => startStdioMcpServer({ env: { FOLIOWEAVE_DATA_DIR: missing } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_FOUND',
  );
  assert.equal(existsSync(missing), false);

  const emptyDir = makeTempDir(t, 'fw-mcp-empty-');
  await assert.rejects(
    () => startStdioMcpServer({ env: { FOLIOWEAVE_DATA_DIR: emptyDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'UNAVAILABLE',
  );
  assert.deepEqual(readdirSync(emptyDir), []);
  assert.equal(existsSync(path.join(emptyDir, 'projects-v1', 'workspace-v1.json')), false);
});

test('stdio subprocess fails closed with redacted structured stderr and zero stdout on invalid inputs or absent host', (t) => {
  const base = makeTempDir(t);
  const fileTarget = path.join(base, 'file-target');
  writeFileSync(fileTarget, 'not-a-directory', 'utf8');

  const outsideDir = makeTempDir(t, 'fw-mcp-subout-');
  const symlinkEscape = path.join(base, 'symlink-escape');
  symlinkSync(outsideDir, symlinkEscape);

  const groupReadableDir = path.join(base, 'group-readable-dir');
  mkdirSync(groupReadableDir, { mode: 0o700 });
  chmodSync(groupReadableDir, 0o750);

  const emptyDir = path.join(base, 'empty-dir');
  mkdirSync(emptyDir, { mode: 0o700 });
  chmodSync(emptyDir, 0o700);

  const missingParent = path.join(base, 'missing-parent', 'data');

  const cases: Array<{ name: string; dataDir: string | undefined; expectedCode: string; expectedDomain: 'UNAVAILABLE' | 'UNAUTHENTICATED' }> = [
    { name: 'unset FOLIOWEAVE_DATA_DIR with uninitialized HOME', dataDir: undefined, expectedCode: 'DATA_DIR_NOT_FOUND', expectedDomain: 'UNAVAILABLE' },
    { name: 'empty string', dataDir: '', expectedCode: 'DATA_DIR_MALFORMED', expectedDomain: 'UNAVAILABLE' },
    { name: 'relative path', dataDir: 'relative/data-dir', expectedCode: 'DATA_DIR_NOT_ABSOLUTE', expectedDomain: 'UNAVAILABLE' },
    { name: 'traversal path', dataDir: `${base}/../escape`, expectedCode: 'DATA_DIR_MALFORMED', expectedDomain: 'UNAVAILABLE' },
    { name: 'missing parent', dataDir: missingParent, expectedCode: 'DATA_DIR_NOT_FOUND', expectedDomain: 'UNAVAILABLE' },
    { name: 'file instead of directory', dataDir: fileTarget, expectedCode: 'DATA_DIR_NOT_DIRECTORY', expectedDomain: 'UNAVAILABLE' },
    { name: 'symlink escape', dataDir: symlinkEscape, expectedCode: 'DATA_DIR_SYMLINK', expectedDomain: 'UNAVAILABLE' },
    { name: 'group-readable directory', dataDir: groupReadableDir, expectedCode: 'DATA_DIR_PERMISSIONS_INVALID', expectedDomain: 'UNAVAILABLE' },
    { name: 'empty directory without live host', dataDir: emptyDir, expectedCode: 'UNAVAILABLE', expectedDomain: 'UNAVAILABLE' },
  ];

  for (const testCase of cases) {
    const result = runStdioSubprocess({
      HOME: base,
      FOLIOWEAVE_DATA_DIR: testCase.dataDir,
    });
    assert.notEqual(result.status, 0, `${testCase.name} should exit non-zero`);
    assert.equal(result.stdout, '', `${testCase.name} must not emit stdout before transport binding`);
    const parsed = parseStderrError(result.stderr);
    assert.equal(parsed.error, 'MCP_STDIO_PREFLIGHT_FAILED');
    assert.equal(parsed.envVar, 'FOLIOWEAVE_DATA_DIR');
    assert.equal(parsed.code, testCase.expectedCode, `${testCase.name} expected ${testCase.expectedCode}`);
    assert.equal(parsed.domainCode, testCase.expectedDomain);
    assert.equal(result.stderr.includes(base), false, `${testCase.name} must not leak filesystem paths`);
  }

  assert.equal(existsSync(path.join(base, 'missing-parent')), false);
  assert.deepEqual(readdirSync(emptyDir), []);
});

test('stdio subprocess connects over authenticated host IPC and returns bounded read-only projections without mutating persisted state', async (t) => {
  const dataDir = makeTempDir(t, 'fw-mcp-e2e-');
  const projectsRoot = path.join(dataDir, 'projects-v1');
  const repo = await createLeasedTestProjectRepository(dataDir);
  await repo.ensureInitialized();
  const project = repo.createProject({
    name: 'Preflight Read-Only Project',
    publicationTitle: 'FolioWeave Preflight Journal',
  });
  const docxBuffer = await buildSyntheticDocxBuffer('simple-article');
  await repo.ingestBuffer(project.projectId, 'synthetic-article.docx', docxBuffer, false);
  await releaseLeasedTestProjectRepository(repo);

  const manifestPath = path.join(projectsRoot, 'workspace-v1.json');
  const blobsDir = path.join(projectsRoot, 'source-bytes');
  const manifestBeforeHash = crypto.createHash('sha256').update(readFileSync(manifestPath)).digest('hex');
  const blobsBefore = readdirSync(blobsDir).sort().map((name) => ({
    name,
    sha256: crypto.createHash('sha256').update(readFileSync(path.join(blobsDir, name))).digest('hex'),
  }));

  const host = await startHostReadIpcServer({ dataRoot: dataDir, repository: repo });
  t.after(async () => {
    await host.close();
  });

  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'NODE_TEST_CONTEXT' || key === 'FW_READ_IPC_CONFIG' || value === undefined) continue;
    childEnv[key] = value;
  }
  childEnv.FOLIOWEAVE_DATA_DIR = dataDir;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'src/server/mcp/stdio.ts'],
    cwd: process.cwd(),
    env: childEnv,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-subprocess-client', version: '1.0.0' });

  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(tools, ['get_job_status', 'get_project_overview', 'list_projects', 'system_status']);

    const statusResponse = await client.callTool({ name: 'system_status', arguments: {} });
    assert.equal(statusResponse.isError, undefined);
    const statusParsed = ReadResultSchema.parse(JSON.parse((statusResponse.content as Array<{ text: string }>)[0]!.text));
    assert.equal(statusParsed.status, 'OK');
    assert.equal(statusParsed.schemaVersion, READ_SCHEMA_VERSION);
    if (statusParsed.status === 'OK' && statusParsed.kind === 'system_status') {
      assert.equal(statusParsed.data.readOnly, true);
    }

    const listResponse = await client.callTool({ name: 'list_projects', arguments: {} });
    assert.equal(listResponse.isError, undefined);
    const listParsed = ReadResultSchema.parse(JSON.parse((listResponse.content as Array<{ text: string }>)[0]!.text));
    assert.equal(listParsed.status, 'OK');
    assert.equal(listParsed.kind, 'list_projects');
    if (listParsed.status === 'OK' && listParsed.kind === 'list_projects') {
      const matched = listParsed.data.find((item) => item.projectId === project.projectId);
      assert.ok(matched);
      assert.equal(matched.name, 'Preflight Read-Only Project');
      assert.equal(matched.fileCount, 1);
    }

    const overviewResponse = await client.callTool({
      name: 'get_project_overview',
      arguments: { projectId: project.projectId },
    });
    assert.equal(overviewResponse.isError, undefined);
    const overviewRaw = (overviewResponse.content as Array<{ text: string }>)[0]!.text;
    const overviewParsed = ReadResultSchema.parse(JSON.parse(overviewRaw));
    assert.equal(overviewParsed.status, 'OK');
    if (overviewParsed.status === 'OK' && overviewParsed.kind === 'get_project_overview') {
      assert.equal(overviewParsed.data.projectId, project.projectId);
      assert.equal(overviewParsed.data.fileCount, 1);
    }
    assert.equal(overviewRaw.includes('segments'), false);
    assert.equal(overviewRaw.includes('synthetic-article.docx'), false);

    await assert.rejects(
      client.callTool({ name: 'run_command', arguments: { command: 'pwd' } }),
      { code: -32602 },
    );

    await assert.rejects(
      client.callTool({ name: 'get_project_overview', arguments: { projectId: '../escape' } }),
      { code: -32602 },
    );
  } finally {
    await client.close();
  }

  const manifestAfterHash = crypto.createHash('sha256').update(readFileSync(manifestPath)).digest('hex');
  assert.equal(manifestAfterHash, manifestBeforeHash);
  const blobsAfter = readdirSync(blobsDir).sort().map((name) => ({
    name,
    sha256: crypto.createHash('sha256').update(readFileSync(path.join(blobsDir, name))).digest('hex'),
  }));
  assert.deepEqual(blobsAfter, blobsBefore, 'all MCP read tools preserve the source blob inventory and bytes');
});

test('stdio MCP initialization fails closed on an uninitialized workspace without creating storage or mutating orphan blobs', async (t) => {
  const dataDir = makeTempDir(t, 'folioweave-mcp-uninitialized-');
  const projectsRoot = path.join(dataDir, 'projects-v1');
  await assert.rejects(
    () => startStdioMcpServer({ env: { FOLIOWEAVE_DATA_DIR: dataDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'UNAVAILABLE',
  );
  assert.equal(existsSync(projectsRoot), false);
  assert.equal(existsSync(path.join(dataDir, 'mcp-ipc')), false);

  const orphanRoot = path.join(dataDir, 'orphan-projects-v1');
  const blobsDir = path.join(orphanRoot, 'source-bytes');
  mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
  const orphan = path.join(blobsDir, 'file-deadbeef.blob');
  writeFileSync(orphan, Buffer.from('orphan synthetic bytes'), { mode: 0o600 });
  const before = readFileSync(orphan);
  const entriesBefore = readdirSync(blobsDir).sort();
  const readOnly = new ProjectRepository(orphanRoot, undefined, { accessMode: 'read-only' });
  await assert.rejects(() => readOnly.ensureInitialized(), (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'WORKSPACE_NOT_INITIALIZED');
  assert.deepEqual(readdirSync(blobsDir).sort(), entriesBefore);
  assert.deepEqual(readFileSync(orphan), before);
  assert.equal(existsSync(path.join(orphanRoot, 'workspace-v1.json')), false);
});

function snapshotSourceBytesInventory(blobsDir: string): {
  entries: Array<{ name: string; size: number; sha256: string }>;
  totalBytes: number;
} {
  const names = readdirSync(blobsDir).sort();
  const entries = names.map((name) => {
    const fullPath = path.join(blobsDir, name);
    const bytes = readFileSync(fullPath);
    return {
      name,
      size: bytes.byteLength,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    };
  });
  const totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
  return { entries, totalBytes };
}

test('FW-STITCH-REF-004-R2 (a): fresh/uninitialized workspace startup fails closed without creating directories, seeding files, or repairing permissions', async (t) => {
  const freshDataDir = makeTempDir(t, 'folioweave-mcp-r2-fresh-');
  await assert.rejects(
    () => startStdioMcpServer({
      env: { FOLIOWEAVE_DATA_DIR: freshDataDir },
    }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'UNAVAILABLE' && error.source === 'env',
  );
  assert.deepEqual(readdirSync(freshDataDir), []);
  assert.equal(existsSync(path.join(freshDataDir, 'projects-v1')), false);
  assert.equal(existsSync(path.join(freshDataDir, 'mcp-ipc')), false);

  // Subprocess against the same fresh empty directory must also fail closed without mutating disk
  const subprocessResult = runStdioSubprocess({
    HOME: freshDataDir,
    FOLIOWEAVE_DATA_DIR: freshDataDir,
  });
  assert.notEqual(subprocessResult.status, 0);
  assert.equal(subprocessResult.stdout, '');
  const payload = parseStderrError(subprocessResult.stderr);
  assert.equal(payload.error, 'MCP_STDIO_PREFLIGHT_FAILED');
  assert.equal(payload.code, 'UNAVAILABLE');
  assert.equal(payload.domainCode, 'UNAVAILABLE');
  assert.deepEqual(readdirSync(freshDataDir), []);

  // Partial workspace: projects-v1 exists without source-bytes or workspace-v1.json
  const partialNoBlobsDir = makeTempDir(t, 'folioweave-mcp-r2-partial1-');
  mkdirSync(path.join(partialNoBlobsDir, 'projects-v1'), { mode: 0o700 });
  await assert.rejects(
    () => startStdioMcpServer({ env: { FOLIOWEAVE_DATA_DIR: partialNoBlobsDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'UNAVAILABLE',
  );
  assert.deepEqual(readdirSync(path.join(partialNoBlobsDir, 'projects-v1')), []);

  // Partial workspace: projects-v1 and source-bytes exist without workspace-v1.json
  const partialNoManifestDir = makeTempDir(t, 'folioweave-mcp-r2-partial2-');
  mkdirSync(path.join(partialNoManifestDir, 'projects-v1', 'source-bytes'), { recursive: true, mode: 0o700 });
  await assert.rejects(
    () => startStdioMcpServer({ env: { FOLIOWEAVE_DATA_DIR: partialNoManifestDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'UNAVAILABLE',
  );
  assert.deepEqual(readdirSync(path.join(partialNoManifestDir, 'projects-v1', 'source-bytes')), []);
  assert.equal(existsSync(path.join(partialNoManifestDir, 'projects-v1', 'workspace-v1.json')), false);

  // Loose permissions (0o755) on data dir / projects-v1 must fail closed without chmod permission repair
  const loosePermDir = makeTempDir(t, 'folioweave-mcp-r2-loose-');
  const looseProjectsRoot = path.join(loosePermDir, 'projects-v1');
  const appRepo = await createLeasedTestProjectRepository(loosePermDir);
  await appRepo.ensureInitialized();
  await releaseLeasedTestProjectRepository(appRepo);
  chmodSync(looseProjectsRoot, 0o755);
  chmodSync(loosePermDir, 0o755);
  t.after(() => {
    try { chmodSync(loosePermDir, 0o700); } catch { /* ignore cleanup error */ }
    try { chmodSync(looseProjectsRoot, 0o700); } catch { /* ignore cleanup error */ }
  });

  await assert.rejects(
    () => startStdioMcpServer({ env: { FOLIOWEAVE_DATA_DIR: loosePermDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_PERMISSIONS_INVALID',
  );
  assert.equal(lstatSync(loosePermDir).mode & 0o777, 0o755, 'MCP startup must not chmod/repair data directory permissions');
  assert.equal(lstatSync(looseProjectsRoot).mode & 0o777, 0o755, 'MCP startup must not chmod/repair projects-v1 permissions');
});

test('FW-STITCH-REF-004-R2 (b): opening an initialized workspace through MCP leaves manifest and blob inventory/bytes unchanged and blocks writes', async (t) => {
  const dataDir = makeTempDir(t, 'folioweave-mcp-r2-ro-');
  const projectsRoot = path.join(dataDir, 'projects-v1');
  const blobsDir = path.join(projectsRoot, 'source-bytes');
  const manifestPath = path.join(projectsRoot, 'workspace-v1.json');

  const appRepo = await createLeasedTestProjectRepository(dataDir);
  await appRepo.ensureInitialized();
  const project = appRepo.createProject({
    name: 'R2 Immutable MCP Project',
    publicationTitle: 'FolioWeave R2 Journal',
  });
  const docxBuffer = await buildSyntheticDocxBuffer('simple-article');
  await appRepo.ingestBuffer(project.projectId, 'r2-article.docx', docxBuffer, false);

  // Plant an unreferenced .blob to confirm MCP neither deletes nor mutates historical/orphan storage
  writeFileSync(path.join(blobsDir, 'file-deadbeef.blob'), Buffer.alloc(128, 0x33), { mode: 0o600 });
  await releaseLeasedTestProjectRepository(appRepo);

  const manifestBytesBefore = readFileSync(manifestPath);
  const manifestHashBefore = crypto.createHash('sha256').update(manifestBytesBefore).digest('hex');
  const blobsBefore = snapshotSourceBytesInventory(blobsDir);

  const readOnlyRepo = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
  await readOnlyRepo.ensureInitialized();
  assert.equal(readOnlyRepo.isReadOnly, true);

  const host = await startHostReadIpcServer({ dataRoot: dataDir, repository: readOnlyRepo });
  t.after(async () => {
    await host.close();
  });

  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'NODE_TEST_CONTEXT' || key === 'FW_READ_IPC_CONFIG' || value === undefined) continue;
    childEnv[key] = value;
  }
  childEnv.FOLIOWEAVE_DATA_DIR = dataDir;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'src/server/mcp/stdio.ts'],
    cwd: process.cwd(),
    env: childEnv,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'r2-readonly-client', version: '1.0.0' });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
  });

  // Host-bound MCP read-only tool admission policy
  const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
  assert.deepEqual(tools, ['get_job_status', 'get_project_overview', 'list_projects', 'system_status']);
  await assert.rejects(
    client.callTool({ name: 'run_command', arguments: { command: 'pwd' } }),
    { code: -32602 },
  );

  const listed = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(listed.isError, undefined);
  const listParsed = ReadResultSchema.parse(JSON.parse((listed.content as Array<{ text: string }>)[0]!.text));
  assert.equal(listParsed.status, 'OK');
  assert.equal(listParsed.kind, 'list_projects');
  if (listParsed.status === 'OK' && listParsed.kind === 'list_projects') {
    assert.ok(listParsed.data.some((item) => item.projectId === project.projectId));
  }

  const overview = await client.callTool({
    name: 'get_project_overview',
    arguments: { projectId: project.projectId },
  });
  assert.equal(overview.isError, undefined);
  const overviewParsed = ReadResultSchema.parse(JSON.parse((overview.content as Array<{ text: string }>)[0]!.text));
  assert.equal(overviewParsed.status, 'OK');

  // Read-only repository rejects all direct write operations
  assert.throws(
    () => readOnlyRepo.createProject({ name: 'Blocked', publicationTitle: 'Blocked' }),
    /REPOSITORY_READ_ONLY/,
  );
  await assert.rejects(
    () => readOnlyRepo.ingestBuffer(project.projectId, 'blocked.docx', docxBuffer, false),
    /REPOSITORY_READ_ONLY/,
  );
  const existingPlan = readOnlyRepo.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  assert.throws(
    () => readOnlyRepo.saveIssuePlan({ ...existingPlan, version: existingPlan.version + 1 }),
    /REPOSITORY_READ_ONLY/,
  );

  // Manifest and blob inventory/bytes are completely unchanged
  const manifestBytesAfter = readFileSync(manifestPath);
  const manifestHashAfter = crypto.createHash('sha256').update(manifestBytesAfter).digest('hex');
  const blobsAfter = snapshotSourceBytesInventory(blobsDir);
  assert.equal(manifestHashAfter, manifestHashBefore);
  assert.equal(manifestBytesAfter.byteLength, manifestBytesBefore.byteLength);
  assert.deepEqual(blobsAfter, blobsBefore);
});

