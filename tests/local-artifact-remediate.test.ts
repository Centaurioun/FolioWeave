import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, cp, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { verifyAndNormalizeApplicationPayload } from '../src/server/backup-verifier.ts';
import { observeLocalArtifactRoot } from '../src/server/local-artifact-observation.ts';
import { acquireLocalDataLease, quarantineOrphanArtifacts } from '../src/server/local-backup.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const execFileAsync = promisify(execFile);
const tsxBin = path.resolve('node_modules/.bin/tsx');
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function createOfflineDataRoot(baseDir: string) {
  const dataRoot = path.join(baseDir, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const repo = await createLeasedTestProjectRepository(dataRoot);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Diagnostics', publicationTitle: 'Test Journal' });
  await releaseLeasedTestProjectRepository(repo);

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('source-bytes') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const job = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'diag-job',
    requestDigest: 'a'.repeat(64),
    mode: 'inspect',
    documentId: 'doc-1',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan-1',
    issuePlanVersion: 1,
  });
  const derivative = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: job.jobId,
    bytes: Buffer.from('derivative-bytes'),
  });
  const report = await artifacts.putReport({
    projectId: project.projectId,
    sourceArtifactId: source.artifactId,
    jobId: job.jobId,
    bytes: Buffer.from('report-bytes'),
  });
  await jobs.transition(job.jobId, 'running');
  await jobs.transition(job.jobId, 'succeeded', { resultArtifactIds: [derivative.artifactId, report.artifactId] });

  return { dataRoot, source, derivative, report };
}

test('backup-verifier reports bounded sorted diagnostics across source, derivative, and report directories', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-diag-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, source, derivative, report } = await createOfflineDataRoot(root);

  const cloneTight = async (name: string) => {
    const dest = path.join(root, name);
    await cp(dataRoot, dest, { recursive: true });
    const tighten = async (dir: string): Promise<void> => {
      await chmod(dir, 0o700);
      for (const entry of await readdir(dir)) {
        const full = path.join(dir, entry);
        if ((await lstat(full)).isDirectory()) await tighten(full);
        else await chmod(full, 0o600);
      }
    };
    await tighten(dest);
    return dest;
  };

  // Case 1: combined orphan, missing, corrupt, and unexpected across all 3 artifact directories
  const mixed = await cloneTight('mixed');
  const orphanSource = `art_${randomUUID()}`;
  const orphanDerivative = `art_${randomUUID()}`;
  const orphanReport = `art_${randomUUID()}`;
  await writeFile(path.join(mixed, 'artifacts-v1', 'objects', 'source', `${orphanSource}.blob`), 'o1', { mode: 0o600 });
  await writeFile(path.join(mixed, 'artifacts-v1', 'objects', 'derivative', `${orphanDerivative}.blob`), 'o2', { mode: 0o600 });
  await writeFile(path.join(mixed, 'artifacts-v1', 'objects', 'report', `${orphanReport}.blob`), 'o3', { mode: 0o600 });
  await rm(path.join(mixed, 'artifacts-v1', 'objects', 'derivative', `${derivative.artifactId}.blob`));
  await writeFile(path.join(mixed, 'artifacts-v1', 'objects', 'report', `${report.artifactId}.blob`), Buffer.alloc(report.sizeBytes, 0x55), { mode: 0o600 });
  await writeFile(path.join(mixed, 'artifacts-v1', 'objects', 'source', 'stray.tmp'), 'stray', { mode: 0o600 });

  let mixedErr = '';
  try {
    await verifyAndNormalizeApplicationPayload(mixed);
    assert.fail('expected integrity error');
  } catch (error) {
    mixedErr = (error as Error).message;
  }
  assert.ok(mixedErr.startsWith('Artifact backup failed integrity or orphan checks'));
  const expectedOrphans = [orphanSource, orphanDerivative, orphanReport].sort().join(', ');
  assert.ok(mixedErr.includes(`orphan=[${expectedOrphans}]`), mixedErr);
  assert.ok(mixedErr.includes(`missing=[${derivative.artifactId}]`), mixedErr);
  assert.ok(mixedErr.includes(`corrupt=[${report.artifactId}]`), mixedErr);
  assert.ok(mixedErr.includes('unexpected=[objects/source/stray.tmp]'), mixedErr);
  assert.ok(mixedErr.includes('quarantine-orphans'), mixedErr);
  assert.ok(source.artifactId.startsWith('art_'));

  // Case 2: bounded truncation when >20 orphan IDs exist
  const many = await cloneTight('many');
  for (let i = 0; i < 25; i++) {
    const id = `art_${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
    await writeFile(path.join(many, 'artifacts-v1', 'objects', 'report', `${id}.blob`), `r-${i}`, { mode: 0o600 });
  }
  let manyErr = '';
  try {
    await verifyAndNormalizeApplicationPayload(many);
    assert.fail('expected bounded orphan error');
  } catch (error) {
    manyErr = (error as Error).message;
  }
  assert.ok(manyErr.includes('+5 more]'), manyErr);
});

test('lease-locked offline orphan quarantine moves unreferenced blobs safely without deleting referenced blobs', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, source, derivative, report } = await createOfflineDataRoot(root);

  const orphanA = `art_${randomUUID()}`;
  const orphanB = `art_${randomUUID()}`;
  const orphanC = `art_${randomUUID()}`;
  const bytesA = Buffer.from('orphan-source-payload');
  const bytesB = Buffer.from('orphan-derivative-payload');
  const bytesC = Buffer.from('orphan-report-payload');
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanA}.blob`), bytesA, { mode: 0o600 });
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${orphanB}.blob`), bytesB, { mode: 0o600 });
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphanC}.blob`), bytesC, { mode: 0o600 });

  // Active lease must block offline quarantine
  const lease = await acquireLocalDataLease(dataRoot);
  const blockedDest = path.join(root, 'quarantine-blocked');
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, blockedDest), /lease|active/i);
  await assert.rejects(lstat(blockedDest), { code: 'ENOENT' });
  await lease.release();

  // Overlapping and existing destinations are refused
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, path.join(dataRoot, 'q-inside')), /outside/i);
  const existing = path.join(root, 'existing-q');
  await mkdir(existing, { mode: 0o700 });
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, existing), /already exists/i);

  // Execute quarantine via CLI tools/local-artifact-remediate.ts
  const quarantineDest = path.join(root, 'quarantine-1');
  const { stdout } = await execFileAsync(tsxBin, [
    'tools/local-artifact-remediate.ts',
    'quarantine-orphans',
    dataRoot,
    quarantineDest,
  ]);
  const receipt = JSON.parse(stdout.trim()) as {
    quarantinedCount: number;
    quarantinedIds: string[];
    manifestPath: string;
    totalBytes: number;
  };
  assert.equal(receipt.quarantinedCount, 3);
  assert.deepEqual([...receipt.quarantinedIds].sort(), [orphanA, orphanB, orphanC].sort());
  assert.equal(receipt.totalBytes, bytesA.length + bytesB.length + bytesC.length);

  // Orphans moved (bytes preserved in quarantine, removed from artifacts-v1)
  assert.deepEqual(await readFile(path.join(quarantineDest, 'objects', 'source', `${orphanA}.blob`)), bytesA);
  assert.deepEqual(await readFile(path.join(quarantineDest, 'objects', 'derivative', `${orphanB}.blob`)), bytesB);
  assert.deepEqual(await readFile(path.join(quarantineDest, 'objects', 'report', `${orphanC}.blob`)), bytesC);
  const qManifest = JSON.parse(await readFile(receipt.manifestPath, 'utf8')) as {
    format: string;
    status: string;
    journalFile: string;
    quarantinedCount: number;
    totalBytes: number;
    entries: Array<{ artifactId: string; sha256: string; sizeBytes: number }>;
  };
  assert.equal(qManifest.format, 'folioweave-orphan-quarantine-v1');
  assert.equal(qManifest.status, 'complete');
  assert.equal(qManifest.journalFile, 'quarantine-journal-v1.ndjson');
  assert.equal(qManifest.quarantinedCount, 3);
  assert.equal(qManifest.totalBytes, bytesA.length + bytesB.length + bytesC.length);
  assert.equal(qManifest.entries.find((e) => e.artifactId === orphanA)?.sha256, sha256(bytesA));
  assert.equal((await lstat(receipt.manifestPath)).mode & 0o777, 0o600);
  const journalPath = path.join(quarantineDest, 'quarantine-journal-v1.ndjson');
  assert.equal((await lstat(journalPath)).mode & 0o777, 0o600);
  const journalLines = (await readFile(journalPath, 'utf8')).trim().split('\n');
  assert.equal(journalLines.length, 3);

  // Referenced artifacts remain intact and payload passes verification & observation
  const observation = await observeLocalArtifactRoot(path.join(dataRoot, 'artifacts-v1'));
  assert.equal(observation.state, 'stable');
  assert.deepEqual(observation.orphanFileIds, []);
  await verifyAndNormalizeApplicationPayload(dataRoot);
  assert.ok(await lstat(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${source.artifactId}.blob`)));
  assert.ok(await lstat(path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${derivative.artifactId}.blob`)));
  assert.ok(await lstat(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${report.artifactId}.blob`)));
});

test('orphan quarantine refuses symlinked/hardlinked orphan blobs and unexpected entries before moving anything', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-unsafe-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, source } = await createOfflineDataRoot(root);

  const outside = path.join(root, 'outside.blob');
  await writeFile(outside, 'outside', { mode: 0o600 });
  const symlinkOrphan = `art_${randomUUID()}`;
  await symlink(outside, path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${symlinkOrphan}.blob`));
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, path.join(root, 'q-sym')), /Unsafe orphan/i);
  await rm(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${symlinkOrphan}.blob`));

  const hardlinkOrphan = `art_${randomUUID()}`;
  await link(
    path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${source.artifactId}.blob`),
    path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${hardlinkOrphan}.blob`),
  );
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, path.join(root, 'q-hard')), /Unsafe orphan/i);
  await rm(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${hardlinkOrphan}.blob`));

  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', 'unexpected.txt'), 'x', { mode: 0o600 });
  await assert.rejects(quarantineOrphanArtifacts(dataRoot, path.join(root, 'q-unexp')), /Unexpected non-blob/i);
});

async function listQuarantinedBlobPaths(quarantineRoot: string): Promise<string[]> {
  const found: string[] = [];
  for (const kind of ['source', 'derivative', 'report']) {
    const names = (await readdir(path.join(quarantineRoot, 'objects', kind))).sort();
    for (const name of names) found.push(`objects/${kind}/${name}`);
  }
  return found.sort();
}

function createExdevError(): NodeJS.ErrnoException {
  return Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
}

test('mid-loop quarantine error leaves an in_progress manifest and synced journal matching every moved blob', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-midloop-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);

  const orphanA = `art_${randomUUID()}`;
  const orphanB = `art_${randomUUID()}`;
  const orphanC = `art_${randomUUID()}`;
  const bytesA = Buffer.from('orphan-midloop-source');
  const bytesB = Buffer.from('orphan-midloop-derivative');
  const bytesC = Buffer.from('orphan-midloop-report');
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanA}.blob`), bytesA, { mode: 0o600 });
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${orphanB}.blob`), bytesB, { mode: 0o600 });
  await writeFile(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphanC}.blob`), bytesC, { mode: 0o600 });

  const quarantineDest = path.join(root, 'quarantine-interrupted');
  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, quarantineDest, {
      onBeforeMove(_entry, index) {
        if (index === 1) throw Object.assign(new Error('Simulated ENOSPC mid-loop'), { code: 'ENOSPC' });
      },
    }),
    /ENOSPC/,
  );

  const manifestPath = path.join(quarantineDest, 'quarantine-manifest-v1.json');
  const journalPath = path.join(quarantineDest, 'quarantine-journal-v1.ndjson');
  assert.equal((await lstat(manifestPath)).mode & 0o777, 0o600);
  assert.equal((await lstat(journalPath)).mode & 0o777, 0o600);

  const topEntries = await readdir(quarantineDest);
  assert.equal(topEntries.some((name) => name.endsWith('.tmp')), false);

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    status: string;
    plannedCount: number;
    quarantinedCount: number;
    totalBytes: number;
    entries: Array<{ artifactId: string; relativePath: string; sha256: string; sizeBytes: number }>;
  };
  assert.equal(manifest.status, 'in_progress');
  assert.equal(manifest.plannedCount, 3);
  assert.equal(manifest.quarantinedCount, 1);
  assert.equal(manifest.totalBytes, bytesA.length);
  assert.deepEqual(manifest.entries.map((entry) => entry.artifactId), [orphanA]);

  const journalRecords = (await readFile(journalPath, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { event: string; entry: { artifactId: string; relativePath: string } });
  assert.equal(journalRecords.length, 1);
  assert.equal(journalRecords[0]!.event, 'blob_moved');
  assert.equal(journalRecords[0]!.entry.artifactId, orphanA);

  const presentBlobs = await listQuarantinedBlobPaths(quarantineDest);
  assert.deepEqual(presentBlobs, [`objects/source/${orphanA}.blob`]);
  assert.deepEqual(presentBlobs, manifest.entries.map((entry) => entry.relativePath));
  assert.ok(await lstat(path.join(dataRoot, 'artifacts-v1', 'objects', 'derivative', `${orphanB}.blob`)));
  assert.ok(await lstat(path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphanC}.blob`)));
});

test('failed EXDEV copies unlink destPath and are not recorded, while valid EXDEV copies succeed', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-exdev-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);

  const orphanId = `art_${randomUUID()}`;
  const blobPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`);
  const originalBytes = Buffer.from('same-size-payload-A');
  const tamperedBytes = Buffer.from('same-size-payload-B');
  await writeFile(blobPath, originalBytes, { mode: 0o600 });

  // Case 1: SHA-256 mismatch during EXDEV copy cleans up destPath and records nothing
  const destHashFail = path.join(root, 'q-exdev-hash-fail');
  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, destHashFail, {
      async onBeforeMove() {
        await writeFile(blobPath, tamperedBytes, { mode: 0o600 });
      },
      async renameBlob() {
        throw createExdevError();
      },
    }),
    /integrity check failed/i,
  );
  assert.deepEqual(await listQuarantinedBlobPaths(destHashFail), []);
  await assert.rejects(lstat(path.join(destHashFail, 'quarantine-journal-v1.ndjson')), { code: 'ENOENT' });
  const hashFailManifest = JSON.parse(await readFile(path.join(destHashFail, 'quarantine-manifest-v1.json'), 'utf8')) as {
    status: string;
    quarantinedCount: number;
    entries: unknown[];
  };
  assert.equal(hashFailManifest.status, 'in_progress');
  assert.equal(hashFailManifest.quarantinedCount, 0);
  assert.deepEqual(hashFailManifest.entries, []);

  // Case 2: Post-copy (dev, ino) mismatch cleans up destPath and records nothing
  const destInodeFail = path.join(root, 'q-exdev-inode-fail');
  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, destInodeFail, {
      async renameBlob() {
        throw createExdevError();
      },
      async onAfterExdevCopy({ sourcePath }) {
        const replacementPath = path.join(root, 'replacement.blob');
        await writeFile(replacementPath, tamperedBytes, { mode: 0o600 });
        await rename(replacementPath, sourcePath);
      },
    }),
    /changed during quarantine copy/i,
  );
  assert.deepEqual(await listQuarantinedBlobPaths(destInodeFail), []);
  await assert.rejects(lstat(path.join(destInodeFail, 'quarantine-journal-v1.ndjson')), { code: 'ENOENT' });

  // Case 3: Valid EXDEV copy succeeds and finalizes with status complete
  const destOk = path.join(root, 'q-exdev-ok');
  const result = await quarantineOrphanArtifacts(dataRoot, destOk, {
    async renameBlob() {
      throw createExdevError();
    },
  });
  assert.equal(result.status, 'complete');
  assert.equal(result.quarantinedCount, 1);
  assert.deepEqual(await readFile(path.join(destOk, 'objects', 'source', `${orphanId}.blob`)), tamperedBytes);
  await assert.rejects(lstat(blobPath), { code: 'ENOENT' });
});

test('quarantine fails closed when artifact-manifest-v1.json changes before moves or restore marker exists', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-gates-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);

  const orphanId = `art_${randomUUID()}`;
  const blobPath = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`);
  await writeFile(blobPath, Buffer.from('gate-test-orphan'), { mode: 0o600 });

  // 1. Presence of application-restore-state-v1.json fails closed before creating target
  const restoreMarkerPath = path.join(dataRoot, 'application-restore-state-v1.json');
  await writeFile(restoreMarkerPath, '{"schemaVersion":1}\n', { mode: 0o600 });
  const restoreBlockedDest = path.join(root, 'q-restore-blocked');
  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, restoreBlockedDest),
    /RESTORE_REPROVISION_REQUIRED|application-restore-state-v1\.json/i,
  );
  await assert.rejects(lstat(restoreBlockedDest), { code: 'ENOENT' });
  assert.ok(await lstat(blobPath));
  await rm(restoreMarkerPath);

  // 2. Replacing artifact-manifest-v1.json (new inode or modified bytes) before first move fails closed
  const manifestPath = path.join(dataRoot, 'artifacts-v1', 'artifact-manifest-v1.json');
  const originalManifest = await readFile(manifestPath, 'utf8');
  const manifestChangedDest = path.join(root, 'q-manifest-changed');
  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, manifestChangedDest, {
      async beforeFirstMove() {
        await writeFile(manifestPath, `${originalManifest}\n`, { mode: 0o600 });
      },
    }),
    /Artifact manifest changed before orphan quarantine/i,
  );
  assert.deepEqual(await listQuarantinedBlobPaths(manifestChangedDest), []);
  assert.ok(await lstat(blobPath));
});
