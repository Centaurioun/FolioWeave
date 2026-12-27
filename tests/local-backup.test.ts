import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { RestorePostPublishSyncError, acquireLocalDataLease, createLocalBackup, restoreLocalBackup } from '../src/server/local-backup.ts';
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

test('local backup and restore succeed for blobless unsupported (.indd) and rejected (.idml/.docx) records plus optional retained legacy blobs', async (t) => {
  const root = await tempRoot('folioweave-backup-blobless-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const restoreRoot = path.join(root, 'restored');

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Editorial Mix', publicationTitle: 'Dergi Test' });

  // 1. Valid IDML (creates Design DNA automatically on non-sample project)
  const idml = await buildSyntheticIdmlBuffer('minimal-valid');
  const validIdml = await repository.ingestBuffer(project.projectId, 'issue-01.idml', idml, false);
  assert.equal(validIdml.designDnaExtraction?.status, 'completed');

  // 2. Unsupported native binary .indd (persisted without .blob)
  const inddBytes = Buffer.from('synthetic-indd-binary-payload');
  const unsupportedUpload = await repository.ingestBuffer(project.projectId, 'legacy-issue.indd', inddBytes, false);
  assert.equal(unsupportedUpload.file.status, 'unsupported');

  // 3. Rejected malformed .docx (persisted without .blob)
  await assert.rejects(
    repository.ingestBuffer(project.projectId, 'broken.docx', Buffer.from('not-a-valid-zip-docx'), false),
  );
  const rejectedFile = repository
    .getWorkspaceSnapshot(project.projectId)!
    .files.find((f) => f.originalName === 'broken.docx');
  assert.ok(rejectedFile);
  assert.equal(rejectedFile.status, 'rejected');

  // 4. Add a valid issuePlanTransition record
  const plan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  repository.saveIssuePlan(
    {
      ...plan,
      version: plan.version + 1,
    },
    {
      transitionId: 'tr-backup-1',
      planId: plan.planId,
      projectId: project.projectId,
      priorVersion: plan.version,
      nextVersion: plan.version + 1,
      transitionType: 'reassign-membership',
      affectedSectionIds: ['sec-1'],
      reason: 'Editorial re-sectioning',
      recordedAt: new Date().toISOString(),
    },
  );
  await releaseLeasedTestProjectRepository(repository);

  // Confirm neither unsupported nor rejected records have .blob files on disk
  await assert.rejects(lstat(path.join(sourceRoot, 'source-bytes', `${unsupportedUpload.file.fileId}.blob`)), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(sourceRoot, 'source-bytes', `${rejectedFile.fileId}.blob`)), { code: 'ENOENT' });

  // Local backup & restore must succeed and run bounded read-only dry-run
  await createLocalBackup(sourceRoot, backupPath);
  const dryRunEvents: RepositoryDryRunResult[] = [];
  await restoreLocalBackup(backupPath, restoreRoot, {
    onRepositoryDryRun: (result) => dryRunEvents.push(result),
  });
  assert.equal(dryRunEvents.length, 1);
  assert.equal(dryRunEvents[0]!.executed, true);

  const reopened = new ProjectRepository(restoreRoot, undefined, { accessMode: 'read-only' });
  await reopened.ensureInitialized();
  assert.equal(reopened.getFile(unsupportedUpload.file.fileId)?.status, 'unsupported');
  assert.equal(reopened.getFile(rejectedFile.fileId)?.status, 'rejected');
  assert.equal(reopened.listIssuePlanTransitions(plan.planId).length, 1);
  assert.ok(reopened.getWorkspaceSnapshot(project.projectId)?.designDna);

  // Optional retained legacy blob on unsupported record: valid blob is verified and round-tripped
  await writeFile(path.join(sourceRoot, 'source-bytes', `${unsupportedUpload.file.fileId}.blob`), inddBytes, { mode: 0o600 });
  const legacyBackup = path.join(root, 'backup-legacy-blob');
  const legacyRestore = path.join(root, 'restored-legacy-blob');
  await createLocalBackup(sourceRoot, legacyBackup);
  await restoreLocalBackup(legacyBackup, legacyRestore);
  assert.deepEqual(
    await readFile(path.join(legacyRestore, 'source-bytes', `${unsupportedUpload.file.fileId}.blob`)),
    inddBytes,
  );

  // Corrupted retained legacy blob must fail closed
  await writeFile(
    path.join(sourceRoot, 'source-bytes', `${unsupportedUpload.file.fileId}.blob`),
    Buffer.alloc(inddBytes.length, 0x58),
    { mode: 0o600 },
  );
  await assert.rejects(verifyProjectStore(sourceRoot), /integrity check failed/i);
  await assert.rejects(createLocalBackup(sourceRoot, path.join(root, 'backup-corrupt-legacy')), /integrity check failed/i);
});

test('verifyProjectStore rejects unknown manifest keys, invalid issuePlanTransitions, and invalid designDnaStates with ProjectRepository parity', async (t) => {
  const root = await tempRoot('folioweave-verifier-strict-schema-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const projectA = repository.createProject({ name: 'Project A', publicationTitle: 'Journal A' });
  const projectB = repository.createProject({ name: 'Project B', publicationTitle: 'Journal B' });
  await repository.ingestBuffer(projectA.projectId, 'issue-a.idml', await buildSyntheticIdmlBuffer('minimal-valid'), false);
  const planA = repository.getWorkspaceSnapshot(projectA.projectId)!.issuePlans[0]!;
  repository.saveIssuePlan(
    {
      ...planA,
      version: planA.version + 1,
    },
    {
      transitionId: 'tr-a-1',
      planId: planA.planId,
      projectId: projectA.projectId,
      priorVersion: planA.version,
      nextVersion: planA.version + 1,
      transitionType: 'remove-section',
      affectedSectionIds: ['sec-a'],
      reason: 'Cleanup',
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

  // 1. Unknown top-level manifest key rejected by strict Zod schema
  {
    const dir = await cloneStore('unknown-key');
    const manifestPath = path.join(dir, 'workspace-v1.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    await writeFile(manifestPath, JSON.stringify({ ...manifest, unexpectedField: true }), { mode: 0o600 });
    await assert.rejects(verifyProjectStore(dir), /Invalid project workspace manifest/i);
  }

  // 2. Malformed issuePlanTransitions shape rejected by strict Zod schema
  {
    const dir = await cloneStore('bad-transition-shape');
    const manifestPath = path.join(dir, 'workspace-v1.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    await writeFile(manifestPath, JSON.stringify({ ...manifest, issuePlanTransitions: [{ bad: true }] }), { mode: 0o600 });
    await assert.rejects(verifyProjectStore(dir), /Invalid project workspace manifest/i);
  }

  // 3. issuePlanTransitions referencing missing planId or foreign projectId rejected
  {
    const dir = await cloneStore('bad-transition-ref');
    const manifestPath = path.join(dir, 'workspace-v1.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      issuePlanTransitions: Array<{ planId: string; projectId: string }>;
    };
    manifest.issuePlanTransitions[0]!.planId = 'plan-does-not-exist';
    await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /transition reference is invalid/i);
    await assert.rejects(verifyProjectStore(dir), /transition reference is invalid/i);
  }

  // 4. Cross-project issuePlanTransitions (valid projectB + projectA's planId) rejected
  {
    const dir = await cloneStore('cross-project-transition');
    const manifestPath = path.join(dir, 'workspace-v1.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      issuePlanTransitions: Array<{ planId: string; projectId: string }>;
    };
    manifest.issuePlanTransitions[0]!.projectId = projectB.projectId;
    await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
    await assert.rejects(verifyProjectStore(dir), /transition reference is invalid/i);
  }

  // 5. Duplicate designDnaStates project key rejected
  {
    const dir = await cloneStore('dup-dna');
    const manifestPath = path.join(dir, 'workspace-v1.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      designDnaStates: Array<[string, unknown]>;
    };
    manifest.designDnaStates.push(manifest.designDnaStates[0]!);
    await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /duplicate project key/i);
    await assert.rejects(verifyProjectStore(dir), /duplicate project key/i);
  }

  // 6. Corrupt designDnaStates provenance / libraryId mismatch rejected via validatePersistedProjectDesignDnaState
  {
    const dir = await cloneStore('corrupt-dna-lib');
    const manifestPath = path.join(dir, 'workspace-v1.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      designDnaStates: Array<[string, { library: { libraryId: string } }]>;
    };
    manifest.designDnaStates[0]![1].library.libraryId = 'lib-wrong-project';
    await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
    await assert.rejects(new ProjectRepository(dir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /PERSISTED_DESIGN_DNA_PROJECT_MISMATCH/i);
    await assert.rejects(verifyProjectStore(dir), /PERSISTED_DESIGN_DNA_PROJECT_MISMATCH/i);
  }
});

test('bounded read-only ProjectRepository dry-run skips cleanly above maxDryRunBlobBytes and runs after streaming verification without mutating staged files', async (t) => {
  const root = await tempRoot('folioweave-dry-run-bounds-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Dry Run', publicationTitle: 'Dry Run Journal' });
  const uploaded = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  await releaseLeasedTestProjectRepository(repository);

  await createLocalBackup(sourceRoot, backupPath);

  // 1. Threshold exceeded: skips dry-run without failing valid backup
  const skippedEvents: RepositoryDryRunResult[] = [];
  const restoredLarge = path.join(root, 'restored-large');
  await restoreLocalBackup(backupPath, restoredLarge, {
    maxDryRunBlobBytes: 1,
    onRepositoryDryRun: (result) => skippedEvents.push(result),
  });
  assert.equal(skippedEvents.length, 1);
  assert.equal(skippedEvents[0]!.executed, false);
  assert.equal(skippedEvents[0]!.skippedReason, 'blob-bytes-exceed-threshold');
  assert.ok(skippedEvents[0]!.totalBlobBytes > 1);

  // 2. Within threshold: dry-run executes strictly read-only without mutating files/permissions
  const executedEvents: RepositoryDryRunResult[] = [];
  const beforeManifestStat = await lstat(path.join(restoredLarge, 'workspace-v1.json'));
  const verifyResult = await verifyProjectStore(restoredLarge, {
    dryRunRepositoryLoad: true,
    onRepositoryDryRun: (result) => executedEvents.push(result),
  });
  const afterManifestStat = await lstat(path.join(restoredLarge, 'workspace-v1.json'));
  assert.equal(executedEvents.length, 1);
  assert.equal(executedEvents[0]!.executed, true);
  assert.equal(verifyResult.dryRun?.executed, true);
  assert.equal(afterManifestStat.ino, beforeManifestStat.ino);
  assert.equal(afterManifestStat.mtimeMs, beforeManifestStat.mtimeMs);
  assert.equal(afterManifestStat.mode, beforeManifestStat.mode);

  // 3. Streaming verification runs BEFORE dry-run: corrupt blob fails closed before dry-run is ever invoked
  const corruptDryRunEvents: RepositoryDryRunResult[] = [];
  await writeFile(
    path.join(restoredLarge, 'source-bytes', `${uploaded.file.fileId}.blob`),
    Buffer.alloc(uploaded.file.sizeBytes, 0x22),
    { mode: 0o600 },
  );
  await assert.rejects(
    verifyProjectStore(restoredLarge, {
      dryRunRepositoryLoad: true,
      onRepositoryDryRun: (result) => corruptDryRunEvents.push(result),
    }),
    /Persisted source integrity check failed/i,
  );
  assert.equal(corruptDryRunEvents.length, 0);
});
