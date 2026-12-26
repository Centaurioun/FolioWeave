import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { createApplicationBackup, restoreApplicationBackup } from '../src/server/local-backup.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
import { createAppServer } from '../server.ts';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
  getSampleDesignProfile,
} from '../packages/fixtures/src/index.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/index.ts';

const sha256 = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');

test('ProjectRepository uses SQLite WAL with 0600 permissions and does not buffer source blobs in RAM on startup', async (t) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-sqlite-wal-'));
  t.after(async () => rm(appRoot, { recursive: true, force: true }));
  const root = path.join(appRoot, 'projects-v1');

  const repo = await createLeasedTestProjectRepository(appRoot);
  await repo.ensureInitialized();
  const projectA = repo.createProject({ name: 'Project A', publicationTitle: 'Journal A' });
  const projectB = repo.createProject({ name: 'Project B', publicationTitle: 'Journal B' });
  const pdfBytes = buildSampleSourceProofPdfBuffer();
  const ingested = await repo.ingestBuffer(projectA.projectId, 'proof.pdf', pdfBytes, false);
  const artifactId = repo.getFileArtifactId(ingested.file.fileId)!;

  // Verify SQLite WAL mode and 0600 permissions
  const dbPath = path.join(root, 'workspace-v1.sqlite');
  assert.equal((await lstat(dbPath)).mode & 0o777, 0o600);
  const db = new DatabaseSync(dbPath);
  const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
  db.close();
  assert.equal(mode.journal_mode.toLowerCase(), 'wal');

  // Verify no in-memory buffer maps exist on the repository instance
  assert.equal('fileBuffers' in repo, false);
  assert.equal('committedFileBuffers' in repo, false);

  // Row-level saveIssuePlan updates only projectA's plan without touching projectB
  const planA = repo.getWorkspaceSnapshot(projectA.projectId)!.issuePlans[0]!;
  const planB = repo.getWorkspaceSnapshot(projectB.projectId)!.issuePlans[0]!;
  repo.saveIssuePlan({ ...planA, issueTitle: 'Updated A v2', version: planA.version + 1 });
  assert.equal(repo.getIssuePlan(planA.planId)?.issueTitle, 'Updated A v2');
  assert.deepEqual(repo.getIssuePlan(planB.planId), planB);
  repo.close();
  await releaseLeasedTestProjectRepository(repo);

  // Remove the blob temporarily to prove startup does NOT eagerly read source blobs into RAM
  const blobPath = path.join(root, 'artifacts-v1', 'objects', 'source', `${artifactId}.blob`);
  const savedBlob = await readFile(blobPath);
  await rm(blobPath);

  const reopened = new ProjectRepository(root, undefined, { accessMode: 'read-only' });
  await reopened.ensureInitialized();
  assert.equal(reopened.getFile(ingested.file.fileId)?.sha256, sha256(pdfBytes));
  // On-demand read fails because blob is missing, then succeeds once restored
  assert.throws(() => reopened.getFileBuffer(ingested.file.fileId));
  await writeFile(blobPath, savedBlob, { mode: 0o600 });
  assert.deepEqual(reopened.getFileBuffer(ingested.file.fileId), pdfBytes);
  assert.deepEqual(await reopened.readFileBuffer(ingested.file.fileId), pdfBytes);
  reopened.close();
});

test('legacy workspace-v1.json and source-bytes migrate losslessly to SQLite + LocalArtifactStore', async (t) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-legacy-migrate-'));
  t.after(async () => rm(appRoot, { recursive: true, force: true }));
  const root = path.join(appRoot, 'projects-v1');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);

  const pdfBytes = buildSampleSourceProofPdfBuffer();
  const docxBytes = await buildSyntheticDocxBuffer('simple-article');
  const projectId = 'proj-legacy01';
  const filePdfId = 'file-11111111';
  const fileDocxId = 'file-22222222';
  const now = '2026-10-01T12:00:00.000Z';

  const legacySources = path.join(root, 'source-bytes');
  await mkdir(legacySources, { mode: 0o700 });
  await writeFile(path.join(legacySources, `${filePdfId}.blob`), pdfBytes, { mode: 0o600 });
  await writeFile(path.join(legacySources, `${fileDocxId}.blob`), docxBytes, { mode: 0o600 });

  const legacyManifest = {
    schemaVersion: 1,
    projects: [
      {
        projectId,
        name: 'Legacy Magazine',
        publicationTitle: 'Legacy Press',
        createdAt: now,
        isSampleData: false,
      },
    ],
    files: [
      {
        fileId: filePdfId,
        projectId,
        originalName: 'legacy-proof.pdf',
        sanitizedName: 'legacy-proof.pdf',
        kind: 'pdf',
        mimeType: 'application/pdf',
        sizeBytes: pdfBytes.length,
        sha256: sha256(pdfBytes),
        uploadedAt: now,
        status: 'parsed',
        proofKind: 'source-proof-pdf',
        isSampleData: false,
      },
      {
        fileId: fileDocxId,
        projectId,
        originalName: 'legacy-article.docx',
        sanitizedName: 'legacy-article.docx',
        kind: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: docxBytes.length,
        sha256: sha256(docxBytes),
        uploadedAt: now,
        status: 'parsed',
        proofKind: 'none',
        isSampleData: false,
      },
    ],
    idmlReports: [],
    articles: [],
    issuePlans: [
      {
        planId: 'plan-legacy-01',
        schemaVersion: SCHEMA_VERSION,
        projectId,
        publicationId: 'pub-legacy',
        issueTitle: 'Legacy Issue 1',
        issueNumber: '1',
        version: 2,
        updatedAt: now,
        status: 'proposed',
        targetPageBudget: 48,
        articles: [],
        createdBy: 'user-authored',
        nativeLayoutVerified: false,
        isSampleData: false,
      },
    ].map((plan) => [plan.planId, plan]),
    designProfiles: [[projectId, getSampleDesignProfile()]],
    issueCompositions: [],
  };
  await writeFile(path.join(root, 'workspace-v1.json'), JSON.stringify(legacyManifest), { mode: 0o600 });

  const migrated = await createLeasedTestProjectRepository(appRoot);
  await migrated.ensureInitialized();
  assert.equal(migrated.listProjects().length, 1);
  assert.equal(migrated.listProjects()[0]?.projectId, projectId);
  assert.equal(migrated.getIssuePlan('plan-legacy-01')?.version, 2);
  assert.deepEqual(migrated.getFileBuffer(filePdfId), pdfBytes);
  assert.deepEqual(migrated.getFileBuffer(fileDocxId), docxBytes);
  await migrated.verifyAllSourceIntegrity();
  migrated.close();
  await releaseLeasedTestProjectRepository(migrated);

  // Verify legacy files were cleaned up and SQLite DB + artifacts-v1 exist
  assert.equal((await lstat(path.join(root, 'workspace-v1.sqlite'))).mode & 0o777, 0o600);
  await assert.rejects(lstat(path.join(root, 'workspace-v1.json')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(root, 'source-bytes')), { code: 'ENOENT' });
});

test('legacy migration rolls back cleanly without publishing SQLite when a legacy blob is corrupt', async (t) => {
  const appRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-legacy-rollback-'));
  t.after(async () => rm(appRoot, { recursive: true, force: true }));
  const root = path.join(appRoot, 'projects-v1');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);

  const pdfBytes = buildSampleSourceProofPdfBuffer();
  const projectId = 'proj-corrupt1';
  const fileId = 'file-aaaaaaaa';
  const now = '2026-10-01T12:00:00.000Z';

  await mkdir(path.join(root, 'source-bytes'), { mode: 0o700 });
  await writeFile(path.join(root, 'source-bytes', `${fileId}.blob`), Buffer.from('corrupted-bytes'), { mode: 0o600 });
  const legacyManifest = {
    schemaVersion: 1,
    projects: [{ projectId, name: 'Corrupt Legacy', publicationTitle: 'Press', createdAt: now, isSampleData: false }],
    files: [
      {
        fileId,
        projectId,
        originalName: 'proof.pdf',
        sanitizedName: 'proof.pdf',
        kind: 'pdf',
        mimeType: 'application/pdf',
        sizeBytes: pdfBytes.length,
        sha256: sha256(pdfBytes),
        uploadedAt: now,
        status: 'parsed',
        proofKind: 'source-proof-pdf',
        isSampleData: false,
      },
    ],
    idmlReports: [],
    articles: [],
    issuePlans: [],
    designProfiles: [[projectId, getSampleDesignProfile()]],
    issueCompositions: [],
  };
  await writeFile(path.join(root, 'workspace-v1.json'), JSON.stringify(legacyManifest), { mode: 0o600 });

  const repo = await createLeasedTestProjectRepository(appRoot);
  await assert.rejects(repo.ensureInitialized(), /integrity check failed/i);
  // Original legacy files remain intact and workspace-v1.sqlite was never created
  await assert.rejects(lstat(path.join(root, 'workspace-v1.sqlite')), { code: 'ENOENT' });
  assert.ok((await lstat(path.join(root, 'workspace-v1.json'))).isFile());
  assert.ok((await lstat(path.join(root, 'source-bytes', `${fileId}.blob`))).isFile());
});

test('LocalArtifactStore.putSource streams from private sourceFilePath and rejects unsafe source files', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-stream-put-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const storeRoot = path.join(root, 'artifacts-v1');
  const store = new LocalArtifactStore(storeRoot);
  await store.load();

  const payload = crypto.randomBytes(256 * 1024 + 137);
  const srcFile = path.join(root, 'upload.tmp');
  await writeFile(srcFile, payload, { mode: 0o600 });

  const meta = await store.putSource({ projectId: 'proj-stream', sourceFilePath: srcFile });
  assert.equal(meta.sha256, sha256(payload));
  assert.equal(meta.sizeBytes, payload.length);
  assert.deepEqual(await store.read(meta.artifactId), payload);
  assert.deepEqual(store.readSync(meta.artifactId, meta.sha256), payload);
  assert.deepEqual(await store.audit(), { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] });

  // Symlinked source file is rejected
  const linkPath = path.join(root, 'upload-link.tmp');
  await symlink(srcFile, linkPath);
  await assert.rejects(store.putSource({ projectId: 'proj-stream', sourceFilePath: linkPath }), /Unsafe artifact upload source file/);

  // Non-private (0644) source file is rejected
  await chmod(srcFile, 0o644);
  await assert.rejects(store.putSource({ projectId: 'proj-stream', sourceFilePath: srcFile }), /Unsafe artifact upload source file/);
});

test('POST /api/projects/:projectId/files streams upload once to unified LocalArtifactStore and backs up/restores cleanly', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-http-upload-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });

  const repository = await createLeasedTestProjectRepository(dataRoot);
  const app = await createAppServer({ dataRoot, projectRepository: repository });
  const server = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const tokenHeader = { [LOCAL_API_TOKEN_HEADER]: app.locals.localApiToken as string };

  const project = repository.createProject({ name: 'Unified Upload Project', publicationTitle: 'Unified Journal' });
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(idmlBytes)], { type: 'application/octet-stream' }), 'unified-layout.idml');
  const uploadRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, {
    method: 'POST',
    headers: tokenHeader,
    body: form,
  });
  assert.equal(uploadRes.status, 201);
  const uploadJson = (await uploadRes.json()) as { file: { fileId: string; sha256: string }; artifact: { artifactId: string; sha256: string } };
  assert.equal(uploadJson.file.sha256, sha256(idmlBytes));
  assert.equal(uploadJson.artifact.sha256, sha256(idmlBytes));
  assert.equal(repository.getFileArtifactId(uploadJson.file.fileId), uploadJson.artifact.artifactId);

  // Verify NO legacy source-bytes dir and NO duplicate projects-v1/artifacts-v1 dir exist
  await assert.rejects(lstat(path.join(dataRoot, 'projects-v1', 'source-bytes')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(dataRoot, 'projects-v1', 'artifacts-v1')), { code: 'ENOENT' });

  // Verify upload temp directory was cleaned up
  const leftoverTemps = await readdir(path.join(dataRoot, '.upload-tmp'));
  assert.deepEqual(leftoverTemps, []);

  // Verify invalid PDF fails before writing artifact and cleans up temp file
  const badPdfForm = new FormData();
  badPdfForm.append('file', new Blob([Buffer.from('not-a-pdf')], { type: 'application/pdf' }), 'bad.pdf');
  const badPdfRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, {
    method: 'POST',
    headers: tokenHeader,
    body: badPdfForm,
  });
  assert.equal(badPdfRes.status, 422);
  assert.deepEqual(await readdir(path.join(dataRoot, '.upload-tmp')), []);

  // Verify download returns exact source bytes from unified store
  const dlRes = await fetch(`${baseUrl}/api/files/${uploadJson.file.fileId}/download`, {
    headers: { ...tokenHeader, 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('x-source-sha256'), sha256(idmlBytes));
  const dlBytes = Buffer.from(await dlRes.arrayBuffer());
  assert.deepEqual(dlBytes, idmlBytes);

  // Verify application backup & restore of the unified SQLite + artifacts-v1 data root
  repository.close();
  await releaseLeasedTestProjectRepository(repository);
  const bundleDir = path.join(root, 'app-bundle');
  const restoredDir = path.join(root, 'app-restored');
  await createApplicationBackup(dataRoot, bundleDir);
  await restoreApplicationBackup(bundleDir, restoredDir);

  const restoredArtifacts = new LocalArtifactStore(path.join(restoredDir, 'artifacts-v1'));
  await restoredArtifacts.load({ readOnly: true });
  const restoredRepo = new ProjectRepository(path.join(restoredDir, 'projects-v1'), undefined, { accessMode: 'read-only', artifactStore: restoredArtifacts });
  await restoredRepo.ensureInitialized();
  assert.deepEqual(restoredRepo.getFileBuffer(uploadJson.file.fileId), idmlBytes);
  await restoredRepo.verifyAllSourceIntegrity();
  restoredRepo.close();
});
