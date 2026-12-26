import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, chmodSync, lstatSync, rmSync, existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  ISSUE_NUMBER_MAX_LENGTH,
  ISSUE_TITLE_MAX_LENGTH,
  PROJECT_NAME_MAX_LENGTH,
  PUBLICATION_TITLE_MAX_LENGTH,
} from '../packages/contracts/src/index.ts';
import { createAppServer } from '../server.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createRepositoryReadSnapshotSource } from '../src/server/mcp/read-repository-projection.ts';
import { createReadQueryService } from '../src/server/mcp/read-service.ts';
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
    const visible = repository.createProject({ name: 'Synthetic visible', publicationTitle: 'Synthetic issue' });
    const hidden = repository.createProject({ name: 'Synthetic hidden', publicationTitle: 'Hidden issue' });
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
    const visible = repository.createProject({ name: 'Synthetic visible', publicationTitle: 'Synthetic issue' });
    const other = repository.createProject({ name: 'Synthetic other', publicationTitle: 'Other issue' });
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

test('write paths enforce shared metadata bounds on createProject and HTTP project/plan endpoints', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'fw-r64-bounds-'));
  let repository: ProjectRepository | undefined;
  try {
    const repo = await createLeasedTestProjectRepository(temp);
    repository = repo;
    await repo.ensureInitialized();

    assert.throws(
      () => repo.createProject({ name: 'a'.repeat(PROJECT_NAME_MAX_LENGTH + 1), publicationTitle: 'Valid Pub' }),
      /256/,
    );
    assert.throws(
      () => repo.createProject({ name: 'Valid Name', publicationTitle: 'b'.repeat(PUBLICATION_TITLE_MAX_LENGTH + 1) }),
      /512/,
    );

    const exactProject = repo.createProject({
      name: 'İ'.repeat(PROJECT_NAME_MAX_LENGTH),
      publicationTitle: 'Ş'.repeat(PUBLICATION_TITLE_MAX_LENGTH),
    });
    assert.equal(exactProject.name.length, PROJECT_NAME_MAX_LENGTH);
    assert.equal(exactProject.publicationTitle.length, PUBLICATION_TITLE_MAX_LENGTH);
    const exactSnap = repo.getWorkspaceSnapshot(exactProject.projectId);
    assert.ok(exactSnap);
    assert.ok(exactSnap.issuePlans[0]!.issueTitle.length <= ISSUE_TITLE_MAX_LENGTH);

    const app = await createAppServer({ projectRepository: repo, dataRoot: temp });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;
      const jsonHeaders = {
        'content-type': 'application/json',
        'X-FolioWeave-Local-Token': String(app.locals.localApiToken),
      };

      const badNameRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ name: 'x'.repeat(PROJECT_NAME_MAX_LENGTH + 1), publicationTitle: 'Valid' }),
      });
      assert.equal(badNameRes.status, 400);

      const badPubRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ name: 'Valid', publicationTitle: 'y'.repeat(PUBLICATION_TITLE_MAX_LENGTH + 1) }),
      });
      assert.equal(badPubRes.status, 400);

      const okProjectRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          name: 'n'.repeat(PROJECT_NAME_MAX_LENGTH),
          publicationTitle: 'p'.repeat(PUBLICATION_TITLE_MAX_LENGTH),
        }),
      });
      assert.equal(okProjectRes.status, 201);
      const createdBody = (await okProjectRes.json()) as { project: { projectId: string } };
      const projectId = createdBody.project.projectId;

      const badPlanTitleRes = await fetch(`${base}/api/issue-plans`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ projectId, issueTitle: 't'.repeat(ISSUE_TITLE_MAX_LENGTH + 1), issueNumber: '2' }),
      });
      assert.equal(badPlanTitleRes.status, 400);

      const badPlanNumRes = await fetch(`${base}/api/issue-plans`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ projectId, issueTitle: 'Valid Issue', issueNumber: '1'.repeat(ISSUE_NUMBER_MAX_LENGTH + 1) }),
      });
      assert.equal(badPlanNumRes.status, 400);

      const okPlanRes = await fetch(`${base}/api/issue-plans`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({
          projectId,
          issueTitle: 't'.repeat(ISSUE_TITLE_MAX_LENGTH),
          issueNumber: '9'.repeat(ISSUE_NUMBER_MAX_LENGTH),
        }),
      });
      assert.equal(okPlanRes.status, 201);
      const planBody = (await okPlanRes.json()) as { plan: { planId: string; version: number } };

      const badPatchTitleRes = await fetch(`${base}/api/issue-plans/${planBody.plan.planId}`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ expectedVersion: planBody.plan.version, issueTitle: 'u'.repeat(ISSUE_TITLE_MAX_LENGTH + 1) }),
      });
      assert.equal(badPatchTitleRes.status, 400);

      const badPatchNumRes = await fetch(`${base}/api/issue-plans/${planBody.plan.planId}`, {
        method: 'PATCH',
        headers: jsonHeaders,
        body: JSON.stringify({ expectedVersion: planBody.plan.version, issueNumber: '8'.repeat(ISSUE_NUMBER_MAX_LENGTH + 1) }),
      });
      assert.equal(badPatchNumRes.status, 400);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  } finally {
    if (repository) await releaseLeasedTestProjectRepository(repository);
    rmSync(temp, { recursive: true, force: true });
  }
});

test('list_projects and get_project_overview stay available for legacy persisted projects with oversized labels', async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'fw-r64-legacy-'));
  let seedRepo: ProjectRepository | undefined;
  let reloaded: ProjectRepository | undefined;
  try {
    const projectsRoot = path.join(temp, 'projects-v1');
    seedRepo = await createLeasedTestProjectRepository(temp);
    await seedRepo.ensureInitialized();
    const created = seedRepo.createProject({ name: 'Seed Name', publicationTitle: 'Seed Pub' });
    await releaseLeasedTestProjectRepository(seedRepo);
    seedRepo = undefined;

    // Simulate a pre-existing legacy workspace manifest with oversized labels and surrogate pairs at the boundary.
    const manifestPath = path.join(projectsRoot, 'workspace-v1.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      projects: Array<{ projectId: string; name: string; publicationTitle: string }>;
    };
    const legacyProject = manifest.projects.find((p) => p.projectId === created.projectId)!;
    legacyProject.name = `a${'😀'.repeat(150)}`;
    legacyProject.publicationTitle = `b${'😀'.repeat(280)}`;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    chmodSync(manifestPath, 0o600);

    reloaded = await createLeasedTestProjectRepository(temp);
    await reloaded.ensureInitialized();
    const before = tree(temp);
    const source = createRepositoryReadSnapshotSource({ repository: reloaded, binding });
    const actor = identity([created.projectId]);
    const service = createReadQueryService({
      binding,
      channel: { resolveIdentity: async () => structuredClone(actor) },
      source,
      now: () => new Date('2026-12-24T00:00:00.000Z'),
    });

    const listResult = await service.query({ kind: 'list_projects' });
    assert.equal(listResult.status, 'OK');
    if (listResult.status === 'OK' && listResult.kind === 'list_projects') {
      assert.equal(listResult.data.length, 1);
      assert.equal(listResult.data[0]!.projectId, created.projectId);
      assert.ok(listResult.data[0]!.name.length <= PROJECT_NAME_MAX_LENGTH);
      assert.equal(Buffer.from(listResult.data[0]!.name, 'utf8').toString('utf8'), listResult.data[0]!.name);
      assert.ok(listResult.data[0]!.publicationTitle.length <= PUBLICATION_TITLE_MAX_LENGTH);
      assert.equal(Buffer.from(listResult.data[0]!.publicationTitle, 'utf8').toString('utf8'), listResult.data[0]!.publicationTitle);
    }

    const overviewResult = await service.query({ kind: 'get_project_overview', projectId: created.projectId });
    assert.equal(overviewResult.status, 'OK');
    if (overviewResult.status === 'OK' && overviewResult.kind === 'get_project_overview') {
      assert.equal(overviewResult.data.projectId, created.projectId);
      assert.ok(overviewResult.data.name.length <= PROJECT_NAME_MAX_LENGTH);
      assert.equal(Buffer.from(overviewResult.data.name, 'utf8').toString('utf8'), overviewResult.data.name);
      assert.ok(overviewResult.data.publicationTitle.length <= PUBLICATION_TITLE_MAX_LENGTH);
      assert.equal(Buffer.from(overviewResult.data.publicationTitle, 'utf8').toString('utf8'), overviewResult.data.publicationTitle);
    }

    assert.deepEqual(tree(temp), before);
    await service.close();
  } finally {
    if (reloaded) await releaseLeasedTestProjectRepository(reloaded);
    if (seedRepo) await releaseLeasedTestProjectRepository(seedRepo);
    rmSync(temp, { recursive: true, force: true });
  }
});
