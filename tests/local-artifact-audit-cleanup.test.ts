import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  auditApplicationArtifacts,
  cleanupApplicationArtifacts,
} from '../src/server/local-artifact-remediation.ts';
import {
  LocalDataLeaseConflictError,
  acquireLocalDataLease,
  createApplicationBackup,
  restoreApplicationBackup,
} from '../src/server/local-backup.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';

const hash = (letter: string) => letter.repeat(64);

function runBackupCli(args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'tools/local-backup.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 30_000,
  });
}

async function seedApplicationRoot(root: string) {
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(dataRoot);
  try {
    await repository.ensureInitialized();
    const project = repository.createProject({ name: 'Synthetic Audit Issue', publicationTitle: 'Synthetic Review' });
    const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
    await artifacts.load();
    const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
    await jobs.load();
    const sourceBytes = Buffer.from('immutable-source-bytes');
    const source = await artifacts.putSource({ projectId: project.projectId, bytes: sourceBytes });
    return { dataRoot, repository, project, artifacts, jobs, source, sourceBytes };
  } finally {
    await releaseLeasedTestProjectRepository(repository);
  }
}

test('audit-artifacts CLI outputs exact sorted orphan, missing, and corrupt artifact IDs as JSON', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-audit-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project, artifacts, jobs, source } = await seedApplicationRoot(root);

  const job = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'audit-job-1',
    requestDigest: hash('a'),
    mode: 'inspect',
    documentId: 'doc-1',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
  });
  const missingReport = await artifacts.putReport({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: job.jobId,
    bytes: Buffer.from('report-to-delete'),
  });
  const corruptReport = await artifacts.putReport({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: job.jobId,
    bytes: Buffer.from('report-to-corrupt'),
  });

  await rm(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${missingReport.artifactId}.blob`));
  await writeFile(
    path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${corruptReport.artifactId}.blob`),
    Buffer.from('corrupted-payload'),
    { mode: 0o600 },
  );

  const orphanB = `art_ffffffff-${randomUUID().slice(9)}`;
  const orphanA = `art_00000000-${randomUUID().slice(9)}`;
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanB}.blob`), Buffer.from('orphan-b'), { mode: 0o600 });
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphanA}.blob`), Buffer.from('orphan-a'), { mode: 0o600 });

  const cli = runBackupCli(['audit-artifacts', dataRoot]);
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout.trim()) as {
    operation: string;
    orphanFileIds: string[];
    missingArtifactIds: string[];
    corruptArtifactIds: string[];
  };
  assert.equal(parsed.operation, 'audit-artifacts');
  assert.deepEqual(parsed.orphanFileIds, [orphanA, orphanB].sort());
  assert.deepEqual(parsed.missingArtifactIds, [missingReport.artifactId]);
  assert.deepEqual(parsed.corruptArtifactIds, [corruptReport.artifactId]);
});

test('audit-artifacts and cleanup-artifacts fail with LocalDataLeaseConflictError while server holds the lease and modify no files', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-audit-lease-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await seedApplicationRoot(root);
  const orphanId = `art_${randomUUID()}`;
  const orphanPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`);
  const orphanBytes = Buffer.from('orphan-under-lease');
  await writeFile(orphanPath, orphanBytes, { mode: 0o600 });
  const quarantineDir = path.join(root, 'quarantine');

  const lease = await acquireLocalDataLease(dataRoot);
  try {
    await assert.rejects(auditApplicationArtifacts(dataRoot), (error: unknown) => error instanceof LocalDataLeaseConflictError);
    await assert.rejects(
      cleanupApplicationArtifacts(dataRoot, { confirmQuarantineOrphans: true, quarantineDir }),
      (error: unknown) => error instanceof LocalDataLeaseConflictError,
    );

    const cliAudit = runBackupCli(['audit-artifacts', dataRoot]);
    assert.equal(cliAudit.status, 1);
    assert.match(cliAudit.stderr, /stale lease|active/i);

    const cliCleanup = runBackupCli(['cleanup-artifacts', dataRoot, '--confirm-quarantine-orphans', '--quarantine-dir', quarantineDir]);
    assert.equal(cliCleanup.status, 1);
    assert.match(cliCleanup.stderr, /stale lease|active/i);

    assert.deepEqual(await readFile(orphanPath), orphanBytes);
    await assert.rejects(lstat(quarantineDir), { code: 'ENOENT' });
  } finally {
    await lease.release();
  }
});

test('cleanup-artifacts defaults to --dry-run, reports planned actions, and makes zero filesystem writes', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-cleanup-dryrun-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project, artifacts, jobs, source } = await seedApplicationRoot(root);

  const succeededJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'dryrun-succeeded',
    requestDigest: hash('b'),
    mode: 'inspect',
    documentId: 'doc-dry',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-dry',
    issuePlanVersion: 1,
  });
  await jobs.transition(succeededJob.jobId, 'running');
  await jobs.transition(succeededJob.jobId, 'succeeded');

  const runningJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'dryrun-running',
    requestDigest: hash('c'),
    mode: 'inspect',
    documentId: 'doc-dry',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-dry',
    issuePlanVersion: 1,
  });
  await jobs.transition(runningJob.jobId, 'running');

  const eligibleDerivative = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: succeededJob.jobId,
    bytes: Buffer.from('eligible-derivative-bytes'),
    cleanupEligible: true,
  });
  const activeDerivative = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: runningJob.jobId,
    bytes: Buffer.from('active-derivative-bytes'),
    cleanupEligible: true,
  });

  const orphanId = `art_${randomUUID()}`;
  const orphanPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${orphanId}.blob`);
  await writeFile(orphanPath, Buffer.from('orphan-derivative'), { mode: 0o600 });

  // Append an unterminated torn tail to jobs.journal to prove dry-run never truncates or recovers it.
  const journalPath = path.join(dataRoot, 'native-jobs-v1', 'jobs.journal');
  const journalBefore = Buffer.concat([await readFile(journalPath), Buffer.from('{"torn":true')]);
  await writeFile(journalPath, journalBefore, { mode: 0o600 });
  const manifestBefore = await readFile(path.join(dataRoot, 'artifacts-v1', 'artifact-manifest-v1.json'));
  const quarantineDir = path.join(root, 'dryrun-quarantine');

  const cli = runBackupCli(['cleanup-artifacts', dataRoot, '--quarantine-dir', quarantineDir]);
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout.trim()) as {
    operation: string;
    mode: string;
    dryRun: boolean;
    plannedOrphanQuarantineIds: string[];
    plannedDerivativeCleanupIds: string[];
    quarantinedOrphanIds: string[];
    cleanedDerivativeIds: string[];
  };
  assert.equal(parsed.operation, 'cleanup-artifacts');
  assert.equal(parsed.mode, 'dry-run');
  assert.equal(parsed.dryRun, true);
  assert.deepEqual(parsed.plannedOrphanQuarantineIds, [orphanId]);
  assert.deepEqual(parsed.plannedDerivativeCleanupIds, [eligibleDerivative.artifactId]);
  assert.deepEqual(parsed.quarantinedOrphanIds, []);
  assert.deepEqual(parsed.cleanedDerivativeIds, []);

  // Zero filesystem writes occurred.
  assert.deepEqual(await readFile(path.join(dataRoot, 'artifacts-v1', 'artifact-manifest-v1.json')), manifestBefore);
  assert.deepEqual(await readFile(journalPath), journalBefore);
  assert.ok((await lstat(orphanPath)).isFile());
  assert.ok((await lstat(path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${eligibleDerivative.artifactId}.blob`))).isFile());
  assert.ok((await lstat(path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${activeDerivative.artifactId}.blob`))).isFile());
  await assert.rejects(lstat(quarantineDir), { code: 'ENOENT' });
});

test('cleanup-artifacts --confirm-quarantine-orphans quarantines only orphan blobs into 0700/0600 external directory and unblocks create-application', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-quarantine-unblock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, source, sourceBytes } = await seedApplicationRoot(root);

  const orphanSourceId = `art_${randomUUID()}`;
  const orphanReportId = `art_${randomUUID()}`;
  const orphanSourceBytes = Buffer.from('interrupted-source-write');
  const orphanReportBytes = Buffer.from('interrupted-report-write');
  const orphanSourcePath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanSourceId}.blob`);
  const orphanReportPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphanReportId}.blob`);
  await writeFile(orphanSourcePath, orphanSourceBytes, { mode: 0o600 });
  await writeFile(orphanReportPath, orphanReportBytes, { mode: 0o600 });

  const blockedBackup = path.join(root, 'backup-blocked');
  await assert.rejects(
    createApplicationBackup(dataRoot, blockedBackup),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Artifact backup failed integrity or orphan checks/);
      assert.ok(error.message.includes(orphanSourceId), 'error includes orphan source ID');
      assert.ok(error.message.includes(orphanReportId), 'error includes orphan report ID');
      return true;
    },
  );

  const quarantineDir = path.join(root, 'quarantine');
  const cli = runBackupCli([
    'cleanup-artifacts',
    dataRoot,
    '--confirm-quarantine-orphans',
    '--quarantine-dir',
    quarantineDir,
  ]);
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout.trim()) as {
    mode: string;
    dryRun: boolean;
    quarantinedOrphanIds: string[];
    audit: { orphanFileIds: string[]; missingArtifactIds: string[]; corruptArtifactIds: string[] };
  };
  assert.equal(parsed.mode, 'execute');
  assert.equal(parsed.dryRun, false);
  assert.deepEqual(parsed.quarantinedOrphanIds, [orphanSourceId, orphanReportId].sort());
  assert.deepEqual(parsed.audit, { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] });

  // Verify 0700 directories and 0600 files with exact preserved bytes.
  assert.equal((await lstat(quarantineDir)).mode & 0o777, 0o700);
  const quarantinedSource = path.join(quarantineDir, 'source', `${orphanSourceId}.blob`);
  const quarantinedReport = path.join(quarantineDir, 'report', `${orphanReportId}.blob`);
  assert.equal((await lstat(path.dirname(quarantinedSource))).mode & 0o777, 0o700);
  assert.equal((await lstat(path.dirname(quarantinedReport))).mode & 0o777, 0o700);
  assert.equal((await lstat(quarantinedSource)).mode & 0o777, 0o600);
  assert.equal((await lstat(quarantinedReport)).mode & 0o777, 0o600);
  assert.deepEqual(await readFile(quarantinedSource), orphanSourceBytes);
  assert.deepEqual(await readFile(quarantinedReport), orphanReportBytes);

  // Originals removed from artifacts-v1, manifested source untouched.
  await assert.rejects(lstat(orphanSourcePath), { code: 'ENOENT' });
  await assert.rejects(lstat(orphanReportPath), { code: 'ENOENT' });
  assert.deepEqual(
    await readFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${source.artifactId}.blob`)),
    sourceBytes,
  );

  // create-application now succeeds!
  const cleanBackup = path.join(root, 'backup-clean');
  const backupResult = await createApplicationBackup(dataRoot, cleanBackup);
  assert.ok(backupResult.fileCount > 0);
  const restored = path.join(root, 'restored');
  await restoreApplicationBackup(cleanBackup, restored);
  const restoredArtifacts = new LocalArtifactStore(path.join(restored, 'artifacts-v1'));
  await restoredArtifacts.load();
  assert.deepEqual(await restoredArtifacts.read(source.artifactId), sourceBytes);
});

test('cleanup-artifacts --confirm-cleanup-derivatives removes only eligible terminal derivatives and preserves sources and nonterminal work', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-cleanup-derivatives-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project, artifacts, jobs, source, sourceBytes } = await seedApplicationRoot(root);

  const succeededJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'term-succeeded',
    requestDigest: hash('1'),
    mode: 'inspect',
    documentId: 'doc-1',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
  });
  await jobs.transition(succeededJob.jobId, 'running');
  await jobs.transition(succeededJob.jobId, 'succeeded');

  const failedJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'term-failed',
    requestDigest: hash('2'),
    mode: 'inspect',
    documentId: 'doc-1',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
  });
  await jobs.transition(failedJob.jobId, 'running');
  await jobs.transition(failedJob.jobId, 'failed', { failureCode: 'synthetic_failure' });

  const runningJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'nonterm-running',
    requestDigest: hash('3'),
    mode: 'inspect',
    documentId: 'doc-1',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
  });
  await jobs.transition(runningJob.jobId, 'running');

  const queuedJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'nonterm-queued',
    requestDigest: hash('4'),
    mode: 'inspect',
    documentId: 'doc-1',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
  });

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
    bytes: Buffer.from('retained-ineligible'),
    cleanupEligible: false,
  });
  const runningDerivative = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: runningJob.jobId,
    bytes: Buffer.from('retained-running'),
    cleanupEligible: true,
  });
  const queuedDerivative = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: queuedJob.jobId,
    bytes: Buffer.from('retained-queued'),
    cleanupEligible: true,
  });

  const cli = runBackupCli(['cleanup-artifacts', dataRoot, '--confirm-cleanup-derivatives']);
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout.trim()) as {
    mode: string;
    cleanedDerivativeIds: string[];
    audit: { orphanFileIds: string[]; missingArtifactIds: string[]; corruptArtifactIds: string[] };
  };
  assert.equal(parsed.mode, 'execute');
  assert.deepEqual(parsed.cleanedDerivativeIds, [eligibleSucceeded.artifactId, eligibleFailed.artifactId].sort());
  assert.deepEqual(parsed.audit, { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] });

  const reloadedArtifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await reloadedArtifacts.load();
  assert.deepEqual(await reloadedArtifacts.read(source.artifactId), sourceBytes);
  assert.deepEqual(await reloadedArtifacts.read(ineligibleSucceeded.artifactId), Buffer.from('retained-ineligible'));
  assert.deepEqual(await reloadedArtifacts.read(runningDerivative.artifactId), Buffer.from('retained-running'));
  assert.deepEqual(await reloadedArtifacts.read(queuedDerivative.artifactId), Buffer.from('retained-queued'));
  await assert.rejects(reloadedArtifacts.read(eligibleSucceeded.artifactId));
  await assert.rejects(reloadedArtifacts.read(eligibleFailed.artifactId));

  // Verify NativeJobStore.recover() transitioned the running job to reconciliation-required.
  const reloadedJobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await reloadedJobs.load();
  assert.equal((await reloadedJobs.get(runningJob.jobId))?.state, 'reconciliation-required');
});

test('quarantine guardrails refuse unsafe destinations, symlinks, hard links, and non-owner-only orphan files', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-quarantine-guardrails-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await seedApplicationRoot(root);

  // CLI rejects missing --quarantine-dir and conflicting --dry-run.
  const missingDirCli = runBackupCli(['cleanup-artifacts', dataRoot, '--confirm-quarantine-orphans']);
  assert.equal(missingDirCli.status, 1);
  assert.match(missingDirCli.stderr, /--quarantine-dir/i);

  const conflictingCli = runBackupCli([
    'cleanup-artifacts',
    dataRoot,
    '--dry-run',
    '--confirm-cleanup-derivatives',
  ]);
  assert.equal(conflictingCli.status, 1);
  assert.match(conflictingCli.stderr, /--dry-run/i);

  // Quarantine inside dataRoot is refused.
  await assert.rejects(
    cleanupApplicationArtifacts(dataRoot, {
      confirmQuarantineOrphans: true,
      quarantineDir: path.join(dataRoot, 'quarantine-inside'),
    }),
    /outside the data root/i,
  );

  // Existing quarantine directory is refused.
  const existingQuarantine = path.join(root, 'existing-quarantine');
  await mkdir(existingQuarantine, { mode: 0o700 });
  await assert.rejects(
    cleanupApplicationArtifacts(dataRoot, {
      confirmQuarantineOrphans: true,
      quarantineDir: existingQuarantine,
    }),
    /already exists/i,
  );

  // Symlinked orphan file is refused without creating quarantine dir.
  const outsideFile = path.join(root, 'outside.blob');
  await writeFile(outsideFile, Buffer.from('outside-secret'), { mode: 0o600 });
  const symlinkOrphan = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `art_${randomUUID()}.blob`);
  await symlink(outsideFile, symlinkOrphan);
  const q1 = path.join(root, 'q1');
  await assert.rejects(
    cleanupApplicationArtifacts(dataRoot, { confirmQuarantineOrphans: true, quarantineDir: q1 }),
    /unsafe orphan/i,
  );
  await assert.rejects(lstat(q1), { code: 'ENOENT' });
  await rm(symlinkOrphan);

  // Hard-linked (nlink > 1) orphan file is refused without creating quarantine dir.
  const hardlinkOrphan = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `art_${randomUUID()}.blob`);
  await link(outsideFile, hardlinkOrphan);
  const q2 = path.join(root, 'q2');
  await assert.rejects(
    cleanupApplicationArtifacts(dataRoot, { confirmQuarantineOrphans: true, quarantineDir: q2 }),
    /unsafe orphan/i,
  );
  await assert.rejects(lstat(q2), { code: 'ENOENT' });
  await rm(hardlinkOrphan);

  // Non-owner-only (0644) orphan file is refused without creating quarantine dir.
  const worldReadableOrphan = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `art_${randomUUID()}.blob`);
  await writeFile(worldReadableOrphan, Buffer.from('world-readable'), { mode: 0o644 });
  await chmod(worldReadableOrphan, 0o644);
  const q3 = path.join(root, 'q3');
  await assert.rejects(
    cleanupApplicationArtifacts(dataRoot, { confirmQuarantineOrphans: true, quarantineDir: q3 }),
    /unsafe orphan/i,
  );
  await assert.rejects(lstat(q3), { code: 'ENOENT' });
  await rm(worldReadableOrphan);

  // Ensure artifacts-v1 still has only the manifested source blob.
  assert.equal((await readdir(path.join(dataRoot, 'artifacts-v1', 'objects', 'source'))).length, 1);
});

test('restoreApplicationBackup keeps the integrity error prefix and lists exact orphan, corrupt, and missing artifact IDs', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-restore-ids-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project, artifacts, jobs, source } = await seedApplicationRoot(root);
  const job = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'restore-ids-job',
    requestDigest: hash('d'),
    mode: 'inspect',
    documentId: 'doc-restore',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-restore',
    issuePlanVersion: 1,
  });
  const reportMissing = await artifacts.putReport({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: job.jobId,
    bytes: Buffer.from('missing-report-bytes'),
  });
  const reportCorrupt = await artifacts.putReport({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: job.jobId,
    bytes: Buffer.from('corrupt-report-bytes'),
  });

  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);

  const manifestPath = path.join(bundle, 'application-backup-manifest-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    fileCount: number;
    totalBytes: number;
    files: Array<{ path: string; sizeBytes: number; sha256: string }>;
  };
  const { createHash } = await import('node:crypto');
  const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

  // Inject an orphan report, corrupt one report, and delete another report in the bundle payload + manifest.
  const orphanId = `art_${randomUUID()}`;
  const orphanRel = `artifacts-v1/objects/report/${orphanId}.blob`;
  const orphanBytes = Buffer.from('injected-orphan-report');
  await writeFile(path.join(bundle, 'payload', orphanRel), orphanBytes, { mode: 0o600 });
  manifest.files.push({ path: orphanRel, sizeBytes: orphanBytes.length, sha256: sha(orphanBytes) });

  const corruptRel = `artifacts-v1/objects/report/${reportCorrupt.artifactId}.blob`;
  const corruptBytes = Buffer.from('tampered-report-byte');
  await writeFile(path.join(bundle, 'payload', corruptRel), corruptBytes, { mode: 0o600 });
  const corruptEntry = manifest.files.find((item) => item.path === corruptRel)!;
  corruptEntry.sizeBytes = corruptBytes.length;
  corruptEntry.sha256 = sha(corruptBytes);

  const missingRel = `artifacts-v1/objects/report/${reportMissing.artifactId}.blob`;
  await rm(path.join(bundle, 'payload', missingRel));
  manifest.files = manifest.files.filter((item) => item.path !== missingRel);

  manifest.fileCount = manifest.files.length;
  manifest.totalBytes = manifest.files.reduce((sum, item) => sum + item.sizeBytes, 0);
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });

  await assert.rejects(
    restoreApplicationBackup(bundle, path.join(root, 'restored-fail')),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Artifact backup failed integrity or orphan checks/);
      assert.ok(error.message.includes(orphanId), 'includes orphan ID');
      assert.ok(error.message.includes(reportMissing.artifactId), 'includes missing ID');
      assert.ok(error.message.includes(reportCorrupt.artifactId), 'includes corrupt ID');
      return true;
    },
  );
});

test('package.json scripts and local-data-protection.md document offline artifact audit and cleanup commands', async () => {
  const pkg = JSON.parse(await readFile('package.json', 'utf8')) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts['backup:audit-artifacts'], 'node dist-server/local-backup.js audit-artifacts');
  assert.equal(pkg.scripts['backup:cleanup-artifacts'], 'node dist-server/local-backup.js cleanup-artifacts');

  const doc = await readFile('docs/security/local-data-protection.md', 'utf8');
  assert.match(doc, /audit-artifacts/);
  assert.match(doc, /cleanup-artifacts/);
  assert.match(doc, /--confirm-quarantine-orphans/);
  assert.match(doc, /--confirm-cleanup-derivatives/);
  assert.match(doc, /--dry-run/);
});
