import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  initializeAutoModeAuthority,
  initializeBoundServerStores,
  resolveDefaultExecutionAuthorityRoot,
  verifyNonQuarantinedWorkspaceCapability,
  type VerifiedNonQuarantinedWorkspaceCapability,
} from '../r01/server-startup-helpers.ts';
import { createAppServer } from '../server.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import {
  completeRestoreReprovision,
  createApplicationBackup,
  restoreApplicationBackup,
} from '../src/server/local-backup.ts';
import { executeStandaloneAutoDraft } from '../src/server/mcp/standalone-auto-writer.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  openReadOnlyWorkspace,
  openWorkspaceAccess,
  openWritableWorkspace,
} from '../src/server/workspace-access.ts';
import { runSetup, type SetupCliOptions } from '../tools/setup-cli.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

async function snapshotDirectoryTree(rootDir: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function walk(currentDir: string): Promise<void> {
    const entries = (await readdir(currentDir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath);
      if (entry.isDirectory()) {
        result[relPath] = 'dir';
        await walk(fullPath);
      } else if (entry.isFile()) {
        const bytes = await readFile(fullPath);
        const hash = createHash('sha256').update(bytes).digest('hex');
        result[relPath] = `file:${bytes.length}:${hash}`;
      } else {
        const info = await stat(fullPath);
        result[relPath] = `other:${info.mode}`;
      }
    }
  }
  await walk(rootDir);
  return result;
}

async function createQuarantinedRestoredRoot(t: { after: (fn: () => Promise<void> | void) => void }) {
  const baseDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-ws-access-')));
  t.after(() => rm(baseDir, { recursive: true, force: true }));

  const sourceRoot = path.join(baseDir, 'source');
  await mkdir(sourceRoot, { mode: 0o700 });
  const repo = await createLeasedTestProjectRepository(sourceRoot);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Quarantine Capability Test', publicationTitle: 'Folio' });
  const docx = await buildSyntheticDocxBuffer('simple-article');
  await repo.ingestBuffer(project.projectId, 'article.docx', docx, false);
  await releaseLeasedTestProjectRepository(repo);

  const artifacts = new LocalArtifactStore(path.join(sourceRoot, 'artifacts-v1'));
  await artifacts.load();
  await artifacts.putSource({ projectId: project.projectId, bytes: docx });

  const jobs = new NativeJobStore(path.join(sourceRoot, 'native-jobs-v1'));
  await jobs.load();

  const bundleDir = path.join(baseDir, 'bundle');
  await createApplicationBackup(sourceRoot, bundleDir);

  const restoredRoot = path.join(baseDir, 'restored');
  await restoreApplicationBackup(bundleDir, restoredRoot);
  await chmod(restoredRoot, 0o700);
  return { baseDir, restoredRoot, project };
}

function buildSetupOptions(homeDir: string, dataDir: string): SetupCliOptions {
  return {
    command: 'setup',
    json: true,
    dryRun: false,
    fix: false,
    withSample: true,
    skipBuild: true,
    installSkills: false,
    removeMcp: false,
    removeSkills: false,
    purgeWorkspace: false,
    confirmDeleteWorkspace: false,
    mode: 'auto',
    modeExplicit: true,
    clients: ['none'],
    dataDir,
    homeDir,
  };
}

test('openWritableWorkspace refuses quarantined roots with zero disk writes while openReadOnlyWorkspace exposes quarantine state', async (t) => {
  const { restoredRoot, project } = await createQuarantinedRestoredRoot(t);
  const before = await snapshotDirectoryTree(restoredRoot);

  await assert.rejects(
    openWritableWorkspace({ dataRoot: restoredRoot, initializeStores: true }),
    /RESTORE_REPROVISION_REQUIRED/,
  );
  await assert.rejects(
    openWorkspaceAccess({ mode: 'read-write', dataRoot: restoredRoot, initializeStores: true }),
    /RESTORE_REPROVISION_REQUIRED/,
  );

  assert.deepEqual(await snapshotDirectoryTree(restoredRoot), before);

  const roHandle = await openReadOnlyWorkspace(restoredRoot);
  assert.equal(roHandle.mode, 'read-only');
  assert.equal(roHandle.restoreQuarantine, true);
  assert.equal(roHandle.quarantine.quarantined, true);
  assert.ok(roHandle.repository.listProjects().some((item) => item.projectId === project.projectId));

  const dispatchedRo = await openWorkspaceAccess({ mode: 'read-only', dataRoot: restoredRoot });
  assert.equal(dispatchedRo.restoreQuarantine, true);
  assert.deepEqual(await snapshotDirectoryTree(restoredRoot), before);
});

test('initializeAutoModeAuthority and initializeBoundServerStores reject missing, forged, or mismatched capabilities when readOnly is false', async (t) => {
  const { baseDir, restoredRoot } = await createQuarantinedRestoredRoot(t);
  const cleanRoot = path.join(baseDir, 'clean');
  await mkdir(cleanRoot, { mode: 0o700 });
  const otherRoot = path.join(baseDir, 'other');
  await mkdir(otherRoot, { mode: 0o700 });

  const cleanRepo = await createLeasedTestProjectRepository(cleanRoot);
  t.after(() => releaseLeasedTestProjectRepository(cleanRepo));
  await cleanRepo.ensureInitialized();

  const forgedCapability = { dataRoot: cleanRoot } as unknown as VerifiedNonQuarantinedWorkspaceCapability;
  const mismatchedCapability = verifyNonQuarantinedWorkspaceCapability(otherRoot);
  const authorityRoot = resolveDefaultExecutionAuthorityRoot(cleanRoot);

  await assert.rejects(
    initializeAutoModeAuthority({
      dataRoot: cleanRoot,
      executionAuthorityRoot: authorityRoot,
      explicitAuthorityRoot: false,
      automaticLocal: true,
      readOnly: false,
      workspaceCapability: forgedCapability,
      repository: cleanRepo,
    }),
    /WORKSPACE_QUARANTINE_CAPABILITY_REQUIRED/,
  );

  await assert.rejects(
    initializeBoundServerStores({
      dataRoot: cleanRoot,
      readOnly: false,
      workspaceCapability: mismatchedCapability,
      repository: cleanRepo,
    }),
    /WORKSPACE_QUARANTINE_CAPABILITY_REQUIRED/,
  );

  // Explicit readOnly: true remains allowed on quarantined roots without a write capability.
  const roRepo = new ProjectRepository(path.join(restoredRoot, 'projects-v1'), undefined, {
    accessMode: 'read-only',
  });
  const roStores = await initializeBoundServerStores({
    dataRoot: restoredRoot,
    readOnly: true,
    repository: roRepo,
  });
  assert.ok(roStores.jobStore);
  assert.ok(roStores.artifactStore);
});

test('startStdioMcpServer disables writable tools on quarantined roots while preserving read-only inspection', async (t) => {
  const { restoredRoot, project } = await createQuarantinedRestoredRoot(t);
  const before = await snapshotDirectoryTree(restoredRoot);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const started = await startStdioMcpServer({
    env: {
      FOLIOWEAVE_DATA_DIR: restoredRoot,
      FOLIOWEAVE_LOCAL_MODE: 'auto',
      FOLIOWEAVE_AGENT_PROPOSALS: '1',
    },
    transport: serverTransport,
  });
  t.after(async () => {
    await started.server.close();
  });

  assert.equal(started.restoreQuarantine, true);

  const client = new Client({ name: 'quarantine-test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close();
  });

  const { tools } = await client.listTools();
  const toolNames = tools.map((tool) => tool.name);
  assert.ok(toolNames.includes('list_projects'));
  assert.ok(toolNames.includes('get_project_overview'));
  assert.equal(toolNames.some((name) => name.startsWith('propose_')), false);
  assert.equal(toolNames.includes('save_publication_profile'), false);

  const listResult = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.equal(listResult.isError ?? false, false);
  const textContent = (listResult.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
  assert.ok(textContent.includes(project.projectId));

  assert.deepEqual(await snapshotDirectoryTree(restoredRoot), before);
});

test('all entrypoints fail closed on quarantined roots with zero mutations and completeRestoreReprovision succeeds cleanly afterward', async (t) => {
  const { baseDir, restoredRoot } = await createQuarantinedRestoredRoot(t);
  const before = await snapshotDirectoryTree(restoredRoot);

  // 1. Standalone auto-writer fails closed
  await assert.rejects(
    executeStandaloneAutoDraft(restoredRoot, '00000000-0000-4000-8000-000000000001', {
      FOLIOWEAVE_LOCAL_MODE: 'auto',
    }),
    /RESTORE_REPROVISION_REQUIRED/,
  );

  // 2. Setup CLI fails closed
  const fakeHome = path.join(baseDir, 'home');
  await mkdir(fakeHome, { mode: 0o700 });
  await assert.rejects(
    runSetup(buildSetupOptions(fakeHome, restoredRoot)),
    /RESTORE_REPROVISION_REQUIRED/,
  );

  // 3. HTTP createAppServer in read-write mode fails closed
  const rwRepo = await createLeasedTestProjectRepository(restoredRoot);
  try {
    await assert.rejects(
      createAppServer({
        dataRoot: restoredRoot,
        projectRepository: rwRepo,
        automaticLocal: true,
      }),
      /RESTORE_REPROVISION_REQUIRED/,
    );
  } finally {
    await releaseLeasedTestProjectRepository(rwRepo);
  }

  // Zero mutations to restored root across all rejected write attempts
  assert.deepEqual(await snapshotDirectoryTree(restoredRoot), before);

  // 4. Offline reprovision completes cleanly
  const reprovision = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: true });
  assert.equal(reprovision.markerRemoved, true);

  // 5. Writable workspace open succeeds after reprovision
  const writable = await openWritableWorkspace({
    dataRoot: restoredRoot,
    initializeAuthority: { automaticLocal: true, explicitAuthorityRoot: false },
    initializeStores: true,
  });
  try {
    assert.equal(writable.mode, 'read-write');
    assert.equal(writable.restoreQuarantine, false);
    assert.ok(writable.stores?.artifactStore);
  } finally {
    await writable.release();
  }
});
