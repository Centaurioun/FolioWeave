/**
 * Synthetic characterization of direct writable ProjectRepository instances.
 *
 * This is a research reproduction, not a production regression test. It exits
 * successfully only while the known last-writer-wins counterexample remains
 * observable. If it fails, reassess the architecture record before updating it.
 * No network access or user data is used; state is confined to a fresh temp dir.
 *
 * Run: bun x tsx research/sra-exp-02/repository-stale-writer-repro.ts
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProjectRepository } from '../../src/server/repository.ts';

const root = await mkdtemp(path.join(tmpdir(), 'folio-exp02-repository-writers-'));
try {
  const workspace = path.join(root, 'projects-v1');
  const firstWriter = new ProjectRepository(workspace);
  const secondWriter = new ProjectRepository(workspace);
  await Promise.all([firstWriter.ensureInitialized(), secondWriter.ensureInitialized()]);

  const firstProject = await firstWriter.createProject({
    name: 'Synthetic writer A',
    publicationTitle: 'Synthetic Journal A',
  });
  const secondProject = await secondWriter.createProject({
    name: 'Synthetic writer B',
    publicationTitle: 'Synthetic Journal B',
  });

  const reopened = new ProjectRepository(workspace);
  await reopened.ensureInitialized();
  const firstProjectPresent = reopened.getProject(firstProject.projectId) !== undefined;
  const secondProjectPresent = reopened.getProject(secondProject.projectId) !== undefined;

  assert.equal(firstProjectPresent, false, 'the first stale writer should be overwritten in this research reproduction');
  assert.equal(secondProjectPresent, true, 'the last writer publication should remain readable');
  console.log(JSON.stringify({
    observation: 'STALE_WRITER_LAST_PUBLICATION_WINS',
    firstProjectPresent,
    secondProjectPresent,
    scope: 'two writable ProjectRepository instances in one process, same temporary root',
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}
