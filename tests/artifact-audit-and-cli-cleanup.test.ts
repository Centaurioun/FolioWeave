import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createAppServer } from '../server.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
import {
  auditApplicationArtifacts,
  cleanupApplicationArtifacts,
} from '../src/server/artifact-audit-cleanup.ts';
import {
  acquireLocalDataLease,
  createApplicationBackup,
} from '../src/server/local-backup.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

const execFileAsync = promisify(execFile);
const PAIRING_SECRET = 'locally-configured-pairing-secret-0123456789abcdef';
const hash = (letter: string) => letter.repeat(64);

async function startServer(options: Parameters<typeof createAppServer>[0]) {
  const app = await createAppServer(options);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const localApiToken = app.locals.localApiToken as string;
  assert.ok(localApiToken, 'app.locals.localApiToken must be initialized');
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, localApiToken };
}

async function stopServer(server: Server) {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

async function setupDataRoot(root: string, options: { keepWriterLease?: boolean } = {}) {
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Audit Synthetic', publicationTitle: 'Audit Journal' });
  if (!options.keepWriterLease) {
    await releaseLeasedTestProjectRepository(repository);
  }
  const artifactRoot = path.join(dataRoot, 'artifacts-v1');
  const artifacts = new LocalArtifactStore(artifactRoot);
  await artifacts.load();
  const jobStore = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobStore.load();
  return { dataRoot, artifactRoot, repository, project, artifacts, jobStore };
}

async function runBackupCli(args: string[]) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', 'tsx', 'tools/local-backup.ts', ...args],
      { cwd: process.cwd() },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return { exitCode: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

test('GET /api/artifacts/audit requires local pairing when enabled and returns sorted read-only findings without leaking paths', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-http-audit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, artifactRoot, repository, project, artifacts, jobStore } = await setupDataRoot(root, {
    keepWriterLease: true,
  });

  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('immutable source bytes') });
  const corruptSource = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('corruptible source') });
  const missingSource = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('missing source') });

  // Tamper corruptSource, remove missingSource, and plant two unsorted orphan blobs.
  await writeFile(path.join(artifactRoot, 'objects', 'source', `${corruptSource.artifactId}.blob`), Buffer.from('tampered!!'), { mode: 0o600 });
  await rm(path.join(artifactRoot, 'objects', 'source', `${missingSource.artifactId}.blob`));
  const orphanZ = `art_ffffffff-ffff-4fff-8fff-${randomUUID().slice(-12)}`;
  const orphanA = `art_00000000-0000-4000-8000-${randomUUID().slice(-12)}`;
  const orphanZPath = path.join(artifactRoot, 'objects', 'report', `${orphanZ}.blob`);
  const orphanAPath = path.join(artifactRoot, 'objects', 'source', `${orphanA}.blob`);
  await writeFile(orphanZPath, Buffer.from('orphan-z'), { mode: 0o600 });
  await writeFile(orphanAPath, Buffer.from('orphan-a'), { mode: 0o600 });

  const { server, baseUrl, localApiToken } = await startServer({
    dataRoot,
    projectRepository: repository,
    artifactStore: artifacts,
    jobStore,
    pairingSecret: PAIRING_SECRET,
  });
  t.after(() => stopServer(server));

  const tokenHeaders = { [LOCAL_API_TOKEN_HEADER]: localApiToken };

  // Request without the per-boot local API token must fail closed with 403.
  const noTokenRes = await fetch(`${baseUrl}/api/artifacts/audit`);
  assert.equal(noTokenRes.status, 403);

  // Unauthenticated request (with local API token, without pairing session) must fail with 401 LOCAL_PAIRING_REQUIRED.
  const unauthRes = await fetch(`${baseUrl}/api/artifacts/audit`, {
    headers: tokenHeaders,
  });
  assert.equal(unauthRes.status, 401);
  assert.deepEqual(await unauthRes.json(), { error: 'LOCAL_PAIRING_REQUIRED' });

  // Pair via /api/local-identity/pair and capture session cookie.
  const pairRes = await fetch(`${baseUrl}/api/local-identity/pair`, {
    method: 'POST',
    headers: { ...tokenHeaders, 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ pairingSecret: PAIRING_SECRET }),
  });
  assert.equal(pairRes.status, 200);
  const cookieHeader = pairRes.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookieHeader && cookieHeader.startsWith('folio_local_session='));

  const authRes = await fetch(`${baseUrl}/api/artifacts/audit`, {
    headers: { ...tokenHeaders, Cookie: cookieHeader },
  });
  assert.equal(authRes.status, 200);
  assert.equal(authRes.headers.get('cache-control'), 'no-store');
  const rawBody = await authRes.text();
  assert.equal(rawBody.includes(root), false, 'HTTP response must not leak raw filesystem paths');
  assert.equal(rawBody.includes(artifactRoot), false, 'HTTP response must not leak artifact root path');

  const body = JSON.parse(rawBody) as {
    status: string;
    readOnly: boolean;
    counts: { orphanFiles: number; missingArtifacts: number; corruptArtifacts: number; totalIssues: number };
    orphanFileIds: string[];
    missingArtifactIds: string[];
    corruptArtifactIds: string[];
    notice: string;
  };
  assert.equal(body.status, 'issues-detected');
  assert.equal(body.readOnly, true);
  assert.deepEqual(body.orphanFileIds, [orphanA, orphanZ].sort());
  assert.deepEqual(body.missingArtifactIds, [missingSource.artifactId]);
  assert.deepEqual(body.corruptArtifactIds, [corruptSource.artifactId]);
  assert.deepEqual(body.counts, { orphanFiles: 2, missingArtifacts: 1, corruptArtifacts: 1, totalIssues: 4 });
  assert.match(body.notice, /yetim|çevrimdışı/i);

  // Confirm read-only: orphan blobs and valid source are completely untouched on disk.
  assert.deepEqual(await readFile(orphanAPath), Buffer.from('orphan-a'));
  assert.deepEqual(await readFile(orphanZPath), Buffer.from('orphan-z'));
  assert.deepEqual(await artifacts.read(source.artifactId), Buffer.from('immutable source bytes'));
});

test('createApplicationBackup error preserves prefix and lists exact orphan, missing, and corrupt artifact IDs', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-backup-error-ids-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, artifactRoot, project, artifacts } = await setupDataRoot(root);

  const corrupt = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('corrupt payload') });
  const missing = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('missing payload') });
  const orphanId = `art_${randomUUID()}`;
  await writeFile(path.join(artifactRoot, 'objects', 'source', `${corrupt.artifactId}.blob`), Buffer.from('broken!!'), { mode: 0o600 });
  await rm(path.join(artifactRoot, 'objects', 'source', `${missing.artifactId}.blob`));
  await writeFile(path.join(artifactRoot, 'objects', 'report', `${orphanId}.blob`), Buffer.from('orphan report'), { mode: 0o600 });

  const bundle = path.join(root, 'bundle');
  await assert.rejects(
    createApplicationBackup(dataRoot, bundle),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.startsWith('Artifact backup failed integrity or orphan checks'));
      assert.ok(error.message.includes(orphanId), 'error lists orphan ID');
      assert.ok(error.message.includes(missing.artifactId), 'error lists missing ID');
      assert.ok(error.message.includes(corrupt.artifactId), 'error lists corrupt ID');
      assert.ok(error.message.includes('audit-artifacts'), 'error directs operator to audit-artifacts');
      assert.ok(error.message.includes('cleanup-artifacts'), 'error directs operator to cleanup-artifacts');
      return true;
    },
  );
});

test('offline audit-artifacts and cleanup-artifacts CLI enforce lease, default to dry-run, quarantine orphans with 0700/0600, and unblock backup', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-cli-cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, artifactRoot, project, artifacts, jobStore } = await setupDataRoot(root);

  const sourceBytes = Buffer.from('immutable editorial source bytes');
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: sourceBytes });

  // Terminal succeeded job with cleanup-eligible derivative.
  const doneJob = await jobStore.create({
    projectId: project.projectId,
    idempotencyKey: 'done-job',
    requestDigest: hash('a'),
    mode: 'inspect',
    documentId: 'doc-1',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
  });
  const eligibleDerivative = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: doneJob.jobId,
    bytes: Buffer.from('eligible terminal derivative'),
    cleanupEligible: true,
  });
  await jobStore.transition(doneJob.jobId, 'running');
  await jobStore.transition(doneJob.jobId, 'succeeded', { resultArtifactIds: [] });

  // Non-terminal queued job with cleanup-eligible derivative (must NOT be removed).
  const activeJob = await jobStore.create({
    projectId: project.projectId,
    idempotencyKey: 'queued-job',
    requestDigest: hash('b'),
    mode: 'inspect',
    documentId: 'doc-1',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
  });
  const activeDerivative = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: activeJob.jobId,
    bytes: Buffer.from('active nonterminal derivative'),
    cleanupEligible: true,
  });

  // Plant an orphan blob.
  const orphanId = `art_${randomUUID()}`;
  const orphanBytes = Buffer.from('unmanifested orphan blob bytes');
  const orphanPath = path.join(artifactRoot, 'objects', 'source', `${orphanId}.blob`);
  await writeFile(orphanPath, orphanBytes, { mode: 0o600 });

  // 1. Active lease must block both audit-artifacts and cleanup-artifacts.
  const lease = await acquireLocalDataLease(dataRoot);
  await assert.rejects(auditApplicationArtifacts(dataRoot), /active or has a stale lease/i);
  await assert.rejects(cleanupApplicationArtifacts(dataRoot), /active or has a stale lease/i);
  await lease.release();

  // 2. CLI audit-artifacts reports orphan without modifying files.
  const auditCli = await runBackupCli(['audit-artifacts', dataRoot]);
  assert.equal(auditCli.exitCode, 0, auditCli.stderr);
  const auditJson = JSON.parse(auditCli.stdout) as { status: string; orphanFileIds: string[] };
  assert.equal(auditJson.status, 'issues-detected');
  assert.deepEqual(auditJson.orphanFileIds, [orphanId]);

  // 3. CLI cleanup-artifacts defaults to dry-run and modifies nothing.
  const dryRunCli = await runBackupCli(['cleanup-artifacts', dataRoot]);
  assert.equal(dryRunCli.exitCode, 0, dryRunCli.stderr);
  const dryRunJson = JSON.parse(dryRunCli.stdout) as {
    mode: string;
    dryRun: boolean;
    plannedQuarantineOrphanIds: string[];
    plannedCleanupDerivativeIds: string[];
    quarantinedOrphanIds: string[];
    removedDerivativeIds: string[];
  };
  assert.equal(dryRunJson.mode, 'dry-run');
  assert.equal(dryRunJson.dryRun, true);
  assert.deepEqual(dryRunJson.plannedQuarantineOrphanIds, [orphanId]);
  assert.deepEqual(dryRunJson.plannedCleanupDerivativeIds, [eligibleDerivative.artifactId]);
  assert.deepEqual(dryRunJson.quarantinedOrphanIds, []);
  assert.deepEqual(dryRunJson.removedDerivativeIds, []);
  assert.deepEqual(await readFile(orphanPath), orphanBytes);

  // 4. Contradictory --dry-run + --confirm-quarantine-orphans is refused.
  const badFlags = await runBackupCli(['cleanup-artifacts', dataRoot, '--dry-run', '--confirm-quarantine-orphans']);
  assert.notEqual(badFlags.exitCode, 0);

  // 5. Quarantine destination inside artifacts-v1 is refused.
  const badQuarantine = await runBackupCli([
    'cleanup-artifacts',
    dataRoot,
    '--confirm-quarantine-orphans',
    '--quarantine-dir',
    path.join(artifactRoot, 'nested-quarantine'),
  ]);
  assert.notEqual(badQuarantine.exitCode, 0);

  // 6. Confirmed quarantine + derivative cleanup succeeds with 0700/0600 permissions,
  //    preserves immutable source bytes and nonterminal derivative, and unblocks backup.
  const quarantineTarget = path.join(root, 'external-quarantine');
  const applyCli = await runBackupCli([
    'cleanup-artifacts',
    dataRoot,
    '--confirm-quarantine-orphans',
    '--quarantine-dir',
    quarantineTarget,
    '--confirm-cleanup-derivatives',
  ]);
  assert.equal(applyCli.exitCode, 0, applyCli.stderr);
  const applyJson = JSON.parse(applyCli.stdout) as {
    mode: string;
    dryRun: boolean;
    quarantinedOrphanIds: string[];
    removedDerivativeIds: string[];
    quarantineDir: string;
    quarantineManifestPath: string;
    auditAfter: { status: string; counts: { totalIssues: number } };
  };
  assert.equal(applyJson.mode, 'applied');
  assert.equal(applyJson.dryRun, false);
  assert.deepEqual(applyJson.quarantinedOrphanIds, [orphanId]);
  assert.deepEqual(applyJson.removedDerivativeIds, [eligibleDerivative.artifactId]);
  assert.equal(applyJson.auditAfter.status, 'clean');
  assert.equal(applyJson.auditAfter.counts.totalIssues, 0);

  // Verify quarantined file & permissions (0700 dirs, 0600 files).
  const quarantinedBlob = path.join(quarantineTarget, 'source', `${orphanId}.blob`);
  assert.deepEqual(await readFile(quarantinedBlob), orphanBytes);
  assert.equal((await lstat(quarantineTarget)).mode & 0o777, 0o700);
  assert.equal((await lstat(path.join(quarantineTarget, 'source'))).mode & 0o777, 0o700);
  assert.equal((await lstat(quarantinedBlob)).mode & 0o777, 0o600);
  assert.equal((await lstat(applyJson.quarantineManifestPath)).mode & 0o777, 0o600);
  await assert.rejects(lstat(orphanPath), { code: 'ENOENT' });

  // Verify source bytes and non-terminal derivative remain intact.
  const reloadedArtifacts = new LocalArtifactStore(artifactRoot);
  await reloadedArtifacts.load();
  assert.deepEqual(await reloadedArtifacts.read(source.artifactId), sourceBytes);
  assert.deepEqual(await reloadedArtifacts.read(activeDerivative.artifactId), Buffer.from('active nonterminal derivative'));
  await assert.rejects(reloadedArtifacts.read(eligibleDerivative.artifactId));

  // Offline application backup now succeeds!
  const backupDir = path.join(root, 'clean-backup');
  const backupResult = await createApplicationBackup(dataRoot, backupDir);
  assert.ok(backupResult.backupId);
});
