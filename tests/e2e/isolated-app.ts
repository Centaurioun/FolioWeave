import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { build as buildEsbuild } from 'esbuild';
import { proposalBaseline } from '../../src/server/agent-proposal-actions.ts';
import { enqueueProposal } from '../../src/server/agent-proposal-store.ts';
import os from 'node:os';
import path from 'node:path';
import { attachSpaFrontend, createAppServer } from '../../server.ts';
import { LocalApprovalStore } from '../../src/server/approval-store.ts';
import { closeServerAndDrainWriter } from '../../src/server/graceful-shutdown.ts';
import { ProjectRepository } from '../../src/server/repository.ts';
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

let composerContextHarnessBundlePromise: Promise<string> | null = null;

function getComposerContextHarnessBundle(): Promise<string> {
  if (!composerContextHarnessBundlePromise) {
    composerContextHarnessBundlePromise = buildEsbuild({
      entryPoints: [path.resolve('tests/e2e/composer-context-harness.tsx')],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      jsx: 'automatic',
      write: false,
      define: {
        'process.env.NODE_ENV': '"production"',
      },
    })
      .then((result) => {
        const output = result.outputFiles?.[0]?.text;
        if (!output) {
          throw new Error('Failed to bundle tests/e2e/composer-context-harness.tsx for E2E static server.');
        }
        return output;
      })
      .catch((error) => {
        composerContextHarnessBundlePromise = null;
        throw error;
      });
  }
  return composerContextHarnessBundlePromise;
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

  const requestedPort = options.port ?? 0;
  const server = http.createServer();
  let lease: Awaited<ReturnType<typeof acquireProjectWriterLease>> | undefined;
  let closeAfterStartupFailure: (() => Promise<void>) | undefined;
  let closeSpaAfterStartupFailure: (() => Promise<void>) | undefined;

  try {
    lease = await acquireProjectWriterLease(dataRoot, { createRoot: false, adjustRootPermissions: false });
    const activeLease = lease;
    const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
    bindProjectRepository(activeLease, repository);
    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      server.once('listening', onListening);
      server.once('error', onError);
      server.listen(requestedPort, '127.0.0.1');
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind ephemeral 127.0.0.1 port for isolated E2E server.');
    }
    const port = address.port;
    const baseURL = `http://127.0.0.1:${port}`;

    const pilot = process.env.E2E_EMPTY_PILOT === '1';
    if (pilot) process.env.FOLIOWEAVE_AGENT_PROPOSALS = '1';
    const app = await createAppServer({
      projectRepository: repository,
      dataRoot,
      port,
      nativeDiscoveryEndpointOrigin: baseURL,
      pairingSecret: 'e2e-only-synthetic-local-pairing-secret-123456',
      nativeDiscoveryEnabled: true,
      approvalStore: new LocalApprovalStore(path.join(dataRoot, 'approvals-v1.json')),
    });
    app.get('/tests/e2e/composer-context-harness.html', (_request, response) => {
      const html = readFileSync(path.resolve('tests/e2e/composer-context-harness.html'), 'utf8');
      const token = app.locals.localApiToken as string;
      response.type('html').send(html.replace('<head>', `<head><meta name="folioweave-local-token" content="${token}" />`));
    });
    app.get('/tests/e2e/composer-context-harness.tsx', (_request, response, next) => {
      void getComposerContextHarnessBundle()
        .then((code) => {
          response.type('application/javascript').send(code);
        })
        .catch(next);
    });

    // A clearly synthetic corpus exercises the safe Composer path without private files.
    if (pilot) {
      const action = {kind: 'create_project' as const, name: 'Synthetic pilot', publicationTitle: 'Test edition'};
      await enqueueProposal(dataRoot, {version: 1, created: Date.now(), requestKey: randomUUID(),
        before: proposalBaseline(repository, action), action});
    } else await withProjectWriterOperation(repository, async () => {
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

    const spa = await attachSpaFrontend(app, { mode: 'static', distPath });
    closeSpaAfterStartupFailure = () => spa.close();
    closeAfterStartupFailure = async () => {
      await closeServerAndDrainWriter(server, spa, activeLease);
    };

    server.on('request', app);

    let stopPromise: Promise<void> | null = null;
    const stop = () => {
      if (stopPromise) return stopPromise;
      stopPromise = closeServerAndDrainWriter(server, spa, activeLease).then(() => {
        cleanupDataRoot();
      });
      return stopPromise;
    };

    return { baseURL, port, dataRoot, stop };
  } catch (error) {
    try {
      if (closeAfterStartupFailure) {
        await closeAfterStartupFailure();
      } else {
        if (server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.close((closeError) => {
              if (!closeError || ((closeError as NodeJS.ErrnoException).code === 'ERR_SERVER_NOT_RUNNING' && !server.listening)) {
                resolve();
                return;
              }
              reject(closeError);
            });
          });
        }
        if (closeSpaAfterStartupFailure) {
          try {
            await closeSpaAfterStartupFailure();
          } catch (spaError) {
            console.error('FolioWeave E2E startup cleanup could not close the SPA server.', spaError);
          }
        }
        if (lease) {
          await lease.release();
        }
      }
    } catch (cleanupError) {
      console.error('FolioWeave E2E startup failed and writer cleanup also failed; data root preserved.', {
        startupError: error,
        cleanupError,
      });
      throw error;
    }
    try {
      cleanupDataRoot();
    } catch (cleanupError) {
      console.error('FolioWeave E2E startup failed and data-root cleanup also failed.', {
        startupError: error,
        cleanupError,
      });
    }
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
      let shutdownStarted = false;
      const shutdown = () => {
        if (shutdownStarted) return;
        shutdownStarted = true;
        void instance.stop().catch((error) => {
          console.error('FolioWeave E2E shutdown failed; writer lease remains held.', error);
          process.exitCode = 1;
        });
      };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
