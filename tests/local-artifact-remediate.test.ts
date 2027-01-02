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
    entries: Array<{ artifactId: string; sha256: string; sizeBytes: number }>;
  };
  assert.equal(qManifest.format, 'folioweave-orphan-quarantine-v1');
  assert.equal(qManifest.entries.find((e) => e.artifactId === orphanA)?.sha256, sha256(bytesA));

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

async function writeOrphanBlob(dataRoot: string, kind: 'source' | 'derivative' | 'report', payload: Buffer) {
  const artifactId = `art_${randomUUID()}`;
  const blobPath = path.join(dataRoot, 'artifacts-v1', 'objects', kind, `${artifactId}.blob`);
  await writeFile(blobPath, payload, { mode: 0o600 });
  return { artifactId, blobPath, payload };
}

function createExdevError(): NodeJS.ErrnoException {
  const error = new Error('Simulated cross-device link') as NodeJS.ErrnoException;
  error.code = 'EXDEV';
  return error;
}

async function replaceFileWithNewInode(targetPath: string, bytes: Buffer, tempDir: string): Promise<void> {
  const stagingPath = path.join(tempDir, `replace-${randomUUID()}`);
  await writeFile(stagingPath, bytes, { mode: 0o600 });
  await rename(stagingPath, targetPath);
}

test('orphan quarantine rolls back moved blobs and removes empty target dirs on mid-loop failure', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-q-rollback-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);

  const first = await writeOrphanBlob(dataRoot, 'source', Buffer.from('orphan-one-bytes'));
  const second = await writeOrphanBlob(dataRoot, 'derivative', Buffer.from('orphan-two-bytes'));
  const quarantineDest = path.join(root, 'quarantine-mid-fail');

  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, quarantineDest, {
      fault: async (event) => {
        if (event.point === 'before-move-blob' && event.index === 1) {
          throw new Error('simulated mid-loop move error');
        }
      },
    }),
    /simulated mid-loop move error/,
  );

  // Both blobs are restored/present in artifacts-v1 with intact bytes and 0o600 permissions
  assert.deepEqual(await readFile(first.blobPath), first.payload);
  assert.deepEqual(await readFile(second.blobPath), second.payload);
  assert.equal((await lstat(first.blobPath)).mode & 0o777, 0o600);
  // Empty quarantine directory tree was cleaned up
  await assert.rejects(lstat(quarantineDest), { code: 'ENOENT' });
});

test('EXDEV copyAcrossDevicesAndUnlink removes destPath on hash mismatch and post-copy inode change', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-q-exdev-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);

  // Case 1: SHA-256 mismatch (same size and inode overwritten in place before EXDEV copy)
  const hashOrphan = await writeOrphanBlob(dataRoot, 'source', Buffer.from('aaaa1111'));
  const hashDest = path.join(root, 'quarantine-exdev-hash');
  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, hashDest, {
      fault: async (event) => {
        if (event.point !== 'force-exdev-on-rename') return;
        await writeFile(hashOrphan.blobPath, Buffer.from('bbbb2222'), { mode: 0o600 });
        throw createExdevError();
      },
    }),
    /Quarantine copy integrity check failed/,
  );
  await assert.rejects(lstat(path.join(hashDest, 'objects', 'source', `${hashOrphan.artifactId}.blob`)), { code: 'ENOENT' });
  await assert.rejects(lstat(hashDest), { code: 'ENOENT' });
  await rm(hashOrphan.blobPath);

  // Case 2: Post-copy source (dev, ino) change during EXDEV fallback
  const inoOrphan = await writeOrphanBlob(dataRoot, 'report', Buffer.from('cccc3333'));
  const inoDest = path.join(root, 'quarantine-exdev-ino');
  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, inoDest, {
      fault: async (event) => {
        if (event.point === 'force-exdev-on-rename') throw createExdevError();
        if (event.point !== 'after-exdev-copy-before-source-check') return;
        await replaceFileWithNewInode(inoOrphan.blobPath, Buffer.from('cccc3333'), root);
      },
    }),
    /Orphan artifact changed during quarantine copy/,
  );
  await assert.rejects(lstat(path.join(inoDest, 'objects', 'report', `${inoOrphan.artifactId}.blob`)), { code: 'ENOENT' });
  await assert.rejects(lstat(inoDest), { code: 'ENOENT' });
});

test('rollback failure writes partial forensic manifest and never overwrites existing sourcePath', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-q-partial-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);

  const first = await writeOrphanBlob(dataRoot, 'source', Buffer.from('first-orphan'));
  const second = await writeOrphanBlob(dataRoot, 'derivative', Buffer.from('second-orphan'));
  const third = await writeOrphanBlob(dataRoot, 'report', Buffer.from('third-orphan'));
  const replacementBytes = Buffer.from('new-file-at-source-path');
  const quarantineDest = path.join(root, 'quarantine-partial');

  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, quarantineDest, {
      fault: async (event) => {
        if (event.point === 'before-move-blob' && event.index === 2) {
          throw new Error('third blob failed');
        }
        if (event.point === 'before-rollback-blob' && event.artifactId === first.artifactId) {
          await writeFile(first.blobPath, replacementBytes, { mode: 0o600 });
        }
      },
    }),
    /partial forensic manifest written/i,
  );

  // Second blob rolled back cleanly; first blob stayed in quarantine without overwriting new file at sourcePath
  assert.deepEqual(await readFile(second.blobPath), second.payload);
  assert.deepEqual(await readFile(first.blobPath), replacementBytes);
  assert.deepEqual(await readFile(third.blobPath), third.payload);
  const strandedPath = path.join(quarantineDest, 'objects', 'source', `${first.artifactId}.blob`);
  assert.deepEqual(await readFile(strandedPath), first.payload);

  const manifestPath = path.join(quarantineDest, 'quarantine-manifest-v1.json');
  assert.equal((await lstat(manifestPath)).mode & 0o777, 0o600);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    status: string;
    quarantinedCount: number;
    totalBytes: number;
    entries: Array<{ artifactId: string; sha256: string }>;
  };
  assert.equal(manifest.status, 'partial-rollback-failed');
  assert.equal(manifest.quarantinedCount, 1);
  assert.equal(manifest.totalBytes, first.payload.length);
  assert.equal(manifest.entries.length, 1);
  assert.equal(manifest.entries[0]?.artifactId, first.artifactId);
  assert.equal(manifest.entries[0]?.sha256, sha256(first.payload));
});

test('manifest drift and application-restore-state-v1.json abort quarantine before any move occurs', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-q-guards-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);

  const orphan = await writeOrphanBlob(dataRoot, 'source', Buffer.from('guarded-orphan'));
  const manifestPath = path.join(dataRoot, 'artifacts-v1', 'artifact-manifest-v1.json');

  // Case 1: Manifest replaced (new inode) between scan and move loop
  const driftDest = path.join(root, 'quarantine-drift');
  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, driftDest, {
      fault: async (event) => {
        if (event.point !== 'before-manifest-reverify') return;
        const current = await readFile(manifestPath);
        await replaceFileWithNewInode(manifestPath, current, root);
      },
    }),
    /Artifact manifest changed before orphan quarantine move execution/,
  );
  assert.deepEqual(await readFile(orphan.blobPath), orphan.payload);
  await assert.rejects(lstat(driftDest), { code: 'ENOENT' });

  // Case 2: application-restore-state-v1.json blocks quarantine before scan or dir creation
  const restoreStatePath = path.join(dataRoot, 'application-restore-state-v1.json');
  await writeFile(restoreStatePath, JSON.stringify({ status: 'pending' }), { mode: 0o600 });
  const restoreDest = path.join(root, 'quarantine-restore-blocked');
  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, restoreDest),
    /application-restore-state-v1\.json/i,
  );
  assert.deepEqual(await readFile(orphan.blobPath), orphan.payload);
  await assert.rejects(lstat(restoreDest), { code: 'ENOENT' });
});
