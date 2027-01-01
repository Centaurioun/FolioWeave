import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachSpaFrontend, createAppServer } from '../../server.ts';
import { proposalBaseline } from '../../src/server/agent-proposal-actions.ts';
import { enqueueProposal } from '../../src/server/agent-proposal-store.ts';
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

const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-g2-e2e-'));
const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
const port = Number(process.env.E2E_PORT);
const useViteDev = process.env.E2E_USE_VITE_DEV === '1';

async function start() {
  let lease: Awaited<ReturnType<typeof acquireProjectWriterLease>> | undefined;
  let closeAfterStartupFailure: (() => Promise<void>) | undefined;
  let closeSpaAfterStartupFailure: (() => Promise<void>) | undefined;
  try {
    const distPath = path.resolve(process.cwd(), 'dist');
    const distIndexPath = path.join(distPath, 'index.html');
    if (!useViteDev && !existsSync(distIndexPath)) {
      throw new Error(
        `Production frontend build not found at ${distIndexPath}. Run "bun run build" before "bun run e2e", or set E2E_USE_VITE_DEV=1 for local Vite dev debugging.`,
      );
    }

    lease = await acquireProjectWriterLease(dataRoot, { createRoot: false, adjustRootPermissions: false });
    const activeLease = lease;
    const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
    bindProjectRepository(activeLease, repository);
    const pilot = process.env.E2E_EMPTY_PILOT === '1';
    if (pilot) process.env.FOLIOWEAVE_AGENT_PROPOSALS = '1';
    const app = await createAppServer({
      projectRepository: repository,
      dataRoot,
      port,
      nativeDiscoveryEndpointOrigin: `http://127.0.0.1:${port}`,
      pairingSecret: 'e2e-only-synthetic-local-pairing-secret-123456',
      nativeDiscoveryEnabled: true,
      approvalStore: new LocalApprovalStore(path.join(dataRoot, 'approvals-v1.json')),
    });
    app.get('/tests/e2e/composer-context-harness.html', (_request, response) => {
      const html = readFileSync(path.resolve('tests/e2e/composer-context-harness.html'), 'utf8');
      const token = app.locals.localApiToken as string;
      response.type('html').send(html.replace('<head>', `<head><meta name="folioweave-local-token" content="${token}" />`));
    });
    if (!useViteDev) {
      let cachedComposerHarnessJs: Promise<string> | undefined;
      app.get('/tests/e2e/composer-context-harness.tsx', async (_request, response, next) => {
        try {
          cachedComposerHarnessJs ??= import('esbuild').then(async ({ build }) => {
            const result = await build({
              entryPoints: [path.resolve('tests/e2e/composer-context-harness.tsx')],
              bundle: true,
              format: 'esm',
              platform: 'browser',
              jsx: 'automatic',
              write: false,
              define: { 'process.env.NODE_ENV': '"production"' },
            });
            const output = result.outputFiles?.[0]?.text;
            if (!output) {
              throw new Error('esbuild produced no output for composer-context-harness.tsx');
            }
            return output;
          });
          const js = await cachedComposerHarnessJs;
          response.type('application/javascript').send(js);
        } catch (error) {
          cachedComposerHarnessJs = undefined;
          next(error);
        }
      });
    }

    // A clearly synthetic corpus exercises the safe Composer path without private files.
    if (pilot) {
      const action = {kind: 'create_project' as const, name: 'Synthetic pilot', publicationTitle: 'Test edition'};
      await enqueueProposal(dataRoot, {version: 1, created: Date.now(), requestKey: randomUUID(),
        before: proposalBaseline(repository, action), action}, { mode: 'explicit-unfenced', reason: 'unit-test' });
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

    const spa = useViteDev
      ? await attachSpaFrontend(app, { mode: 'vite', hmr: false })
      : await attachSpaFrontend(app, { mode: 'static', distPath });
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
      void closeServerAndDrainWriter(listener, spa, activeLease).then(() => {
        try {
          rmSync(dataRoot, { recursive: true, force: true });
        } catch (error) {
          console.error('FolioWeave E2E data-root cleanup failed after writer drain.', error);
          process.exitCode = 1;
        }
      }, (error) => {
        console.error('FolioWeave E2E shutdown failed; writer lease remains held.', error);
        process.exitCode = 1;
      });
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (error) {
    try {
      if (closeAfterStartupFailure) await closeAfterStartupFailure();
      else {
        if (closeSpaAfterStartupFailure) {
          try {
            await closeSpaAfterStartupFailure();
          } catch (spaError) {
            console.error('FolioWeave E2E startup cleanup could not close the SPA server.', spaError);
          }
        }
        if (lease) await lease.release();
      }
    } catch (cleanupError) {
      console.error('FolioWeave E2E startup failed and writer cleanup also failed; data root preserved.', {
        startupError: error,
        cleanupError,
      });
      process.exitCode = 1;
      return;
    }
    try {
      rmSync(dataRoot, { recursive: true, force: true });
    } catch (cleanupError) {
      console.error('FolioWeave E2E startup failed and data-root cleanup also failed.', {
        startupError: error,
        cleanupError,
      });
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

void start().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
