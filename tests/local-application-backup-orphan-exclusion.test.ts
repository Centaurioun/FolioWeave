import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createApplicationBackup,
  createLocalBackup,
  restoreApplicationBackup,
  restoreLocalBackup,
} from '../src/server/local-backup.ts';
import { verifyAndNormalizeApplicationPayload } from '../src/server/backup-verifier.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const hash = (letter: string) => letter.repeat(64);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function createSeededDataRoot(root: string) {
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Orphan Exclusion Test', publicationTitle: 'Synthetic Journal' });
  await releaseLeasedTestProjectRepository(repository);

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const sourceBytes = Buffer.from('synthetic manifested source bytes');
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: sourceBytes });

  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const job = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'orphan-test-job',
    requestDigest: hash('a'),
    mode: 'inspect',
    documentId: 'synthetic-doc',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'synthetic-plan',
    issuePlanVersion: 1,
  });
  const reportBytes = Buffer.from('synthetic manifested report bytes');
  const report = await artifacts.putReport({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: job.jobId,
    bytes: reportBytes,
  });

  return { dataRoot, project, source, sourceBytes, report, reportBytes };
}

test('default createApplicationBackup fails closed on orphan artifacts and reports offending artifact IDs', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-orphan-default-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createSeededDataRoot(root);

  const orphanId = `art_${randomUUID()}`;
  const orphanPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`);
  await writeFile(orphanPath, Buffer.from('unmanifested interrupted write'), { mode: 0o600 });

  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'bundle')),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Artifact backup failed integrity or orphan checks/);
      assert.ok(error.message.includes(orphanId), `expected error message to include ${orphanId}: ${error.message}`);
      return true;
    },
  );
});

test('verifyAndNormalizeApplicationPayload reports bounded orphan, missing, and corrupt artifact IDs', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-verifier-ids-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, source, report } = await createSeededDataRoot(root);

  // 1. Corrupt manifested artifact reports corrupt artifact ID
  const reportPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${report.artifactId}.blob`);
  const originalReport = await readFile(reportPath);
  await writeFile(reportPath, Buffer.alloc(report.sizeBytes, 0x58), { mode: 0o600 });
  await assert.rejects(
    verifyAndNormalizeApplicationPayload(dataRoot),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Artifact backup failed integrity or orphan checks/);
      assert.ok(error.message.includes(`corrupt=[${report.artifactId}]`), error.message);
      return true;
    },
  );
  await writeFile(reportPath, originalReport, { mode: 0o600 });

  // 2. Missing manifested artifact reports missing artifact ID
  await rm(reportPath);
  await assert.rejects(
    verifyAndNormalizeApplicationPayload(dataRoot),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Artifact backup failed integrity or orphan checks/);
      assert.ok(error.message.includes(`missing=[${report.artifactId}]`), error.message);
      return true;
    },
  );
  await writeFile(reportPath, originalReport, { mode: 0o600 });

  // 3. More than 20 orphans are bounded with +N more]
  const orphanIds: string[] = [];
  for (let i = 0; i < 22; i += 1) {
    const id = `art_${randomUUID()}`;
    orphanIds.push(id);
    await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${id}.blob`), Buffer.from(`orphan-${i}`), { mode: 0o600 });
  }
  await assert.rejects(
    verifyAndNormalizeApplicationPayload(dataRoot),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Artifact backup failed integrity or orphan checks/);
      assert.ok(error.message.includes('+2 more]'), error.message);
      assert.ok(!error.message.includes(source.artifactId), 'manifested artifact must not be listed as orphan');
      return true;
    },
  );
});

test('createApplicationBackup with excludeOrphanArtifacts skips verified unmanifested blobs, restores cleanly, and leaves dataRoot untouched', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-orphan-exclude-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, source, sourceBytes, report, reportBytes } = await createSeededDataRoot(root);

  const orphanSpecs = [
    { kind: 'source' as const, artifactId: `art_${randomUUID()}`, bytes: Buffer.from('orphan source blob bytes') },
    { kind: 'derivative' as const, artifactId: `art_${randomUUID()}`, bytes: Buffer.from('orphan derivative blob bytes') },
    { kind: 'report' as const, artifactId: `art_${randomUUID()}`, bytes: Buffer.from('orphan report blob bytes') },
  ];

  const beforeStats = new Map<string, { ino: number; mtimeMs: number; mode: number }>();
  for (const spec of orphanSpecs) {
    const fullPath = path.join(dataRoot, 'artifacts-v1', 'objects', spec.kind, `${spec.artifactId}.blob`);
    await writeFile(fullPath, spec.bytes, { mode: 0o600 });
    const stat = await lstat(fullPath);
    beforeStats.set(spec.artifactId, { ino: stat.ino, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 });
  }

  const bundle = path.join(root, 'bundle');
  const backup = await createApplicationBackup(dataRoot, bundle, { excludeOrphanArtifacts: true });

  const expectedExcluded = orphanSpecs
    .map((spec) => ({
      artifactId: spec.artifactId,
      kind: spec.kind,
      sizeBytes: spec.bytes.length,
      sha256: sha256(spec.bytes),
    }))
    .sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.artifactId.localeCompare(b.artifactId)));

  assert.deepEqual(backup.excludedOrphanArtifacts, expectedExcluded);

  // Live dataRoot orphan files remain completely untouched
  for (const spec of orphanSpecs) {
    const fullPath = path.join(dataRoot, 'artifacts-v1', 'objects', spec.kind, `${spec.artifactId}.blob`);
    const afterStat = await lstat(fullPath);
    const before = beforeStats.get(spec.artifactId)!;
    assert.equal(afterStat.ino, before.ino);
    assert.equal(afterStat.mtimeMs, before.mtimeMs);
    assert.equal(afterStat.mode & 0o777, before.mode);
    assert.deepEqual(await readFile(fullPath), spec.bytes);
  }

  // Restoring the resulting bundle succeeds cleanly with zero orphans
  const restored = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restored);
  const restoredArtifacts = new LocalArtifactStore(path.join(restored, 'artifacts-v1'));
  await restoredArtifacts.load();
  const audit = await restoredArtifacts.audit();
  assert.deepEqual(audit.orphanFileIds, []);
  assert.deepEqual(audit.missingArtifactIds, []);
  assert.deepEqual(audit.corruptArtifactIds, []);
  assert.deepEqual(await restoredArtifacts.read(source.artifactId), sourceBytes);
  assert.deepEqual(await restoredArtifacts.read(report.artifactId), reportBytes);
});

test('createApplicationBackup with excludeOrphanArtifacts still fails closed on missing, corrupt, invalid manifest, symlink, hard link, non-private mode, unexpected file, or directory', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-orphan-failclosed-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Missing manifested blob
  {
    const caseRoot = path.join(root, 'missing');
    await mkdir(caseRoot, { mode: 0o700 });
    const { dataRoot, report } = await createSeededDataRoot(caseRoot);
    await rm(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${report.artifactId}.blob`));
    await assert.rejects(
      createApplicationBackup(dataRoot, path.join(caseRoot, 'bundle'), { excludeOrphanArtifacts: true }),
      (error: unknown) => error instanceof Error && error.message.includes(report.artifactId),
    );
  }

  // 2. Corrupt manifested blob
  {
    const caseRoot = path.join(root, 'corrupt');
    await mkdir(caseRoot, { mode: 0o700 });
    const { dataRoot, report } = await createSeededDataRoot(caseRoot);
    await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${report.artifactId}.blob`), Buffer.alloc(report.sizeBytes, 0x7a), { mode: 0o600 });
    await assert.rejects(
      createApplicationBackup(dataRoot, path.join(caseRoot, 'bundle'), { excludeOrphanArtifacts: true }),
      (error: unknown) => error instanceof Error && error.message.includes(report.artifactId),
    );
  }

  // 3. Invalid artifact manifest
  {
    const caseRoot = path.join(root, 'invalid-manifest');
    await mkdir(caseRoot, { mode: 0o700 });
    const { dataRoot } = await createSeededDataRoot(caseRoot);
    await writeFile(path.join(dataRoot, 'artifacts-v1', 'artifact-manifest-v1.json'), JSON.stringify({ schemaVersion: 2, artifacts: [] }), { mode: 0o600 });
    await assert.rejects(
      createApplicationBackup(dataRoot, path.join(caseRoot, 'bundle'), { excludeOrphanArtifacts: true }),
      /Artifact backup manifest is invalid/i,
    );
  }

  // 4. Symlink in objects/<kind>
  {
    const caseRoot = path.join(root, 'symlink');
    await mkdir(caseRoot, { mode: 0o700 });
    const { dataRoot } = await createSeededDataRoot(caseRoot);
    const outside = path.join(caseRoot, 'outside.blob');
    await writeFile(outside, Buffer.from('outside'), { mode: 0o600 });
    const orphanId = `art_${randomUUID()}`;
    await symlink(outside, path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`));
    await assert.rejects(
      createApplicationBackup(dataRoot, path.join(caseRoot, 'bundle'), { excludeOrphanArtifacts: true }),
      /unsafe/i,
    );
  }

  // 5. Hard link in objects/<kind>
  {
    const caseRoot = path.join(root, 'hardlink');
    await mkdir(caseRoot, { mode: 0o700 });
    const { dataRoot } = await createSeededDataRoot(caseRoot);
    const outside = path.join(caseRoot, 'linked.blob');
    await writeFile(outside, Buffer.from('linked'), { mode: 0o600 });
    const orphanId = `art_${randomUUID()}`;
    await link(outside, path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`));
    await assert.rejects(
      createApplicationBackup(dataRoot, path.join(caseRoot, 'bundle'), { excludeOrphanArtifacts: true }),
      /single-link regular file/i,
    );
  }

  // 6. Non-private permission (0o644) on orphan blob
  {
    const caseRoot = path.join(root, 'nonprivate');
    await mkdir(caseRoot, { mode: 0o700 });
    const { dataRoot } = await createSeededDataRoot(caseRoot);
    const orphanId = `art_${randomUUID()}`;
    const orphanPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`);
    await writeFile(orphanPath, Buffer.from('world readable orphan'), { mode: 0o600 });
    await chmod(orphanPath, 0o644);
    await assert.rejects(
      createApplicationBackup(dataRoot, path.join(caseRoot, 'bundle'), { excludeOrphanArtifacts: true }),
      /unsafe/i,
    );
  }

  // 7. Unexpected filename in objects/<kind>
  {
    const caseRoot = path.join(root, 'unexpected-name');
    await mkdir(caseRoot, { mode: 0o700 });
    const { dataRoot } = await createSeededDataRoot(caseRoot);
    await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', 'stray.txt'), Buffer.from('stray'), { mode: 0o600 });
    await assert.rejects(
      createApplicationBackup(dataRoot, path.join(caseRoot, 'bundle'), { excludeOrphanArtifacts: true }),
      /unsupported store path/i,
    );
  }

  // 8. Directory masquerading as art_<uuid>.blob inside objects/<kind>
  {
    const caseRoot = path.join(root, 'dir-as-blob');
    await mkdir(caseRoot, { mode: 0o700 });
    const { dataRoot } = await createSeededDataRoot(caseRoot);
    const orphanId = `art_${randomUUID()}`;
    await mkdir(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`), { mode: 0o700 });
    await assert.rejects(
      createApplicationBackup(dataRoot, path.join(caseRoot, 'bundle'), { excludeOrphanArtifacts: true }),
      /unsafe/i,
    );
  }
});

test('restoreApplicationBackup and legacy backup APIs reject excludeOrphanArtifacts', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-orphan-api-reject-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createSeededDataRoot(root);
  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);

  await assert.rejects(
    restoreApplicationBackup(bundle, path.join(root, 'restored'), { excludeOrphanArtifacts: true }),
    /not supported for restoreApplicationBackup/i,
  );
  await assert.rejects(
    createLocalBackup(path.join(dataRoot, 'projects-v1'), path.join(root, 'legacy-backup'), { excludeOrphanArtifacts: true }),
    /only supported for createApplicationBackup/i,
  );
  await assert.rejects(
    restoreLocalBackup(path.join(root, 'legacy-backup'), path.join(root, 'legacy-restored'), { excludeOrphanArtifacts: true }),
    /only supported for createApplicationBackup/i,
  );
});

test('tools/local-backup.ts CLI supports --exclude-orphan-artifacts on create-application only and rejects it on restore-application, create, and restore', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-orphan-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createSeededDataRoot(root);

  const orphanId = `art_${randomUUID()}`;
  const orphanBytes = Buffer.from('cli orphan blob content');
  const orphanPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphanId}.blob`);
  await writeFile(orphanPath, orphanBytes, { mode: 0o600 });

  // Default create-application fails closed with exit code 1 and prints offending orphan ID
  const failedDefault = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'tools/local-backup.ts', 'create-application', dataRoot, path.join(root, 'default-bundle')],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(failedDefault.status, 1);
  assert.match(failedDefault.stderr, /Artifact backup failed integrity or orphan checks/);
  assert.ok(failedDefault.stderr.includes(orphanId), failedDefault.stderr);

  // create-application --exclude-orphan-artifacts succeeds and prints excludedOrphanArtifacts JSON
  const bundle = path.join(root, 'optin-bundle');
  const succeeded = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'tools/local-backup.ts', 'create-application', '--exclude-orphan-artifacts', dataRoot, bundle],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(succeeded.status, 0, succeeded.stderr);
  const parsed = JSON.parse(succeeded.stdout.trim()) as {
    backupId: string;
    excludedOrphanArtifacts?: Array<{ artifactId: string; kind: string; sizeBytes: number; sha256: string }>;
    applicationEncryptionAtRest: string;
  };
  assert.equal(parsed.applicationEncryptionAtRest, 'not-implemented');
  assert.deepEqual(parsed.excludedOrphanArtifacts, [
    { artifactId: orphanId, kind: 'report', sizeBytes: orphanBytes.length, sha256: sha256(orphanBytes) },
  ]);
  // Orphan remains untouched in live dataRoot
  assert.deepEqual(await readFile(orphanPath), orphanBytes);

  // Trailing flag position also works
  const bundleTrailing = path.join(root, 'optin-bundle-trailing');
  const succeededTrailing = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'tools/local-backup.ts', 'create-application', dataRoot, bundleTrailing, '--exclude-orphan-artifacts'],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(succeededTrailing.status, 0, succeededTrailing.stderr);

  // restore-application rejects --exclude-orphan-artifacts with exit code 1
  const rejectedRestoreApp = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'tools/local-backup.ts', 'restore-application', '--exclude-orphan-artifacts', bundle, path.join(root, 'restored-rejected')],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(rejectedRestoreApp.status, 1);
  assert.match(rejectedRestoreApp.stderr, /--exclude-orphan-artifacts is only supported for create-application/i);

  // create and restore also reject --exclude-orphan-artifacts with exit code 1
  for (const op of ['create', 'restore'] as const) {
    const rejected = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'tools/local-backup.ts', op, '--exclude-orphan-artifacts', dataRoot, path.join(root, `rejected-${op}`)],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /--exclude-orphan-artifacts is only supported for create-application/i);
  }

  // Normal restore-application restores the opt-in bundle cleanly
  const restored = path.join(root, 'restored-clean');
  const restoredRun = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'tools/local-backup.ts', 'restore-application', bundle, restored],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(restoredRun.status, 0, restoredRun.stderr);
  const restoredReportObjects = await readdir(path.join(restored, 'artifacts-v1', 'objects', 'report'));
  assert.equal(restoredReportObjects.includes(`${orphanId}.blob`), false);
});
