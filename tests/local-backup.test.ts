import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { RestorePostPublishSyncError, RestorePostPublishVerificationError, acquireLocalDataLease, createLocalBackup, restoreLocalBackup } from '../src/server/local-backup.ts';
import { verifyProjectStore, type RepositoryDryRunResult } from '../src/server/backup-verifier.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';

async function tempRoot(prefix: string) {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

test('local backup restores validated workspace and exact source bytes with private permissions', async (t) => {
  const root = await tempRoot('folioweave-backup-roundtrip-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const restoreRoot = path.join(root, 'restored');
  const source = await buildSyntheticDocxBuffer('simple-article');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic issue', publicationTitle: 'Test Journal' });
  const input = await repository.ingestBuffer(project.projectId, 'article.docx', source, false);
  await releaseLeasedTestProjectRepository(repository);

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
  assert.equal(restored.projectStoreVerification?.repositoryDryRun.executed, true);
  const boundedRestore = await restoreLocalBackup(backupPath, path.join(root, 'restored-bounded'), { maxDryRunBlobBytes: 0 });
  assert.ok(boundedRestore.projectStoreVerification);
  assert.deepEqual(boundedRestore.projectStoreVerification?.repositoryDryRun, {
    executed: false,
    skippedReason: 'blob-bytes-exceed-threshold',
    totalBlobBytes: boundedRestore.projectStoreVerification.verifiedBlobTotalBytes,
    maxBlobBytes: 0,
  });
  const reopened = new ProjectRepository(restoreRoot, undefined, { accessMode: 'read-only' });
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
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const existing = path.join(root, 'existing');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  await releaseLeasedTestProjectRepository(repository);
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
  const sourceRoot = path.join(root, 'projects-v1');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  await releaseLeasedTestProjectRepository(repository);
  await chmod(root, 0o755);
  await createLocalBackup(sourceRoot, path.join(root, 'backup'));
  assert.equal((await lstat(root)).mode & 0o777, 0o755);
});

test('restore rejects incomplete and corrupt backups before publishing a destination', async (t) => {
  const root = await tempRoot('folioweave-backup-corrupt-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const missingRestore = path.join(root, 'missing-restore');
  const corruptRestore = path.join(root, 'corrupt-restore');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic', publicationTitle: 'Journal' });
  const input = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  await releaseLeasedTestProjectRepository(repository);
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
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const sourceRoot = repository.writerAuthorityDataRoot();
  await releaseLeasedTestProjectRepository(repository);
  const backupPath = path.join(root, 'backup');
  await createLocalBackup(sourceRoot, backupPath);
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
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  await releaseLeasedTestProjectRepository(repository);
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
  const sourceRoot = path.join(root, 'projects-v1');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  await releaseLeasedTestProjectRepository(repository);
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
  const sourceRoot = path.join(root, 'projects-v1');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  await releaseLeasedTestProjectRepository(repository);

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

test('verifyProjectStore enforces strict parity with ProjectRepository for corruption, hash mismatch, foreign references, and orphan blobs', async (t) => {
  const root = await tempRoot('folioweave-verifier-parity-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const projectA = repository.createProject({ name: 'Project A', publicationTitle: 'Journal A' });
  const projectB = repository.createProject({ name: 'Project B', publicationTitle: 'Journal B' });
  const docxA = await buildSyntheticDocxBuffer('simple-article');
  const docxB = await buildSyntheticDocxBuffer('complex-article');
  const fileA = await repository.ingestBuffer(projectA.projectId, 'a.docx', docxA, false);
  const fileB = await repository.ingestBuffer(projectB.projectId, 'b.docx', docxB, false);
  const planA = repository.getWorkspaceSnapshot(projectA.projectId)!.issuePlans[0]!;
  repository.saveIssuePlan({
    ...planA,
    version: planA.version + 1,
    articles: [{
      articleId: fileA.article!.articleId,
      position: 1,
      sectionId: 'section-parity',
      sectionLabel: 'Parity Section',
      archetypeCandidates: ['unassigned'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
      bindingStatus: 'unassigned' as const,
      locked: false,
      reviewRequired: true,
    }],
    sectionConstraints: [{ sectionId: 'section-parity', sectionLabel: 'Parity Section', locked: false, orderIndex: 0 }],
  });
  await releaseLeasedTestProjectRepository(repository);

  // Valid store passes standalone streaming verification.
  const verified = await verifyProjectStore(sourceRoot);
  assert.ok(verified.projectIds.has(projectA.projectId));
  assert.ok(verified.projectIds.has(projectB.projectId));

  const cloneStore = async (name: string): Promise<string> => {
    const dest = path.join(root, name);
    await cp(sourceRoot, dest, { recursive: true });
    await chmod(dest, 0o700);
    await chmod(path.join(dest, 'source-bytes'), 0o700);
    await chmod(path.join(dest, 'workspace-v1.json'), 0o600);
    for (const entry of await readdir(path.join(dest, 'source-bytes'))) {
      await chmod(path.join(dest, 'source-bytes', entry), 0o600);
    }
    return dest;
  };

  // 1. Corrupted manifest (invalid schemaVersion)
  const corruptManifestDir = await cloneStore('corrupt-manifest');
  const manifestRaw = JSON.parse(await readFile(path.join(corruptManifestDir, 'workspace-v1.json'), 'utf8')) as Record<string, unknown>;
  await writeFile(path.join(corruptManifestDir, 'workspace-v1.json'), JSON.stringify({ ...manifestRaw, schemaVersion: 2 }), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(corruptManifestDir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /Invalid project workspace manifest/i);
  await assert.rejects(verifyProjectStore(corruptManifestDir), /Invalid project workspace manifest/i);

  // 2. Mismatched source blob SHA-256 hash (same byte length)
  const hashMismatchDir = await cloneStore('hash-mismatch');
  const blobPath = path.join(hashMismatchDir, 'source-bytes', `${fileA.file.fileId}.blob`);
  await writeFile(blobPath, Buffer.alloc(fileA.file.sizeBytes, 0x41), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(hashMismatchDir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /integrity check failed/i);
  await assert.rejects(verifyProjectStore(hashMismatchDir), /integrity check failed/i);

  // 3. Foreign project reference on uploaded file
  const foreignFileDir = await cloneStore('foreign-file');
  const foreignFileManifest = JSON.parse(await readFile(path.join(foreignFileDir, 'workspace-v1.json'), 'utf8')) as {
    files: Array<{ fileId: string; projectId: string }>;
  };
  const targetFile = foreignFileManifest.files.find((f) => f.fileId === fileA.file.fileId)!;
  targetFile.projectId = 'project-does-not-exist';
  await writeFile(path.join(foreignFileDir, 'workspace-v1.json'), JSON.stringify(foreignFileManifest), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(foreignFileDir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /project reference is invalid/i);
  await assert.rejects(verifyProjectStore(foreignFileDir), /project reference is invalid/i);

  // 4. Foreign article reference in issue plan
  const foreignArticleDir = await cloneStore('foreign-article');
  const foreignArticleManifest = JSON.parse(await readFile(path.join(foreignArticleDir, 'workspace-v1.json'), 'utf8')) as {
    issuePlans: Array<[string, { planId: string; articles: Array<{ articleId: string; targetIssueFileId?: string }> }]>;
  };
  const targetPlan = foreignArticleManifest.issuePlans.find(([id]) => id === planA.planId)![1];
  targetPlan.articles[0]!.articleId = fileB.article!.articleId;
  await writeFile(path.join(foreignArticleDir, 'workspace-v1.json'), JSON.stringify(foreignArticleManifest), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(foreignArticleDir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /foreign or missing article/i);
  await assert.rejects(verifyProjectStore(foreignArticleDir), /foreign or missing article/i);

  // 5. Foreign targetIssueFileId in issue plan
  const foreignTargetDir = await cloneStore('foreign-target');
  const foreignTargetManifest = JSON.parse(await readFile(path.join(foreignTargetDir, 'workspace-v1.json'), 'utf8')) as {
    issuePlans: Array<[string, { planId: string; articles: Array<{ articleId: string; targetIssueFileId?: string }> }]>;
  };
  const targetPlan2 = foreignTargetManifest.issuePlans.find(([id]) => id === planA.planId)![1];
  targetPlan2.articles[0]!.targetIssueFileId = fileB.file.fileId;
  await writeFile(path.join(foreignTargetDir, 'workspace-v1.json'), JSON.stringify(foreignTargetManifest), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(foreignTargetDir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /foreign layout target/i);
  await assert.rejects(verifyProjectStore(foreignTargetDir), /foreign layout target/i);

  // 6. Orphan source blob in source-bytes/
  const orphanBlobDir = await cloneStore('orphan-blob');
  await writeFile(path.join(orphanBlobDir, 'source-bytes', 'file-deadbeef.blob'), Buffer.from('orphan'), { mode: 0o600 });
  await assert.rejects(verifyProjectStore(orphanBlobDir), /untracked source bytes/i);
});

test('persisted workspace retains prior acceptance of unknown top-level keys', async (t) => {
  const root = await tempRoot('folioweave-backup-strict-manifest-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  await releaseLeasedTestProjectRepository(repository);
  const manifestPath = path.join(root, 'projects-v1', 'workspace-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
  await writeFile(manifestPath, JSON.stringify({ ...manifest, unrecognizedAuthority: true }), { mode: 0o600 });
  const readOnlyRepository = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await readOnlyRepository.ensureInitialized();
  const verified = await verifyProjectStore(path.join(root, 'projects-v1'));
  assert.equal(verified.projectIds.size, (manifest.projects as unknown[]).length);
});

test('verifyProjectStore reports bounded read-only dry-run evidence and never creates a missing source directory', async (t) => {
  const root = await tempRoot('folioweave-backup-read-only-dry-run-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Dry run', publicationTitle: 'Journal' });
  await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  await releaseLeasedTestProjectRepository(repository);
  const projectRoot = path.join(root, 'projects-v1');
  const manifestPath = path.join(projectRoot, 'workspace-v1.json');
  const manifestBefore = await lstat(manifestPath);
  const observed: Array<{ executed: boolean; skippedReason?: string }> = [];
  const result = await verifyProjectStore(projectRoot, {
    dryRunRepositoryLoad: true,
    onRepositoryDryRun: (value) => observed.push(value),
  });
  const manifestAfter = await lstat(manifestPath);
  assert.equal(result.dryRun.executed, true);
  assert.deepEqual(observed, [{ executed: true, totalBlobBytes: result.verifiedBlobTotalBytes, maxBlobBytes: 64 * 1024 * 1024 }]);
  assert.equal(manifestAfter.ino, manifestBefore.ino);
  assert.equal(manifestAfter.mtimeMs, manifestBefore.mtimeMs);

  const skipped = await verifyProjectStore(projectRoot, { dryRunRepositoryLoad: true, maxDryRunBlobBytes: 0 });
  assert.deepEqual(skipped.dryRun, {
    executed: false,
    skippedReason: 'blob-bytes-exceed-threshold',
    totalBlobBytes: result.verifiedBlobTotalBytes,
    maxBlobBytes: 0,
  });

  const emptyRoot = path.join(root, 'empty-project-store');
  await mkdir(emptyRoot, { mode: 0o700 });
  await writeFile(path.join(emptyRoot, 'workspace-v1.json'), JSON.stringify({
    schemaVersion: 1,
    projects: [],
    files: [],
    idmlReports: [],
    articles: [],
    issuePlans: [],
    designProfiles: [],
  }), { mode: 0o600 });
  const emptyResult = await verifyProjectStore(emptyRoot, { dryRunRepositoryLoad: true });
  assert.deepEqual(emptyResult.dryRun, {
    executed: false,
    skippedReason: 'source-bytes-directory-missing',
    totalBlobBytes: 0,
    maxBlobBytes: 64 * 1024 * 1024,
  });
  await assert.rejects(lstat(path.join(emptyRoot, 'source-bytes')), { code: 'ENOENT' });
});

test('createLocalBackup hashes source blobs during transfer and verification and fails closed on same-size post-transfer mutation', async (t) => {
  const root = await tempRoot('folioweave-backup-verify-hash-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Verify Hash', publicationTitle: 'Journal' });
  const input = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  await releaseLeasedTestProjectRepository(repository);

  const hashEvents: Array<{ path: string; phase: string }> = [];
  const result = await createLocalBackup(sourceRoot, backupPath, {
    onFileHashed: (event) => hashEvents.push(event),
  });

  const targetRelPath = `source-bytes/${input.file.fileId}.blob`;
  const transferBlobs = hashEvents.filter((e) => e.phase === 'transfer' && e.path.endsWith('.blob'));
  const verifyBlobs = hashEvents.filter((e) => e.phase === 'verify' && e.path.endsWith('.blob'));
  assert.ok(transferBlobs.length >= 1);
  assert.deepEqual(verifyBlobs.map((e) => e.path).sort(), transferBlobs.map((e) => e.path).sort());
  assert.equal(hashEvents.some((e) => e.phase === 'delta-rehash'), false);
  assert.ok(verifyBlobs.some((e) => e.path === targetRelPath));

  // Verify manifest digests match exact persisted bytes on disk.
  const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8')) as { files: Array<{ path: string; sizeBytes: number; sha256: string }> };
  for (const entry of manifest.files) {
    const persisted = await readFile(path.join(backupPath, ...entry.path.split('/')));
    assert.equal(persisted.length, entry.sizeBytes);
    assert.equal(crypto.createHash('sha256').update(persisted).digest('hex'), entry.sha256);
  }

  // Same-size post-transfer mutation must fail closed before publishing the backup manifest.
  const tamperedBackupPath = path.join(root, 'backup-tampered');
  let mutated = false;
  await assert.rejects(
    createLocalBackup(sourceRoot, tamperedBackupPath, {
      onFileHashed: (event) => {
        if (event.phase === 'transfer' && event.path === targetRelPath && !mutated) {
          const copiedPath = path.join(tamperedBackupPath, ...event.path.split('/'));
          const original = readFileSync(copiedPath);
          const tampered = Buffer.from(original);
          tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
          assert.equal(tampered.length, original.length);
          writeFileSync(copiedPath, tampered, { mode: 0o600 });
          mutated = true;
        }
      },
    }),
    /Persisted source integrity check failed/i,
  );
  assert.equal(mutated, true);
  await assert.rejects(lstat(path.join(tamperedBackupPath, 'backup-manifest-v1.json')), { code: 'ENOENT' });
});

test('createLocalBackup fails closed on post-verification same-size mutation, inode replacement, and symlink replacement before manifest publication', async (t) => {
  const root = await tempRoot('folioweave-backup-post-verify-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Post Verify', publicationTitle: 'Journal' });
  const input = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  await releaseLeasedTestProjectRepository(repository);
  const blobRelPath = `source-bytes/${input.file.fileId}.blob`;

  // 1. Same-size mutation on phase: 'verify' for source blob
  {
    const backupPath = path.join(root, 'backup-verify-blob');
    let mutated = false;
    await assert.rejects(
      createLocalBackup(sourceRoot, backupPath, {
        onFileHashed: (event) => {
          if (event.phase === 'verify' && event.path === blobRelPath && !mutated) {
            const copiedPath = path.join(backupPath, ...event.path.split('/'));
            const original = readFileSync(copiedPath);
            const tampered = Buffer.from(original);
            tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
            assert.equal(tampered.length, original.length);
            writeFileSync(copiedPath, tampered, { mode: 0o600 });
            mutated = true;
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    assert.equal(mutated, true);
    await assert.rejects(lstat(path.join(backupPath, 'backup-manifest-v1.json')), { code: 'ENOENT' });
  }

  // 2. Same-size mutation on phase: 'verify' for workspace-v1.json
  {
    const backupPath = path.join(root, 'backup-verify-workspace');
    let mutated = false;
    await assert.rejects(
      createLocalBackup(sourceRoot, backupPath, {
        onFileHashed: (event) => {
          if (event.phase === 'verify' && event.path === 'workspace-v1.json' && !mutated) {
            const copiedPath = path.join(backupPath, event.path);
            const original = readFileSync(copiedPath, 'utf8');
            assert.ok(original.includes('"Post Verify"'));
            const tampered = original.replace('"Post Verify"', '"Post Verifx"');
            assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(original));
            writeFileSync(copiedPath, tampered, { mode: 0o600 });
            mutated = true;
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    assert.equal(mutated, true);
    await assert.rejects(lstat(path.join(backupPath, 'backup-manifest-v1.json')), { code: 'ENOENT' });
  }

  // 3. Atomic inode replacement with identical bytes on phase: 'verify'
  {
    const backupPath = path.join(root, 'backup-verify-inode');
    let replaced = false;
    await assert.rejects(
      createLocalBackup(sourceRoot, backupPath, {
        onFileHashed: (event) => {
          if (event.phase === 'verify' && event.path === blobRelPath && !replaced) {
            const copiedPath = path.join(backupPath, ...event.path.split('/'));
            const replacement = path.join(root, 'local-inode.tmp');
            writeFileSync(replacement, readFileSync(copiedPath), { mode: 0o600 });
            renameSync(replacement, copiedPath);
            replaced = true;
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    assert.equal(replaced, true);
    await assert.rejects(lstat(path.join(backupPath, 'backup-manifest-v1.json')), { code: 'ENOENT' });
  }

  // 4. Symlink replacement on phase: 'verify'
  {
    const backupPath = path.join(root, 'backup-verify-symlink');
    const outside = path.join(root, 'local-outside.blob');
    let replaced = false;
    await assert.rejects(
      createLocalBackup(sourceRoot, backupPath, {
        onFileHashed: (event) => {
          if (event.phase === 'verify' && event.path === blobRelPath && !replaced) {
            const copiedPath = path.join(backupPath, ...event.path.split('/'));
            writeFileSync(outside, readFileSync(copiedPath), { mode: 0o600 });
            unlinkSync(copiedPath);
            symlinkSync(outside, copiedPath);
            replaced = true;
          }
        },
      }),
      /unsafe|symlink|final pre-publication integrity check failed/i,
    );
    assert.equal(replaced, true);
    await assert.rejects(lstat(path.join(backupPath, 'backup-manifest-v1.json')), { code: 'ENOENT' });
  }
});

test('legacy restore cleans up completely on injected rename failure and retries cleanly', async (t) => {
  const root = await tempRoot('folioweave-backup-rename-fault-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const restoreParent = path.join(root, 'parent');
  const restoreRoot = path.join(restoreParent, 'restored');
  await mkdir(restoreParent, { mode: 0o700 });
  const source = await buildSyntheticDocxBuffer('simple-article');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Retryable', publicationTitle: 'Test Journal' });
  const input = await repository.ingestBuffer(project.projectId, 'article.docx', source, false);
  await releaseLeasedTestProjectRepository(repository);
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
  const reopened = new ProjectRepository(restoreRoot, undefined, { accessMode: 'read-only' });
  await reopened.ensureInitialized();
  assert.equal((await lstat(restoreRoot)).mode & 0o777, 0o700);
  assert.deepEqual(reopened.getFileBuffer(input.file.fileId), source);
});

test('legacy restore reports post-rename parent sync failure explicitly without deleting published target', async (t) => {
  const root = await tempRoot('folioweave-backup-sync-fault-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const restoreParent = path.join(root, 'parent');
  const restoreRoot = path.join(restoreParent, 'restored');
  await mkdir(restoreParent, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  await releaseLeasedTestProjectRepository(repository);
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
  const reopened = new ProjectRepository(restoreRoot, undefined, { accessMode: 'read-only' });
  await reopened.ensureInitialized();
  await assert.rejects(restoreLocalBackup(backupPath, restoreRoot), /exist/i);
});

test('legacy restore detects pre-lease target creation without modifying existing destination', async (t) => {
  const root = await tempRoot('folioweave-backup-prelease-target-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const restoreParent = path.join(root, 'parent');
  const restoreRoot = path.join(restoreParent, 'restored');
  await mkdir(restoreParent, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  await releaseLeasedTestProjectRepository(repository);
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

test('local backup and verifyProjectStore support unsupported INDD, rejected uploads, issuePlanTransitions, and designDnaStates', async (t) => {
  const root = await tempRoot('folioweave-backup-contract-parity-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const restoreRoot = path.join(root, 'restored');

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Contract Parity', publicationTitle: 'Parity Journal' });
  const idml = await buildSyntheticIdmlBuffer('minimal-valid');
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const idmlIngest = await repository.ingestBuffer(project.projectId, 'issue.idml', idml, false);
  const docxIngest = await repository.ingestBuffer(project.projectId, 'article.docx', docx, false);
  const inddBytes = Buffer.from('synthetic-binary-indd-payload');
  const inddIngest = await repository.ingestBuffer(project.projectId, 'legacy.indd', inddBytes, false);
  assert.equal(inddIngest.file.status, 'unsupported');

  const malformedIdmlBytes = Buffer.from('not-a-valid-idml-archive');
  await assert.rejects(repository.ingestBuffer(project.projectId, 'broken.idml', malformedIdmlBytes, false));
  const malformedDocxBytes = Buffer.from('not-a-valid-docx-archive');
  await assert.rejects(repository.ingestBuffer(project.projectId, 'broken.docx', malformedDocxBytes, false));

  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const updatedPlan = {
    ...initialPlan,
    version: initialPlan.version + 1,
    articles: [{
      articleId: docxIngest.article!.articleId,
      position: 1,
      sectionId: 'sec-main',
      sectionLabel: 'Main Section',
      archetypeCandidates: ['unassigned'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
      bindingStatus: 'unassigned' as const,
      locked: false,
      reviewRequired: true,
    }],
    sectionConstraints: [{ sectionId: 'sec-main', sectionLabel: 'Main Section', locked: false, orderIndex: 0 }],
  };
  const transition = {
    transitionId: 'trans-parity-1',
    planId: updatedPlan.planId,
    projectId: project.projectId,
    priorVersion: initialPlan.version,
    nextVersion: updatedPlan.version,
    transitionType: 'reassign-membership' as const,
    affectedSectionIds: ['sec-main'],
    reason: 'Parity test transition',
    recordedAt: new Date().toISOString(),
  };
  repository.saveIssuePlan(updatedPlan, transition);
  assert.ok(repository.getDesignDnaSummary(project.projectId), 'expected Design DNA state extracted from IDML');
  const allProjectFiles = repository.getWorkspaceSnapshot(project.projectId)!.files;
  const rejectedFiles = allProjectFiles.filter((file) => file.status === 'rejected');
  assert.equal(rejectedFiles.length, 2);
  await releaseLeasedTestProjectRepository(repository);

  // Confirm no .blob files exist for unsupported/rejected uploads.
  const sourceBlobs = await readdir(path.join(sourceRoot, 'source-bytes'));
  assert.equal(sourceBlobs.includes(`${inddIngest.file.fileId}.blob`), false);
  for (const rejected of rejectedFiles) {
    assert.equal(sourceBlobs.includes(`${rejected.fileId}.blob`), false);
  }
  assert.equal(sourceBlobs.includes(`${idmlIngest.file.fileId}.blob`), true);
  assert.equal(sourceBlobs.includes(`${docxIngest.file.fileId}.blob`), true);

  await verifyProjectStore(sourceRoot);
  const backup = await createLocalBackup(sourceRoot, backupPath);
  const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as {
    files: Array<{ path: string }>;
  };
  assert.equal(manifest.files.some((entry) => entry.path === `source-bytes/${inddIngest.file.fileId}.blob`), false);
  for (const rejected of rejectedFiles) {
    assert.equal(manifest.files.some((entry) => entry.path === `source-bytes/${rejected.fileId}.blob`), false);
  }

  await restoreLocalBackup(backupPath, restoreRoot);
  const reopened = new ProjectRepository(restoreRoot, undefined, { accessMode: 'read-only' });
  await reopened.ensureInitialized();
  const restoredSnapshot = reopened.getWorkspaceSnapshot(project.projectId)!;
  assert.equal(restoredSnapshot.files.find((f) => f.fileId === inddIngest.file.fileId)?.status, 'unsupported');
  assert.equal(restoredSnapshot.files.filter((f) => f.status === 'rejected').length, 2);
  assert.equal(reopened.listIssuePlanTransitions(updatedPlan.planId).length, 1);
  assert.equal(reopened.listIssuePlanTransitions(updatedPlan.planId)[0]?.transitionId, 'trans-parity-1');
  assert.ok(reopened.getDesignDnaSummary(project.projectId));
});

test('local backup and verifyProjectStore verify optional retained legacy blobs on rejected/unsupported records and fail closed if tampered', async (t) => {
  const root = await tempRoot('folioweave-backup-legacy-blob-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const restoreRoot = path.join(root, 'restored');

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Legacy Blob', publicationTitle: 'Legacy Journal' });
  const inddBytes = Buffer.from('retained-legacy-indd-bytes');
  const inddIngest = await repository.ingestBuffer(project.projectId, 'retained.indd', inddBytes, false);
  const malformedDocxBytes = Buffer.from('retained-legacy-bad-docx');
  await assert.rejects(repository.ingestBuffer(project.projectId, 'retained.docx', malformedDocxBytes, false));
  const rejectedFile = repository.getWorkspaceSnapshot(project.projectId)!.files.find((f) => f.status === 'rejected')!;
  await releaseLeasedTestProjectRepository(repository);

  // Plant valid retained legacy blobs for both unsupported and rejected records.
  const inddBlobPath = path.join(sourceRoot, 'source-bytes', `${inddIngest.file.fileId}.blob`);
  const rejectedBlobPath = path.join(sourceRoot, 'source-bytes', `${rejectedFile.fileId}.blob`);
  await writeFile(inddBlobPath, inddBytes, { mode: 0o600 });
  await writeFile(rejectedBlobPath, malformedDocxBytes, { mode: 0o600 });

  await verifyProjectStore(sourceRoot);
  const backup = await createLocalBackup(sourceRoot, backupPath);
  const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as {
    fileCount: number;
    totalBytes: number;
    files: Array<{ path: string; sizeBytes: number; sha256: string }>;
  };
  assert.ok(manifest.files.some((entry) => entry.path === `source-bytes/${inddIngest.file.fileId}.blob`));
  assert.ok(manifest.files.some((entry) => entry.path === `source-bytes/${rejectedFile.fileId}.blob`));

  await restoreLocalBackup(backupPath, restoreRoot);
  const reopened = new ProjectRepository(restoreRoot, undefined, { accessMode: 'read-only' });
  await reopened.ensureInitialized();
  assert.deepEqual(await readFile(path.join(restoreRoot, 'source-bytes', `${inddIngest.file.fileId}.blob`)), inddBytes);
  assert.deepEqual(await readFile(path.join(restoreRoot, 'source-bytes', `${rejectedFile.fileId}.blob`)), malformedDocxBytes);

  // Tampering a retained legacy blob inside a backup (even with rewritten backup manifest) fails restore verification.
  const tamperedBackup = path.join(root, 'backup-tampered-legacy');
  await cp(backupPath, tamperedBackup, { recursive: true });
  await chmod(tamperedBackup, 0o700);
  await chmod(path.join(tamperedBackup, 'source-bytes'), 0o700);
  const tamperedIndd = Buffer.from(inddBytes);
  tamperedIndd[0] = (tamperedIndd[0]! ^ 0xff) & 0xff;
  await writeFile(path.join(tamperedBackup, 'source-bytes', `${inddIngest.file.fileId}.blob`), tamperedIndd, { mode: 0o600 });
  const tamperedManifest = JSON.parse(await readFile(path.join(tamperedBackup, 'backup-manifest-v1.json'), 'utf8')) as {
    files: Array<{ path: string; sizeBytes: number; sha256: string }>;
  };
  const inddEntry = tamperedManifest.files.find((entry) => entry.path === `source-bytes/${inddIngest.file.fileId}.blob`)!;
  inddEntry.sha256 = crypto.createHash('sha256').update(tamperedIndd).digest('hex');
  await writeFile(path.join(tamperedBackup, 'backup-manifest-v1.json'), JSON.stringify(tamperedManifest), { mode: 0o600 });
  const tamperedRestore = path.join(root, 'tampered-legacy-restore');
  await assert.rejects(restoreLocalBackup(tamperedBackup, tamperedRestore), /Persisted source integrity check failed/i);
  await assert.rejects(lstat(tamperedRestore), { code: 'ENOENT' });

  // Tampering the retained legacy blob in source store fails verifyProjectStore and createLocalBackup.
  await writeFile(rejectedBlobPath, Buffer.alloc(malformedDocxBytes.length, 0x58), { mode: 0o600 });
  await assert.rejects(verifyProjectStore(sourceRoot), /Persisted source integrity check failed/i);
  const failedBackup = path.join(root, 'failed-legacy-backup');
  await assert.rejects(createLocalBackup(sourceRoot, failedBackup), /Source integrity check failed/i);
  await assert.rejects(lstat(path.join(failedBackup, 'backup-manifest-v1.json')), { code: 'ENOENT' });
});

test('verifyProjectStore enforces strict parity with ProjectRepository for issuePlanTransitions and designDnaStates corruption', async (t) => {
  const root = await tempRoot('folioweave-verifier-dna-transition-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const projectA = repository.createProject({ name: 'DNA Project A', publicationTitle: 'Journal A' });
  const projectB = repository.createProject({ name: 'DNA Project B', publicationTitle: 'Journal B' });
  const idml = await buildSyntheticIdmlBuffer('minimal-valid');
  const docx = await buildSyntheticDocxBuffer('simple-article');
  await repository.ingestBuffer(projectA.projectId, 'issue-a.idml', idml, false);
  const docxA = await repository.ingestBuffer(projectA.projectId, 'article-a.docx', docx, false);
  const planA = repository.getWorkspaceSnapshot(projectA.projectId)!.issuePlans[0]!;
  const planB = repository.getWorkspaceSnapshot(projectB.projectId)!.issuePlans[0]!;
  repository.saveIssuePlan(
    {
      ...planA,
      version: planA.version + 1,
      articles: [{
        articleId: docxA.article!.articleId,
        position: 1,
        sectionId: 'sec-a',
        sectionLabel: 'Section A',
        archetypeCandidates: ['unassigned'],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
        bindingStatus: 'unassigned' as const,
        locked: false,
        reviewRequired: true,
      }],
      sectionConstraints: [{ sectionId: 'sec-a', sectionLabel: 'Section A', locked: false, orderIndex: 0 }],
    },
    {
      transitionId: 'trans-a-1',
      planId: planA.planId,
      projectId: projectA.projectId,
      priorVersion: planA.version,
      nextVersion: planA.version + 1,
      transitionType: 'reassign-membership',
      affectedSectionIds: ['sec-a'],
      reason: 'Valid transition',
      recordedAt: new Date().toISOString(),
    },
  );
  await releaseLeasedTestProjectRepository(repository);

  const cloneStore = async (name: string): Promise<string> => {
    const dest = path.join(root, name);
    await cp(sourceRoot, dest, { recursive: true });
    await chmod(dest, 0o700);
    await chmod(path.join(dest, 'source-bytes'), 0o700);
    await chmod(path.join(dest, 'workspace-v1.json'), 0o600);
    for (const entry of await readdir(path.join(dest, 'source-bytes'))) {
      await chmod(path.join(dest, 'source-bytes', entry), 0o600);
    }
    return dest;
  };

  // 1. Invalid issuePlanTransitions schema
  {
    const dir = await cloneStore('invalid-transition-schema');
    const raw = JSON.parse(await readFile(path.join(dir, 'workspace-v1.json'), 'utf8')) as {
      issuePlanTransitions: Array<Record<string, unknown>>;
    };
    raw.issuePlanTransitions[0]!.transitionType = 'not-a-valid-transition';
    await writeFile(path.join(dir, 'workspace-v1.json'), JSON.stringify(raw), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized());
    await assert.rejects(verifyProjectStore(dir));
  }

  // 2. Foreign projectId on issuePlanTransitions
  {
    const dir = await cloneStore('foreign-transition-project');
    const raw = JSON.parse(await readFile(path.join(dir, 'workspace-v1.json'), 'utf8')) as {
      issuePlanTransitions: Array<{ projectId: string }>;
    };
    raw.issuePlanTransitions[0]!.projectId = 'project-missing';
    await writeFile(path.join(dir, 'workspace-v1.json'), JSON.stringify(raw), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /transition reference is invalid/i);
    await assert.rejects(verifyProjectStore(dir), /transition reference is invalid/i);
  }

  // 3. Cross-project planId on issuePlanTransitions (projectA transition pointing to projectB plan)
  {
    const dir = await cloneStore('cross-project-transition-plan');
    const raw = JSON.parse(await readFile(path.join(dir, 'workspace-v1.json'), 'utf8')) as {
      issuePlanTransitions: Array<{ planId: string }>;
    };
    raw.issuePlanTransitions[0]!.planId = planB.planId;
    await writeFile(path.join(dir, 'workspace-v1.json'), JSON.stringify(raw), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /transition reference is invalid/i);
    await assert.rejects(verifyProjectStore(dir), /transition reference is invalid/i);
  }

  // 4. Duplicate Design DNA project key
  {
    const dir = await cloneStore('duplicate-dna-key');
    const raw = JSON.parse(await readFile(path.join(dir, 'workspace-v1.json'), 'utf8')) as {
      designDnaStates: Array<[string, unknown]>;
    };
    raw.designDnaStates.push(raw.designDnaStates[0]!);
    await writeFile(path.join(dir, 'workspace-v1.json'), JSON.stringify(raw), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /duplicate project key/i);
    await assert.rejects(verifyProjectStore(dir), /duplicate project key/i);
  }

  // 5. Foreign Design DNA project key
  {
    const dir = await cloneStore('foreign-dna-project');
    const raw = JSON.parse(await readFile(path.join(dir, 'workspace-v1.json'), 'utf8')) as {
      designDnaStates: Array<[string, unknown]>;
    };
    raw.designDnaStates[0]![0] = 'project-missing';
    await writeFile(path.join(dir, 'workspace-v1.json'), JSON.stringify(raw), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /Design DNA state project reference is invalid/i);
    await assert.rejects(verifyProjectStore(dir), /Design DNA state project reference is invalid/i);
  }

  // 6. Invalid Design DNA provenance / publication mismatch (validatePersistedProjectDesignDnaState)
  {
    const dir = await cloneStore('mismatched-dna-publication');
    const raw = JSON.parse(await readFile(path.join(dir, 'workspace-v1.json'), 'utf8')) as {
      designDnaStates: Array<[string, { library: { publicationName: string } }]>;
    };
    raw.designDnaStates[0]![1].library.publicationName = 'Wrong Publication';
    await writeFile(path.join(dir, 'workspace-v1.json'), JSON.stringify(raw), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH/i);
    await assert.rejects(verifyProjectStore(dir), /PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH/i);
  }

  // 7. Invalid Design DNA libraryId project mismatch (validatePersistedProjectDesignDnaState)
  {
    const dir = await cloneStore('corrupt-dna-lib');
    const raw = JSON.parse(await readFile(path.join(dir, 'workspace-v1.json'), 'utf8')) as {
      designDnaStates: Array<[string, { library: { libraryId: string } }]>;
    };
    raw.designDnaStates[0]![1].library.libraryId = 'lib-wrong-project';
    await writeFile(path.join(dir, 'workspace-v1.json'), JSON.stringify(raw), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /PERSISTED_DESIGN_DNA_PROJECT_MISMATCH/i);
    await assert.rejects(verifyProjectStore(dir), /PERSISTED_DESIGN_DNA_PROJECT_MISMATCH/i);
  }

  // 8. Invalid Design DNA schema
  {
    const dir = await cloneStore('invalid-dna-schema');
    const raw = JSON.parse(await readFile(path.join(dir, 'workspace-v1.json'), 'utf8')) as {
      designDnaStates: Array<[string, Record<string, unknown>]>;
    };
    raw.designDnaStates[0]![1].activeEraId = '';
    await writeFile(path.join(dir, 'workspace-v1.json'), JSON.stringify(raw), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized());
    await assert.rejects(verifyProjectStore(dir));
  }
});

test('bounded read-only ProjectRepository dry-run runs after streaming verification and never fires when a source blob is corrupt', async (t) => {
  const root = await tempRoot('folioweave-dry-run-order-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Dry Run Order', publicationTitle: 'Order Journal' });
  const uploaded = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  await releaseLeasedTestProjectRepository(repository);

  const corruptDryRunEvents: RepositoryDryRunResult[] = [];
  await writeFile(
    path.join(sourceRoot, 'source-bytes', `${uploaded.file.fileId}.blob`),
    Buffer.alloc(uploaded.file.sizeBytes, 0x22),
    { mode: 0o600 },
  );
  await assert.rejects(
    verifyProjectStore(sourceRoot, {
      dryRunRepositoryLoad: true,
      onRepositoryDryRun: (result) => corruptDryRunEvents.push(result),
    }),
    /Persisted source integrity check failed/i,
  );
  assert.equal(corruptDryRunEvents.length, 0);
});

test('restoreLocalBackup fails closed on post-verification mutation, inode/symlink/hardlink replacement, and untracked staged files without seal callbacks', async (t) => {
  const root = await tempRoot('folioweave-restore-seal-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Restore Seal', publicationTitle: 'Seal Journal' });
  const input = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  await releaseLeasedTestProjectRepository(repository);
  await createLocalBackup(sourceRoot, backupPath);

  const blobRelPath = `source-bytes/${input.file.fileId}.blob`;
  const findStagedDir = async (parentDir: string): Promise<string> => {
    const stagedName = (await readdir(parentDir)).find((name) => name.includes('.restore-'));
    assert.ok(stagedName, 'expected staged restore directory');
    return path.join(parentDir, stagedName);
  };

  // Positive control: seal and post-rename verification invoke zero user callbacks
  {
    const parentDir = path.join(root, 'parent-clean');
    await mkdir(parentDir, { mode: 0o700 });
    const restoreRoot = path.join(parentDir, 'restored');
    let sealStarted = false;
    let callbacksAfterSeal = 0;
    await restoreLocalBackup(backupPath, restoreRoot, {
      onFileHashed: () => { if (sealStarted) callbacksAfterSeal += 1; },
      onRepositoryDryRun: () => { if (sealStarted) callbacksAfterSeal += 1; },
      fault: (point) => { if (point === 'before-pre-publish-seal') sealStarted = true; },
    });
    assert.equal(sealStarted, true);
    assert.equal(callbacksAfterSeal, 0);
  }

  // 1. Same-size mutation of source blob after verification and repository dry-run
  {
    const parentDir = path.join(root, 'parent-blob-mut');
    await mkdir(parentDir, { mode: 0o700 });
    const restoreRoot = path.join(parentDir, 'restored');
    let mutated = false;
    await assert.rejects(
      restoreLocalBackup(backupPath, restoreRoot, {
        onRepositoryDryRun: () => {
          if (!mutated) {
            const stagedName = readdirSync(parentDir).find((n) => n.includes('.restore-'))!;
            const stagedFile = path.join(parentDir, stagedName, ...blobRelPath.split('/'));
            const orig = readFileSync(stagedFile);
            const tampered = Buffer.from(orig);
            tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
            assert.equal(tampered.length, orig.length);
            writeFileSync(stagedFile, tampered, { mode: 0o600 });
            mutated = true;
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    assert.equal(mutated, true);
    await assert.rejects(lstat(restoreRoot), { code: 'ENOENT' });
    assert.deepEqual(await readdir(parentDir), []);
  }

  // 2. Same-size mutation of workspace-v1.json after verification and repository dry-run
  {
    const parentDir = path.join(root, 'parent-ws-mut');
    await mkdir(parentDir, { mode: 0o700 });
    const restoreRoot = path.join(parentDir, 'restored');
    let mutated = false;
    await assert.rejects(
      restoreLocalBackup(backupPath, restoreRoot, {
        onRepositoryDryRun: () => {
          if (!mutated) {
            const stagedName = readdirSync(parentDir).find((n) => n.includes('.restore-'))!;
            const stagedFile = path.join(parentDir, stagedName, 'workspace-v1.json');
            const orig = readFileSync(stagedFile, 'utf8');
            const tampered = orig.replace('"Restore Seal"', '"Restore Seak"');
            assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(orig));
            writeFileSync(stagedFile, tampered, { mode: 0o600 });
            mutated = true;
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    assert.equal(mutated, true);
    await assert.rejects(lstat(restoreRoot), { code: 'ENOENT' });
    assert.deepEqual(await readdir(parentDir), []);
  }

  // 3. Atomic inode replacement with identical bytes before seal
  {
    const parentDir = path.join(root, 'parent-inode');
    await mkdir(parentDir, { mode: 0o700 });
    const restoreRoot = path.join(parentDir, 'restored');
    await assert.rejects(
      restoreLocalBackup(backupPath, restoreRoot, {
        fault: async (point) => {
          if (point === 'before-pre-publish-seal') {
            const stagedDir = await findStagedDir(parentDir);
            const targetFile = path.join(stagedDir, ...blobRelPath.split('/'));
            const replacement = path.join(root, 'local-restore-inode.tmp');
            writeFileSync(replacement, readFileSync(targetFile), { mode: 0o600 });
            renameSync(replacement, targetFile);
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    await assert.rejects(lstat(restoreRoot), { code: 'ENOENT' });
    assert.deepEqual(await readdir(parentDir), []);
  }

  // 4. Symlink replacement before seal
  {
    const parentDir = path.join(root, 'parent-symlink');
    await mkdir(parentDir, { mode: 0o700 });
    const restoreRoot = path.join(parentDir, 'restored');
    const outside = path.join(root, 'outside-restore.blob');
    await assert.rejects(
      restoreLocalBackup(backupPath, restoreRoot, {
        fault: async (point) => {
          if (point === 'before-pre-publish-seal') {
            const stagedDir = await findStagedDir(parentDir);
            const targetFile = path.join(stagedDir, ...blobRelPath.split('/'));
            writeFileSync(outside, readFileSync(targetFile), { mode: 0o600 });
            unlinkSync(targetFile);
            symlinkSync(outside, targetFile);
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    await assert.rejects(lstat(restoreRoot), { code: 'ENOENT' });
    assert.deepEqual(await readdir(parentDir), []);
  }

  // 5. Hardlink replacement (nlink === 2) before seal
  {
    const parentDir = path.join(root, 'parent-hardlink');
    await mkdir(parentDir, { mode: 0o700 });
    const restoreRoot = path.join(parentDir, 'restored');
    const outsideHardlink = path.join(root, 'outside-hardlink-restore.blob');
    await assert.rejects(
      restoreLocalBackup(backupPath, restoreRoot, {
        fault: async (point) => {
          if (point === 'before-pre-publish-seal') {
            const stagedDir = await findStagedDir(parentDir);
            const targetFile = path.join(stagedDir, ...blobRelPath.split('/'));
            writeFileSync(outsideHardlink, readFileSync(targetFile), { mode: 0o600 });
            unlinkSync(targetFile);
            linkSync(outsideHardlink, targetFile);
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    await assert.rejects(lstat(restoreRoot), { code: 'ENOENT' });
    assert.deepEqual(await readdir(parentDir), []);
  }

  // 6. Untracked staged file before seal
  {
    const parentDir = path.join(root, 'parent-untracked');
    await mkdir(parentDir, { mode: 0o700 });
    const restoreRoot = path.join(parentDir, 'restored');
    await assert.rejects(
      restoreLocalBackup(backupPath, restoreRoot, {
        fault: async (point) => {
          if (point === 'before-pre-publish-seal') {
            const stagedDir = await findStagedDir(parentDir);
            await writeFile(path.join(stagedDir, 'stray.txt'), 'untracked', { mode: 0o600 });
          }
        },
      }),
      /final pre-publication integrity check failed.*unexpected root entries/i,
    );
    await assert.rejects(lstat(restoreRoot), { code: 'ENOENT' });
    assert.deepEqual(await readdir(parentDir), []);
  }
});

test('restoreLocalBackup rejects empty-directory target creation before rename and leaves target untouched', async (t) => {
  const root = await tempRoot('folioweave-restore-empty-dir-race-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const restoreParent = path.join(root, 'parent');
  const restoreRoot = path.join(restoreParent, 'restored');
  await mkdir(restoreParent, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  await releaseLeasedTestProjectRepository(repository);
  await createLocalBackup(sourceRoot, backupPath);

  let racedIno: number | undefined;
  await assert.rejects(
    restoreLocalBackup(backupPath, restoreRoot, {
      fault: async (point) => {
        if (point === 'before-publish-rename') {
          await mkdir(restoreRoot, { mode: 0o700 });
          racedIno = (await lstat(restoreRoot)).ino;
        }
      },
    }),
    /already exists before rename/i,
  );
  assert.ok(racedIno !== undefined);
  assert.equal((await lstat(restoreRoot)).ino, racedIno);
  assert.deepEqual(await readdir(restoreRoot), []);
  assert.deepEqual(await readdir(restoreParent), ['restored']);
  await assert.rejects(lstat(path.join(root, '.parent.folioweave-active.lock')), { code: 'ENOENT' });
});

test('restoreLocalBackup throws RestorePostPublishVerificationError with published=true on post-rename root or anchor mismatch without deleting target', async (t) => {
  const root = await tempRoot('folioweave-restore-post-verify-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  await releaseLeasedTestProjectRepository(repository);
  await createLocalBackup(sourceRoot, backupPath);

  const cases: Array<{ name: string; mutate: (restoreRoot: string, parentDir: string) => Promise<void>; pattern: RegExp }> = [
    {
      name: 'root-inode-swap',
      mutate: async (restoreRoot, parentDir) => {
        await rename(restoreRoot, path.join(parentDir, 'displaced'));
        await mkdir(restoreRoot, { mode: 0o700 });
      },
      pattern: /live root identity or permissions changed/i,
    },
    {
      name: 'root-permission-drift',
      mutate: async (restoreRoot) => {
        await chmod(restoreRoot, 0o755);
      },
      pattern: /live root identity or permissions changed/i,
    },
    {
      name: 'workspace-anchor-tamper',
      mutate: async (restoreRoot) => {
        const wsPath = path.join(restoreRoot, 'workspace-v1.json');
        const original = await readFile(wsPath);
        const tampered = Buffer.from(original);
        tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
        await writeFile(wsPath, tampered, { mode: 0o600 });
      },
      pattern: /anchor mismatch for workspace-v1\.json/i,
    },
  ];

  for (const testCase of cases) {
    const parentDir = path.join(root, `parent-${testCase.name}`);
    await mkdir(parentDir, { mode: 0o700 });
    const restoreRoot = path.join(parentDir, 'restored');
    let caught: unknown;
    try {
      await restoreLocalBackup(backupPath, restoreRoot, {
        fault: async (point) => {
          if (point === 'after-publish-parent-sync-before-verify') {
            await testCase.mutate(restoreRoot, parentDir);
          }
        },
      });
      assert.fail(`expected RestorePostPublishVerificationError for ${testCase.name}`);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof RestorePostPublishVerificationError, `expected RestorePostPublishVerificationError for ${testCase.name}`);
    assert.equal(caught.published, true);
    assert.equal(caught.target, path.join(await realpath(parentDir), 'restored'));
    assert.match(caught.message, testCase.pattern);
    assert.ok((await lstat(restoreRoot)).isDirectory(), `expected published target preserved for ${testCase.name}`);
    await assert.rejects(lstat(path.join(root, `.parent-${testCase.name}.folioweave-active.lock`)), { code: 'ENOENT' });
  }
});
