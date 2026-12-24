import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, lstatSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectRepository } from '../src/server/repository.ts';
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
    binding, actorId: 'actor-1', capabilities: ['list_projects', 'get_project_overview', 'get_job_status'],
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
      repository, binding, readJobs: async () => { jobsRead++; return []; },
    });
    const before = tree(temp);
    assert.equal(await source.read(identity(['project-1'])), null);
    assert.equal(repository.isInitialized, false);
    assert.equal(jobsRead, 0);
    assert.equal(existsSync(root), false);
    assert.deepEqual(tree(temp), before);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('initialized repository projection is scoped, deterministic and does not mutate persisted files', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'fw-r64-projection-'));
  try {
    const repository = new ProjectRepository(path.join(temp, 'projects'));
    await repository.ensureInitialized();
    const visible = repository.createProject({ name: 'Synthetic visible', publicationTitle: 'Synthetic issue' });
    const hidden = repository.createProject({ name: 'Synthetic hidden', publicationTitle: 'Hidden issue' });
    const source = createRepositoryReadSnapshotSource({ repository, binding });
    const before = tree(temp);
    const first = await source.read(identity([visible.projectId]));
    const second = await source.read(identity([visible.projectId]));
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
    const changedScope = await source.read(identity([hidden.projectId]));
    assert.ok(changedScope);
    assert.notEqual(changedScope.revision, first.revision);
    assert.deepEqual(tree(temp), before);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
