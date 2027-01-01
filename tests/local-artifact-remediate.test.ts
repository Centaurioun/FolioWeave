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
import { copyOrphanBlobToStaging, type CandidateOrphanBlob } from '../src/server/r03/artifact-quarantine.ts';
import { APPLICATION_RESTORE_STATE } from '../src/server/r03/backup-contracts.ts';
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

async function seedTwoOrphans(dataRoot: string) {
  const orphanA = `art_${randomUUID()}`;
  const orphanB = `art_${randomUUID()}`;
  const bytesA = Buffer.from('orphan-a-payload');
  const bytesB = Buffer.from('orphan-b-payload');
  const pathA = path.join(dataRoot, 'artifacts-v1', 'objects', 'source', `${orphanA}.blob`);
  const pathB = path.join(dataRoot, 'artifacts-v1', 'objects', 'report', `${orphanB}.blob`);
  await writeFile(pathA, bytesA, { mode: 0o600 });
  await writeFile(pathB, bytesB, { mode: 0o600 });
  return { orphanA, orphanB, bytesA, bytesB, pathA, pathB };
}

async function listStagingEntries(parentDir: string): Promise<string[]> {
  return (await readdir(parentDir)).filter((name) => name.startsWith('.quarantine-staging-'));
}

test('simulated mid-run copy failure leaves all source blobs intact and removes staging directory', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-enospc-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);
  const { bytesA, bytesB, pathA, pathB } = await seedTwoOrphans(dataRoot);
  const quarantineDest = path.join(root, 'quarantine-enospc');

  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, quarantineDest, {
      fault: (event) => {
        if (event.point === 'before-copy-blob' && event.candidateIndex === 1) {
          throw Object.assign(new Error('Simulated ENOSPC during copy'), { code: 'ENOSPC' });
        }
      },
    }),
    /Simulated ENOSPC/i,
  );

  assert.deepEqual(await readFile(pathA), bytesA);
  assert.deepEqual(await readFile(pathB), bytesB);
  await assert.rejects(lstat(quarantineDest), { code: 'ENOENT' });
  assert.deepEqual(await listStagingEntries(root), []);
});

test('copyOrphanBlobToStaging unlinks partial destination file on EXDEV integrity or identity mismatch', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-mismatch-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifactId = `art_${randomUUID()}`;
  const sourcePath = path.join(root, `${artifactId}.blob`);
  const bytes = Buffer.from('expected-orphan-bytes');
  await writeFile(sourcePath, bytes, { mode: 0o600 });
  const stat = await lstat(sourcePath);

  const candidate: CandidateOrphanBlob = {
    artifactId,
    kind: 'source',
    sourcePath,
    relativePath: `objects/source/${artifactId}.blob`,
    sizeBytes: bytes.length,
    sha256: sha256(bytes),
    dev: stat.dev,
    ino: stat.ino,
  };

  // Case 1: Integrity (SHA-256) mismatch unlinks destination immediately
  const destIntegrity = path.join(root, 'dest-integrity.blob');
  await assert.rejects(
    copyOrphanBlobToStaging({
      candidate,
      destPath: destIntegrity,
      maxBytes: 1024,
      copyBlobFile: async (_src, dst) => {
        await writeFile(dst, Buffer.from('corrupt-bytes'), { mode: 0o600 });
        return { sizeBytes: bytes.length, sha256: '0'.repeat(64), dev: stat.dev, ino: stat.ino };
      },
    }),
    /integrity check failed/i,
  );
  await assert.rejects(lstat(destIntegrity), { code: 'ENOENT' });

  // Case 2: Post-copy source (dev, ino) identity mismatch unlinks destination immediately
  const destIdentity = path.join(root, 'dest-identity.blob');
  await assert.rejects(
    copyOrphanBlobToStaging({
      candidate,
      destPath: destIdentity,
      maxBytes: 1024,
      fault: async (event) => {
        if (event.point === 'after-copy-before-verify') {
          const replacementPath = path.join(root, `${artifactId}.replacement`);
          await writeFile(replacementPath, bytes, { mode: 0o600 });
          await rename(replacementPath, sourcePath);
        }
      },
    }),
    /changed during quarantine copy/i,
  );
  await assert.rejects(lstat(destIdentity), { code: 'ENOENT' });
});

test('mutating artifact-manifest-v1.json before commit aborts quarantine without unlinking source blobs', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-pin-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);
  const { bytesA, bytesB, pathA, pathB } = await seedTwoOrphans(dataRoot);
  const quarantineDest = path.join(root, 'quarantine-manifest-changed');

  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, quarantineDest, {
      fault: async (event) => {
        if (event.point === 'before-commit') {
          const original = await readFile(event.manifestPath, 'utf8');
          await writeFile(event.manifestPath, `${original}\n`, { mode: 0o600 });
        }
      },
    }),
    /manifest changed during orphan quarantine/i,
  );

  assert.deepEqual(await readFile(pathA), bytesA);
  assert.deepEqual(await readFile(pathB), bytesB);
  await assert.rejects(lstat(quarantineDest), { code: 'ENOENT' });
  assert.deepEqual(await listStagingEntries(root), []);
});

test('presence of application-restore-state-v1.json blocks quarantine before any filesystem writes occur', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-quarantine-restore-gate-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await createOfflineDataRoot(root);
  const { bytesA, bytesB, pathA, pathB } = await seedTwoOrphans(dataRoot);
  await writeFile(
    path.join(dataRoot, APPLICATION_RESTORE_STATE),
    JSON.stringify({ schemaVersion: 1, pending: true }),
    { mode: 0o600 },
  );

  const quarantineParent = path.join(root, 'out');
  await mkdir(quarantineParent, { mode: 0o700 });
  const quarantineDest = path.join(quarantineParent, 'quarantine-blocked-restore');

  await assert.rejects(
    quarantineOrphanArtifacts(dataRoot, quarantineDest),
    /application-restore-state-v1\.json/i,
  );

  assert.deepEqual(await readdir(quarantineParent), []);
  assert.deepEqual(await readFile(pathA), bytesA);
  assert.deepEqual(await readFile(pathB), bytesB);
});
