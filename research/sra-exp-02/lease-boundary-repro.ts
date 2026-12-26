import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireLocalDataLease } from '../../src/server/local-backup.ts';
import { ProjectRepository } from '../../src/server/repository.ts';

const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-writer-lease-r52-'));
const dataRoot = path.join(root, 'data');
const projectsRoot = path.join(dataRoot, 'projects-v1');
const lease = await acquireLocalDataLease(dataRoot, { createRoot: true });

try {
  const first = new ProjectRepository(projectsRoot);
  const second = new ProjectRepository(projectsRoot);
  await first.ensureInitialized();
  await second.ensureInitialized();

  await assert.rejects(acquireLocalDataLease(dataRoot));

  const fromFirst = await first.createProject({ name: 'Writer A', publicationTitle: 'Synthetic A' });
  const fromSecond = await second.createProject({ name: 'Writer B', publicationTitle: 'Synthetic B' });
  const reopened = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
  await reopened.ensureInitialized();
  assert.equal(reopened.getProject(fromFirst.projectId), undefined);
  assert.ok(reopened.getProject(fromSecond.projectId));

  await lease.release();
  const afterRelease = await first.createProject({ name: 'Stale Writer', publicationTitle: 'Synthetic C' });
  const reopenedAfterRelease = new ProjectRepository(projectsRoot, undefined, { accessMode: 'read-only' });
  await reopenedAfterRelease.ensureInitialized();
  assert.ok(reopenedAfterRelease.getProject(afterRelease.projectId));
  assert.equal(reopenedAfterRelease.getProject(fromSecond.projectId), undefined);

  console.log('LEASE_EXCLUDES_SECOND_ACQUISITION_BUT_DOES_NOT_FENCE_REPOSITORY_INSTANCES');
  console.log('SAME_PROCESS_STALE_WRITER_LOSES_UPDATE: PASS');
  console.log('OLD_REPOSITORY_WRITES_AFTER_LEASE_RELEASE: PASS');
} finally {
  await lease.release().catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
