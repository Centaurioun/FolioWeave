import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, lstatSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createRepositoryReadSnapshotSource } from '../src/server/mcp/read-repository-projection.ts';
import { READ_SCHEMA_VERSION, type ReadBinding, type ReadIdentity } from '../src/server/mcp/read-contract.ts';

const binding: ReadBinding = {
  workspaceId: 'workspace-1', serviceId: 'service-1', runtimeVersion: 'runtime-1',
  schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'generation-1',
};

function tree(root: string): unknown[] {
  if (!existsSync(root)) return [];
  const entries: unknown[] = [];
  function visit(dir: string) {
    for (const name of readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const stat = lstatSync(file);
      const relative = path.relative(root, file);
      entries.push({
        relative, mode: stat.mode, mtimeMs: stat.mtimeMs,
        digest: stat.isFile() ? createHash('sha256').update(readFileSync(file)).digest('hex') : null,
      });
      if (stat.isDirectory()) visit(file);
    }
  }
  visit(root);
  return entries;
}

function identity(projectIds: string[]): ReadIdentity {
  return {
    binding, actorId: 'actor-1', capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
    projectIds, jobIds: ['job-1'],
  };
}

test('an uninitialized repository is refused without creating or initializing its root', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'fw-r64-projection-'));
  try {
    const root = path.join(temp, 'missing');
    const repository = new ProjectRepository(root);
    let jobsRead = 0;
    const source = createRepositoryReadSnapshotSource({
      repository, binding, readJob: async () => { jobsRead++; return null; },
    });
    const before = tree(temp);
    assert.equal(await source.read(identity(['project-1']), { kind: 'system_status' }), null);
    assert.equal(repository.isInitialized, false);
    assert.equal(jobsRead, 0);
    assert.equal(existsSync(root), false);
    assert.deepEqual(tree(temp), before);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('initialized repository projection is scoped, deterministic and does not mutate persisted files', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'fw-r64-projection-'));
  let repository: ProjectRepository | undefined;
  try {
    repository = await createLeasedTestProjectRepository(temp);
    await repository.ensureInitialized();
    const visible = await repository.createProject({ name: 'Synthetic visible', publicationTitle: 'Synthetic issue' });
    const hidden = await repository.createProject({ name: 'Synthetic hidden', publicationTitle: 'Hidden issue' });
    const source = createRepositoryReadSnapshotSource({ repository, binding });
    const before = tree(temp);
    const first = await source.read(identity([visible.projectId]), { kind: 'list_projects' });
    const second = await source.read(identity([visible.projectId]), { kind: 'list_projects' });
    assert.ok(first);
    assert.ok(second);
    assert.deepEqual(first, second);
    assert.deepEqual(first.projects.map(p => p.projectId), [visible.projectId]);
    assert.equal(JSON.stringify(first).includes(hidden.projectId), false);
    assert.deepEqual(first.jobs, []);
    assert.match(first.revision, /^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(first.projects[0]!).sort(), [
      'createdAt', 'fileCount', 'isSampleData', 'issuePlanCount', 'name', 'projectId', 'publicationTitle',
    ]);
    assert.deepEqual(tree(temp), before);
    assert.equal(repository.isInitialized, true);
    const changedScope = await source.read(identity([hidden.projectId]), { kind: 'list_projects' });
    assert.ok(changedScope);
    assert.notEqual(changedScope.revision, first.revision);
    assert.deepEqual(tree(temp), before);
  } finally {
    if (repository) await releaseLeasedTestProjectRepository(repository);
    rmSync(temp, { recursive: true, force: true });
  }
});

test('each request reads only its needed metadata and never opens editorial snapshots', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'fw-r64-projection-'));
  let repository: ProjectRepository | undefined;
  try {
    repository = await createLeasedTestProjectRepository(temp);
    await repository.ensureInitialized();
    const visible = await repository.createProject({ name: 'Synthetic visible', publicationTitle: 'Synthetic issue' });
    const other = await repository.createProject({ name: 'Synthetic other', publicationTitle: 'Other issue' });
    const metadataReads: string[] = [];
    const summary = repository.getProjectMetadataSummary.bind(repository);
    repository.getProjectMetadataSummary = (id) => { metadataReads.push(id); return summary(id); };
    repository.getWorkspaceSnapshot = () => { throw new Error('Editorial snapshot must not be read'); };
    repository.getFileBuffer = () => { throw new Error('Source bytes must not be read'); };
    const jobReads: string[] = [];
    const source = createRepositoryReadSnapshotSource({
      repository, binding,
      readJob: async (_identity, id) => {
        jobReads.push(id);
        return { jobId: id, projectId: visible.projectId, ownerActorId: 'actor-1', state: 'UNKNOWN_AFTER_DISPATCH' };
      },
    });
    const actor = identity([visible.projectId, other.projectId]);
    const before = tree(temp);
    const status = await source.read(actor, { kind: 'system_status' });
    assert.ok(status);
    assert.deepEqual(status.projects, []);
    assert.deepEqual(status.jobs, []);
    assert.deepEqual(metadataReads, []);
    assert.deepEqual(jobReads, []);
    const overview = await source.read(actor, { kind: 'get_project_overview', projectId: visible.projectId });
    assert.ok(overview);
    assert.deepEqual(overview.projects.map(p => p.projectId), [visible.projectId]);
    assert.deepEqual(metadataReads, [visible.projectId]);
    assert.deepEqual(jobReads, []);
    metadataReads.length = 0;
    const job = await source.read(actor, { kind: 'get_job_status', jobId: 'job-1' });
    assert.ok(job);
    assert.deepEqual(job.projects, []);
    assert.equal(job.jobs[0]?.state, 'UNKNOWN_AFTER_DISPATCH');
    assert.deepEqual(metadataReads, []);
    assert.deepEqual(jobReads, ['job-1']);
    assert.deepEqual(tree(temp), before);
  } finally {
    if (repository) await releaseLeasedTestProjectRepository(repository);
    rmSync(temp, { recursive: true, force: true });
  }
});
