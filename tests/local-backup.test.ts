import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ProjectRepository } from '../src/server/repository.ts';
import { RestorePostPublishSyncError, acquireLocalDataLease, createLocalBackup, restoreLocalBackup } from '../src/server/local-backup.ts';
import {
  DEFAULT_BACKUP_CHUNK_BYTES,
  InFlightMemoryBudget,
  runBackupStreamPipeline,
} from '../src/server/backup-stream-pipeline.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';

async function tempRoot(prefix: string) {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

test('local backup restores validated workspace and exact source bytes with private permissions', async (t) => {
  const root = await tempRoot('folioweave-backup-roundtrip-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const restoreRoot = path.join(root, 'restored');
  const source = await buildSyntheticDocxBuffer('simple-article');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic issue', publicationTitle: 'Test Journal' });
  const input = await repository.ingestBuffer(project.projectId, 'article.docx', source, false);

  const result = await createLocalBackup(sourceRoot, backupPath);
  assert.equal(result.fileCount, 7);
  const workspaceBytes = await readFile(path.join(sourceRoot, 'workspace-v1.json'));
  const sourceEntries = await readdir(path.join(sourceRoot, 'source-bytes'));
  const sourceSizes = await Promise.all(sourceEntries.map(async name => (await readFile(path.join(sourceRoot, 'source-bytes', name))).length));
  assert.equal(result.totalBytes, workspaceBytes.length + sourceSizes.reduce((sum, size) => sum + size, 0));
  assert.equal((await lstat(backupPath)).mode & 0o777, 0o700);
  assert.equal((await lstat(path.join(backupPath, 'backup-manifest-v1.json'))).mode & 0o777, 0o600);
  assert.equal((await lstat(path.join(backupPath, 'source-bytes'))).mode & 0o777, 0o700);
  assert.equal((await lstat(path.join(backupPath, 'source-bytes', `${input.file.fileId}.blob`))).mode & 0o777, 0o600);

  const restored = await restoreLocalBackup(backupPath, restoreRoot);
  assert.equal(restored.fileCount, 7);
  const reopened = new ProjectRepository(restoreRoot);
  await reopened.ensureInitialized();
  assert.equal((await lstat(restoreRoot)).mode & 0o777, 0o700);
  assert.equal((await lstat(path.join(restoreRoot, 'source-bytes'))).mode & 0o777, 0o700);
  assert.equal((await lstat(path.join(restoreRoot, 'workspace-v1.json'))).mode & 0o777, 0o600);
  assert.equal((await lstat(path.join(restoreRoot, 'source-bytes', `${input.file.fileId}.blob`))).mode & 0o777, 0o600);
  assert.deepEqual(reopened.getFileBuffer(input.file.fileId), source);
  assert.equal(reopened.getFile(input.file.fileId)?.sha256, crypto.createHash('sha256').update(source).digest('hex'));
  assert.equal(reopened.getWorkspaceSnapshot(project.projectId)?.project.name, 'Synthetic issue');
});

test('backup refuses to overwrite an existing destination and restore refuses nonempty destinations', async (t) => {
  const root = await tempRoot('folioweave-backup-no-overwrite-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const existing = path.join(root, 'existing');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  await createLocalBackup(sourceRoot, backupPath);
  await assert.rejects(createLocalBackup(sourceRoot, backupPath), /exist/i);
  await mkdir(existing);
  await writeFile(path.join(existing, 'keep.txt'), 'preserve');
  await assert.rejects(restoreLocalBackup(backupPath, existing), /empty|exist/i);
  assert.equal(await readFile(path.join(existing, 'keep.txt'), 'utf8'), 'preserve');
});

test('backup does not change permissions on the caller-owned parent directory', async (t) => {
  const root = await tempRoot('folioweave-backup-parent-mode-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  await chmod(root, 0o755);
  await createLocalBackup(sourceRoot, path.join(root, 'backup'));
  assert.equal((await lstat(root)).mode & 0o777, 0o755);
});

test('restore rejects incomplete and corrupt backups before publishing a destination', async (t) => {
  const root = await tempRoot('folioweave-backup-corrupt-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const missingRestore = path.join(root, 'missing-restore');
  const corruptRestore = path.join(root, 'corrupt-restore');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic', publicationTitle: 'Journal' });
  const input = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  await createLocalBackup(sourceRoot, backupPath);
  await rm(path.join(backupPath, 'source-bytes', `${input.file.fileId}.blob`));
  await assert.rejects(restoreLocalBackup(backupPath, missingRestore), /missing|incomplete|integrity/i);
  await assert.rejects(lstat(missingRestore));

  await createLocalBackup(sourceRoot, path.join(root, 'backup-good'));
  const goodBackup = path.join(root, 'backup-good');
  await writeFile(path.join(goodBackup, 'source-bytes', `${input.file.fileId}.blob`), 'tampered');
  await assert.rejects(restoreLocalBackup(goodBackup, corruptRestore), /digest|integrity|hash/i);
  await assert.rejects(lstat(corruptRestore));
});

test('restore refuses symlinked backup payloads and symlinked destination roots', async (t) => {
  const root = await tempRoot('folioweave-backup-symlink-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(path.join(root, 'source'));
  await repository.ensureInitialized();
  const backupPath = path.join(root, 'backup');
  await createLocalBackup(path.join(root, 'source'), backupPath);
  const outside = path.join(root, 'outside');
  await mkdir(outside);
  const payload = path.join(backupPath, 'workspace-v1.json');
  const saved = await readFile(payload);
  await rm(payload);
  await symlink(path.join(outside, 'workspace-v1.json'), payload);
  await assert.rejects(restoreLocalBackup(backupPath, path.join(root, 'symlink-payload-restore')), /symlink|unsafe/i);
  await rm(payload);
  await writeFile(payload, saved, { mode: 0o600 });
  const alias = path.join(root, 'destination-alias');
  await symlink(outside, alias);
  await assert.rejects(restoreLocalBackup(backupPath, alias), /symlink|unsafe|already exist/i);
});

test('legacy restore preserves a shared parent mode and uses the configured data-root lease for projects-v1', async (t) => {
  const root = await tempRoot('folioweave-backup-lease-parent-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  await createLocalBackup(sourceRoot, backupPath);

  const sharedParent = path.join(root, 'shared-parent');
  await mkdir(sharedParent);
  await chmod(sharedParent, 0o755);
  await restoreLocalBackup(backupPath, path.join(sharedParent, 'restored-workspace'));
  assert.equal((await lstat(sharedParent)).mode & 0o777, 0o755);

  const dataRoot = path.join(root, 'application-data');
  await mkdir(dataRoot, { mode: 0o700 });
  const priorDataDir = process.env.FOLIOWEAVE_DATA_DIR;
  process.env.FOLIOWEAVE_DATA_DIR = dataRoot;
  try {
    const activeServerLease = await acquireLocalDataLease(dataRoot);
    await assert.rejects(restoreLocalBackup(backupPath, path.join(dataRoot, 'projects-v1')), /lease|in use|offline/i);
    await activeServerLease.release();
    assert.equal((await lstat(dataRoot)).mode & 0o777, 0o700);
  } finally {
    if (priorDataDir === undefined) delete process.env.FOLIOWEAVE_DATA_DIR;
    else process.env.FOLIOWEAVE_DATA_DIR = priorDataDir;
  }
});

test('backup enforces configured byte bounds and rejects insecure source roots', async (t) => {
  const root = await tempRoot('folioweave-backup-bounds-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  const emptyRoot = path.join(root, 'empty');
  await mkdir(emptyRoot, { mode: 0o700 });
  await assert.rejects(createLocalBackup(emptyRoot, path.join(root, 'empty-backup')), /workspace manifest/i);
  assert.deepEqual(await readdir(emptyRoot), []);
  await assert.rejects(createLocalBackup(sourceRoot, path.join(root, 'too-small'), { maxBytes: 1 }), /limit|bounded/i);
  await chmod(sourceRoot, 0o755);
  await assert.rejects(createLocalBackup(sourceRoot, path.join(root, 'insecure')), /private|permission|owner-only/i);
});

test('restore rejects a backup with no completion manifest and manifest path traversal', async (t) => {
  const root = await tempRoot('folioweave-backup-manifest-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();

  const incomplete = path.join(root, 'incomplete');
  await createLocalBackup(sourceRoot, incomplete);
  await rm(path.join(incomplete, 'backup-manifest-v1.json'));
  await assert.rejects(restoreLocalBackup(incomplete, path.join(root, 'incomplete-restore')), /backup manifest|incomplete|unsafe/i);

  const traversed = path.join(root, 'traversed');
  await createLocalBackup(sourceRoot, traversed);
  const manifestPath = path.join(traversed, 'backup-manifest-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { files: Array<{ path: string }> };
  manifest.files[0]!.path = '../../outside.txt';
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  await assert.rejects(restoreLocalBackup(traversed, path.join(root, 'traversal-restore')), /unsafe path/i);
});

test('backup-stream-pipeline enforces worker concurrency, in-flight memory ceiling, and clean abort settlement', async () => {
  let maxObservedWorkers = 0;
  let maxObservedBytes = 0;
  let lastObservedBytes = -1;

  const items = Array.from({ length: 12 }, (_, index) => index);
  const { results, stats } = await runBackupStreamPipeline(
    items,
    {
      concurrency: 4,
      chunkBytes: DEFAULT_BACKUP_CHUNK_BYTES,
      maxInFlightBytes: 2 * DEFAULT_BACKUP_CHUNK_BYTES,
      onWorkerStart: (active) => {
        if (active > maxObservedWorkers) maxObservedWorkers = active;
      },
      onBudgetChange: (inFlight) => {
        if (inFlight > maxObservedBytes) maxObservedBytes = inFlight;
        lastObservedBytes = inFlight;
      },
    },
    async (item, context) => {
      const release = await context.budget.acquire(context.chunkBytes, context.signal);
      try {
        await new Promise((resolve) => setTimeout(resolve, (item % 3) * 5 + 2));
        return item * 2;
      } finally {
        release();
      }
    },
  );

  assert.deepEqual(results, items.map((item) => item * 2));
  assert.ok(maxObservedWorkers <= 4);
  assert.ok(stats.peakActiveWorkers <= 4);
  assert.ok(maxObservedBytes <= 2 * DEFAULT_BACKUP_CHUNK_BYTES);
  assert.ok(stats.peakInFlightBytes <= 2 * DEFAULT_BACKUP_CHUNK_BYTES);
  assert.equal(lastObservedBytes, 0);

  // Verify cancellation aborts pending tasks and waits for active tasks to close before rejecting.
  let openHandles = 0;
  let startedCount = 0;
  let handlesOpenAtRejection = -1;
  const abortItems = Array.from({ length: 10 }, (_, index) => index);
  await assert.rejects(
    runBackupStreamPipeline(
      abortItems,
      { concurrency: 3, chunkBytes: 1024, maxInFlightBytes: 3 * 1024 },
      async (item, context) => {
        startedCount += 1;
        openHandles += 1;
        const release = await context.budget.acquire(context.chunkBytes, context.signal);
        try {
          if (item === 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            throw new Error('synthetic worker failure');
          }
          await new Promise((resolve) => setTimeout(resolve, 25));
          return item;
        } finally {
          release();
          openHandles -= 1;
        }
      },
    ).catch((error) => {
      handlesOpenAtRejection = openHandles;
      throw error;
    }),
    /synthetic worker failure/,
  );
  assert.equal(handlesOpenAtRejection, 0, 'all active worker handles must be closed before pipeline rejects');
  assert.ok(startedCount < abortItems.length, 'pending tasks must be cancelled after the first error');

  // Direct budget check rejects requests larger than maxBytes.
  const tightBudget = new InFlightMemoryBudget(1024);
  await assert.rejects(tightBudget.acquire(2048), /exceeds in-flight memory budget/i);
});

test('local backup and restore honor bounded pipeline options, deterministic manifest ordering, and validation-only repository mode', async (t) => {
  const root = await tempRoot('folioweave-backup-streaming-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupSerial = path.join(root, 'backup-serial');
  const backupConcurrent = path.join(root, 'backup-concurrent');
  const restoredRoot = path.join(root, 'restored');

  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Streaming Issue', publicationTitle: 'Test Journal' });
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const ingested: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await repository.ingestBuffer(project.projectId, `article-${i}.docx`, docx, false);
    ingested.push(res.file.fileId);
  }

  // Validation-only mode validates all blobs without populating fileBuffers.
  const validationRepo = new ProjectRepository(sourceRoot);
  await validationRepo.ensureInitialized({ validationOnly: true, pipeline: { concurrency: 2, maxInFlightBytes: 128 * 1024 } });
  assert.ok(validationRepo.listProjects().some((item) => item.projectId === project.projectId));
  for (const fileId of ingested) {
    assert.equal(validationRepo.getFileBuffer(fileId), undefined, 'validationOnly must not retain fileBuffers in memory');
  }

  let peakWorkers = 0;
  let peakBytes = 0;
  let endBytes = -1;
  const fixedNow = () => new Date('2026-01-01T00:00:00.000Z');
  await createLocalBackup(sourceRoot, backupSerial, { concurrency: 1, now: fixedNow });
  await createLocalBackup(sourceRoot, backupConcurrent, {
    concurrency: 2,
    chunkBytes: 64 * 1024,
    maxInFlightBytes: 128 * 1024,
    now: fixedNow,
    onWorkerStart: (active) => { if (active > peakWorkers) peakWorkers = active; },
    onBudgetChange: (inFlight) => { if (inFlight > peakBytes) peakBytes = inFlight; endBytes = inFlight; },
  });

  assert.ok(peakWorkers <= 2);
  assert.ok(peakBytes <= 128 * 1024);
  assert.equal(endBytes, 0);

  const serialManifest = JSON.parse(await readFile(path.join(backupSerial, 'backup-manifest-v1.json'), 'utf8')) as {
    files: Array<{ path: string; sha256: string; sizeBytes: number }>;
  };
  const concurrentManifest = JSON.parse(await readFile(path.join(backupConcurrent, 'backup-manifest-v1.json'), 'utf8')) as {
    files: Array<{ path: string; sha256: string; sizeBytes: number }>;
  };
  assert.deepEqual(concurrentManifest.files, serialManifest.files, 'manifest file entries must be byte-identical regardless of concurrency');
  const sortedPaths = [...concurrentManifest.files.map((item) => item.path)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(concurrentManifest.files.map((item) => item.path), sortedPaths);

  let restorePeakWorkers = 0;
  let restorePeakBytes = 0;
  await restoreLocalBackup(backupConcurrent, restoredRoot, {
    concurrency: 2,
    chunkBytes: 64 * 1024,
    maxInFlightBytes: 128 * 1024,
    onWorkerStart: (active) => { if (active > restorePeakWorkers) restorePeakWorkers = active; },
    onBudgetChange: (inFlight) => { if (inFlight > restorePeakBytes) restorePeakBytes = inFlight; },
  });
  assert.ok(restorePeakWorkers <= 2);
  assert.ok(restorePeakBytes <= 128 * 1024);

  // Tampering a blob must still fail validationOnly initialization.
  await writeFile(path.join(restoredRoot, 'source-bytes', `${ingested[0]}.blob`), Buffer.from('corrupted-bytes'), { mode: 0o600 });
  const tamperedRepo = new ProjectRepository(restoredRoot);
  await assert.rejects(tamperedRepo.ensureInitialized({ validationOnly: true }), /integrity check failed/i);
});

test('legacy restore cleans up completely on injected rename failure and retries cleanly', async (t) => {
  const root = await tempRoot('folioweave-backup-rename-fault-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const restoreParent = path.join(root, 'parent');
  const restoreRoot = path.join(restoreParent, 'restored');
  await mkdir(restoreParent, { mode: 0o700 });
  const source = await buildSyntheticDocxBuffer('simple-article');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Retryable', publicationTitle: 'Test Journal' });
  const input = await repository.ingestBuffer(project.projectId, 'article.docx', source, false);
  await createLocalBackup(sourceRoot, backupPath);

  let checkedPreRenameState = false;
  await assert.rejects(
    restoreLocalBackup(backupPath, restoreRoot, {
      fault: async (point) => {
        if (point === 'before-publish-rename') {
          await assert.rejects(lstat(restoreRoot), { code: 'ENOENT' });
          const stagedName = (await readdir(restoreParent)).find((name) => name.startsWith('.restored.restore-'));
          assert.ok(stagedName, 'expected staged directory before rename');
          assert.equal((await lstat(path.join(restoreParent, stagedName))).mode & 0o777, 0o700);
          checkedPreRenameState = true;
          throw new Error('Simulated legacy rename failure');
        }
      },
    }),
    /Simulated legacy rename failure/,
  );
  assert.equal(checkedPreRenameState, true);
  await assert.rejects(lstat(restoreRoot), { code: 'ENOENT' });
  assert.deepEqual(await readdir(restoreParent), []);
  await assert.rejects(lstat(path.join(root, '.parent.folioweave-active.lock')), { code: 'ENOENT' });

  // Immediate retry succeeds without manual cleanup
  await restoreLocalBackup(backupPath, restoreRoot);
  const reopened = new ProjectRepository(restoreRoot);
  await reopened.ensureInitialized();
  assert.equal((await lstat(restoreRoot)).mode & 0o777, 0o700);
  assert.deepEqual(reopened.getFileBuffer(input.file.fileId), source);
});

test('legacy restore reports post-rename parent sync failure explicitly without deleting published target', async (t) => {
  const root = await tempRoot('folioweave-backup-sync-fault-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const restoreParent = path.join(root, 'parent');
  const restoreRoot = path.join(restoreParent, 'restored');
  await mkdir(restoreParent, { mode: 0o700 });
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  await createLocalBackup(sourceRoot, backupPath);

  let caught: unknown;
  try {
    await restoreLocalBackup(backupPath, restoreRoot, {
      fault: (point) => {
        if (point === 'after-publish-rename-before-parent-sync') {
          throw new Error('Simulated parent sync EIO');
        }
      },
    });
    assert.fail('expected RestorePostPublishSyncError');
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof RestorePostPublishSyncError);
  assert.equal(caught.published, true);
  assert.equal(caught.target, path.join(await realpath(restoreParent), 'restored'));
  assert.equal(caught.parent, await realpath(restoreParent));
  assert.match(caught.message, /Simulated parent sync EIO/);

  // Published target remains intact, staging is gone, and lease is released
  assert.equal((await lstat(restoreRoot)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(restoreParent), ['restored']);
  await assert.rejects(lstat(path.join(root, '.parent.folioweave-active.lock')), { code: 'ENOENT' });
  const reopened = new ProjectRepository(restoreRoot);
  await reopened.ensureInitialized();
  await assert.rejects(restoreLocalBackup(backupPath, restoreRoot), /exist/i);
});

test('legacy restore detects pre-lease target creation without modifying existing destination', async (t) => {
  const root = await tempRoot('folioweave-backup-prelease-target-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const restoreParent = path.join(root, 'parent');
  const restoreRoot = path.join(restoreParent, 'restored');
  await mkdir(restoreParent, { mode: 0o700 });
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  await createLocalBackup(sourceRoot, backupPath);

  await assert.rejects(
    restoreLocalBackup(backupPath, restoreRoot, {
      fault: async (point) => {
        if (point === 'before-acquire-lease') {
          await mkdir(restoreRoot, { mode: 0o755 });
          await chmod(restoreRoot, 0o755);
          await writeFile(path.join(restoreRoot, 'keep.txt'), 'owned', { mode: 0o600 });
        }
      },
    }),
    /exist/i,
  );
  assert.equal((await lstat(restoreRoot)).mode & 0o777, 0o755);
  assert.equal(await readFile(path.join(restoreRoot, 'keep.txt'), 'utf8'), 'owned');
  assert.deepEqual(await readdir(restoreParent), ['restored']);
  await assert.rejects(lstat(path.join(root, '.parent.folioweave-active.lock')), { code: 'ENOENT' });
});
