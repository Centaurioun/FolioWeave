import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_API_TOKEN_META_NAME } from '../src/server/local-api-token.ts';
import { PACKAGE_ROOT, resolvePackagePath } from '../src/server/package-root.ts';

interface CliBundleProbe {
  readonly bundleFile: string;
  readonly args: readonly string[];
  readonly expectedExitCodes: readonly number[];
  readonly expectedOutputPattern: RegExp;
}

const CLI_BUNDLE_PROBES: readonly CliBundleProbe[] = [
  {
    bundleFile: 'dist-server/folioweave.js',
    args: ['--help'],
    expectedExitCodes: [0],
    expectedOutputPattern: /folioweave/i,
  },
  {
    bundleFile: 'dist-server/setup-cli.js',
    args: ['--help'],
    expectedExitCodes: [0],
    expectedOutputPattern: /folioweave-setup|setup/i,
  },
  {
    bundleFile: 'dist-server/mcp-stdio.js',
    args: [],
    expectedExitCodes: [1],
    expectedOutputPattern: /DATA_DIR_NOT_FOUND|FOLIOWEAVE_DATA_DIR/i,
  },
  {
    bundleFile: 'dist-server/local-backup.js',
    args: [],
    expectedExitCodes: [1],
    expectedOutputPattern: /Usage:/i,
  },
  {
    bundleFile: 'dist-server/provision-execution-authority.js',
    args: [],
    expectedExitCodes: [1],
    expectedOutputPattern: /Usage:\s*--data-root/i,
  },
  {
    bundleFile: 'dist-server/run-coordinated-recovery.js',
    args: [],
    expectedExitCodes: [1],
    expectedOutputPattern: /Coordinated recovery refused/i,
  },
  {
    bundleFile: 'dist-server/init-native-approval-key.js',
    args: [],
    expectedExitCodes: [2],
    expectedOutputPattern: /Usage:\s*bun run native:approval-key:init/i,
  },
];

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        probe.close(() => rejectPort(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = address;
      probe.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

function buildIsolatedEnv(options: {
  homeDir: string;
  dataDir: string;
  port?: number;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: options.homeDir,
    TMPDIR: process.env.TMPDIR,
    NODE_ENV: 'production',
    FOLIOWEAVE_DATA_DIR: options.dataDir,
  };
  if (options.port !== undefined) {
    env.PORT = String(options.port);
  }
  return env;
}

async function fetchIndexWithRetry(options: {
  baseUrl: string;
  timeoutMs: number;
  hasExited: () => boolean;
}): Promise<Response> {
  const deadline = Date.now() + options.timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (options.hasExited()) {
      throw new Error('dist-server/server.js exited before serving HTTP requests');
    }
    try {
      const response = await fetch(`${options.baseUrl}/`, {
        headers: { Host: new URL(options.baseUrl).host },
      });
      if (response.status === 200) return response;
      lastError = new Error(`Unexpected HTTP status ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  }
  throw new Error(`Timed out waiting for dist-server/server.js: ${String(lastError)}`);
}

function extractFirstStaticAssetPath(html: string): string {
  const match = html.match(/(?:src|href)=["'](\/assets\/[^"']+)["']/);
  assert.ok(match?.[1], 'Served index.html must reference at least one built /assets/* file');
  return match[1];
}

function assertInjectedLocalToken(html: string, dataDir: string): void {
  const tokenFile = path.join(dataDir, 'local-api-token');
  assert.ok(existsSync(tokenFile), 'Server must publish local-api-token in isolated FOLIOWEAVE_DATA_DIR');
  const expectedToken = readFileSync(tokenFile, 'utf8').trim();
  const expectedMeta = `<meta name="${LOCAL_API_TOKEN_META_NAME}" content="${expectedToken}" />`;
  assert.ok(html.includes(expectedMeta), 'Served index.html must include injected local API token meta tag');
}

async function waitForCleanShutdown(
  child: ReturnType<typeof spawn>,
  timeoutMs: number,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectExit(new Error(`dist-server/server.js did not shut down within ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal });
    });
  });
}

async function smokeTestProductionServer(externalCwd: string, homeDir: string): Promise<void> {
  const serverBundle = resolvePackagePath('dist-server', 'server.js');
  assert.ok(existsSync(serverBundle), `Missing built server bundle: ${serverBundle}`);
  assert.ok(existsSync(resolvePackagePath('dist', 'index.html')), 'Missing built dist/index.html');

  const dataDir = path.join(externalCwd, 'server-data');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);

  const port = await allocateLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs: string[] = [];
  let exited = false;

  const child = spawn(process.execPath, [serverBundle], {
    cwd: externalCwd,
    env: buildIsolatedEnv({ homeDir, dataDir, port }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString('utf8')));
  child.once('exit', () => {
    exited = true;
  });

  try {
    const indexResponse = await fetchIndexWithRetry({
      baseUrl,
      timeoutMs: 15_000,
      hasExited: () => exited,
    });
    assert.equal(indexResponse.status, 200);
    assert.match(indexResponse.headers.get('content-type') ?? '', /^text\/html/i);

    const html = await indexResponse.text();
    assertInjectedLocalToken(html, dataDir);

    const assetPath = extractFirstStaticAssetPath(html);
    const assetResponse = await fetch(`${baseUrl}${assetPath}`);
    assert.equal(assetResponse.status, 200, `Expected 200 for static asset ${assetPath}`);
    const assetBody = await assetResponse.text();
    assert.ok(assetBody.length > 0, `Static asset ${assetPath} must be non-empty`);

    const shutdownPromise = waitForCleanShutdown(child, 10_000);
    child.kill('SIGTERM');
    const exitResult = await shutdownPromise;
    const cleanExit = exitResult.code === 0 || exitResult.signal === 'SIGTERM';
    assert.ok(cleanExit, `Expected clean SIGTERM shutdown, got code=${exitResult.code} signal=${exitResult.signal}`);
    assert.equal(existsSync(path.join(dataDir, 'local-api-token')), false, 'local-api-token must be cleaned up on shutdown');
  } catch (error) {
    if (!exited) child.kill('SIGKILL');
    const combinedLogs = logs.join('');
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- server logs ---\n${combinedLogs}`);
  }
}

function smokeTestCliBundle(probe: CliBundleProbe, externalCwd: string, homeDir: string): void {
  const bundlePath = resolvePackagePath(probe.bundleFile);
  assert.ok(existsSync(bundlePath), `Missing built CLI bundle: ${bundlePath}`);

  const missingDataDir = path.join(externalCwd, 'missing-data-dir');
  const result = spawnSync(process.execPath, [bundlePath, ...probe.args], {
    cwd: externalCwd,
    env: buildIsolatedEnv({ homeDir, dataDir: missingDataDir }),
    encoding: 'utf8',
    timeout: 15_000,
  });

  assert.equal(result.error, undefined, `Failed to spawn ${probe.bundleFile}: ${String(result.error)}`);
  assert.equal(result.signal, null, `${probe.bundleFile} terminated unexpectedly with signal ${result.signal}`);
  const combinedOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  assert.ok(
    probe.expectedExitCodes.includes(result.status ?? -1),
    `${probe.bundleFile} exited with ${result.status}; expected ${probe.expectedExitCodes.join('/')}.\nOutput:\n${combinedOutput}`,
  );
  assert.match(
    combinedOutput,
    probe.expectedOutputPattern,
    `${probe.bundleFile} output did not match ${probe.expectedOutputPattern}.\nOutput:\n${combinedOutput}`,
  );
}

async function main(): Promise<void> {
  const tempRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fw-dist-smoke-')));
  const externalCwd = path.join(tempRoot, 'outside-cwd');
  const homeDir = path.join(tempRoot, 'isolated-home');
  mkdirSync(externalCwd, { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });

  assert.equal(
    externalCwd.startsWith(`${PACKAGE_ROOT}${path.sep}`),
    false,
    'Smoke test working directory must be outside repository root',
  );

  try {
    await smokeTestProductionServer(externalCwd, homeDir);
    for (const probe of CLI_BUNDLE_PROBES) {
      smokeTestCliBundle(probe, externalCwd, homeDir);
    }
    console.log(
      `Bundle smoke test passed outside repo CWD (${externalCwd}): server.js + ${CLI_BUNDLE_PROBES.length} CLI bundles verified.`,
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

await main();
