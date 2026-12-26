import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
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

test('local backup streams large file counts and multi-chunk blobs while validatePersistedWorkspace avoids buffer retention', async (t) => {
  const root = await tempRoot('folioweave-backup-stream-many-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const restoreRoot = path.join(root, 'restored');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Large Corpus', publicationTitle: 'Stream Journal' });

  // Multi-chunk PDF (> 160 KiB, spans 3 x 64 KiB streaming chunks)
  const largePdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(170 * 1024, 0x41)]);
  largePdf[70 * 1024] = 0x5a;
  largePdf[140 * 1024] = 0x59;
  const largeInput = await repository.ingestBuffer(project.projectId, 'large-proof.pdf', largePdf, false);

  // Add 120 additional image blobs to exercise linear pre-indexed lookup and running counters
  const extraIds: string[] = [];
  for (let i = 0; i < 120; i += 1) {
    const payload = Buffer.from(`synthetic-image-payload-${i.toString().padStart(4, '0')}`);
    const ingested = await repository.ingestBuffer(project.projectId, `img_${i}.png`, payload, false);
    extraIds.push(ingested.file.fileId);
  }

  const backup = await createLocalBackup(sourceRoot, backupPath);
  // 5 demo files + 1 largePdf + 120 images + 1 workspace-v1.json = 127 files
  assert.equal(backup.fileCount, 127);

  const restored = await restoreLocalBackup(backupPath, restoreRoot);
  assert.equal(restored.fileCount, 127);
  assert.equal(restored.totalBytes, backup.totalBytes);

  // Cold streaming validator must verify all blobs without populating in-memory buffers
  const coldValidator = new ProjectRepository(restoreRoot);
  const validated = await coldValidator.validatePersistedWorkspace();
  assert.equal(validated.fileCount, 126);
  assert.ok(validated.projectIds.has(project.projectId));
  assert.equal(coldValidator.isInitialized, false);
  assert.equal(coldValidator.getFileBuffer(largeInput.file.fileId), undefined);
  assert.equal(coldValidator.getFileBuffer(extraIds[0]!), undefined);

  // Full runtime load still returns exact multi-chunk bytes
  await coldValidator.ensureInitialized();
  assert.deepEqual(coldValidator.getFileBuffer(largeInput.file.fileId), largePdf);
});

test('local backup and restore reject multi-chunk corruption and hardlinks with zero restore residue', async (t) => {
  const root = await tempRoot('folioweave-backup-stream-neg-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'source');
  const backupPath = path.join(root, 'backup');
  const repository = new ProjectRepository(sourceRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Neg Corpus', publicationTitle: 'Neg Journal' });

  const largePdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(150 * 1024, 0x42)]);
  const input = await repository.ingestBuffer(project.projectId, 'multi-chunk.pdf', largePdf, false);
  await createLocalBackup(sourceRoot, backupPath);

  // Corrupt a single byte past the 64 KiB streaming boundary in the backup payload
  const backupBlob = path.join(backupPath, 'source-bytes', `${input.file.fileId}.blob`);
  const tampered = Buffer.from(largePdf);
  tampered[100 * 1024] ^= 0xff;
  await writeFile(backupBlob, tampered, { mode: 0o600 });

  const corruptTarget = path.join(root, 'corrupt-restore');
  await assert.rejects(restoreLocalBackup(backupPath, corruptTarget), /integrity|digest|hash/i);
  await assert.rejects(lstat(corruptTarget), { code: 'ENOENT' });
  const entriesAfterCorrupt = await readdir(root);
  assert.equal(entriesAfterCorrupt.some((entry) => entry.startsWith('.corrupt-restore.restore-')), false);
  await assert.rejects(lstat(path.join(root, '.corrupt-restore.folioweave-active.lock')), { code: 'ENOENT' });

  // Restore clean blob, then replace with a hardlink
  const outside = path.join(root, 'outside.blob');
  await writeFile(outside, largePdf, { mode: 0o600 });
  await rm(backupBlob);
  await link(outside, backupBlob);
  const hardlinkTarget = path.join(root, 'hardlink-restore');
  await assert.rejects(restoreLocalBackup(backupPath, hardlinkTarget), /unsafe|hard.?link/i);
  await assert.rejects(lstat(hardlinkTarget), { code: 'ENOENT' });
  const entriesAfterHardlink = await readdir(root);
  assert.equal(entriesAfterHardlink.some((entry) => entry.startsWith('.hardlink-restore.restore-')), false);

  // Hardlink in source workspace must also be rejected during backup
  const sourceBlob = path.join(sourceRoot, 'source-bytes', `${input.file.fileId}.blob`);
  await rm(sourceBlob);
  await link(outside, sourceBlob);
  await assert.rejects(createLocalBackup(sourceRoot, path.join(root, 'hardlink-source-backup')), /unsafe/i);
});
