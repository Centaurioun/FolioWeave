import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import {
  LocalDataLeaseConflictError,
  acquireLocalDataLease,
  createApplicationBackup,
  restoreApplicationBackup,
} from '../src/server/local-backup.ts';
import {
  QuarantineManifestSchema,
  cleanupOfflineEligibleDerivatives,
  quarantineOrphanArtifacts,
} from '../src/server/local-artifact-remediate.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const execFileAsync = promisify(execFile);
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function createOfflineDataRoot(root: string) {
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic Remediation', publicationTitle: 'Test Journal' });
  await releaseLeasedTestProjectRepository(repository);

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const sourceBytes = Buffer.from('manifested-source-payload');
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: sourceBytes });

  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();

  return { dataRoot, project, artifacts, source, sourceBytes, jobs };
}

test('createApplicationBackup fails closed with sorted orphan, missing, and corrupt artifact IDs', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'folioweave-diag-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project, artifacts, source } = await createOfflineDataRoot(root);

  const orphanB = 'art_00000000-0000-4000-8000-00000000000b';
  const orphanA = 'art_00000000-0000-4000-8000-00000000000a';
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanB}.blob`), Buffer.from('orphan-b'), { mode: 0o600 });
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphanA}.blob`), Buffer.from('orphan-a'), { mode: 0o600 });

  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'backup-orphans')),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Artifact backup failed integrity or orphan checks/);
      assert.ok(error.message.includes(`orphan=[${orphanA}, ${orphanB}]`), `Unexpected error: ${error.message}`);
      assert.match(error.message, /quarantine-orphans/);
      return true;
    },
  );

  // Also test missing + corrupt reporting together.
  const extraMissing = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('will-be-missing') });
  const extraCorrupt = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('will-be-corrupt') });
  await rm(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${extraMissing.artifactId}.blob`));
  await writeFile(
    path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${extraCorrupt.artifactId}.blob`),
    Buffer.from('corrupted-bytes'),
    { mode: 0o600 },
  );

  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'backup-mixed')),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Artifact backup failed integrity or orphan checks/);
      assert.ok(error.message.includes(`orphan=[${orphanA}, ${orphanB}]`), `Missing orphans in: ${error.message}`);
      assert.ok(error.message.includes(`missing=[${extraMissing.artifactId}]`), `Missing artifact ID in: ${error.message}`);
      assert.ok(error.message.includes(`corrupt=[${extraCorrupt.artifactId}]`), `Corrupt artifact ID in: ${error.message}`);
      assert.ok(!error.message.includes(source.artifactId), 'Valid manifested artifact should not be listed');
      return true;
    },
  );
});

test('createApplicationBackup bounds diagnostic artifact ID lists when many orphans exist', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'folioweave-diag-bound-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);

  const ids: string[] = [];
  for (let index = 1; index <= 25; index += 1) {
    const id = `art_00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
    ids.push(id);
    await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${id}.blob`), Buffer.from(`orphan-${index}`), { mode: 0o600 });
  }

  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'backup-bounded')),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Artifact backup failed integrity or orphan checks/);
      assert.ok(error.message.includes(ids[0]!), 'First sorted ID must appear');
      assert.ok(error.message.includes(ids[19]!), '20th sorted ID must appear');
      assert.ok(!error.message.includes(ids[20]!), '21st sorted ID must be truncated');
      assert.ok(error.message.includes('+5 more'), `Expected truncation marker in: ${error.message}`);
      return true;
    },
  );
});

test('quarantineOrphanArtifacts fails closed with lease conflict while server holds lease and modifies zero files', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'folioweave-quarantine-lease-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);

  const orphanId = `art_${randomUUID()}`;
  const orphanPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`);
  const orphanBytes = Buffer.from('active-lease-orphan');
  await writeFile(orphanPath, orphanBytes, { mode: 0o600 });

  const quarantineDir = path.join(root, 'quarantine');
  const activeLease = await acquireLocalDataLease(dataRoot);
  try {
    await assert.rejects(
      quarantineOrphanArtifacts(dataRoot, quarantineDir),
      (error: unknown) => error instanceof LocalDataLeaseConflictError && error.code === 'EEXIST',
    );
  } finally {
    await activeLease.release();
  }

  assert.deepEqual(await readFile(orphanPath), orphanBytes);
  await assert.rejects(lstat(quarantineDir), { code: 'ENOENT' });
});

test('quarantineOrphanArtifacts moves only unmanifested blobs to 0700 dir with 0600 manifest and unblocks backup', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'folioweave-quarantine-ok-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, source, sourceBytes } = await createOfflineDataRoot(root);

  const orphanSourceId = 'art_00000000-0000-4000-8000-000000000010';
  const orphanReportId = 'art_00000000-0000-4000-8000-000000000020';
  const orphanSourceBytes = Buffer.from('interrupted-source-write');
  const orphanReportBytes = Buffer.from('interrupted-report-write');
  const orphanSourcePath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanSourceId}.blob`);
  const orphanReportPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphanReportId}.blob`);
  await writeFile(orphanSourcePath, orphanSourceBytes, { mode: 0o600 });
  await writeFile(orphanReportPath, orphanReportBytes, { mode: 0o600 });

  const quarantineDir = path.join(root, 'quarantine-out');
  const fixedNow = new Date('2026-10-26T12:00:00.000Z');
  const result = await quarantineOrphanArtifacts(dataRoot, quarantineDir, { now: () => fixedNow });

  assert.equal(result.quarantinedCount, 2);
  assert.equal(result.totalBytes, orphanSourceBytes.length + orphanReportBytes.length);
  assert.deepEqual(result.quarantinedArtifactIds, [orphanSourceId, orphanReportId]);

  const dirStat = await lstat(quarantineDir);
  assert.equal(dirStat.mode & 0o777, 0o700);
  const manifestStat = await lstat(result.manifestPath);
  assert.equal(manifestStat.mode & 0o777, 0o600);

  const manifest = QuarantineManifestSchema.parse(JSON.parse(await readFile(result.manifestPath, 'utf8')));
  assert.equal(manifest.quarantinedCount, 2);
  assert.equal(manifest.entries.length, 2);
  assert.deepEqual(manifest.entries[0], {
    artifactId: orphanSourceId,
    kind: 'source',
    relativePath: `objects/source/${orphanSourceId}.blob`,
    sizeBytes: orphanSourceBytes.length,
    sha256: sha256(orphanSourceBytes),
    quarantinedAt: fixedNow.toISOString(),
  });
  assert.deepEqual(manifest.entries[1], {
    artifactId: orphanReportId,
    kind: 'report',
    relativePath: `objects/report/${orphanReportId}.blob`,
    sizeBytes: orphanReportBytes.length,
    sha256: sha256(orphanReportBytes),
    quarantinedAt: fixedNow.toISOString(),
  });

  // Orphans moved out of store and preserved byte-for-byte in quarantine.
  await assert.rejects(lstat(orphanSourcePath), { code: 'ENOENT' });
  await assert.rejects(lstat(orphanReportPath), { code: 'ENOENT' });
  assert.deepEqual(await readFile(path.join(quarantineDir, 'objects', 'source', `${orphanSourceId}.blob`)), orphanSourceBytes);
  assert.deepEqual(await readFile(path.join(quarantineDir, 'objects', 'report', `${orphanReportId}.blob`)), orphanReportBytes);

  // Manifested artifact untouched and subsequent backup + restore succeeds.
  const storeAfter = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await storeAfter.load();
  assert.deepEqual(await storeAfter.read(source.artifactId), sourceBytes);

  const backupDir = path.join(root, 'backup-after-quarantine');
  const backup = await createApplicationBackup(dataRoot, backupDir);
  assert.ok(backup.fileCount > 0);
  await restoreApplicationBackup(backupDir, path.join(root, 'restored-after-quarantine'));
});

test('quarantineOrphanArtifacts supports cross-volume copy-verify-unlink fallback safely', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'folioweave-quarantine-xdev-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);

  const orphanId = `art_${randomUUID()}`;
  const orphanBytes = Buffer.from('cross-volume-orphan-bytes');
  const orphanPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${orphanId}.blob`);
  await writeFile(orphanPath, orphanBytes, { mode: 0o600 });

  const quarantineDir = path.join(root, 'quarantine-xdev');
  const result = await quarantineOrphanArtifacts(dataRoot, quarantineDir, { forceCrossVolumeCopy: true });

  assert.equal(result.quarantinedCount, 1);
  assert.deepEqual(result.quarantinedArtifactIds, [orphanId]);
  await assert.rejects(lstat(orphanPath), { code: 'ENOENT' });
  const quarantinedPath = path.join(quarantineDir, 'objects', 'derivative', `${orphanId}.blob`);
  assert.deepEqual(await readFile(quarantinedPath), orphanBytes);
  assert.equal((await lstat(quarantinedPath)).mode & 0o777, 0o600);
});

test('quarantineOrphanArtifacts refuses existing destination, symlinks, hard links, non-private mode, and non-matching names cleanly', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'folioweave-quarantine-refuse-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, source } = await createOfflineDataRoot(root);

  // 1. Existing destination refused.
  const existingDir = path.join(root, 'already-exists');
  await mkdir(existingDir, { mode: 0o700 });
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, existingDir), /already exists/i);

  // 2. Destination overlapping dataRoot refused.
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, path.join(dataRoot, 'nested-quarantine')), /outside the data root/i);

  // 3. Symlink entry refused and destination not created.
  const outsideFile = path.join(root, 'outside.blob');
  await writeFile(outsideFile, Buffer.from('outside'), { mode: 0o600 });
  const symlinkPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `art_${randomUUID()}.blob`);
  await symlink(outsideFile, symlinkPath);
  const qSymlink = path.join(root, 'q-symlink');
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, qSymlink), /symlink|non-regular/i);
  await assert.rejects(lstat(qSymlink), { code: 'ENOENT' });
  await rm(symlinkPath);

  // 4. Hard-linked entry (nlink !== 1) refused and destination not created.
  const hardlinkPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `art_${randomUUID()}.blob`);
  await link(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${source.artifactId}.blob`), hardlinkPath);
  const qHardlink = path.join(root, 'q-hardlink');
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, qHardlink), /hard-linked|nlink/i);
  await assert.rejects(lstat(qHardlink), { code: 'ENOENT' });
  await rm(hardlinkPath);

  // 5. Non-private permissions refused.
  const worldReadablePath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `art_${randomUUID()}.blob`);
  await writeFile(worldReadablePath, Buffer.from('too-open'), { mode: 0o600 });
  await chmod(worldReadablePath, 0o644);
  const qMode = path.join(root, 'q-mode');
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, qMode), /non-private permissions/i);
  await assert.rejects(lstat(qMode), { code: 'ENOENT' });
  await rm(worldReadablePath);

  // 6. Non-matching filename refused.
  const badNamePath = path.join(dataRoot, 'artifacts-v1', 'objects', 'report', 'unexpected-file.tmp');
  await writeFile(badNamePath, Buffer.from('unexpected'), { mode: 0o600 });
  const qBadName = path.join(root, 'q-bad-name');
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, qBadName), /non-matching filename/i);
  await assert.rejects(lstat(qBadName), { code: 'ENOENT' });
  await rm(badNamePath);
});

test('cleanupOfflineEligibleDerivatives removes only eligible terminal derivatives and retains nonterminal or unknown jobs', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'folioweave-cleanup-offline-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project, artifacts, source, sourceBytes, jobs } = await createOfflineDataRoot(root);

  const createJobInState = async (
    key: string,
    targetState: 'queued' | 'running' | 'succeeded' | 'failed' | 'unknown-outcome',
  ) => {
    const job = await jobs.create({
      projectId: project.projectId,
      idempotencyKey: key,
      requestDigest: createHash('sha256').update(key).digest('hex'),
      mode: 'inspect',
      documentId: 'synthetic-doc',
      sourceArtifactId: source.artifactId,
      sourceSha256: source.sha256,
      issuePlanId: 'plan-1',
      issuePlanVersion: 1,
    });
    if (targetState === 'queued') return job;
    await jobs.transition(job.jobId, 'running');
    if (targetState === 'running') return job;
    await jobs.transition(job.jobId, targetState, targetState === 'failed' ? { failureCode: 'synthetic_fail' } : {});
    return job;
  };

  const succeededJob = await createJobInState('job-succeeded', 'succeeded');
  const failedJob = await createJobInState('job-failed', 'failed');
  const queuedJob = await createJobInState('job-queued', 'queued');
  const runningJob = await createJobInState('job-running', 'running');
  const unknownOutcomeJob = await createJobInState('job-unknown-outcome', 'unknown-outcome');

  const eligibleSucceeded = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: succeededJob.jobId,
    bytes: Buffer.from('eligible-succeeded'),
    cleanupEligible: true,
  });
  const eligibleFailed = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: failedJob.jobId,
    bytes: Buffer.from('eligible-failed'),
    cleanupEligible: true,
  });
  const ineligibleSucceeded = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: succeededJob.jobId,
    bytes: Buffer.from('ineligible-succeeded'),
    cleanupEligible: false,
  });
  const eligibleQueued = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: queuedJob.jobId,
    bytes: Buffer.from('eligible-queued'),
    cleanupEligible: true,
  });
  const eligibleRunning = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: runningJob.jobId,
    bytes: Buffer.from('eligible-running'),
    cleanupEligible: true,
  });
  const eligibleUnknownOutcome = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: unknownOutcomeJob.jobId,
    bytes: Buffer.from('eligible-unknown-outcome'),
    cleanupEligible: true,
  });
  const eligibleMissingJob = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: 'job-does-not-exist',
    bytes: Buffer.from('eligible-missing-job'),
    cleanupEligible: true,
  });

  // Refuses while data-root lease is held.
  const activeLease = await acquireLocalDataLease(dataRoot);
  try {
    await assert.rejects(
      cleanupOfflineEligibleDerivatives(dataRoot),
      (error: unknown) => error instanceof LocalDataLeaseConflictError && error.code === 'EEXIST',
    );
  } finally {
    await activeLease.release();
  }

  // Refuses while native-jobs writer lock is present.
  const writerLockPath = path.join(dataRoot, 'native-jobs-v1', 'jobs.writer-lock');
  await writeFile(writerLockPath, '12345\n', { mode: 0o600 });
  await assert.rejects(cleanupOfflineEligibleDerivatives(dataRoot), /writer lock/i);
  await rm(writerLockPath);

  // Offline cleanup removes only the two eligible terminal derivatives.
  const result = await cleanupOfflineEligibleDerivatives(dataRoot);
  assert.equal(result.removedCount, 2);
  assert.deepEqual(result.removedArtifactIds, [eligibleSucceeded.artifactId, eligibleFailed.artifactId].sort());

  const reloaded = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await reloaded.load();
  assert.deepEqual(await reloaded.read(source.artifactId), sourceBytes);
  await assert.rejects(reloaded.read(eligibleSucceeded.artifactId));
  await assert.rejects(reloaded.read(eligibleFailed.artifactId));
  assert.deepEqual(await reloaded.read(ineligibleSucceeded.artifactId), Buffer.from('ineligible-succeeded'));
  assert.deepEqual(await reloaded.read(eligibleQueued.artifactId), Buffer.from('eligible-queued'));
  assert.deepEqual(await reloaded.read(eligibleRunning.artifactId), Buffer.from('eligible-running'));
  assert.deepEqual(await reloaded.read(eligibleUnknownOutcome.artifactId), Buffer.from('eligible-unknown-outcome'));
  assert.deepEqual(await reloaded.read(eligibleMissingJob.artifactId), Buffer.from('eligible-missing-job'));
});

test('tools/local-artifact-remediate.ts CLI supports quarantine-orphans and cleanup-derivatives end to end', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'folioweave-remediate-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project, artifacts, source, jobs } = await createOfflineDataRoot(root);

  const orphanId = `art_${randomUUID()}`;
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`), Buffer.from('cli-orphan'), { mode: 0o600 });

  const job = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'cli-terminal-job',
    requestDigest: createHash('sha256').update('cli-terminal-job').digest('hex'),
    mode: 'inspect',
    documentId: 'synthetic-doc',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
  });
  await jobs.transition(job.jobId, 'running');
  await jobs.transition(job.jobId, 'succeeded');
  const derivative = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: job.jobId,
    bytes: Buffer.from('cli-derivative'),
    cleanupEligible: true,
  });

  const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'tsx');
  const cliScript = path.resolve(process.cwd(), 'tools', 'local-artifact-remediate.ts');
  const quarantineDir = path.join(root, 'cli-quarantine');

  const quarantineOut = await execFileAsync(tsxBin, [cliScript, 'quarantine-orphans', dataRoot, quarantineDir]);
  const quarantineJson = JSON.parse(quarantineOut.stdout) as { quarantinedCount: number; quarantinedArtifactIds: string[] };
  assert.equal(quarantineJson.quarantinedCount, 1);
  assert.deepEqual(quarantineJson.quarantinedArtifactIds, [orphanId]);

  const cleanupOut = await execFileAsync(tsxBin, [cliScript, 'cleanup-derivatives', dataRoot]);
  const cleanupJson = JSON.parse(cleanupOut.stdout) as { removedCount: number; removedArtifactIds: string[] };
  assert.equal(cleanupJson.removedCount, 1);
  assert.deepEqual(cleanupJson.removedArtifactIds, [derivative.artifactId]);
});
