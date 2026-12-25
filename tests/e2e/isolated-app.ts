import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createAppServer } from '../../server.ts';
import { LocalApprovalStore } from '../../src/server/approval-store.ts';
import { ProjectRepository } from '../../src/server/repository.ts';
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
  const distPath = path.resolve(process.cwd(), 'dist');
  const distIndexPath = path.join(distPath, 'index.html');
  if (!useViteDev && !existsSync(distIndexPath)) {
    throw new Error(
      `Production frontend build not found at ${distIndexPath}. Run "bun run build" before "bun run e2e", or set E2E_USE_VITE_DEV=1 for local Vite dev debugging.`,
    );
  }

  const app = await createAppServer({
    projectRepository: repository,
    dataRoot,
    nativeDiscoveryEndpointOrigin: `http://127.0.0.1:${port}`,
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

  let closeFrontend: (() => Promise<void>) | undefined;
  if (useViteDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({ server: { middlewareMode: true, hmr: false }, appType: 'spa' });
    app.use(vite.middlewares);
    closeFrontend = () => vite.close();
  } else {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(distIndexPath);
    });
  }

  const listener = app.listen(port, '127.0.0.1');

  const shutdown = () => {
    listener.close(() => {
      const cleanup = () => rmSync(dataRoot, { recursive: true, force: true });
      if (closeFrontend) {
        void closeFrontend().finally(cleanup);
      } else {
        cleanup();
      }
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void start().catch((error) => {
  rmSync(dataRoot, { recursive: true, force: true });
  console.error(error);
  process.exitCode = 1;
});
