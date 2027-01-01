import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

test('Design DNA checks writer authority before resolving any mutation target', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-dna-no-writer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = new ProjectRepository(path.join(root, 'projects-v1'));
  const review = { decision: 'approved', actorId: 'editor', reason: 'review', expectedStateVersion: 1 } as const;
  const required = /PROJECT_WRITER_AUTHORITY_REQUIRED/;
  await assert.rejects(repo.ensureInitialized(), required);
  assert.throws(() => repo.extractDesignDna('missing'), required);
  assert.throws(() => repo.reviewDesignDnaRule('missing', 'rule', review), required);
  assert.throws(() => repo.reviewDesignDnaArchetype('missing', 'archetype', review), required);
  assert.throws(() => repo.recordDesignDnaOverride('missing', {
    ...review, targetDesignEraId: 'era', selectedDesignEraId: 'era', selectedArchetypeId: 'archetype',
  }), required);
});

for (const fault of ['manifest-write', 'manifest-rename', 'manifest-directory-fsync'] as const) {
  test(`Design DNA ${fault} failure restores once and reopens the published manifest`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fw-dna-persist-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    let armed = false;
    const failure = new Error(`injected ${fault}`);
    const repo = await createLeasedTestProjectRepository(root, {
      fault(stage) { if (armed && stage === fault) throw failure; },
    });
    await repo.ensureInitialized();
    const { projectId } = repo.createProject({ name: 'DNA', publicationTitle: 'Synthetic' });
    const source = await buildSyntheticIdmlBuffer('minimal-valid');
    const { file } = await repo.ingestBuffer(projectId, 'source.idml', source, false);
    const before = structuredClone(repo.getDesignDnaProjection(projectId));
    assert.equal(before?.designDna?.stateVersion, 1);
    const manifest = path.join(root, 'projects-v1', 'workspace-v1.json');
    const original = await readFile(manifest);
    // Each restore copies every committed source buffer. Count on this instance only.
    const restore = t.mock.method(repo as unknown as { restoreCommittedWorkspace(): void }, 'restoreCommittedWorkspace');
    armed = true;
    assert.throws(() => repo.extractDesignDna(projectId, { eraId: 'next-era' }), (err) => err === failure);
    armed = false;
    assert.deepEqual(repo.getDesignDnaProjection(projectId), before);
    assert.deepEqual(repo.getFileBuffer(file.fileId), source);

    const restoresAfterFailure = restore.mock.callCount();
    const renamed = fault === 'manifest-directory-fsync';
    if (renamed) {
      assert.equal(repo.getSourceStorageAccounting().unreliableReason, 'PERSISTENCE_STATE_UNCERTAIN');
      assert.throws(() => repo.extractDesignDna(projectId), /PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED/);
    } else {
      assert.deepEqual(await readFile(manifest), original);
    }
    await releaseLeasedTestProjectRepository(repo);
    const reopened = await createLeasedTestProjectRepository(root);
    await reopened.ensureInitialized();
    // The rename is visible on immediate reopen. A failed directory sync gives no crash durability guarantee.
    const persisted = reopened.getDesignDnaSummary(projectId);
    assert.equal(persisted?.stateVersion, renamed ? 2 : 1);
    assert.equal(persisted?.activeEraId, renamed ? 'next-era' : before.designDna.activeEraId);
    assert.deepEqual(reopened.getFileBuffer(file.fileId), source);
    assert.equal(restoresAfterFailure, 1);
    assert.equal(restore.mock.callCount(), 1, 'blocked retries must not restore again');
  });
}
