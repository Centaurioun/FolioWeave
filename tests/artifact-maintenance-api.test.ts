import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { chmod, link, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { createAppServer } from '../server.ts';
import {
  ArtifactQuarantineManifestSchema,
  LocalArtifactStore,
} from '../src/server/artifact-store.ts';
import { createApplicationBackup, restoreApplicationBackup } from '../src/server/local-backup.ts';
import { LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    server,
    port: address.port,
    host: `127.0.0.1:${address.port}`,
    origin: `http://127.0.0.1:${address.port}`,
  };
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

function httpCall(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function createMaintenanceFixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-artifact-maint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({
    name: 'Maintenance Test Project',
    publicationTitle: 'Synthetic Magazine',
  });
  const jobStore = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  const artifactStore = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'), {
    jobStateLookup: async (jobId) => (await jobStore.get(jobId))?.state ?? null,
  });
  const app = await createAppServer({
    dataRoot,
    projectRepository: repository,
    artifactStore,
    jobStore,
  });
  const { server, port, host, origin } = await listen(app);
  t.after(() => closeServer(server));
  const token = app.locals.localApiToken as string;
  return { root, dataRoot, repository, project, jobStore, artifactStore, app, server, port, host, origin, token };
}

test('GET /api/maintenance/artifacts/audit returns sorted findings and enforces loopback + token auth', async (t) => {
  const { dataRoot, project, artifactStore, port, host, origin, token } = await createMaintenanceFixture(t);

  const sourceOk = await artifactStore.putSource({
    projectId: project.projectId,
    bytes: Buffer.from('valid-source'),
    validationStatus: 'structural',
  });
  const sourceMissing = await artifactStore.putSource({
    projectId: project.projectId,
    bytes: Buffer.from('will-be-missing'),
    validationStatus: 'structural',
  });
  const sourceCorrupt = await artifactStore.putSource({
    projectId: project.projectId,
    bytes: Buffer.from('will-be-corrupt'),
    validationStatus: 'structural',
  });

  const orphanB = `art_${randomUUID()}`;
  const orphanA = `art_${randomUUID()}`;
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanB}.blob`), Buffer.from('orphan-b'), { mode: 0o600 });
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphanA}.blob`), Buffer.from('orphan-a'), { mode: 0o600 });
  await rm(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${sourceMissing.artifactId}.blob`));
  await writeFile(
    path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${sourceCorrupt.artifactId}.blob`),
    Buffer.from('tampered-bytes'),
    { mode: 0o600 },
  );

  // Reject missing token
  const noToken = await httpCall(port, 'GET', '/api/maintenance/artifacts/audit', { Host: host });
  assert.equal(noToken.status, 403);

  // Reject wrong token
  const badToken = await httpCall(port, 'GET', '/api/maintenance/artifacts/audit', {
    Host: host,
    [LOCAL_API_TOKEN_HEADER]: 'invalid-token',
  });
  assert.equal(badToken.status, 403);

  // Reject localhost Host
  const localhostRes = await httpCall(port, 'GET', '/api/maintenance/artifacts/audit', {
    Host: `localhost:${port}`,
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(localhostRes.status, 403);

  // Reject cross-site Sec-Fetch-Site
  const crossSite = await httpCall(port, 'GET', '/api/maintenance/artifacts/audit', {
    Host: host,
    'Sec-Fetch-Site': 'cross-site',
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(crossSite.status, 403);

  // Succeed with canonical loopback headers + token (both same-origin and none)
  const ok = await httpCall(port, 'GET', '/api/maintenance/artifacts/audit', {
    Host: host,
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');
  const parsed = JSON.parse(ok.body) as {
    orphanFileIds: string[];
    missingArtifactIds: string[];
    corruptArtifactIds: string[];
  };
  assert.deepEqual(parsed.orphanFileIds, [orphanA, orphanB].sort());
  assert.deepEqual(parsed.missingArtifactIds, [sourceMissing.artifactId]);
  assert.deepEqual(parsed.corruptArtifactIds, [sourceCorrupt.artifactId]);
  assert.ok(!parsed.orphanFileIds.includes(sourceOk.artifactId));
});

test('POST /api/maintenance/artifacts/quarantine-orphans enforces origin/token/empty-body, quarantines verified orphans, skips unsafe entries', async (t) => {
  const { root, dataRoot, project, artifactStore, port, host, origin, token } = await createMaintenanceFixture(t);

  const validSourceBytes = Buffer.from('manifested-source-payload');
  const validSource = await artifactStore.putSource({
    projectId: project.projectId,
    bytes: validSourceBytes,
    validationStatus: 'structural',
  });

  const orphanId = `art_${randomUUID()}`;
  const orphanBytes = Buffer.from('unmanifested-orphan-blob');
  const orphanPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${orphanId}.blob`);
  await writeFile(orphanPath, orphanBytes, { mode: 0o600 });

  // Unsafe orphans: symlink, hardlink (nlink > 1), non-private permissions (0644)
  const symlinkOrphanId = `art_${randomUUID()}`;
  const hardlinkOrphanId = `art_${randomUUID()}`;
  const worldReadableOrphanId = `art_${randomUUID()}`;
  const externalFile = path.join(root, 'external-target.bin');
  await writeFile(externalFile, Buffer.from('external'), { mode: 0o600 });
  await symlink(externalFile, path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${symlinkOrphanId}.blob`));
  await link(externalFile, path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${hardlinkOrphanId}.blob`));
  const worldReadablePath = path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${worldReadableOrphanId}.blob`);
  await writeFile(worldReadablePath, Buffer.from('world-readable'), { mode: 0o644 });
  await chmod(worldReadablePath, 0o644);

  // Reject missing Origin on POST mutation
  const missingOrigin = await httpCall(port, 'POST', '/api/maintenance/artifacts/quarantine-orphans', {
    Host: host,
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(missingOrigin.status, 403);

  // Reject cross-origin Origin
  const crossOrigin = await httpCall(port, 'POST', '/api/maintenance/artifacts/quarantine-orphans', {
    Host: host,
    Origin: 'https://evil.example',
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(crossOrigin.status, 403);

  // Reject cross-site Sec-Fetch-Site
  const crossSite = await httpCall(port, 'POST', '/api/maintenance/artifacts/quarantine-orphans', {
    Host: host,
    Origin: origin,
    'Sec-Fetch-Site': 'cross-site',
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(crossSite.status, 403);

  // Reject user-supplied filesystem path in request body
  const withPathBody = await httpCall(
    port,
    'POST',
    '/api/maintenance/artifacts/quarantine-orphans',
    {
      Host: host,
      Origin: origin,
      'Sec-Fetch-Site': 'none',
      'Content-Type': 'application/json',
      [LOCAL_API_TOKEN_HEADER]: token,
    },
    JSON.stringify({ quarantineRoot: '/tmp/attacker-path' }),
  );
  assert.equal(withPathBody.status, 400);

  // Succeed with valid Origin, Sec-Fetch-Site: none (CLI script), token, and empty object body
  const ok = await httpCall(
    port,
    'POST',
    '/api/maintenance/artifacts/quarantine-orphans',
    {
      Host: host,
      Origin: origin,
      'Sec-Fetch-Site': 'none',
      'Content-Type': 'application/json',
      [LOCAL_API_TOKEN_HEADER]: token,
    },
    '{}',
  );
  assert.equal(ok.status, 200);
  const body = JSON.parse(ok.body) as {
    quarantineBatchId: string | null;
    quarantinedArtifactIds: string[];
    entries: Array<{ artifactId: string; kind: string; relativePath: string; sha256: string; sizeBytes: number }>;
    skippedUnsafeIds: string[];
  };
  assert.ok(body.quarantineBatchId && body.quarantineBatchId.startsWith('quarantine-'));
  assert.deepEqual(body.quarantinedArtifactIds, [orphanId]);
  assert.deepEqual(body.skippedUnsafeIds, [hardlinkOrphanId, symlinkOrphanId, worldReadableOrphanId].sort());
  assert.equal(body.entries.length, 1);
  assert.equal(body.entries[0]!.sha256, sha256(orphanBytes));
  assert.equal(body.entries[0]!.sizeBytes, orphanBytes.length);

  // Verify quarantined file moved out of artifacts-v1 into private 0700 folder with manifest
  await assert.rejects(lstat(orphanPath), { code: 'ENOENT' });
  const quarantineRoot = path.join(dataRoot, 'artifact-quarantine');
  const rootStat = await lstat(quarantineRoot);
  assert.equal(rootStat.mode & 0o077, 0);
  const batchDir = path.join(quarantineRoot, body.quarantineBatchId!);
  const batchStat = await lstat(batchDir);
  assert.equal(batchStat.mode & 0o077, 0);
  const manifestPath = path.join(batchDir, 'quarantine-manifest-v1.json');
  const manifestStat = await lstat(manifestPath);
  assert.equal(manifestStat.mode & 0o077, 0);
  const parsedManifest = ArtifactQuarantineManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')));
  assert.equal(parsedManifest.entries.length, 1);
  assert.equal(parsedManifest.entries[0]!.artifactId, orphanId);
  const quarantinedBytes = await readFile(path.join(batchDir, parsedManifest.entries[0]!.relativePath));
  assert.deepEqual(quarantinedBytes, orphanBytes);

  // Manifested blob must remain completely intact
  assert.deepEqual(await artifactStore.read(validSource.artifactId), validSourceBytes);
  // Unsafe entries were NOT moved
  await lstat(worldReadablePath);
});

test('POST /api/maintenance/artifacts/cleanup-derivatives deletes only eligible terminal derivatives', async (t) => {
  const { project, jobStore, artifactStore, port, host, origin, token } = await createMaintenanceFixture(t);

  const source = await artifactStore.putSource({
    projectId: project.projectId,
    bytes: Buffer.from('immutable-source'),
    validationStatus: 'structural',
  });

  const terminalJob = await jobStore.create({
    mode: 'inspect',
    projectId: project.projectId,
    documentId: 'doc-1',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
    idempotencyKey: 'maint-cleanup-terminal-1',
    requestDigest: sha256(Buffer.from('req-terminal')),
  });
  await jobStore.transition(terminalJob.jobId, 'running');
  await jobStore.transition(terminalJob.jobId, 'succeeded');

  const runningJob = await jobStore.create({
    mode: 'inspect',
    projectId: project.projectId,
    documentId: 'doc-2',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
    idempotencyKey: 'maint-cleanup-running-1',
    requestDigest: sha256(Buffer.from('req-running')),
  });
  await jobStore.transition(runningJob.jobId, 'running');

  const eligibleTerminal = await artifactStore.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: terminalJob.jobId,
    bytes: Buffer.from('eligible-terminal'),
    cleanupEligible: true,
  });
  const ineligibleTerminal = await artifactStore.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: terminalJob.jobId,
    bytes: Buffer.from('ineligible-terminal'),
    cleanupEligible: false,
  });
  const eligibleRunning = await artifactStore.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: runningJob.jobId,
    bytes: Buffer.from('eligible-running'),
    cleanupEligible: true,
  });

  // Missing Origin rejected
  const noOrigin = await httpCall(port, 'POST', '/api/maintenance/artifacts/cleanup-derivatives', {
    Host: host,
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(noOrigin.status, 403);

  // Valid request cleans only eligibleTerminal
  const res = await httpCall(port, 'POST', '/api/maintenance/artifacts/cleanup-derivatives', {
    Host: host,
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(res.status, 200);
  const parsed = JSON.parse(res.body) as { removedArtifactIds: string[] };
  assert.deepEqual(parsed.removedArtifactIds, [eligibleTerminal.artifactId]);
  await assert.rejects(artifactStore.read(eligibleTerminal.artifactId));
  assert.deepEqual(await artifactStore.read(ineligibleTerminal.artifactId), Buffer.from('ineligible-terminal'));
  assert.deepEqual(await artifactStore.read(eligibleRunning.artifactId), Buffer.from('eligible-running'));
  assert.deepEqual(await artifactStore.read(source.artifactId), Buffer.from('immutable-source'));
});

test('concurrent putSource/putDerivative serializes safely with quarantineOrphans so in-flight writes are never quarantined', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-concurrency-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storeRoot = path.join(root, 'artifacts-v1');
  const quarantineRoot = path.join(root, 'artifact-quarantine');

  let releaseInFlightWrite!: () => void;
  let notifyBlobPublished!: () => void;
  const blobPublished = new Promise<void>((resolve) => { notifyBlobPublished = resolve; });
  const allowManifestPersist = new Promise<void>((resolve) => { releaseInFlightWrite = resolve; });

  const store = new LocalArtifactStore(storeRoot, {
    async fault(point) {
      if (point === 'artifact-rename') {
        notifyBlobPublished();
        await allowManifestPersist;
      }
    },
  });
  await store.load();

  // Start putSource which pauses right after publishing the .blob file on disk and BEFORE manifest commit.
  const putPromise = store.putSource({
    projectId: 'proj-concurrent',
    bytes: Buffer.from('in-flight-source-bytes'),
    validationStatus: 'structural',
  });
  await blobPublished;

  // Trigger quarantineOrphans while putSource is mid-flight.
  const quarantinePromise = store.quarantineOrphans(quarantineRoot);
  // Release putSource after a brief tick so quarantineOrphans is already queued behind it.
  await new Promise((resolve) => setTimeout(resolve, 25));
  releaseInFlightWrite();

  const [published, quarantineResult] = await Promise.all([putPromise, quarantinePromise]);
  assert.deepEqual(quarantineResult.quarantinedArtifactIds, []);
  assert.equal(quarantineResult.quarantineDir, null);
  assert.deepEqual(await store.read(published.artifactId), Buffer.from('in-flight-source-bytes'));
});

test('createApplicationBackup fails closed with bounded offending artifact IDs before quarantine and succeeds after quarantine + shutdown', async (t) => {
  const { root, dataRoot, repository, project, artifactStore, server, port, host, origin, token } = await createMaintenanceFixture(t);

  const source = await artifactStore.putSource({
    projectId: project.projectId,
    bytes: Buffer.from('valid-backup-source'),
    validationStatus: 'structural',
  });
  const orphan1 = `art_${randomUUID()}`;
  const orphan2 = `art_${randomUUID()}`;
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphan1}.blob`), Buffer.from('o1'), { mode: 0o600 });
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphan2}.blob`), Buffer.from('o2'), { mode: 0o600 });

  // Quarantine orphans while server is running
  const qRes = await httpCall(port, 'POST', '/api/maintenance/artifacts/quarantine-orphans', {
    Host: host,
    Origin: origin,
    'Sec-Fetch-Site': 'none',
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(qRes.status, 200);
  const qBody = JSON.parse(qRes.body) as { quarantinedArtifactIds: string[] };
  assert.deepEqual(qBody.quarantinedArtifactIds, [orphan1, orphan2].sort());

  // Stop server and release writer lease so offline backup can run
  await closeServer(server);
  await releaseLeasedTestProjectRepository(repository);

  // Re-introduce an orphan briefly to verify createApplicationBackup lists its exact ID
  const blockerOrphan = `art_${randomUUID()}`;
  const blockerPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${blockerOrphan}.blob`);
  await writeFile(blockerPath, Buffer.from('blocker'), { mode: 0o600 });
  const failedBackupDir = path.join(root, 'backup-failed');
  await assert.rejects(
    createApplicationBackup(dataRoot, failedBackupDir),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Artifact backup failed integrity or orphan checks \(/);
      assert.ok(error.message.includes(`orphans: ${blockerOrphan}`));
      return true;
    },
  );
  await rm(blockerPath);

  // Now createApplicationBackup succeeds and excludes artifact-quarantine
  const cleanBackupDir = path.join(root, 'backup-clean');
  const backupResult = await createApplicationBackup(dataRoot, cleanBackupDir);
  const backupManifest = JSON.parse(await readFile(backupResult.manifestPath, 'utf8')) as {
    files: Array<{ path: string }>;
  };
  assert.ok(backupManifest.files.every((file) => !file.path.includes('artifact-quarantine')));

  // And restoreApplicationBackup succeeds cleanly
  const restoredDir = path.join(root, 'restored');
  await restoreApplicationBackup(cleanBackupDir, restoredDir);
  const restoredStore = new LocalArtifactStore(path.join(restoredDir, 'artifacts-v1'));
  await restoredStore.load();
  assert.deepEqual(await restoredStore.read(source.artifactId), Buffer.from('valid-backup-source'));
});

test('backup error diagnostics bound long lists of offending orphan IDs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-backup-bounded-ids-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const artifactStore = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifactStore.load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  await releaseLeasedTestProjectRepository(repository);

  for (let i = 0; i < 13; i += 1) {
    const id = `art_${randomUUID()}`;
    await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${id}.blob`), Buffer.from(`o-${i}`), { mode: 0o600 });
  }

  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'backup-out')),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Artifact backup failed integrity or orphan checks \(orphans: /);
      assert.ok(error.message.includes('... (+3 more)'));
      return true;
    },
  );
});

test('maintenance endpoints fail closed with 503 when server writer lease is revoked', async (t) => {
  const { repository, port, host, origin, token } = await createMaintenanceFixture(t);
  await releaseLeasedTestProjectRepository(repository);

  const quarantineRes = await httpCall(port, 'POST', '/api/maintenance/artifacts/quarantine-orphans', {
    Host: host,
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(quarantineRes.status, 503);

  const cleanupRes = await httpCall(port, 'POST', '/api/maintenance/artifacts/cleanup-derivatives', {
    Host: host,
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    [LOCAL_API_TOKEN_HEADER]: token,
  });
  assert.equal(cleanupRes.status, 503);
});
