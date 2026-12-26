import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { attachSpaFrontend, createAppServer } from '../../server.ts';
import { LocalApprovalStore } from '../../src/server/approval-store.ts';
import { ProjectRepository } from '../../src/server/repository.ts';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../../packages/fixtures/src/index.ts';

export interface IsolatedAppServerOptions {
  port?: number;
  distDir?: string;
}

export interface IsolatedAppServer {
  baseURL: string;
  port: number;
  dataRoot: string;
  stop: () => Promise<void>;
}

export async function startIsolatedAppServer(options: IsolatedAppServerOptions = {}): Promise<IsolatedAppServer> {
  const distPath = path.resolve(options.distDir ?? path.join(process.cwd(), 'dist'));
  const indexHtmlPath = path.join(distPath, 'index.html');
  if (!existsSync(indexHtmlPath)) {
    throw new Error(
      `Compiled production bundle not found at ${indexHtmlPath}. Run "bun run build" before executing E2E tests.`
    );
  }

  const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-g2-e2e-'));
  let cleanedUp = false;
  const cleanupDataRoot = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    rmSync(dataRoot, { recursive: true, force: true });
  };
  process.once('exit', cleanupDataRoot);

  const requestedPort = options.port ?? 0;
  const server = http.createServer();

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind ephemeral 127.0.0.1 port for isolated E2E server.');
    }
    const port = address.port;
    const baseURL = `http://127.0.0.1:${port}`;

    const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
    const app = await createAppServer({
      projectRepository: repository,
      dataRoot,
      port,
      nativeDiscoveryEndpointOrigin: baseURL,
      pairingSecret: 'e2e-only-synthetic-local-pairing-secret-123456',
      nativeDiscoveryEnabled: true,
      approvalStore: new LocalApprovalStore(path.join(dataRoot, 'approvals-v1.json')),
    });

    // A clearly synthetic corpus exercises the safe Composer path without private files.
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

    const spa = await attachSpaFrontend(app, { mode: 'static', distPath });

    server.on('request', app);

    let stopPromise: Promise<void> | null = null;
    const stop = () => {
      if (stopPromise) return stopPromise;
      stopPromise = new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        server.closeAllConnections?.();
      })
        .then(() => spa.close())
        .finally(() => {
          process.off('exit', cleanupDataRoot);
          cleanupDataRoot();
        });
      return stopPromise;
    };

    return { baseURL, port, dataRoot, stop };
  } catch (error) {
    if (server.listening) {
      server.close();
      server.closeAllConnections?.();
    }
    process.off('exit', cleanupDataRoot);
    cleanupDataRoot();
    throw error;
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('isolated-app.ts') || process.argv[1].endsWith('isolated-app.js'));

if (isMain) {
  const envPort = process.env.E2E_PORT ? Number(process.env.E2E_PORT) : 0;
  void startIsolatedAppServer({ port: Number.isFinite(envPort) ? envPort : 0 })
    .then((instance) => {
      const shutdown = () => {
        void instance.stop().finally(() => {
          process.exit(0);
        });
      };
      process.once('SIGTERM', shutdown);
      process.once('SIGINT', shutdown);
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
