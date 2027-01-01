import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { initializeAutoModeAuthority, resolveDefaultExecutionAuthorityRoot } from '../r01/server-startup-helpers.ts';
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
  acquireProjectWriterLease,
  tryAcquireProjectWriterLease,
} from '../src/server/writer-authority.ts';
import { runSetup } from '../tools/setup-cli.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function snapshotTree(dir: string, prefix = ''): Promise<Map<string, string>> {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  const result = new Map<string, string>();
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.set(rel, 'dir');
      for (const [k, v] of await snapshotTree(full, rel)) result.set(k, v);
    } else {
      const digest = createHash('sha256').update(await readFile(full)).digest('hex');
      result.set(rel, `file:${digest}`);
    }
  }
  return result;
}

async function createQuarantinedRestoredRoot(t: test.TestContext, prefix: string) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  await mkdir(sourceRoot, { mode: 0o700 });

  const repo = await createLeasedTestProjectRepository(sourceRoot);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Quarantined Issue', publicationTitle: 'Folio Review' });
  const docx = await buildSyntheticDocxBuffer('simple-article');
  await repo.ingestBuffer(project.projectId, 'article.docx', docx, false);
  await releaseLeasedTestProjectRepository(repo);

  const artifacts = new LocalArtifactStore(path.join(sourceRoot, 'artifacts-v1'));
  await artifacts.load();
  await artifacts.putSource({ projectId: project.projectId, bytes: docx });

  const jobs = new NativeJobStore(path.join(sourceRoot, 'native-jobs-v1'));
  await jobs.load();

  const bundleDir = path.join(root, 'bundle');
  await createApplicationBackup(sourceRoot, bundleDir);
  const restoredRoot = path.join(root, 'restored');
  await restoreApplicationBackup(bundleDir, restoredRoot);
  return { root, restoredRoot, project };
}

async function listStdioToolsOnRoot(root: string, env: Record<string, string>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const started = await startStdioMcpServer({
    env: { FOLIOWEAVE_DATA_DIR: root, ...env },
    transport: serverTransport,
  });
  const client = new Client({ name: 'quarantine-stdio-test', version: '1.0.0' });
  await client.connect(clientTransport);
  try {
    const listed = await client.listTools();
    const projectsReply = await client.callTool({ name: 'list_projects', arguments: {} });
    const projectsText = (projectsReply.content as Array<{ text: string }>)[0]!.text;
    return { tools: listed.tools, projectsText };
  } finally {
    await client.close();
    await started.server.close();
  }
}

test('writer leases fail closed with RESTORE_REPROVISION_REQUIRED on quarantined roots and leave zero mutations', async (t) => {
  const { restoredRoot } = await createQuarantinedRestoredRoot(t, 'fw-q-lease-');
  const before = await snapshotTree(restoredRoot);

  await assert.rejects(
    acquireProjectWriterLease(restoredRoot, { createRoot: false, adjustRootPermissions: true }),
    /RESTORE_REPROVISION_REQUIRED[\s\S]*tools\/local-backup\.ts reprovision-restored/,
  );
  await assert.rejects(
    tryAcquireProjectWriterLease(restoredRoot, { createRoot: false }),
    /RESTORE_REPROVISION_REQUIRED[\s\S]*tools\/local-backup\.ts reprovision-restored/,
  );

  const after = await snapshotTree(restoredRoot);
  assert.deepEqual(after, before);
});

test('initializeAutoModeAuthority refuses provisioning on quarantined root even when restoreQuarantine is omitted', async (t) => {
  const { restoredRoot } = await createQuarantinedRestoredRoot(t, 'fw-q-auto-auth-');
  const before = await snapshotTree(restoredRoot);
  const repository = new ProjectRepository(path.join(restoredRoot, 'projects-v1'));

  const key = await initializeAutoModeAuthority({
    dataRoot: restoredRoot,
    executionAuthorityRoot: resolveDefaultExecutionAuthorityRoot(restoredRoot),
    explicitAuthorityRoot: false,
    automaticLocal: true,
    readOnly: false,
    repository,
  });

  assert.equal(key, undefined);
  assert.deepEqual(await snapshotTree(restoredRoot), before);
});

test('executeStandaloneAutoDraft and setup-cli fail closed on quarantined root and preserve clean reprovisioning', async (t) => {
  const { root, restoredRoot } = await createQuarantinedRestoredRoot(t, 'fw-q-nonhttp-');
  const before = await snapshotTree(restoredRoot);

  await assert.rejects(
    executeStandaloneAutoDraft(restoredRoot, 'req-quarantine-1', { FOLIOWEAVE_LOCAL_MODE: 'auto' }),
    /RESTORE_REPROVISION_REQUIRED/,
  );

  const fakeHome = path.join(root, 'home');
  await mkdir(fakeHome, { mode: 0o700 });
  await assert.rejects(
    runSetup({
      command: 'setup',
      homeDir: fakeHome,
      dataDir: restoredRoot,
      mode: 'auto',
      modeExplicit: true,
      clients: ['none'],
      withSample: true,
      installSkills: false,
      skipBuild: true,
      dryRun: false,
      fix: false,
      json: true,
      removeMcp: false,
      removeSkills: false,
      purgeWorkspace: false,
      confirmDeleteWorkspace: false,
    }),
    /RESTORE_REPROVISION_REQUIRED/,
  );

  assert.deepEqual(await snapshotTree(restoredRoot), before);

  const reprovision = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: true });
  assert.equal(reprovision.markerRemoved, true);
  await assert.rejects(lstat(path.join(restoredRoot, 'application-restore-state-v1.json')), { code: 'ENOENT' });

  const postLease = await acquireProjectWriterLease(restoredRoot, { createRoot: false });
  await postLease.release();
});

test('startStdioMcpServer enforces strict read-only tools on quarantined roots even with proposals or auto mode', async (t) => {
  const { restoredRoot, project } = await createQuarantinedRestoredRoot(t, 'fw-q-stdio-');
  const before = await snapshotTree(restoredRoot);

  const envCases: Array<Record<string, string>> = [
    { FOLIOWEAVE_AGENT_PROPOSALS: '1' },
    { FOLIOWEAVE_LOCAL_MODE: 'auto' },
  ];
  for (const env of envCases) {
    const { tools, projectsText } = await listStdioToolsOnRoot(restoredRoot, env);
    assert.ok(tools.length > 0);
    assert.ok(projectsText.includes(project.projectId));
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, `expected read-only tool, got ${tool.name}`);
      assert.notEqual(tool.annotations?.destructiveHint, true, `unexpected destructive tool ${tool.name}`);
    }
    const toolNames = new Set(tools.map((tool) => tool.name));
    assert.equal(toolNames.has('propose_project'), false);
    assert.equal(toolNames.has('propose_design_profile'), false);
  }

  assert.deepEqual(await snapshotTree(restoredRoot), before);

  const reprovision = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: true });
  assert.equal(reprovision.markerRemoved, true);
});

test('tryAcquireProjectWriterLease propagates corrupt restore marker errors instead of returning lock-unavailable', async (t) => {
  const { restoredRoot } = await createQuarantinedRestoredRoot(t, 'fw-q-corrupt-');
  await writeFile(path.join(restoredRoot, 'application-restore-state-v1.json'), '{not-json', { mode: 0o600 });

  await assert.rejects(
    tryAcquireProjectWriterLease(restoredRoot, { createRoot: false }),
    /Restored application authorization marker is corrupt/,
  );
});
