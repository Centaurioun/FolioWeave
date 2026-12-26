import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  RestorePostPublishSyncError,
  RestoreTransactionJournalSchema,
  acquireLocalDataLease,
  createLocalBackup,
  restoreLocalBackup,
  setRestoreRenameForTest,
} from '../src/server/local-backup.ts';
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

test('local restore cleans up staged dir and transaction journal on failed rename without leaking empty target', async (t) => {
  const root = await tempRoot('folioweave-backup-rename-fail-');
  t.after(async () => {
    setRestoreRenameForTest(null);
    await rm(root, { recursive: true, force: true });
  });
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const target = path.join(root, 'restored');
  const journalPath = path.join(root, '.restored.folioweave-restore-tx.json');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  await createLocalBackup(sourceRoot, backupPath);

  let observedStagedMode = 0;
  let observedJournalMode = 0;
  let observedJournalPhase = '';
  let targetExistedBeforeRename = true;
  setRestoreRenameForTest(async (from, to) => {
    observedStagedMode = (await lstat(String(from))).mode & 0o777;
    const journalStat = await lstat(journalPath);
    observedJournalMode = journalStat.mode & 0o777;
    const journal = RestoreTransactionJournalSchema.parse(JSON.parse(await readFile(journalPath, 'utf8')));
    observedJournalPhase = journal.phase;
    assert.equal(journal.targetName, path.basename(String(to)));
    assert.equal(journal.stagedName, path.basename(String(from)));
    try {
      await lstat(String(to));
      targetExistedBeforeRename = true;
    } catch (error) {
      targetExistedBeforeRename = (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
    const err = Object.assign(new Error('synthetic rename failure'), { code: 'EIO' });
    throw err;
  });

  await assert.rejects(restoreLocalBackup(backupPath, target), /synthetic rename failure/);
  assert.equal(observedStagedMode, 0o700, 'staged directory must be chmod 0o700 before rename');
  assert.equal(observedJournalMode, 0o600, 'transaction journal must be mode 0o600');
  assert.equal(observedJournalPhase, 'publishing', 'transaction journal must be in publishing phase before rename');
  assert.equal(targetExistedBeforeRename, false, 'target must not be pre-created before rename');

  await assert.rejects(lstat(target), { code: 'ENOENT' });
  await assert.rejects(lstat(journalPath), { code: 'ENOENT' });
  const entries = await readdir(root);
  assert.equal(entries.some((entry) => entry.startsWith('.restored.restore-')), false);

  // Immediate retry succeeds cleanly after clearing fault injection
  setRestoreRenameForTest(null);
  await restoreLocalBackup(backupPath, target);
  assert.equal((await lstat(target)).mode & 0o777, 0o700);
  await assert.rejects(lstat(journalPath), { code: 'ENOENT' });
});

test('local restore reconciles valid crash journals (staging residue and matching empty reserved target) and preserves non-matching targets', async (t) => {
  const root = await tempRoot('folioweave-backup-crash-reconcile-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  await createLocalBackup(sourceRoot, backupPath);

  // 1. Simulated crash during staging with leftover staging dir and valid journal
  const target1 = path.join(root, 'restored-staging');
  const staged1Name = `.restored-staging.restore-${crypto.randomUUID()}`;
  const staged1 = path.join(root, staged1Name);
  const journal1 = path.join(root, '.restored-staging.folioweave-restore-tx.json');
  await mkdir(staged1, { mode: 0o700 });
  await writeFile(path.join(staged1, 'partial.tmp'), 'leftover', { mode: 0o600 });
  await writeFile(journal1, JSON.stringify({
    schemaVersion: 1,
    format: 'folioweave-restore-tx-v1',
    targetName: 'restored-staging',
    stagedName: staged1Name,
    phase: 'staging',
    createdAt: new Date().toISOString(),
  }), { mode: 0o600 });

  await restoreLocalBackup(backupPath, target1);
  await assert.rejects(lstat(staged1), { code: 'ENOENT' });
  await assert.rejects(lstat(journal1), { code: 'ENOENT' });
  assert.ok((await lstat(target1)).isDirectory());

  // 2. Simulated crash with empty reserved target matching (dev, ino)
  const target2 = path.join(root, 'restored-reserved');
  const staged2Name = `.restored-reserved.restore-${crypto.randomUUID()}`;
  const staged2 = path.join(root, staged2Name);
  const journal2 = path.join(root, '.restored-reserved.folioweave-restore-tx.json');
  await mkdir(staged2, { mode: 0o700 });
  await mkdir(target2, { mode: 0o700 });
  const target2Stat = await lstat(target2);
  await writeFile(journal2, JSON.stringify({
    schemaVersion: 1,
    format: 'folioweave-restore-tx-v1',
    targetName: 'restored-reserved',
    stagedName: staged2Name,
    phase: 'publishing',
    reservedTarget: { dev: target2Stat.dev, ino: target2Stat.ino },
    createdAt: new Date().toISOString(),
  }), { mode: 0o600 });

  await restoreLocalBackup(backupPath, target2);
  await assert.rejects(lstat(staged2), { code: 'ENOENT' });
  await assert.rejects(lstat(journal2), { code: 'ENOENT' });
  assert.ok((await lstat(target2)).isDirectory());

  // 3. Journal referencing a non-empty target (or mismatched inode) must NEVER delete target
  const target3 = path.join(root, 'restored-preserve');
  const staged3Name = `.restored-preserve.restore-${crypto.randomUUID()}`;
  const journal3 = path.join(root, '.restored-preserve.folioweave-restore-tx.json');
  await mkdir(target3, { mode: 0o700 });
  await writeFile(path.join(target3, 'user-file.txt'), 'do-not-delete', { mode: 0o600 });
  const target3Stat = await lstat(target3);
  await writeFile(journal3, JSON.stringify({
    schemaVersion: 1,
    format: 'folioweave-restore-tx-v1',
    targetName: 'restored-preserve',
    stagedName: staged3Name,
    phase: 'publishing',
    reservedTarget: { dev: target3Stat.dev, ino: target3Stat.ino },
    createdAt: new Date().toISOString(),
  }), { mode: 0o600 });

  await assert.rejects(restoreLocalBackup(backupPath, target3), /already exist/i);
  assert.equal(await readFile(path.join(target3, 'user-file.txt'), 'utf8'), 'do-not-delete');
});

test('local restore rejects malformed, oversized, loose-permission, and symlinked transaction journals fail-closed', async (t) => {
  const root = await tempRoot('folioweave-backup-bad-journal-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  await createLocalBackup(sourceRoot, backupPath);

  const siblingKeep = path.join(root, 'sibling-keep');
  await mkdir(siblingKeep, { mode: 0o700 });
  await writeFile(path.join(siblingKeep, 'important.txt'), 'keep', { mode: 0o600 });

  const target = path.join(root, 'restored');
  const journalPath = path.join(root, '.restored.folioweave-restore-tx.json');

  // Malformed JSON
  await writeFile(journalPath, '{not-valid-json', { mode: 0o600 });
  await assert.rejects(restoreLocalBackup(backupPath, target), /journal is malformed/i);
  assert.ok((await lstat(journalPath)).isFile());
  assert.equal(await readFile(path.join(siblingKeep, 'important.txt'), 'utf8'), 'keep');
  await rm(journalPath);

  // Oversized journal (>4096 bytes)
  await writeFile(journalPath, 'x'.repeat(5000), { mode: 0o600 });
  await assert.rejects(restoreLocalBackup(backupPath, target), /unsafe or exceeds size limit/i);
  await rm(journalPath);

  // Loose permissions (0o644)
  await writeFile(journalPath, JSON.stringify({
    schemaVersion: 1,
    format: 'folioweave-restore-tx-v1',
    targetName: 'restored',
    stagedName: `.restored.restore-${crypto.randomUUID()}`,
    phase: 'staging',
    createdAt: new Date().toISOString(),
  }), { mode: 0o600 });
  await chmod(journalPath, 0o644);
  await assert.rejects(restoreLocalBackup(backupPath, target), /unsafe or exceeds size limit/i);
  await rm(journalPath);

  // Traversal / non-staging sibling name in stagedName
  await writeFile(journalPath, JSON.stringify({
    schemaVersion: 1,
    format: 'folioweave-restore-tx-v1',
    targetName: 'restored',
    stagedName: 'sibling-keep',
    phase: 'staging',
    createdAt: new Date().toISOString(),
  }), { mode: 0o600 });
  await assert.rejects(restoreLocalBackup(backupPath, target), /journal is malformed/i);
  assert.equal(await readFile(path.join(siblingKeep, 'important.txt'), 'utf8'), 'keep');
  await rm(journalPath);

  // Symlinked journal
  const decoy = path.join(root, 'decoy-journal.json');
  await writeFile(decoy, JSON.stringify({
    schemaVersion: 1,
    format: 'folioweave-restore-tx-v1',
    targetName: 'restored',
    stagedName: `.restored.restore-${crypto.randomUUID()}`,
    phase: 'staging',
    createdAt: new Date().toISOString(),
  }), { mode: 0o600 });
  await symlink(decoy, journalPath);
  await assert.rejects(restoreLocalBackup(backupPath, target), /unsafe or exceeds size limit/i);
  assert.ok((await lstat(decoy)).isFile());
  assert.equal(await readFile(path.join(siblingKeep, 'important.txt'), 'utf8'), 'keep');
  await rm(journalPath);

  // Unrecorded existing empty directory is preserved
  const unrecordedEmpty = path.join(root, 'unrecorded-empty');
  await mkdir(unrecordedEmpty, { mode: 0o700 });
  await assert.rejects(restoreLocalBackup(backupPath, unrecordedEmpty), /already exist/i);
  assert.ok((await lstat(unrecordedEmpty)).isDirectory());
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
