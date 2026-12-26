import { mkdtempSync, rmSync } from 'node:fs';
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

const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'folioweave-g2-e2e-'));
const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
const port = Number(process.env.E2E_PORT);

async function start() {
  const lease = await acquireProjectWriterLease(dataRoot, { createRoot: false, adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
  bindProjectRepository(lease, repository);
  try {
    const app = await createAppServer({
      projectRepository: repository,
      dataRoot,
      port,
      nativeDiscoveryEndpointOrigin: `http://127.0.0.1:${port}`,
      pairingSecret: 'e2e-only-synthetic-local-pairing-secret-123456',
      nativeDiscoveryEnabled: true,
      approvalStore: new LocalApprovalStore(path.join(dataRoot, 'approvals-v1.json')),
    });

    // A clearly synthetic corpus exercises the safe Composer path without private files.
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

    const spa = await attachSpaFrontend(app, { mode: 'vite', hmr: false });
    const listener = app.listen(port, '127.0.0.1');
    let shutdownStarted = false;
    const shutdown = () => {
      if (shutdownStarted) return;
      shutdownStarted = true;
      void closeServerAndDrainWriter(listener, spa, lease).then(() => {
        rmSync(dataRoot, { recursive: true, force: true });
      }, (error) => {
        console.error('FolioWeave E2E shutdown failed; writer lease remains held.', error);
        process.exitCode = 1;
      });
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  } catch (error) {
    await lease.release();
    rmSync(dataRoot, { recursive: true, force: true });
    throw error;
  }
}

void start().catch((error) => {
  rmSync(dataRoot, { recursive: true, force: true });
  console.error(error);
  process.exitCode = 1;
});
