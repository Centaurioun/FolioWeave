import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { createAppServer } from '../server.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireProjectWriterLease, bindProjectRepository } from '../src/server/writer-authority.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

test('leased writer preserves the production projects-v1 manifest and blob layout across reopen', async (t) => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-writer-layout-'));
  t.after(async () => rm(dataRoot, { recursive: true, force: true }));
  const projectsRoot = path.join(dataRoot, 'projects-v1');
  const writer = await createLeasedTestProjectRepository(dataRoot);
  await writer.ensureInitialized();
  const project = await writer.createProject({ name: 'Layout check', publicationTitle: 'Synthetic Journal' });
  const bytes = await buildSyntheticDocxBuffer('simple-article');
  const result = await writer.ingestBuffer(project.projectId, 'source.docx', bytes, false);
  const manifestBeforeRestart = await readFile(path.join(projectsRoot, 'workspace-v1.json'));
  assert.deepEqual(writer.getFileBuffer(result.file.fileId), bytes);
  await releaseLeasedTestProjectRepository(writer);

  const reopened = await createLeasedTestProjectRepository(dataRoot);
  await reopened.ensureInitialized();
  assert.deepEqual(await readFile(path.join(projectsRoot, 'workspace-v1.json')), manifestBeforeRestart);
  assert.equal(reopened.getFile(result.file.fileId)?.projectId, project.projectId);
  assert.deepEqual(reopened.getFileBuffer(result.file.fileId), bytes);
});

test('leased writer rolls back in-memory state when manifest publication fails', async (t) => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-writer-rollback-'));
  t.after(async () => rm(dataRoot, { recursive: true, force: true }));
  let failManifestWrite = false;
  const repository = await createLeasedTestProjectRepository(dataRoot, {
    fault: (stage) => {
      if (stage === 'manifest-write' && failManifestWrite) throw new Error('injected manifest write failure');
    },
  });
  await repository.ensureInitialized();
  const originalManifest = await readFile(path.join(dataRoot, 'projects-v1', 'workspace-v1.json'));
  failManifestWrite = true;
  await assert.rejects(
    () => repository.createProject({ name: 'Must roll back', publicationTitle: 'Synthetic Journal' }),
    /injected manifest write failure/,
  );
  assert.equal(repository.listProjects().some((item) => item.name === 'Must roll back'), false);
  assert.deepEqual(await readFile(path.join(dataRoot, 'projects-v1', 'workspace-v1.json')), originalManifest);
});

test('leased writer fail-stops later writes after uncertain directory publication', async (t) => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-writer-uncertain-'));
  t.after(async () => rm(dataRoot, { recursive: true, force: true }));
  let failDirectorySync = false;
  const repository = await createLeasedTestProjectRepository(dataRoot, {
    fault: (stage) => {
      if (stage === 'manifest-directory-fsync' && failDirectorySync) throw new Error('injected directory fsync');
    },
  });
  await repository.ensureInitialized();
  failDirectorySync = true;
  await assert.rejects(
    () => repository.createProject({ name: 'Uncertain write', publicationTitle: 'Synthetic Journal' }),
    /injected directory fsync/,
  );
  assert.equal(repository.listProjects().some((item) => item.name === 'Uncertain write'), false);
  await assert.rejects(
    () => repository.createProject({ name: 'Blocked write', publicationTitle: 'Synthetic Journal' }),
    /PERSISTENCE_STATE_UNCERTAIN/,
  );
});

test('writer drain keeps blob, temp-manifest, cleanup, and publication outcomes under the lease', async (t) => {
  const cases = [
    { name: 'blob persisted, manifest temp not created', failAt: 'manifest-write', expectsPublishedFile: false, expectsBlob: false, expectsTempAtFault: false },
    { name: 'manifest temp cleaned before rename', failAt: 'manifest-rename', expectsPublishedFile: false, expectsBlob: false, expectsTempAtFault: true },
    { name: 'cleanup failure retains the orphan blob', failAt: 'blob-cleanup', expectsPublishedFile: false, expectsBlob: true, expectsTempAtFault: false },
    { name: 'uncertain post-rename publication retains its blob', failAt: 'manifest-directory-fsync', expectsPublishedFile: true, expectsBlob: true, expectsTempAtFault: false },
  ] as const;

  for (const scenario of cases) await t.test(scenario.name, async (subtest) => {
    const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-writer-drain-side-effects-'));
    subtest.after(async () => rm(dataRoot, { recursive: true, force: true }));
    const projectsRoot = path.join(dataRoot, 'projects-v1');
    const lockPath = path.join(path.dirname(dataRoot), `.${path.basename(dataRoot)}.folioweave-active.lock`);
    let lease: Awaited<ReturnType<typeof acquireProjectWriterLease>>;
    let armed = false;
    let lockRetainedAtFault = false;
    let tempPresentAtFault = false;
    let blobPresentAtFault = false;
    const repository = new ProjectRepository(path.join(projectsRoot), (stage) => {
      if (!armed) return;
      const shouldFail = stage === scenario.failAt || (scenario.failAt === 'blob-cleanup' && stage === 'manifest-write');
      if (!shouldFail) return;
      lease.releaseSync();
      lockRetainedAtFault ||= existsSync(lockPath);
      tempPresentAtFault ||= readdirSync(projectsRoot).some((entry) => entry.startsWith('.workspace-') && entry.endsWith('.tmp'));
      blobPresentAtFault ||= readdirSync(path.join(projectsRoot, 'source-bytes')).some((entry) => entry.endsWith('.blob'));
      throw new Error(`injected ${stage}`);
    });
    lease = await acquireProjectWriterLease(dataRoot, { createRoot: true, adjustRootPermissions: false });
    bindProjectRepository(lease, repository);
    await repository.ensureInitialized();
    const project = repository.listProjects()[0]!;
    const before = JSON.parse(await readFile(path.join(projectsRoot, 'workspace-v1.json'), 'utf8')) as { files: Array<{ fileId: string }> };
    const beforeBlobCount = (await readdir(path.join(projectsRoot, 'source-bytes'))).filter((entry) => entry.endsWith('.blob')).length;
    armed = true;
    await assert.rejects(
      repository.ingestBuffer(project.projectId, `side-effect-${scenario.name}.docx`, await buildSyntheticDocxBuffer('simple-article'), false),
      /injected/,
    );

    assert.equal(lockRetainedAtFault, true, 'releaseSync must retain the lock while the admitted ingestion owns its scope');
    assert.equal(tempPresentAtFault, scenario.expectsTempAtFault);
    assert.equal(blobPresentAtFault, true);
    assert.equal(existsSync(lockPath), false, 'the lease finalizer releases the lock only after ingestion settles');
    const after = JSON.parse(await readFile(path.join(projectsRoot, 'workspace-v1.json'), 'utf8')) as { files: Array<{ fileId: string }> };
    const addedFileIds = after.files.filter((file) => !before.files.some((old) => old.fileId === file.fileId));
    assert.equal(addedFileIds.length > 0, scenario.expectsPublishedFile);
    const sourceBlobs = (await readdir(path.join(projectsRoot, 'source-bytes'))).filter((entry) => entry.endsWith('.blob'));
    assert.equal(sourceBlobs.length > beforeBlobCount, scenario.expectsBlob);
    assert.equal((await readdir(projectsRoot)).some((entry) => entry.startsWith('.workspace-') && entry.endsWith('.tmp')), false);
  });
});

test('leased writer supports application startup with project data under the configured data root', async (t) => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'fw-writer-server-startup-'));
  t.after(async () => rm(dataRoot, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const app = await createAppServer({ dataRoot, projectRepository: repository });
  assert.equal(typeof app.locals.localApiToken, 'string');
  assert.equal(repository.isReadOnly, false);
});
