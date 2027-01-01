import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { proposalBaseline } from '../../src/server/agent-proposal-actions.ts';
import { enqueueProposal } from '../../src/server/agent-proposal-store.ts';
import { LocalApprovalStore } from '../../src/server/approval-store.ts';
import { closeServerAndDrainWriter } from '../../src/server/graceful-shutdown.ts';
import { ProjectRepository } from '../../src/server/repository.ts';
import { resolvePackageRootFromModuleUrl } from '../../src/server/runtime-paths.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
  withProjectWriterOperation,
} from '../../src/server/writer-authority.ts';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../../packages/fixtures/src/index.ts';

const REPO_ROOT = resolvePackageRootFromModuleUrl(import.meta.url, '../..');
const E2E_PAIRING_SECRET = 'e2e-only-synthetic-local-pairing-secret-123456';
const COMPOSER_HARNESS_HTML_ROUTE = '/tests/e2e/composer-context-harness.html';
const COMPOSER_HARNESS_TSX_ROUTE = '/tests/e2e/composer-context-harness.tsx';

const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-g2-e2e-'));
chmodSync(dataRoot, 0o700);
const port = Number(process.env.E2E_PORT);
const useViteDev = process.env.E2E_USE_VITE_DEV === '1';

async function seedSyntheticCorpus(repository: ProjectRepository, pilot: boolean): Promise<void> {
  if (pilot) {
    const action = { kind: 'create_project' as const, name: 'Synthetic pilot', publicationTitle: 'Test edition' };
    await enqueueProposal(
      dataRoot,
      { version: 1, created: Date.now(), requestKey: randomUUID(), before: proposalBaseline(repository, action), action },
      { mode: 'explicit-unfenced', reason: 'unit-test' },
    );
    return;
  }
  await withProjectWriterOperation(repository, async () => {
    const project = repository.createProject({
      name: '[G2 SYNTHETIC TEST] Editorial E2E workspace',
      publicationTitle: '[G2 SYNTHETIC TEST] FolioWeave',
    });
    await repository.ingestBuffer(project.projectId, 'G2-synthetic-layout.idml', await buildSyntheticIdmlBuffer('two-stories-with-orphan'), false);
    await repository.ingestBuffer(project.projectId, 'G2-synthetic-article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
    const proof = buildSampleSourceProofPdfBuffer();
    await repository.ingestBuffer(project.projectId, 'G2-synthetic-proof.pdf', proof, false);
    await repository.ingestBuffer(project.projectId, 'G2-synthetic-proof-alternate.pdf', proof, false);

    const legacyProject = repository.createProject({
      name: '[G2 SYNTHETIC TEST] Legacy and ambiguous geometry',
      publicationTitle: '[G2 SYNTHETIC TEST] Legacy fixtures',
    });
    await repository.ingestBuffer(legacyProject.projectId, 'G2-synthetic-legacy-layout.idml', await buildSyntheticIdmlBuffer('nested-groups-and-master'), false);
  });
}

async function seedIsolatedDataRoot(pilot: boolean): Promise<void> {
  const lease = await acquireProjectWriterLease(dataRoot, { createRoot: false, adjustRootPermissions: false });
  try {
    const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
    bindProjectRepository(lease, repository);
    await repository.ensureInitialized();
    await seedSyntheticCorpus(repository, pilot);
  } finally {
    await lease.release();
  }
}

async function allocateLoopbackPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const allocated = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  if (!allocated) throw new Error('Failed to allocate an ephemeral loopback port for E2E production server');
  return allocated;
}

function probeBackendRoot(backendPort: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port: backendPort, path: '/', method: 'GET', headers: { host: `127.0.0.1:${backendPort}` } },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.once('error', () => resolve(false));
    req.setTimeout(1_000, () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

async function waitForProductionServerReady(
  backendPort: number,
  tokenFilePath: string,
  child: ChildProcess,
): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`dist-server/server.js exited prematurely (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    if (existsSync(tokenFilePath) && (await probeBackendRoot(backendPort))) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for dist-server/server.js on http://127.0.0.1:${backendPort}`);
}

function rewriteHeaderOrigin(value: string | undefined, fromOrigin: string, toOrigin: string): string | undefined {
  if (!value) return value;
  if (value === fromOrigin) return toOrigin;
  if (value.startsWith(`${fromOrigin}/`)) return `${toOrigin}${value.slice(fromOrigin.length)}`;
  return value;
}

function buildForwardedHeaders(
  req: IncomingMessage,
  publicPort: number,
  backendPort: number,
): Record<string, string | string[] | undefined> {
  const fromOrigin = `http://127.0.0.1:${publicPort}`;
  const toOrigin = `http://127.0.0.1:${backendPort}`;
  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  headers.host = `127.0.0.1:${backendPort}`;
  if (typeof req.headers.origin === 'string') {
    headers.origin = rewriteHeaderOrigin(req.headers.origin, fromOrigin, toOrigin);
  }
  if (typeof req.headers.referer === 'string') {
    headers.referer = rewriteHeaderOrigin(req.headers.referer, fromOrigin, toOrigin);
  }
  return headers;
}

function forwardToBackend(
  req: IncomingMessage,
  res: ServerResponse,
  publicPort: number,
  backendPort: number,
): void {
  const fromOrigin = `http://127.0.0.1:${backendPort}`;
  const toOrigin = `http://127.0.0.1:${publicPort}`;
  const proxyReq = httpRequest(
    {
      hostname: '127.0.0.1',
      port: backendPort,
      method: req.method,
      path: req.url,
      headers: buildForwardedHeaders(req, publicPort, backendPort),
    },
    (proxyRes) => {
      const responseHeaders = { ...proxyRes.headers };
      if (typeof responseHeaders.location === 'string') {
        responseHeaders.location = rewriteHeaderOrigin(responseHeaders.location, fromOrigin, toOrigin);
      }
      res.writeHead(proxyRes.statusCode ?? 502, responseHeaders);
      proxyRes.pipe(res);
    },
  );
  proxyReq.once('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`E2E_BACKEND_PROXY_ERROR: ${error.message}`);
    } else {
      res.destroy(error);
    }
  });
  req.pipe(proxyReq);
}

function createComposerHarnessResponder(readToken: () => string) {
  let cachedComposerHarnessJs: Promise<string> | undefined;
  const htmlPath = path.join(REPO_ROOT, 'tests/e2e/composer-context-harness.html');
  const tsxPath = path.join(REPO_ROOT, 'tests/e2e/composer-context-harness.tsx');

  const bundleHarnessJs = (): Promise<string> => {
    cachedComposerHarnessJs ??= import('esbuild').then(async ({ build }) => {
      const result = await build({
        entryPoints: [tsxPath],
        bundle: true,
        format: 'esm',
        platform: 'browser',
        jsx: 'automatic',
        write: false,
        define: { 'process.env.NODE_ENV': '"production"' },
      });
      const output = result.outputFiles?.[0]?.text;
      if (!output) throw new Error('esbuild produced no output for composer-context-harness.tsx');
      return output;
    });
    return cachedComposerHarnessJs;
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && pathname === COMPOSER_HARNESS_HTML_ROUTE) {
      const html = readFileSync(htmlPath, 'utf8');
      const token = readToken();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html.replace('<head>', `<head><meta name="folioweave-local-token" content="${token}" />`));
      return true;
    }
    if (req.method === 'GET' && pathname === COMPOSER_HARNESS_TSX_ROUTE) {
      try {
        const js = await bundleHarnessJs();
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        res.end(js);
      } catch (error) {
        cachedComposerHarnessJs = undefined;
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(error instanceof Error ? error.message : String(error));
      }
      return true;
    }
    return false;
  };
}

async function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }, 10_000);
    child.once('exit', () => {
      clearTimeout(killTimer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function cleanupDataRootSafe(): void {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch (error) {
    console.error('FolioWeave E2E data-root cleanup failed.', error);
    process.exitCode = 1;
  }
}

async function startProductionMode(pilot: boolean): Promise<void> {
  const distIndexPath = path.join(REPO_ROOT, 'dist', 'index.html');
  const distServerPath = path.join(REPO_ROOT, 'dist-server', 'server.js');
  if (!existsSync(distIndexPath) || !existsSync(distServerPath)) {
    throw new Error(
      `Production bundle not found (expected ${distIndexPath} and ${distServerPath}). Run "bun run build" before "bun run e2e", or set E2E_USE_VITE_DEV=1 for local Vite dev debugging.`,
    );
  }

  await seedIsolatedDataRoot(pilot);
  const backendPort = await allocateLoopbackPort();
  const tokenFilePath = path.join(dataRoot, 'local-api-token');
  const child = spawn(process.execPath, [distServerPath], {
    cwd: dataRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(backendPort),
      FOLIOWEAVE_DATA_DIR: dataRoot,
      FOLIOWEAVE_LOCAL_PAIRING_SECRET: E2E_PAIRING_SECRET,
      FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY: '1',
      ...(pilot ? { FOLIOWEAVE_AGENT_PROPOSALS: '1' } : {}),
    },
  });

  try {
    await waitForProductionServerReady(backendPort, tokenFilePath, child);
  } catch (error) {
    await stopChildProcess(child);
    throw error;
  }

  const handleComposerHarness = createComposerHarnessResponder(() => readFileSync(tokenFilePath, 'utf8').trim());
  const facadeServer = createHttpServer((req, res) => {
    void handleComposerHarness(req, res).then((handled) => {
      if (!handled) forwardToBackend(req, res, port, backendPort);
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      facadeServer.once('error', reject);
      facadeServer.listen(port, '127.0.0.1', () => resolve());
    });
  } catch (error) {
    await stopChildProcess(child);
    throw error;
  }

  let shutdownStarted = false;
  const shutdown = () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    void new Promise<void>((resolve) => facadeServer.close(() => resolve()))
      .then(() => stopChildProcess(child))
      .then(() => cleanupDataRootSafe());
  };
  child.once('exit', (code, signal) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    console.error(`FolioWeave E2E production server exited unexpectedly (code=${code}, signal=${signal}).`);
    process.exitCode = 1;
    facadeServer.close(() => cleanupDataRootSafe());
  });
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

async function startViteDevMode(pilot: boolean): Promise<void> {
  const { attachSpaFrontend, createAppServer } = await import('../../server.ts');
  let lease: Awaited<ReturnType<typeof acquireProjectWriterLease>> | undefined;
  let closeAfterStartupFailure: (() => Promise<void>) | undefined;
  let closeSpaAfterStartupFailure: (() => Promise<void>) | undefined;
  try {
    lease = await acquireProjectWriterLease(dataRoot, { createRoot: false, adjustRootPermissions: false });
    const activeLease = lease;
    const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
    bindProjectRepository(activeLease, repository);
    if (pilot) process.env.FOLIOWEAVE_AGENT_PROPOSALS = '1';
    const app = await createAppServer({
      projectRepository: repository,
      dataRoot,
      port,
      nativeDiscoveryEndpointOrigin: `http://127.0.0.1:${port}`,
      pairingSecret: E2E_PAIRING_SECRET,
      nativeDiscoveryEnabled: true,
      approvalStore: new LocalApprovalStore(path.join(dataRoot, 'approvals-v1.json')),
    });
    app.get(COMPOSER_HARNESS_HTML_ROUTE, (_request, response) => {
      const html = readFileSync(path.join(REPO_ROOT, 'tests/e2e/composer-context-harness.html'), 'utf8');
      const token = app.locals.localApiToken as string;
      response.type('html').send(html.replace('<head>', `<head><meta name="folioweave-local-token" content="${token}" />`));
    });
    await seedSyntheticCorpus(repository, pilot);

    const spa = await attachSpaFrontend(app, { mode: 'vite', hmr: false });
    closeSpaAfterStartupFailure = () => spa.close();
    const listener = app.listen(port, '127.0.0.1');
    closeAfterStartupFailure = async () => {
      await closeServerAndDrainWriter(listener, spa, activeLease);
    };
    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        listener.off('error', onError);
        resolve();
      };
      const onError = (error: Error) => {
        listener.off('listening', onListening);
        reject(error);
      };
      listener.once('listening', onListening);
      listener.once('error', onError);
    });
    let shutdownStarted = false;
    const shutdown = () => {
      if (shutdownStarted) return;
      shutdownStarted = true;
      void closeServerAndDrainWriter(listener, spa, activeLease).then(
        () => cleanupDataRootSafe(),
        (error) => {
          console.error('FolioWeave E2E shutdown failed; writer lease remains held.', error);
          process.exitCode = 1;
        },
      );
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (error) {
    if (closeAfterStartupFailure) await closeAfterStartupFailure();
    else {
      if (closeSpaAfterStartupFailure) await closeSpaAfterStartupFailure().catch(() => undefined);
      if (lease) await lease.release();
    }
    throw error;
  }
}

async function start(): Promise<void> {
  const pilot = process.env.E2E_EMPTY_PILOT === '1';
  try {
    if (useViteDev) {
      await startViteDevMode(pilot);
    } else {
      await startProductionMode(pilot);
    }
  } catch (error) {
    cleanupDataRootSafe();
    throw error;
  }
}

void start().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
