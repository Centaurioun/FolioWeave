import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { chmod, lstat, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { ProjectRepository } from '../src/server/repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { createAppServer, listenLocalOnly } from '../server.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';

test('startup initializeWorkspace verifies persisted blobs via streaming SHA-256 without populating the blob cache', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-ondemand-startup-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const first = await createLeasedTestProjectRepository(root);
  await first.ensureInitialized();
  const project = await first.createProject({ name: 'On-demand Startup', publicationTitle: 'Journal' });
  const idml = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const pdf = buildSampleSourceProofPdfBuffer();

  const idmlRes = await first.ingestBuffer(project.projectId, 'layout.idml', idml, false);
  const docxRes = await first.ingestBuffer(project.projectId, 'article.docx', docx, false);
  const pdfRes = await first.ingestBuffer(project.projectId, 'proof.pdf', pdf, false);
  assert.equal(first.getBlobCacheStats().entryCount, 0, 'ingestBuffer must not eagerly retain source buffers in cache');
  await releaseLeasedTestProjectRepository(first);

  const reopened = await createLeasedTestProjectRepository(root);
  await reopened.ensureInitialized();
  assert.equal(reopened.getBlobCacheStats().entryCount, 0, 'initializeWorkspace must not retain blobs in RAM');
  assert.equal(reopened.getBlobCacheStats().totalBytes, 0);

  // On-demand reads return exact verified bytes.
  assert.deepEqual(reopened.getFileBuffer(idmlRes.file.fileId), idml);
  assert.deepEqual(await reopened.readFileBuffer(docxRes.file.fileId), docx);
  assert.deepEqual(await reopened.readFileBuffer(pdfRes.file.fileId), pdf);
  assert.equal(reopened.getBlobCacheStats().entryCount, 3);
});

test('bounded LRU cache evicts oldest blobs and re-verifies SHA-256 on disk reload', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-lru-cache-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const pdfA = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(4096, 0x41)]);
  const pdfB = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(4096, 0x42)]);
  const pdfC = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(4096, 0x43)]);

  // Budget fits at most 2 of the ~4 KiB PDFs.
  const maxBlobCacheBytes = pdfA.byteLength * 2 + 128;
  const repo = await createLeasedTestProjectRepository(root, { limits: { maxBlobCacheBytes } });
  await repo.ensureInitialized();
  const project = await repo.createProject({ name: 'LRU Test', publicationTitle: 'Journal' });

  const a = await repo.ingestBuffer(project.projectId, 'a.pdf', pdfA, false);
  const b = await repo.ingestBuffer(project.projectId, 'b.pdf', pdfB, false);
  const c = await repo.ingestBuffer(project.projectId, 'c.pdf', pdfC, false);

  assert.deepEqual(await repo.readFileBuffer(a.file.fileId), pdfA);
  assert.deepEqual(await repo.readFileBuffer(b.file.fileId), pdfB);
  assert.equal(repo.getBlobCacheStats().entryCount, 2);
  assert.ok(repo.getBlobCacheStats().totalBytes <= maxBlobCacheBytes);

  // Touch A so B becomes least recently used, then load C -> B is evicted.
  assert.deepEqual(repo.getFileBuffer(a.file.fileId), pdfA);
  assert.deepEqual(await repo.readFileBuffer(c.file.fileId), pdfC);
  assert.equal(repo.getBlobCacheStats().entryCount, 2);
  assert.ok(repo.getBlobCacheStats().totalBytes <= maxBlobCacheBytes);

  // Tamper B on disk; reading evicted B must fail integrity verification.
  await writeFile(path.join(root, 'projects-v1', 'source-bytes', `${b.file.fileId}.blob`), Buffer.from('%PDF-1.4\ntampered'), { mode: 0o600 });
  await assert.rejects(() => repo.readFileBuffer(b.file.fileId), /integrity check failed/i);
  assert.throws(() => repo.getFileBuffer(b.file.fileId), /integrity check failed/i);
});

test('serialized async persist handles concurrent mutations and keeps reads responsive while persisting', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-async-persist-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  let holdWrite = false;
  let writeStartedResolve!: () => void;
  const writeStarted = new Promise<void>((resolve) => { writeStartedResolve = resolve; });
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });

  const repo = await createLeasedTestProjectRepository(root, {
    fault: async (stage) => {
      if (stage === 'manifest-write' && holdWrite) {
        holdWrite = false;
        writeStartedResolve();
        await writeGate;
      }
    },
  });
  await repo.ensureInitialized();

  holdWrite = true;
  const pendingCreate = repo.createProject({ name: 'Async Project 1', publicationTitle: 'Journal 1' });
  await writeStarted;

  // While persist() is awaiting I/O, reads remain immediately responsive on the event loop.
  const projectsDuringWrite = repo.listProjects();
  assert.ok(projectsDuringWrite.length >= 1);

  // Queue a second concurrent write behind the first.
  const queuedCreate = repo.createProject({ name: 'Async Project 2', publicationTitle: 'Journal 2' });
  releaseWrite();

  const [p1, p2] = await Promise.all([pendingCreate, queuedCreate]);
  assert.notEqual(p1.projectId, p2.projectId);
  await releaseLeasedTestProjectRepository(repo);

  const reopened = await createLeasedTestProjectRepository(root);
  await reopened.ensureInitialized();
  const names = reopened.listProjects().map((p) => p.name);
  assert.ok(names.includes('Async Project 1'));
  assert.ok(names.includes('Async Project 2'));
});

test('LocalArtifactStore.putSource supports private filePath streaming, preserves 0600 and rejects unsafe sources', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-artifact-stream-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  const storeRoot = path.join(root, 'artifacts-v1');
  const store = new LocalArtifactStore(storeRoot);
  await store.load();

  const payload = crypto.randomBytes(256 * 1024 + 137);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  const privateFile = path.join(root, 'private-upload.bin');
  await writeFile(privateFile, payload, { mode: 0o600 });

  const meta = await store.putSource({ projectId: 'proj-stream', filePath: privateFile });
  assert.equal(meta.sha256, expectedSha);
  assert.equal(meta.sizeBytes, payload.byteLength);

  const blobPath = path.join(storeRoot, 'objects', 'source', `${meta.artifactId}.blob`);
  const blobStat = await lstat(blobPath);
  assert.equal(blobStat.mode & 0o777, 0o600);
  assert.deepEqual(await store.read(meta.artifactId), payload);

  // Reject symlinked source filePath.
  const linkPath = path.join(root, 'symlink-upload.bin');
  await symlink(privateFile, linkPath);
  await assert.rejects(() => store.putSource({ projectId: 'proj-stream', filePath: linkPath }));

  // Reject world-readable source filePath.
  const looseFile = path.join(root, 'loose-upload.bin');
  await writeFile(looseFile, payload, { mode: 0o644 });
  await chmod(looseFile, 0o644);
  await assert.rejects(() => store.putSource({ projectId: 'proj-stream', filePath: looseFile }), /Unsafe artifact source file/i);
});

test('multipart uploads use private 0700 temp directory and clean up temp files on both success and error paths', async (t) => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-upload-tmp-'));
  t.after(async () => rm(dataRoot, { recursive: true, force: true }));

  const repository = await createLeasedTestProjectRepository(dataRoot, { limits: { maxBlobCacheBytes: 0 } });
  const app = await createAppServer({ dataRoot, projectRepository: repository });
  const server = listenLocalOnly(app, 0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(async () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const tokenHeader = { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) };

  const uploadTmpDir = path.join(dataRoot, 'upload-tmp');
  const tmpStat = await lstat(uploadTmpDir);
  assert.ok(tmpStat.isDirectory() && !tmpStat.isSymbolicLink());
  assert.equal(tmpStat.mode & 0o077, 0, 'upload-tmp directory must be 0700 private');

  const project = await repository.createProject({ name: 'Upload Cleanup', publicationTitle: 'Journal' });

  // 1. Success path: valid PDF upload.
  const pdfBytes = buildSampleSourceProofPdfBuffer();
  const okForm = new FormData();
  okForm.set('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'proof.pdf');
  const okRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, { method: 'POST', headers: tokenHeader, body: okForm });
  assert.equal(okRes.status, 201);
  const okBody = await okRes.json() as { file: { fileId: string; sha256: string }; artifact: { sha256: string } };
  assert.equal(okBody.file.sha256, okBody.artifact.sha256);
  assert.deepEqual(await readdir(uploadTmpDir), [], 'upload-tmp must be empty after successful upload');

  // Verify on-demand download returns exact bytes.
  const downloadRes = await fetch(`${baseUrl}/api/files/${okBody.file.fileId}/download`, {
    headers: { Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin', ...tokenHeader },
  });
  assert.equal(downloadRes.status, 200);
  assert.deepEqual(Buffer.from(await downloadRes.arrayBuffer()), pdfBytes);

  // 2. Error path: invalid PDF header.
  const badPdfForm = new FormData();
  badPdfForm.set('file', new Blob([new Uint8Array(Buffer.from('not-a-pdf'))], { type: 'application/pdf' }), 'broken.pdf');
  const badPdfRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, { method: 'POST', headers: tokenHeader, body: badPdfForm });
  assert.equal(badPdfRes.status, 422);
  assert.deepEqual(await readdir(uploadTmpDir), [], 'upload-tmp must be empty after rejected upload');

  // 3. Error path: unsupported extension.
  const badExtForm = new FormData();
  badExtForm.set('file', new Blob([new Uint8Array(Buffer.from('hello'))], { type: 'text/plain' }), 'notes.txt');
  const badExtRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, { method: 'POST', headers: tokenHeader, body: badExtForm });
  assert.equal(badExtRes.status, 422);
  assert.deepEqual(await readdir(uploadTmpDir), [], 'upload-tmp must be empty after unsupported file upload');

  // 4. Error path: unknown project ID.
  const badProjForm = new FormData();
  badProjForm.set('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'proof.pdf');
  const badProjRes = await fetch(`${baseUrl}/api/projects/nonexistent-proj/files`, { method: 'POST', headers: tokenHeader, body: badProjForm });
  assert.equal(badProjRes.status, 422);
  assert.deepEqual(await readdir(uploadTmpDir), [], 'upload-tmp must be empty after unknown project upload');
});
