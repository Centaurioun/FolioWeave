import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  CWD_FALLBACK_ENV_VAR,
  isCwdFallbackEnabled,
  resolvePackageRootFromModuleUrl,
  resolveRuntimeBaseDir,
  resolveRuntimePath,
} from '../src/server/runtime-paths.ts';
import { verifyDiscoveryCandidateInventory } from '../r01/neon106/native-transport-helpers.ts';
import { resolveNativePublishOutputScope } from '../r01/neon106/operations-helpers.ts';

const REPO_ROOT = resolvePackageRootFromModuleUrl(import.meta.url, '..');

async function allocatePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const allocated = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return allocated;
}

function fetchLocal(port: number, requestPath: string): Promise<{ status: number; body: string; setCookie: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, path: requestPath, method: 'GET', headers: { host: `127.0.0.1:${port}` } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const rawCookie = res.headers['set-cookie'];
          const setCookie = Array.isArray(rawCookie) ? rawCookie.join('; ') : (rawCookie ?? '');
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), setCookie });
        });
      },
    );
    req.once('error', reject);
    req.end();
  });
}

async function waitForServer(port: number, child: ChildProcess): Promise<{ status: number; body: string; setCookie: string }> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Server exited early (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    try {
      const response = await fetchLocal(port, '/');
      if (response.status === 200) return response;
    } catch {
      // Server not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for server on port ${port}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
  });
}

async function withProductionServer(
  options: { cwd: string; extraEnv?: Record<string, string> },
  run: (port: number, rootResponse: { status: number; body: string; setCookie: string }) => Promise<void>,
): Promise<void> {
  const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'fw-prod-boot-data-'));
  chmodSync(dataRoot, 0o700);
  const port = await allocatePort();
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'dist-server', 'server.js')], {
    cwd: options.cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      FOLIOWEAVE_DATA_DIR: dataRoot,
      [CWD_FALLBACK_ENV_VAR]: '',
      ...options.extraEnv,
    },
  });
  try {
    const rootResponse = await waitForServer(port, child);
    await run(port, rootResponse);
  } finally {
    await stopChild(child);
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

test('resolvePackageRootFromModuleUrl resolves repo root for both dist-server bundle and source files', () => {
  const bundledUrl = pathToFileURL(path.join(REPO_ROOT, 'dist-server', 'server.js')).href;
  const sourceUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'server', 'runtime-paths.ts')).href;

  assert.equal(resolvePackageRootFromModuleUrl(bundledUrl), REPO_ROOT);
  assert.equal(resolvePackageRootFromModuleUrl(sourceUrl), REPO_ROOT);
});

test('resolveRuntimeBaseDir defaults to module-relative root and only falls back to CWD when FOLIOWEAVE_USE_CWD_FALLBACK=1', () => {
  const otherCwd = path.resolve(os.tmpdir(), 'folioweave-unrelated-cwd');

  assert.equal(isCwdFallbackEnabled({}), false);
  assert.equal(isCwdFallbackEnabled({ [CWD_FALLBACK_ENV_VAR]: '0' }), false);
  assert.equal(isCwdFallbackEnabled({ [CWD_FALLBACK_ENV_VAR]: 'true' }), false);
  assert.equal(isCwdFallbackEnabled({ [CWD_FALLBACK_ENV_VAR]: '1' }), true);

  assert.equal(resolveRuntimeBaseDir({ env: {}, cwd: otherCwd }), REPO_ROOT);
  assert.equal(resolveRuntimePath(['dist', 'index.html'], { env: {}, cwd: otherCwd }), path.join(REPO_ROOT, 'dist', 'index.html'));
  assert.equal(
    resolveRuntimeBaseDir({ env: { [CWD_FALLBACK_ENV_VAR]: '1' }, cwd: otherCwd }),
    otherCwd,
  );
  assert.equal(
    resolveRuntimePath(['dist', 'index.html'], { env: { [CWD_FALLBACK_ENV_VAR]: '1' }, cwd: otherCwd }),
    path.join(otherCwd, 'dist', 'index.html'),
  );
});

test('verifyDiscoveryCandidateInventory resolves out-of-CWD by default and respects FOLIOWEAVE_USE_CWD_FALLBACK=1', async () => {
  const outsideCwd = mkdtempSync(path.join(os.tmpdir(), 'fw-discovery-outside-'));
  try {
    const defaultMatches = await verifyDiscoveryCandidateInventory({ env: {}, cwd: outsideCwd });
    assert.equal(defaultMatches, true);

    const cwdOverrideMatches = await verifyDiscoveryCandidateInventory({
      env: { [CWD_FALLBACK_ENV_VAR]: '1' },
      cwd: outsideCwd,
    });
    assert.equal(cwdOverrideMatches, false);
  } finally {
    rmSync(outsideCwd, { recursive: true, force: true });
  }
});

test('resolveNativePublishOutputScope resolves package-relative by default and CWD-relative when overridden', () => {
  const outsideCwd = path.resolve(os.tmpdir(), 'fw-publish-outside');
  const runId = 'run-12345';

  assert.equal(
    resolveNativePublishOutputScope(runId, { env: {}, cwd: outsideCwd }),
    path.join(REPO_ROOT, '.local', 'artifacts', 'publishing', runId),
  );
  assert.equal(
    resolveNativePublishOutputScope(runId, { env: { [CWD_FALLBACK_ENV_VAR]: '1' }, cwd: outsideCwd }),
    path.join(outsideCwd, '.local', 'artifacts', 'publishing', runId),
  );
});

test('dist-server/server.js serves dist/index.html out-of-CWD, honors FOLIOWEAVE_USE_CWD_FALLBACK=1, and keeps E2E routes out of production', async (t) => {
  const distServerPath = path.join(REPO_ROOT, 'dist-server', 'server.js');
  const distIndexPath = path.join(REPO_ROOT, 'dist', 'index.html');
  if (!existsSync(distServerPath) || !existsSync(distIndexPath)) {
    t.skip('dist-server/server.js or dist/index.html not built in this test run');
    return;
  }

  await withProductionServer({ cwd: os.tmpdir() }, async (port, rootResponse) => {
    assert.equal(rootResponse.status, 200);
    assert.match(rootResponse.body, /<meta\s+name="folioweave-local-token"\s+content="[A-Za-z0-9_-]+"/i);
    assert.match(rootResponse.setCookie, /folio_local_api_token=/);

    const assetMatch = rootResponse.body.match(/(?:src|href)="(\/assets\/[^"]+)"/);
    assert.ok(assetMatch, 'dist/index.html should reference a built /assets/* bundle');
    const assetResponse = await fetchLocal(port, assetMatch[1]!);
    assert.equal(assetResponse.status, 200);

    const harnessResponse = await fetchLocal(port, '/tests/e2e/composer-context-harness.html');
    assert.doesNotMatch(harnessResponse.body, /Composer context regression harness/);
  });

  const customCwd = mkdtempSync(path.join(os.tmpdir(), 'fw-cwd-override-'));
  try {
    mkdirSync(path.join(customCwd, 'dist'), { recursive: true });
    writeFileSync(
      path.join(customCwd, 'dist', 'index.html'),
      '<!doctype html><html><head><title>CWD Override</title></head><body><!-- CWD-OVERRIDE-MARKER --></body></html>',
    );
    await withProductionServer(
      { cwd: customCwd, extraEnv: { [CWD_FALLBACK_ENV_VAR]: '1' } },
      async (_port, rootResponse) => {
        assert.equal(rootResponse.status, 200);
        assert.match(rootResponse.body, /CWD-OVERRIDE-MARKER/);
        assert.match(rootResponse.body, /<meta\s+name="folioweave-local-token"\s+content="[A-Za-z0-9_-]+"/i);
      },
    );
  } finally {
    rmSync(customCwd, { recursive: true, force: true });
  }
});
