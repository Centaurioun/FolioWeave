import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ProjectRepository } from '../src/server/repository.ts';
import { acquireLocalDataLease, createLocalBackup, restoreLocalBackup } from '../src/server/local-backup.ts';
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

test('restore removes reserved target with rmdir on rename failure, sets 0o700 before rename, and allows immediate retry', async (t) => {
  const root = await tempRoot('folioweave-backup-rollback-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const restoreRoot = path.join(root, 'restored');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Rollback Test', publicationTitle: 'Test Journal' });
  await createLocalBackup(sourceRoot, backupPath);

  let observedReservedDir = false;
  let observedStagedMode = 0;
  await assert.rejects(
    restoreLocalBackup(backupPath, restoreRoot, {
      async fault(point, context) {
        if (point === 'restore-publish-rename') {
          observedReservedDir = (await lstat(context.target)).isDirectory();
          observedStagedMode = (await lstat(context.staged)).mode & 0o777;
          throw new Error('injected publish rename failure');
        }
      },
    }),
    /injected publish rename failure/,
  );

  assert.equal(observedReservedDir, true, 'target directory should be reserved before rename');
  assert.equal(observedStagedMode, 0o700, 'staged directory should already have 0o700 permissions before rename');
  await assert.rejects(lstat(restoreRoot), { code: 'ENOENT' });
  const remainingEntries = await readdir(root);
  assert.equal(remainingEntries.some((entry) => entry.startsWith('.restored.restore-')), false, 'staging directory removed on rollback');

  // Immediate retry to the same destination must succeed without manual cleanup.
  const retried = await restoreLocalBackup(backupPath, restoreRoot);
  assert.ok(retried.fileCount > 0);
  const reopened = new ProjectRepository(restoreRoot);
  await reopened.ensureInitialized();
  assert.equal(reopened.getWorkspaceSnapshot(project.projectId)?.project.name, 'Rollback Test');
});

test('restore reports rollback failure alongside rename failure, ignores rollback ENOENT, and preserves non-empty targets', async (t) => {
  const root = await tempRoot('folioweave-backup-rollback-errors-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  await createLocalBackup(sourceRoot, backupPath);

  // 1. Non-ENOENT rollback failure must be reported alongside the primary rename error.
  const failedRollbackTarget = path.join(root, 'rollback-fail');
  await assert.rejects(
    restoreLocalBackup(backupPath, failedRollbackTarget, {
      fault(point) {
        if (point === 'restore-publish-rename') throw new Error('injected publish rename failure');
        if (point === 'restore-rollback-rmdir') {
          const err = new Error('EACCES: permission denied, rmdir') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /injected publish rename failure/);
      assert.match(error.message, /EACCES: permission denied, rmdir/);
      const cause = error.cause as { renameError?: Error; rollbackError?: NodeJS.ErrnoException } | undefined;
      assert.equal(cause?.renameError?.message, 'injected publish rename failure');
      assert.equal(cause?.rollbackError?.code, 'EACCES');
      return true;
    },
  );
  await rmdir(failedRollbackTarget);

  // 2. ENOENT during rollback must be ignored so the original rename error surfaces cleanly.
  const enoentRollbackTarget = path.join(root, 'rollback-enoent');
  await assert.rejects(
    restoreLocalBackup(backupPath, enoentRollbackTarget, {
      async fault(point, context) {
        if (point === 'restore-publish-rename') {
          await rmdir(context.target);
          throw new Error('injected publish rename failure');
        }
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'injected publish rename failure');
      return true;
    },
  );

  // 3. Rollback must never delete a directory that became non-empty.
  const nonEmptyTarget = path.join(root, 'rollback-non-empty');
  await assert.rejects(
    restoreLocalBackup(backupPath, nonEmptyTarget, {
      async fault(point, context) {
        if (point === 'restore-publish-rename') {
          await writeFile(path.join(context.target, 'preserve.txt'), 'caller-data', { mode: 0o600 });
          throw new Error('injected publish rename failure');
        }
      },
    }),
    /injected publish rename failure/,
  );
  assert.equal(await readFile(path.join(nonEmptyTarget, 'preserve.txt'), 'utf8'), 'caller-data');
});

