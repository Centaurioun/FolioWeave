import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { READ_SCHEMA_VERSION } from '../src/server/mcp/read-contract.ts';
import { MCP_READ_SESSION_FILENAME } from '../src/server/mcp/read-ipc-host.ts';
import {
  formatPreflightError,
  loadReadIpcClientConfig,
  McpPreflightError,
  preflightMcpDataDir,
  startStdioMcpBridge,
  type McpStdioErrorPayload,
} from '../src/server/mcp/stdio.ts';

function makeTempDir(t: { after: (fn: () => void) => void }, prefix = 'fw-mcp-pre-'): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  t.after(() => {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeSampleConfig(socketPath: string) {
  return {
    socketPath,
    binding: {
      workspaceId: 'ws-0123456789abcdef',
      serviceId: 'folioweave-host',
      runtimeVersion: '0.1.5-phase-a5',
      schemaVersion: READ_SCHEMA_VERSION,
      authorityGeneration: 'gen-0123456789abcdef',
    },
    sessionId: 'sess-0123456789abcdef01234567',
    secret: randomBytes(32).toString('base64url'),
  };
}

function runStdioSubprocess(env: Record<string, string | undefined>) {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'FOLIOWEAVE_DATA_DIR' || key === 'NODE_TEST_CONTEXT') continue;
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
  assert.ok(lines.length >= 1, 'Expected structured stderr line, got empty stderr');
  return JSON.parse(lines[lines.length - 1]!) as McpStdioErrorPayload;
}

test('src/server/mcp/stdio.ts has zero direct ProjectRepository or legacy MCP server imports', () => {
  const source = readFileSync(path.resolve('src/server/mcp/stdio.ts'), 'utf8');
  assert.equal(source.includes('ProjectRepository'), false);
  assert.equal(source.includes('createFolioWeaveMcpServer'), false);
  assert.equal(source.includes('StdioServerTransport'), false);
  assert.equal(source.includes('runReadIpcBridge'), true);
});

test('preflightMcpDataDir accepts a valid 0o700 temp directory without mutating it', (t) => {
  const dataDir = makeTempDir(t);
  const result = preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dataDir } });
  assert.equal(result.source, 'env');
  assert.equal(result.dataDir, dataDir);
  assert.equal(result.sessionDescriptorPath, path.join(result.canonicalDataDir, MCP_READ_SESSION_FILENAME));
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

test('preflightMcpDataDir rejects missing targets, files, symlinks, unwritable dirs, and 0o077 group/world permissions', (t) => {
  const base = makeTempDir(t);

  const missingParent = path.join(base, 'missing-parent', 'data');
  assert.throws(
    () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: missingParent } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_FOUND',
  );
  assert.equal(existsSync(path.join(base, 'missing-parent')), false);

  const filePath = path.join(base, 'not-a-dir');
  writeFileSync(filePath, 'plain-file', 'utf8');
  assert.throws(
    () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: filePath } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_DIRECTORY',
  );

  const outsideTarget = makeTempDir(t, 'fw-mcp-out-');
  const symlinkLeaf = path.join(base, 'symlink-leaf');
  symlinkSync(outsideTarget, symlinkLeaf);
  assert.throws(
    () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: symlinkLeaf } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_SYMLINK',
  );

  const readOnlyDir = path.join(base, 'readonly-root');
  mkdirSync(readOnlyDir, { mode: 0o700 });
  chmodSync(readOnlyDir, 0o555);
  t.after(() => { try { chmodSync(readOnlyDir, 0o700); } catch { /* ignore */ } });
  assert.throws(
    () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: readOnlyDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_WRITABLE',
  );

  const groupReadableDir = path.join(base, 'group-readable');
  mkdirSync(groupReadableDir, { mode: 0o700 });
  chmodSync(groupReadableDir, 0o750);
  t.after(() => { try { chmodSync(groupReadableDir, 0o700); } catch { /* ignore */ } });
  assert.throws(
    () => preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: groupReadableDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_PRIVATE',
  );
});

test('loadReadIpcClientConfig fails closed on missing, symlinked, loose-permission, malformed, or unsafe-socket descriptors', (t) => {
  const dataDir = makeTempDir(t);
  const preflight = preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dataDir } });

  // Missing descriptor => HOST_UNAVAILABLE without creating any workspace files
  assert.throws(
    () => loadReadIpcClientConfig(preflight),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'HOST_UNAVAILABLE',
  );
  assert.deepEqual(readdirSync(dataDir), []);

  // Symlinked descriptor => DATA_DIR_SYMLINK
  const outside = makeTempDir(t, 'fw-mcp-desc-out-');
  const externalFile = path.join(outside, 'ext.json');
  writeFileSync(externalFile, '{}', { mode: 0o600 });
  symlinkSync(externalFile, preflight.sessionDescriptorPath);
  assert.throws(
    () => loadReadIpcClientConfig(preflight),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_SYMLINK',
  );
  rmSync(preflight.sessionDescriptorPath);

  // Group-readable 0o640 descriptor => DATA_DIR_NOT_PRIVATE
  const sockDir = makeTempDir(t, 'fw-sock-');
  const validConfig = makeSampleConfig(path.join(sockDir, 'read.sock'));
  writeFileSync(preflight.sessionDescriptorPath, JSON.stringify(validConfig), { mode: 0o600 });
  chmodSync(preflight.sessionDescriptorPath, 0o640);
  assert.throws(
    () => loadReadIpcClientConfig(preflight),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_PRIVATE',
  );

  // Corrupt JSON => SESSION_CONFIG_INVALID
  chmodSync(preflight.sessionDescriptorPath, 0o600);
  writeFileSync(preflight.sessionDescriptorPath, '{not-json', { mode: 0o600 });
  assert.throws(
    () => loadReadIpcClientConfig(preflight),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'SESSION_CONFIG_INVALID',
  );

  // Group-readable 0o755 socket directory => DATA_DIR_NOT_PRIVATE
  writeFileSync(preflight.sessionDescriptorPath, JSON.stringify(validConfig), { mode: 0o600 });
  chmodSync(sockDir, 0o755);
  assert.throws(
    () => loadReadIpcClientConfig(preflight),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_NOT_PRIVATE',
  );

  // Symlinked socket directory => DATA_DIR_SYMLINK
  chmodSync(sockDir, 0o700);
  const symSockParent = path.join(dataDir, 'sym-sock');
  symlinkSync(sockDir, symSockParent);
  const symConfig = makeSampleConfig(path.join(symSockParent, 'read.sock'));
  writeFileSync(preflight.sessionDescriptorPath, JSON.stringify(symConfig), { mode: 0o600 });
  assert.throws(
    () => loadReadIpcClientConfig(preflight),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'DATA_DIR_SYMLINK',
  );

  // Valid descriptor and 0o700 canonical socket dir => accepted
  writeFileSync(preflight.sessionDescriptorPath, JSON.stringify(validConfig), { mode: 0o600 });
  const loaded = loadReadIpcClientConfig(preflight);
  assert.equal(loaded.socketPath, validConfig.socketPath);
  assert.equal(loaded.sessionId, validConfig.sessionId);
});

test('formatPreflightError returns static redacted message for MCP_INIT_FAILED without leaking raw error text', () => {
  const formattedPreflight = formatPreflightError(new McpPreflightError('DATA_DIR_SYMLINK', 'Symlink blocked', 'env'));
  assert.deepEqual(formattedPreflight, {
    error: 'MCP_STDIO_PREFLIGHT_FAILED',
    code: 'DATA_DIR_SYMLINK',
    message: 'Symlink blocked',
    envVar: 'FOLIOWEAVE_DATA_DIR',
    source: 'env',
    recoveryHint: 'Use a real directory path without symbolic links for FOLIOWEAVE_DATA_DIR.',
  });

  const sensitiveSecret = 'SUPER_SECRET_HMAC_KEY_LEAK_12345';
  const formattedUnexpected = formatPreflightError(new Error(`ECONNREFUSED /private/secret/path ${sensitiveSecret}`));
  assert.equal(formattedUnexpected.error, 'MCP_STDIO_PREFLIGHT_FAILED');
  assert.equal(formattedUnexpected.code, 'MCP_INIT_FAILED');
  assert.equal(formattedUnexpected.envVar, 'FOLIOWEAVE_DATA_DIR');
  assert.equal(formattedUnexpected.message.includes(sensitiveSecret), false);
  assert.equal(formattedUnexpected.message.includes('ECONNREFUSED'), false);
  assert.equal(formattedUnexpected.message.includes('/private/secret/path'), false);
});

test('stdio subprocess fails closed with redacted stderr and zero stdout when host is stopped or config is unsafe', async (t) => {
  const base = makeTempDir(t);

  const groupReadable = path.join(base, 'group-readable');
  mkdirSync(groupReadable, { mode: 0o700 });
  chmodSync(groupReadable, 0o755);
  t.after(() => { try { chmodSync(groupReadable, 0o700); } catch { /* ignore */ } });

  const stoppedHostDir = path.join(base, 'stopped-host');
  mkdirSync(stoppedHostDir, { mode: 0o700 });
  chmodSync(stoppedHostDir, 0o700);

  const corruptDescDir = path.join(base, 'corrupt-desc');
  mkdirSync(corruptDescDir, { mode: 0o700 });
  chmodSync(corruptDescDir, 0o700);
  writeFileSync(path.join(corruptDescDir, MCP_READ_SESSION_FILENAME), '{corrupt', { mode: 0o600 });

  const staleSocketDir = makeTempDir(t, 'fw-stale-');
  const deadHostDir = path.join(base, 'dead-host');
  mkdirSync(deadHostDir, { mode: 0o700 });
  chmodSync(deadHostDir, 0o700);
  const deadConfig = makeSampleConfig(path.join(staleSocketDir, 'missing.sock'));
  writeFileSync(path.join(deadHostDir, MCP_READ_SESSION_FILENAME), JSON.stringify(deadConfig), { mode: 0o600 });

  const cases: Array<{ name: string; dataDir: string | undefined; expectedCode: string }> = [
    { name: 'unset FOLIOWEAVE_DATA_DIR with uninitialized HOME', dataDir: undefined, expectedCode: 'DATA_DIR_NOT_FOUND' },
    { name: 'relative path', dataDir: 'relative/data-dir', expectedCode: 'DATA_DIR_NOT_ABSOLUTE' },
    { name: 'group-readable data dir', dataDir: groupReadable, expectedCode: 'DATA_DIR_NOT_PRIVATE' },
    { name: 'stopped host without session descriptor', dataDir: stoppedHostDir, expectedCode: 'HOST_UNAVAILABLE' },
    { name: 'corrupt session descriptor', dataDir: corruptDescDir, expectedCode: 'SESSION_CONFIG_INVALID' },
    { name: 'stale descriptor pointing to dead socket', dataDir: deadHostDir, expectedCode: 'MCP_INIT_FAILED' },
  ];

  for (const testCase of cases) {
    const result = runStdioSubprocess({
      HOME: base,
      FOLIOWEAVE_DATA_DIR: testCase.dataDir,
    });
    assert.notEqual(result.status, 0, `${testCase.name} should exit non-zero`);
    assert.equal(result.stdout, '', `${testCase.name} must not emit stdout`);
    const parsed = parseStderrError(result.stderr);
    assert.equal(parsed.error, 'MCP_STDIO_PREFLIGHT_FAILED');
    assert.equal(parsed.envVar, 'FOLIOWEAVE_DATA_DIR');
    assert.equal(parsed.code, testCase.expectedCode, `${testCase.name} expected ${testCase.expectedCode}`);
    assert.equal(result.stderr.includes(deadConfig.secret), false, 'stderr must never leak session secret');
    assert.equal(result.stderr.includes('ENOENT'), false, 'stderr must not leak raw errno strings');
  }

  // Verify stoppedHostDir remained untouched (zero disk writes)
  assert.deepEqual(readdirSync(stoppedHostDir), []);

  // Direct API call against stoppedHostDir rejects with HOST_UNAVAILABLE
  await assert.rejects(
    () => startStdioMcpBridge({ env: { FOLIOWEAVE_DATA_DIR: stoppedHostDir } }),
    (error: unknown) => error instanceof McpPreflightError && error.code === 'HOST_UNAVAILABLE',
  );
});
