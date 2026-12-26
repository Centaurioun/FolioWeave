import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';

test('local backup CLI and policy disclose that backup payloads are plaintext unless the volume is encrypted', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-data-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const backup = path.join(root, 'backup');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dataRoot, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  await releaseLeasedTestProjectRepository(repository);

  const result = spawnSync(process.execPath, ['--experimental-strip-types', 'tools/local-backup.ts', 'create-application', dataRoot, backup], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const cli = JSON.parse(result.stdout.trim()) as { applicationEncryptionAtRest?: string };
  assert.equal(cli.applicationEncryptionAtRest, 'not-implemented');

  const policy = await readFile('docs/security/local-data-protection.md', 'utf8');
  assert.match(policy, /does not encrypt workspace or backup payloads at the application layer/i);
  assert.match(policy, /FileVault/i);
  assert.match(policy, /encrypted (backup )?(destination|volume|disk)/i);
  assert.match(policy, /verify.*encryption|independently verified/i);
  assert.match(policy, /same OS account/i);
});
