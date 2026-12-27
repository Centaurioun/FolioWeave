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
import { verifyProjectStore } from '../src/server/backup-verifier.ts';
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

test('local backup and restore succeed with blobless unsupported/rejected files and verify optional retained legacy blobs', async (t) => {
  const root = await tempRoot('folioweave-backup-rejected-unsupported-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const restoreRoot = path.join(root, 'restored');

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Parity Uploads', publicationTitle: 'Parity Journal' });
  const unsupportedBytes = Buffer.from('synthetic-binary-indd-header');
  const unsupportedResult = await repository.ingestBuffer(project.projectId, 'layout.indd', unsupportedBytes, false);
  assert.equal(unsupportedResult.file.status, 'unsupported');

  const malformedIdmlBytes = Buffer.from('not-a-valid-idml-zip');
  await assert.rejects(repository.ingestBuffer(project.projectId, 'broken.idml', malformedIdmlBytes, false));

  const malformedDocxBytes = Buffer.from('not-a-valid-docx-zip');
  await assert.rejects(repository.ingestBuffer(project.projectId, 'broken.docx', malformedDocxBytes, false));

  const snapshotFiles = repository.getWorkspaceSnapshot(project.projectId)!.files;
  const rejectedIdml = snapshotFiles.find((f) => f.originalName === 'broken.idml')!;
  const rejectedDocx = snapshotFiles.find((f) => f.originalName === 'broken.docx')!;
  assert.equal(rejectedIdml.status, 'rejected');
  assert.equal(rejectedDocx.status, 'rejected');
  await releaseLeasedTestProjectRepository(repository);

  // None of the unsupported/rejected records have .blob files on disk, yet backup and restore succeed.
  await assert.rejects(lstat(path.join(sourceRoot, 'source-bytes', `${unsupportedResult.file.fileId}.blob`)), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(sourceRoot, 'source-bytes', `${rejectedIdml.fileId}.blob`)), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(sourceRoot, 'source-bytes', `${rejectedDocx.fileId}.blob`)), { code: 'ENOENT' });

  const backup = await createLocalBackup(sourceRoot, backupPath);
  const backupEntries = await readdir(path.join(backupPath, 'source-bytes'));
  assert.equal(backupEntries.includes(`${unsupportedResult.file.fileId}.blob`), false);
  assert.equal(backupEntries.includes(`${rejectedIdml.fileId}.blob`), false);
  assert.equal(backupEntries.includes(`${rejectedDocx.fileId}.blob`), false);
  assert.equal(backup.fileCount, backupEntries.length + 1);

  await restoreLocalBackup(backupPath, restoreRoot);
  const reopened = new ProjectRepository(restoreRoot, undefined, { accessMode: 'read-only' });
  await reopened.ensureInitialized();
  assert.equal(reopened.getFile(unsupportedResult.file.fileId)?.status, 'unsupported');
  assert.equal(reopened.getFile(rejectedIdml.fileId)?.status, 'rejected');
  assert.equal(reopened.getFile(rejectedDocx.fileId)?.status, 'rejected');

  // Optional retained legacy .blob on a rejected/unsupported record is copied, verified, and restored when valid.
  const legacyBlobPath = path.join(sourceRoot, 'source-bytes', `${unsupportedResult.file.fileId}.blob`);
  await writeFile(legacyBlobPath, unsupportedBytes, { mode: 0o600 });
  const legacyBackupPath = path.join(root, 'backup-legacy');
  const legacyRestoreRoot = path.join(root, 'restored-legacy');
  const legacyBackup = await createLocalBackup(sourceRoot, legacyBackupPath);
  assert.equal(legacyBackup.fileCount, backup.fileCount + 1);
  assert.deepEqual(
    await readFile(path.join(legacyBackupPath, 'source-bytes', `${unsupportedResult.file.fileId}.blob`)),
    unsupportedBytes,
  );
  await restoreLocalBackup(legacyBackupPath, legacyRestoreRoot);
  assert.deepEqual(
    await readFile(path.join(legacyRestoreRoot, 'source-bytes', `${unsupportedResult.file.fileId}.blob`)),
    unsupportedBytes,
  );

  // Corrupted retained legacy .blob (same-size SHA-256 mismatch and size mismatch) must be rejected.
  const tamperedHash = Buffer.from(unsupportedBytes);
  tamperedHash[0] = (tamperedHash[0]! ^ 0xff) & 0xff;
  await writeFile(legacyBlobPath, tamperedHash, { mode: 0o600 });
  await assert.rejects(verifyProjectStore(sourceRoot), /Persisted source integrity check failed/i);
  await assert.rejects(createLocalBackup(sourceRoot, path.join(root, 'backup-legacy-bad-hash')), /Source integrity check failed/i);

  await writeFile(legacyBlobPath, Buffer.concat([unsupportedBytes, Buffer.from('extra')]), { mode: 0o600 });
  await assert.rejects(verifyProjectStore(sourceRoot), /Persisted source integrity check failed/i);
  await assert.rejects(createLocalBackup(sourceRoot, path.join(root, 'backup-legacy-bad-size')), /Source integrity check failed/i);
});

test('verifyProjectStore enforces ProjectRepository parity for issuePlanTransitions and designDnaStates', async (t) => {
  const root = await tempRoot('folioweave-verifier-transitions-dna-');
  t.after(async () => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const restoreRoot = path.join(root, 'restored');

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const projectA = repository.createProject({ name: 'DNA Project A', publicationTitle: 'Journal Alpha' });
  const projectB = repository.createProject({ name: 'DNA Project B', publicationTitle: 'Journal Beta' });
  const idmlA = await buildSyntheticIdmlBuffer('minimal-valid');
  await repository.ingestBuffer(projectA.projectId, 'issue-a.idml', idmlA, false);
  const docxA = await buildSyntheticDocxBuffer('simple-article');
  const articleFileA = await repository.ingestBuffer(projectA.projectId, 'article-a.docx', docxA, false);
  const snapshotA = repository.getWorkspaceSnapshot(projectA.projectId)!;
  assert.ok(snapshotA.designDna, 'expected automatic Design DNA state for non-sample IDML project');

  const planA = snapshotA.issuePlans[0]!;
  repository.saveIssuePlan(
    {
      ...planA,
      version: planA.version + 1,
      articles: [{
        articleId: articleFileA.article!.articleId,
        position: 1,
        sectionId: 'sec-dna',
        sectionLabel: 'DNA Section',
        archetypeCandidates: ['unassigned'],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
        bindingStatus: 'unassigned' as const,
        locked: false,
        reviewRequired: true,
      }],
      sectionConstraints: [{ sectionId: 'sec-dna', sectionLabel: 'DNA Section', locked: false, orderIndex: 0 }],
    },
    {
      transitionId: 'tr-valid-1',
      planId: planA.planId,
      projectId: projectA.projectId,
      priorVersion: planA.version,
      nextVersion: planA.version + 1,
      transitionType: 'reassign-membership',
      affectedSectionIds: ['sec-dna'],
      reason: 'Synthetic transition parity check',
      recordedAt: new Date().toISOString(),
    },
  );
  await releaseLeasedTestProjectRepository(repository);

  // Valid store with both issuePlanTransitions and designDnaStates passes verifyProjectStore and roundtrips.
  await verifyProjectStore(sourceRoot);
  await createLocalBackup(sourceRoot, backupPath);
  await restoreLocalBackup(backupPath, restoreRoot);
  const reopened = new ProjectRepository(restoreRoot, undefined, { accessMode: 'read-only' });
  await reopened.ensureInitialized();
  assert.ok(reopened.getWorkspaceSnapshot(projectA.projectId)?.designDna);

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

  // 1. Invalid issuePlanTransitions schema (missing required reason)
  const badTransitionSchemaDir = await cloneStore('bad-transition-schema');
  const badTransitionSchemaManifest = JSON.parse(await readFile(path.join(badTransitionSchemaDir, 'workspace-v1.json'), 'utf8')) as {
    issuePlanTransitions: Array<Record<string, unknown>>;
  };
  delete badTransitionSchemaManifest.issuePlanTransitions[0]!.reason;
  await writeFile(path.join(badTransitionSchemaDir, 'workspace-v1.json'), JSON.stringify(badTransitionSchemaManifest), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(badTransitionSchemaDir, undefined, { accessMode: 'read-only' }).ensureInitialized());
  await assert.rejects(verifyProjectStore(badTransitionSchemaDir));

  // 2. Foreign projectId on issuePlanTransitions
  const foreignTransitionProjectDir = await cloneStore('foreign-transition-project');
  const foreignTransitionProjectManifest = JSON.parse(await readFile(path.join(foreignTransitionProjectDir, 'workspace-v1.json'), 'utf8')) as {
    issuePlanTransitions: Array<{ projectId: string; planId: string }>;
  };
  foreignTransitionProjectManifest.issuePlanTransitions[0]!.projectId = 'project-missing';
  await writeFile(path.join(foreignTransitionProjectDir, 'workspace-v1.json'), JSON.stringify(foreignTransitionProjectManifest), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(foreignTransitionProjectDir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /transition reference is invalid/i);
  await assert.rejects(verifyProjectStore(foreignTransitionProjectDir), /transition reference is invalid/i);

  // 3. Cross-project issuePlanTransition (valid projectB owning planA)
  const crossProjectTransitionDir = await cloneStore('cross-project-transition');
  const crossProjectTransitionManifest = JSON.parse(await readFile(path.join(crossProjectTransitionDir, 'workspace-v1.json'), 'utf8')) as {
    issuePlanTransitions: Array<{ projectId: string; planId: string }>;
  };
  crossProjectTransitionManifest.issuePlanTransitions[0]!.projectId = projectB.projectId;
  await writeFile(path.join(crossProjectTransitionDir, 'workspace-v1.json'), JSON.stringify(crossProjectTransitionManifest), { mode: 0o600 });
  await assert.rejects(verifyProjectStore(crossProjectTransitionDir), /transition reference is invalid/i);

  // 4. Missing planId on issuePlanTransitions
  const missingTransitionPlanDir = await cloneStore('missing-transition-plan');
  const missingTransitionPlanManifest = JSON.parse(await readFile(path.join(missingTransitionPlanDir, 'workspace-v1.json'), 'utf8')) as {
    issuePlanTransitions: Array<{ projectId: string; planId: string }>;
  };
  missingTransitionPlanManifest.issuePlanTransitions[0]!.planId = 'plan-does-not-exist';
  await writeFile(path.join(missingTransitionPlanDir, 'workspace-v1.json'), JSON.stringify(missingTransitionPlanManifest), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(missingTransitionPlanDir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /transition reference is invalid/i);
  await assert.rejects(verifyProjectStore(missingTransitionPlanDir), /transition reference is invalid/i);

  // 5. Duplicate Design DNA project key
  const dupDesignDnaDir = await cloneStore('dup-design-dna');
  const dupDesignDnaManifest = JSON.parse(await readFile(path.join(dupDesignDnaDir, 'workspace-v1.json'), 'utf8')) as {
    designDnaStates: Array<[string, Record<string, unknown>]>;
  };
  dupDesignDnaManifest.designDnaStates.push([
    dupDesignDnaManifest.designDnaStates[0]![0],
    structuredClone(dupDesignDnaManifest.designDnaStates[0]![1]),
  ]);
  await writeFile(path.join(dupDesignDnaDir, 'workspace-v1.json'), JSON.stringify(dupDesignDnaManifest), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(dupDesignDnaDir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /duplicate project key/i);
  await assert.rejects(verifyProjectStore(dupDesignDnaDir), /duplicate project key/i);

  // 6. Foreign Design DNA project reference
  const foreignDesignDnaDir = await cloneStore('foreign-design-dna');
  const foreignDesignDnaManifest = JSON.parse(await readFile(path.join(foreignDesignDnaDir, 'workspace-v1.json'), 'utf8')) as {
    designDnaStates: Array<[string, Record<string, unknown>]>;
  };
  foreignDesignDnaManifest.designDnaStates[0]![0] = 'project-does-not-exist';
  await writeFile(path.join(foreignDesignDnaDir, 'workspace-v1.json'), JSON.stringify(foreignDesignDnaManifest), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(foreignDesignDnaDir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /Design DNA state project reference is invalid/i);
  await assert.rejects(verifyProjectStore(foreignDesignDnaDir), /Design DNA state project reference is invalid/i);

  // 7. Invalid Design DNA state (validatePersistedProjectDesignDnaState publication mismatch)
  const invalidDesignDnaDir = await cloneStore('invalid-design-dna');
  const invalidDesignDnaManifest = JSON.parse(await readFile(path.join(invalidDesignDnaDir, 'workspace-v1.json'), 'utf8')) as {
    designDnaStates: Array<[string, { library: { publicationName: string } }]>;
  };
  invalidDesignDnaManifest.designDnaStates[0]![1].library.publicationName = 'Wrong Publication';
  await writeFile(path.join(invalidDesignDnaDir, 'workspace-v1.json'), JSON.stringify(invalidDesignDnaManifest), { mode: 0o600 });
  await assert.rejects(new ProjectRepository(invalidDesignDnaDir, undefined, { accessMode: 'read-only' }).ensureInitialized(), /PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH/i);
  await assert.rejects(verifyProjectStore(invalidDesignDnaDir), /PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH/i);
});
