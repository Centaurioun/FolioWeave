import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, link, mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ProjectRepository, WorkspaceNotInitializedError } from '../src/server/repository.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { SCHEMA_VERSION, type IssueCompositionRecord } from '../packages/contracts/src/index.ts';

test('projects, original source bytes, parsed data, and plans survive repository restart', async (t) => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-store-'));
  t.after(async () => rm(dataRoot, { recursive: true, force: true }));
  const root = path.join(dataRoot, 'projects-v1');
  const first = await createLeasedTestProjectRepository(dataRoot);
  await first.ensureInitialized();
  const project = await first.createProject({ name: 'Persisted issue', publicationTitle: 'Local Journal' });
  const idml = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const idmlResult = await first.ingestBuffer(project.projectId, 'layout.idml', idml, false);
  const docxResult = await first.ingestBuffer(project.projectId, 'story.docx', docx, false);
  const plan = first.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  await first.saveIssuePlan({ ...plan, issueTitle: 'Persisted title', version: plan.version + 1 });

  await releaseLeasedTestProjectRepository(first);
  const reopened = await createLeasedTestProjectRepository(dataRoot);
  await reopened.ensureInitialized();
  const snapshot = reopened.getWorkspaceSnapshot(project.projectId)!;
  assert.equal(snapshot.project.name, 'Persisted issue');
  assert.equal(snapshot.files.length, 2);
  assert.equal(snapshot.idmlReports[idmlResult.file.fileId]?.stories.length, 3);
  assert.equal(snapshot.articles[0]?.segments[0]?.sourceBlockId, 'block-1');
  assert.equal(snapshot.issuePlans[0]?.issueTitle, 'Persisted title');
  assert.deepEqual(reopened.getFileBuffer(idmlResult.file.fileId), idml);
  assert.deepEqual(reopened.getFileBuffer(docxResult.file.fileId), docx);
  assert.equal(reopened.getFile(idmlResult.file.fileId)?.sha256, crypto.createHash('sha256').update(idml).digest('hex'));
});

test('read-only repository initialization never bootstraps, repairs, or changes an existing workspace', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'folioweave-readonly-project-store-'));
  t.after(async () => rm(base, { recursive: true, force: true }));

  const missingRoot = path.join(base, 'missing-root');
  const missing = new ProjectRepository(missingRoot, undefined, { accessMode: 'read-only' });
  await assert.rejects(() => missing.ensureInitialized(), (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'WORKSPACE_NOT_INITIALIZED');
  assert.equal((await readdir(base)).includes('missing-root'), false);

  const orphanRoot = path.join(base, 'orphan-root');
  const orphanBlobs = path.join(orphanRoot, 'source-bytes');
  await mkdir(orphanBlobs, { recursive: true, mode: 0o700 });
  const orphanPath = path.join(orphanBlobs, 'file-deadbeef.blob');
  await writeFile(orphanPath, Buffer.from('orphan synthetic bytes'), { mode: 0o600 });
  const orphanBefore = await readFile(orphanPath);
  const orphanInventoryBefore = (await readdir(orphanBlobs)).sort();
  const noManifest = new ProjectRepository(orphanRoot, undefined, { accessMode: 'read-only' });
  await assert.rejects(() => noManifest.ensureInitialized(), (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'WORKSPACE_NOT_INITIALIZED');
  assert.deepEqual((await readdir(orphanBlobs)).sort(), orphanInventoryBefore);
  assert.deepEqual(await readFile(orphanPath), orphanBefore);
  await assert.rejects(lstat(path.join(orphanRoot, 'workspace-v1.json')), { code: 'ENOENT' });

  const incompleteRoot = path.join(base, 'incomplete-root');
  await mkdir(incompleteRoot, { mode: 0o700 });
  const incomplete = new ProjectRepository(incompleteRoot, undefined, { accessMode: 'read-only' });
  await assert.rejects(() => incomplete.ensureInitialized(), (error: unknown) =>
    error instanceof Error && 'code' in error && error.code === 'WORKSPACE_NOT_INITIALIZED');
  assert.deepEqual(await readdir(incompleteRoot), []);

  const staleRoot = path.join(base, 'stale-root');
  const staleBlobs = path.join(staleRoot, 'source-bytes');
  await mkdir(staleBlobs, { recursive: true, mode: 0o700 });
  const staleManifest = path.join(staleRoot, 'workspace-v1.json');
  const staleBytes = Buffer.from('{"schemaVersion":99,"projects":[]}');
  await writeFile(staleManifest, staleBytes, { mode: 0o600 });
  const stale = new ProjectRepository(staleRoot, undefined, { accessMode: 'read-only' });
  await assert.rejects(() => stale.ensureInitialized(), /Invalid project workspace manifest/);
  assert.deepEqual(await readFile(staleManifest), staleBytes);
  assert.deepEqual(await readdir(staleRoot), ['source-bytes', 'workspace-v1.json']);

  const missingBlobRoot = path.join(base, 'missing-blob-root', 'projects-v1');
  const missingBlobWriter = await createLeasedTestProjectRepository(path.dirname(missingBlobRoot));
  await missingBlobWriter.ensureInitialized();
  const missingBlobProject = await missingBlobWriter.createProject({ name: 'Partial store', publicationTitle: 'Synthetic Journal' });
  const missingBlobDocx = await buildSyntheticDocxBuffer('simple-article');
  const missingBlobFile = await missingBlobWriter.ingestBuffer(missingBlobProject.projectId, 'missing.docx', missingBlobDocx, false);
  const missingBlobPath = path.join(missingBlobRoot, 'source-bytes', `${missingBlobFile.file.fileId}.blob`);
  const missingBlobManifest = path.join(missingBlobRoot, 'workspace-v1.json');
  const missingBlobManifestBefore = await readFile(missingBlobManifest);
  await rm(missingBlobPath);
  await releaseLeasedTestProjectRepository(missingBlobWriter);
  const missingBlobReader = new ProjectRepository(missingBlobRoot, undefined, { accessMode: 'read-only' });
  await assert.rejects(() => missingBlobReader.ensureInitialized(), { code: 'ENOENT' });
  await assert.rejects(lstat(missingBlobPath), { code: 'ENOENT' });
  assert.deepEqual(await readFile(missingBlobManifest), missingBlobManifestBefore);

  const validRoot = path.join(base, 'valid-root', 'projects-v1');
  const appRepository = await createLeasedTestProjectRepository(path.dirname(validRoot));
  await appRepository.ensureInitialized();
  const project = await appRepository.createProject({ name: 'Read-only test', publicationTitle: 'Synthetic Journal' });
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const file = await appRepository.ingestBuffer(project.projectId, 'source.docx', docx, false);
  const manifestPath = path.join(validRoot, 'workspace-v1.json');
  const blobsDir = path.join(validRoot, 'source-bytes');
  const manifestBefore = await readFile(manifestPath);
  const inventoryBefore = (await readdir(blobsDir)).sort();
  const sourceBefore = await readFile(path.join(blobsDir, `${file.file.fileId}.blob`));

  const firstReader = new ProjectRepository(validRoot, undefined, { accessMode: 'read-only' });
  const secondReader = new ProjectRepository(validRoot, undefined, { accessMode: 'read-only' });
  await Promise.all([firstReader.ensureInitialized(), secondReader.ensureInitialized()]);
  assert.equal(firstReader.listProjects().some((record) => record.projectId === project.projectId), true);
  assert.equal(secondReader.getWorkspaceSnapshot(project.projectId)?.files.length, 1);
  assert.equal(firstReader.isReadOnly, true);
  await assert.rejects(() => firstReader.createProject({ name: 'blocked', publicationTitle: 'blocked' }), /REPOSITORY_READ_ONLY/);
  await assert.rejects(() => firstReader.ingestBuffer(project.projectId, 'blocked.docx', docx, false), /REPOSITORY_READ_ONLY/);
  await assert.rejects(() => firstReader.saveIssuePlan({
    ...firstReader.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!,
    version: firstReader.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!.version + 1,
  }), /REPOSITORY_READ_ONLY/);

  assert.deepEqual(await readFile(manifestPath), manifestBefore);
  assert.deepEqual((await readdir(blobsDir)).sort(), inventoryBefore);
  assert.deepEqual(await readFile(path.join(blobsDir, `${file.file.fileId}.blob`)), sourceBefore);

  await chmod(validRoot, 0o755);
  t.after(async () => chmod(validRoot, 0o700).catch(() => undefined));
  const looseReader = new ProjectRepository(validRoot, undefined, { accessMode: 'read-only' });
  await assert.rejects(() => looseReader.ensureInitialized(), /read-only initialization will not repair permissions/i);
  assert.equal((await lstat(validRoot)).mode & 0o777, 0o755);
});

test('persisted section constraints and article section identities survive manifest reload', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-section-persistence-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
  const first = await createLeasedTestProjectRepository(path.dirname(root));
  await first.ensureInitialized();
  const plan = first.getIssuePlan('plan-demo-01')!;
  const withSections = {
    ...plan,
    version: plan.version + 1,
    articles: plan.articles.map((item, index) => ({
      ...item,
      sectionId: index === 0 ? 'section-architecture' : 'section-interview',
    })),
    sectionConstraints: [
      { sectionId: 'section-architecture', sectionLabel: 'Mimari Dosya', locked: true, orderIndex: 0 },
      { sectionId: 'section-interview', sectionLabel: 'Matbaa Tarihi Söyleşisi', startPageParity: 'recto', orderIndex: 1 },
    ],
  } as typeof plan;
  await first.saveIssuePlan(withSections);

  const manifest = JSON.parse(await readFile(path.join(root, 'workspace-v1.json'), 'utf8')) as {
    issuePlans: Array<[string, { sectionConstraints?: unknown[]; articles: Array<{ sectionId?: string }> }]>;
  };
  const stored = manifest.issuePlans.find(([id]) => id === plan.planId)?.[1];
  assert.equal(stored?.sectionConstraints?.length, 2);
  assert.equal(stored?.articles[0]?.sectionId, 'section-architecture');

  await releaseLeasedTestProjectRepository(first);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root));
  await reopened.ensureInitialized();
  const restored = reopened.getIssuePlan(plan.planId)!;
  assert.deepEqual(restored.sectionConstraints, withSections.sectionConstraints);
  assert.equal(restored.articles[0]?.sectionId, 'section-architecture');
  assert.equal(restored.articles[1]?.sectionId, 'section-interview');
});

test('repository refuses a persisted source whose bytes no longer match its recorded hash', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-corrupt-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
  const first = await createLeasedTestProjectRepository(path.dirname(root));
  await first.ensureInitialized();
  const project = await first.createProject({ name: 'Integrity', publicationTitle: 'Journal' });
  const bytes = await buildSyntheticDocxBuffer('simple-article');
  const result = await first.ingestBuffer(project.projectId, 'story.docx', bytes, false);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(root, 'source-bytes', `${result.file.fileId}.blob`), Buffer.from('tampered'));
  await releaseLeasedTestProjectRepository(first);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root));
  await assert.rejects(reopened.ensureInitialized(), /integrity check failed/i);
});

test('repository refuses traversal identities in its persisted manifest before opening source paths', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-path-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
  const first = await createLeasedTestProjectRepository(path.dirname(root));
  await first.ensureInitialized();
  const project = await first.createProject({ name: 'Path validation', publicationTitle: 'Journal' });
  const bytes = await buildSyntheticDocxBuffer('simple-article');
  await first.ingestBuffer(project.projectId, 'article.docx', bytes, false);
  const manifestPath = path.join(root, 'workspace-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { files: Array<{ fileId: string }> };
  manifest.files[0]!.fileId = '../../outside';
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  await releaseLeasedTestProjectRepository(first);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root));
  await assert.rejects(reopened.ensureInitialized(), /file identity|source file/i);
  await assert.rejects(readFile(path.join(root, 'outside.blob')));
});

test('repository preserves the explicit unsupported native INDD status and refuses malformed PDF before writing a blob', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-unsupported-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.dirname(root));
  await repository.ensureInitialized();
  const project = await repository.createProject({ name: 'Unsupported native', publicationTitle: 'Journal' });
  const indd = await repository.ingestBuffer(project.projectId, 'layout.indd', Buffer.from('binary'), false);
  assert.equal(indd.file.status, 'unsupported');
  assert.match(indd.file.statusMessage ?? '', /\.idml/);
  const blobCountBeforeInvalidPdf = (await readdir(path.join(root, 'source-bytes'))).length;
  await assert.rejects(repository.ingestBuffer(project.projectId, 'bad.pdf', Buffer.from('not pdf'), false), /PDF/);
  assert.equal((await readdir(path.join(root, 'source-bytes'))).length, blobCountBeforeInvalidPdf);
});

test('repository does not allow one project to overwrite another project issue plan', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-plan-scope-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.dirname(root));
  await repository.ensureInitialized();
  const first = await repository.createProject({ name: 'First', publicationTitle: 'First Journal' });
  const second = await repository.createProject({ name: 'Second', publicationTitle: 'Second Journal' });
  const firstPlan = repository.getWorkspaceSnapshot(first.projectId)!.issuePlans[0]!;
  await assert.rejects(() => repository.saveIssuePlan({ ...firstPlan, projectId: second.projectId, version: firstPlan.version + 1 }), /PROJECT|KIMLIGI/);
});

test('manifest write and rename failures roll back project state before returning failure', async (t) => {
  for (const stage of ['manifest-write', 'manifest-rename'] as const) {
    const dataRoot = await mkdtemp(path.join(os.tmpdir(), `folioweave-project-${stage}-`));
    t.after(async () => rm(dataRoot, { recursive: true, force: true }));
    let activeFailure: string | null = null;
    const repository = await createLeasedTestProjectRepository(dataRoot, { fault: (current) => {
      if (current === activeFailure) throw new Error(`injected ${current}`);
    } });
    await repository.ensureInitialized();
    activeFailure = stage;
    await assert.rejects(() => repository.createProject({ name: 'Must roll back', publicationTitle: 'Journal' }), /injected/);
    assert.equal(repository.listProjects().some((project) => project.name === 'Must roll back'), false);
  }
});

test('failed section-constraint writes restore the previously committed plan in memory and on disk', async (t) => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-section-write-rollback-'));
  t.after(async () => rm(dataRoot, { recursive: true, force: true }));
  const root = path.join(dataRoot, 'projects-v1');
  let failWrite = false;
  const repository = await createLeasedTestProjectRepository(dataRoot, { fault: (stage) => {
    if (stage === 'manifest-write' && failWrite) throw new Error('injected section manifest failure');
  } });
  await repository.ensureInitialized();
  const original = repository.getIssuePlan('plan-demo-01')!;
  const changed = {
    ...original,
    version: original.version + 1,
    articles: original.articles.map((item, index) => ({
      ...item,
      sectionId: index === 0 ? 'section-architecture' : 'section-interview',
    })),
    sectionConstraints: [
      { sectionId: 'section-architecture', sectionLabel: 'Mimari Dosya', locked: true, orderIndex: 0 },
      { sectionId: 'section-interview', sectionLabel: 'Matbaa Tarihi Söyleşisi', orderIndex: 1 },
    ],
  } as typeof original;
  failWrite = true;
  await assert.rejects(() => repository.saveIssuePlan(changed), /injected section manifest failure/);
  assert.deepEqual(repository.getIssuePlan(original.planId), original);

  await releaseLeasedTestProjectRepository(repository);
  const reopened = await createLeasedTestProjectRepository(dataRoot);
  await reopened.ensureInitialized();
  assert.deepEqual(reopened.getIssuePlan(original.planId), original);
});

test('repository rejects an article section identity with no persisted constraint before mutation', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-section-reference-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.dirname(root));
  await repository.ensureInitialized();
  const original = repository.getIssuePlan('plan-demo-01')!;
  const invalid = {
    ...original,
    version: original.version + 1,
    articles: original.articles.map((item, index) => ({
      ...item,
      sectionId: index === 0 ? 'section-not-declared' : 'section-interview',
    })),
    sectionConstraints: [
      { sectionId: 'section-architecture', sectionLabel: 'Mimari Dosya' },
      { sectionId: 'section-interview', sectionLabel: 'Matbaa Tarihi Söyleşisi' },
    ],
  } as typeof original;
  await assert.rejects(() => repository.saveIssuePlan(invalid));
  assert.deepEqual(repository.getIssuePlan(original.planId), original);
});

test('directory fsync failure rolls back memory and fail-stops later manifest writes', async (t) => {
  const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-fsync-failure-'));
  t.after(async () => rm(dataRoot, { recursive: true, force: true }));
  let failDirectorySync = false;
  const repository = await createLeasedTestProjectRepository(dataRoot, { fault: (stage) => {
    if (stage === 'manifest-directory-fsync' && failDirectorySync) throw new Error('injected directory fsync');
  } });
  await repository.ensureInitialized();
  failDirectorySync = true;
  await assert.rejects(() => repository.createProject({ name: 'Not durable', publicationTitle: 'Journal' }), /injected directory fsync/);
  assert.equal(repository.listProjects().some((project) => project.name === 'Not durable'), false);
  await assert.rejects(() => repository.createProject({ name: 'Blocked after uncertain durability', publicationTitle: 'Journal' }), /PERSISTENCE_STATE_UNCERTAIN/);
});

test('rejected DOCX imports remain visible after restart with rejection status without persisting .blob or heap buffer', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-rejected-docx-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.dirname(root));
  await repository.ensureInitialized();
  const project = await repository.createProject({ name: 'Rejected import', publicationTitle: 'Journal' });
  const blobsBefore = new Set(await readdir(path.join(root, 'source-bytes')));
  const rejectedBytes = Buffer.from('not a DOCX archive');
  await assert.rejects(repository.ingestBuffer(project.projectId, 'broken.docx', rejectedBytes, false));
  const rejected = repository.getWorkspaceSnapshot(project.projectId)!.files.find((file) => file.originalName === 'broken.docx');
  assert.equal(rejected?.status, 'rejected');
  assert.equal(repository.getFileBuffer(rejected!.fileId), undefined);
  assert.deepEqual(new Set(await readdir(path.join(root, 'source-bytes'))), blobsBefore);

  await releaseLeasedTestProjectRepository(repository);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root));
  await reopened.ensureInitialized();
  assert.equal(reopened.getFile(rejected!.fileId)?.status, 'rejected');
  assert.equal(reopened.getFileBuffer(rejected!.fileId), undefined);
});

test('rejected IDML, forged PNG/JPEG, and unsupported INDD leave no .blob or fileBuffers entry while valid images persist', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-upload-validation-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.dirname(root));
  await repository.ensureInitialized();
  const project = await repository.createProject({ name: 'Upload validation', publicationTitle: 'Journal' });
  const blobsBefore = new Set(await readdir(path.join(root, 'source-bytes')));

  // Unsupported .indd / .indt must preserve honest status without writing unused binary blobs
  const indd = await repository.ingestBuffer(project.projectId, 'native.indd', Buffer.from('binary-indd'), false);
  assert.equal(indd.file.status, 'unsupported');
  assert.equal(repository.getFileBuffer(indd.file.fileId), undefined);
  assert.deepEqual(new Set(await readdir(path.join(root, 'source-bytes'))), blobsBefore);

  // Rejected IDML leaves no .blob and no fileBuffers entry
  await assert.rejects(repository.ingestBuffer(project.projectId, 'corrupt.idml', Buffer.from('not-an-idml-zip'), false));
  const rejectedIdml = repository.getWorkspaceSnapshot(project.projectId)!.files.find((f) => f.originalName === 'corrupt.idml');
  assert.equal(rejectedIdml?.status, 'rejected');
  assert.equal(repository.getFileBuffer(rejectedIdml!.fileId), undefined);
  assert.deepEqual(new Set(await readdir(path.join(root, 'source-bytes'))), blobsBefore);

  // Forged PNG and JPEG fail magic-byte validation with no .blob or fileBuffers entry
  await assert.rejects(
    repository.ingestBuffer(project.projectId, 'forged.png', Buffer.from('<html><script>alert(1)</script></html>'), false),
    /GECERSIZ_GORSEL_BASLIGI/,
  );
  await assert.rejects(
    repository.ingestBuffer(project.projectId, 'forged.jpg', Buffer.from('not-a-jpeg'), false),
    /GECERSIZ_GORSEL_BASLIGI/,
  );
  await assert.rejects(
    repository.ingestBuffer(project.projectId, 'forged.jpeg', Buffer.from([0xff, 0xd8]), false),
    /GECERSIZ_GORSEL_BASLIGI/,
  );
  assert.deepEqual(new Set(await readdir(path.join(root, 'source-bytes'))), blobsBefore);

  // Valid PNG and JPEG headers succeed and persist across restart
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const pngRes = await repository.ingestBuffer(project.projectId, 'cover.png', validPng, false);
  const jpgRes = await repository.ingestBuffer(project.projectId, 'spread.jpg', validJpeg, false);
  assert.equal(pngRes.file.status, 'parsed');
  assert.equal(pngRes.file.mimeType, 'image/png');
  assert.equal(jpgRes.file.status, 'parsed');
  assert.equal(jpgRes.file.mimeType, 'image/jpeg');

  await releaseLeasedTestProjectRepository(repository);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root));
  await reopened.ensureInitialized();
  assert.equal(reopened.getFile(indd.file.fileId)?.status, 'unsupported');
  assert.equal(reopened.getFileBuffer(indd.file.fileId), undefined);
  assert.equal(reopened.getFile(rejectedIdml!.fileId)?.status, 'rejected');
  assert.equal(reopened.getFileBuffer(rejectedIdml!.fileId), undefined);
  assert.deepEqual(reopened.getFileBuffer(pngRes.file.fileId), validPng);
  assert.deepEqual(reopened.getFileBuffer(jpgRes.file.fileId), validJpeg);
});

test('workspace file count and byte quotas block accepted uploads before writing blobs', async (t) => {
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);

  // File count quota (demo seed already populates 5 files; allow 6 total so 1 extra succeeds, 2nd fails)
  const countDataRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-quota-count-'));
  const countRoot = path.join(countDataRoot, 'projects-v1');
  t.after(async () => rm(countDataRoot, { recursive: true, force: true }));
  const countRepo = await createLeasedTestProjectRepository(countDataRoot, { limits: { maxStoredFiles: 6 } });
  await countRepo.ensureInitialized();
  const countProject = await countRepo.createProject({ name: 'Count Quota', publicationTitle: 'Journal' });
  await countRepo.ingestBuffer(countProject.projectId, 'ok.png', validPng, false);
  const blobsAtCountLimit = new Set(await readdir(path.join(countRoot, 'source-bytes')));
  await assert.rejects(
    countRepo.ingestBuffer(countProject.projectId, 'over-limit.png', validPng, false),
    /CALISMA_ALANI_DOSYA_LIMITI_ASILDI/,
  );
  assert.deepEqual(new Set(await readdir(path.join(countRoot, 'source-bytes'))), blobsAtCountLimit);

  // Byte quota
  const byteDataRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-quota-bytes-'));
  const byteRoot = path.join(byteDataRoot, 'projects-v1');
  t.after(async () => rm(byteDataRoot, { recursive: true, force: true }));
  const byteRepo = await createLeasedTestProjectRepository(byteDataRoot, { limits: { maxStoredBytes: 256 * 1024 } });
  await byteRepo.ensureInitialized();
  const byteProject = await byteRepo.createProject({ name: 'Byte Quota', publicationTitle: 'Journal' });
  const blobsBeforeOversized = new Set(await readdir(path.join(byteRoot, 'source-bytes')));
  const oversizedPng = Buffer.concat([validPng, Buffer.alloc(256 * 1024)]);
  await assert.rejects(
    byteRepo.ingestBuffer(byteProject.projectId, 'too-big.png', oversizedPng, false),
    /CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI/,
  );
  assert.deepEqual(new Set(await readdir(path.join(byteRoot, 'source-bytes'))), blobsBeforeOversized);
});

test('repeated persist() calls preserve live buffer references and restore isolated copies on rollback', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-buffer-sharing-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
  let failWrite = false;
  const repository = await createLeasedTestProjectRepository(path.dirname(root), { fault: (stage) => {
    if (stage === 'manifest-write' && failWrite) throw new Error('injected manifest-write failure');
  } });
  await repository.ensureInitialized();
  const project = await repository.createProject({ name: 'Buffer Sharing', publicationTitle: 'Journal' });
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x10, 0x20]);
  const ingested = await repository.ingestBuffer(project.projectId, 'asset.png', validPng, false);
  const firstRef = repository.getFileBuffer(ingested.file.fileId);
  assert.ok(firstRef);

  // Trigger multiple persist() cycles
  await repository.createProject({ name: 'Second Project', publicationTitle: 'Journal 2' });
  await repository.createProject({ name: 'Third Project', publicationTitle: 'Journal 3' });
  const afterPersistRef = repository.getFileBuffer(ingested.file.fileId);
  assert.equal(afterPersistRef, firstRef, 'ordinary persist() must not churn live buffer references');

  // Trigger rollback on manifest-write failure: committed bytes are restored as an isolated copy and failed blob is cleaned up
  const blobsBeforeFailure = new Set(await readdir(path.join(root, 'source-bytes')));
  failWrite = true;
  await assert.rejects(
    repository.ingestBuffer(project.projectId, 'rolled-back.png', validPng, false),
    /injected manifest-write failure/,
  );
  failWrite = false;
  const restoredRef = repository.getFileBuffer(ingested.file.fileId);
  assert.ok(restoredRef);
  assert.notEqual(restoredRef, firstRef, 'rollback must restore an isolated copy from the committed snapshot');
  assert.deepEqual(restoredRef, validPng);
  assert.deepEqual(new Set(await readdir(path.join(root, 'source-bytes'))), blobsBeforeFailure);
});

test('V2 composition lifecycle and artifact identities survive restart with job lookup', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-composition-record-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(path.dirname(root));
  await repository.ensureInitialized();
  const project = await repository.createProject({ name: 'Composition persistence', publicationTitle: 'Synthetic Journal' });
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docxBytes = await buildSyntheticDocxBuffer('simple-article');
  const idml = await repository.ingestBuffer(project.projectId, 'source.idml', idmlBytes, false);
  const docx = await repository.ingestBuffer(project.projectId, 'source.docx', docxBytes, false);
  const plan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const article = docx.article!;
  const now = '2026-10-25T12:00:00.000Z';
  const record: IssueCompositionRecord = {
    schemaVersion: SCHEMA_VERSION,
    compositionId: 'composition-job-v2',
    jobId: 'job-v2-test',
    projectId: project.projectId,
    planId: plan.planId,
    planVersion: plan.version,
    idmlSourceFileId: idml.file.fileId,
    idmlSourceSha256: idml.file.sha256,
    articles: [{
      articleId: article.articleId,
      docxFileId: docx.file.fileId,
      docxSha256: docx.file.sha256,
      targetStoryId: 'u320',
      blocks: article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    requestDigest: crypto.createHash('sha256').update('composition request').digest('hex'),
    lifecycleStatus: 'queued',
    warnings: [],
    overset: 'not-measured',
    nativeLayoutVerified: false,
    createdAt: now,
    updatedAt: now,
  };

  await repository.saveIssueComposition(record);
  await repository.saveIssueComposition({ ...record, lifecycleStatus: 'running', updatedAt: now });
  const artifactIds = { derivativeArtifactId: 'art_derivative', derivativeSha256: crypto.createHash('sha256').update('derivative').digest('hex'), qcArtifactId: 'art_qc', classification: 'structurally-composed' as const };
  await repository.saveIssueComposition({ ...record, ...artifactIds, lifecycleStatus: 'artifacts-published', updatedAt: now });
  await repository.saveIssueComposition({ ...record, ...artifactIds, lifecycleStatus: 'completed', updatedAt: now });

  await releaseLeasedTestProjectRepository(repository);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root));
  await reopened.ensureInitialized();
  const restored = reopened.findCompositionByJobId('job-v2-test');
  assert.equal(restored?.lifecycleStatus, 'completed');
  assert.equal(restored?.derivativeArtifactId, 'art_derivative');
  assert.equal(restored?.qcArtifactId, 'art_qc');
  assert.equal(reopened.findCompositionByRequestDigest(project.projectId, record.requestDigest)?.jobId, 'job-v2-test');
  await assert.rejects(() => reopened.saveIssueComposition({ ...record, lifecycleStatus: 'reconciliation-required', ...artifactIds, updatedAt: now }), /LIFECYCLE_TRANSITION_INVALID/);
  await assert.rejects(() => reopened.saveIssueComposition({ ...record, lifecycleStatus: 'completed', ...artifactIds, derivativeSha256: crypto.createHash('sha256').update('different').digest('hex'), updatedAt: now }), /ARTIFACT_IDENTITY_CHANGED/);
});

const VALID_PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function makeValidPng(totalBytes: number, fillByte = 0x2a): Buffer {
  assert.ok(totalBytes >= VALID_PNG_HEADER.length);
  return Buffer.concat([VALID_PNG_HEADER, Buffer.alloc(totalBytes - VALID_PNG_HEADER.length, fillByte)]);
}

test('startup reconciliation accounts for legacy unsupported/rejected retained blobs and unreferenced blobs without modifying them', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-storage-reconcile-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));

  const first = await createLeasedTestProjectRepository(path.dirname(root));
  await first.ensureInitialized();
  const project = await first.createProject({ name: 'Legacy Storage', publicationTitle: 'Journal' });

  // Create unsupported (.indd) and rejected (.docx) manifest records, then plant legacy physical .blob files
  const legacyUnsupportedPayload = Buffer.alloc(4096, 0x41);
  const indd = await first.ingestBuffer(project.projectId, 'legacy.indd', legacyUnsupportedPayload, false);
  const legacyRejectedPayload = Buffer.alloc(2048, 0x42);
  await assert.rejects(first.ingestBuffer(project.projectId, 'legacy-broken.docx', legacyRejectedPayload, false));
  const rejectedRecord = first.getWorkspaceSnapshot(project.projectId)!.files.find((f) => f.originalName === 'legacy-broken.docx')!;

  const blobsDir = path.join(root, 'source-bytes');
  const legacyUnsupportedBlobPath = path.join(blobsDir, `${indd.file.fileId}.blob`);
  const legacyRejectedBlobPath = path.join(blobsDir, `${rejectedRecord.fileId}.blob`);
  const unreferencedBlobPath = path.join(blobsDir, 'file-deadbeef.blob');
  const unreferencedPayload = Buffer.alloc(1024, 0x43);

  await writeFile(legacyUnsupportedBlobPath, legacyUnsupportedPayload, { mode: 0o600 });
  await writeFile(legacyRejectedBlobPath, legacyRejectedPayload, { mode: 0o600 });
  await writeFile(unreferencedBlobPath, unreferencedPayload, { mode: 0o600 });

  const baselineActiveBytes = first.getSourceStorageAccounting().activeBytes;
  const expectedRetained = legacyUnsupportedPayload.byteLength + legacyRejectedPayload.byteLength;
  const expectedUnreferenced = unreferencedPayload.byteLength;
  const expectedTotal = baselineActiveBytes + expectedRetained + expectedUnreferenced;

  // Reopen with exact cap leaving 512 bytes of headroom
  await releaseLeasedTestProjectRepository(first);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root), { limits: { maxStoredBytes: expectedTotal + 512 } });
  await reopened.ensureInitialized();

  const accounting = reopened.getSourceStorageAccounting();
  assert.equal(accounting.reliable, true);
  assert.equal(accounting.unreliableReason, null);
  assert.equal(accounting.writerConcurrencyModel, 'single-process-single-repository-instance');
  assert.equal(accounting.activeBytes, baselineActiveBytes);
  assert.equal(accounting.retainedLegacyBytes, expectedRetained);
  assert.equal(accounting.retainedLegacyBlobCount, 2);
  assert.equal(accounting.unreferencedBytes, expectedUnreferenced);
  assert.equal(accounting.unreferencedBlobCount, 1);
  assert.equal(accounting.totalAccountedBytes, expectedTotal);

  // Legacy records remain inaccessible via getFileBuffer and untouched on disk
  assert.equal(reopened.getFile(indd.file.fileId)?.status, 'unsupported');
  assert.equal(reopened.getFileBuffer(indd.file.fileId), undefined);
  assert.equal(reopened.getFile(rejectedRecord.fileId)?.status, 'rejected');
  assert.equal(reopened.getFileBuffer(rejectedRecord.fileId), undefined);
  assert.deepEqual(await readFile(legacyUnsupportedBlobPath), legacyUnsupportedPayload);
  assert.deepEqual(await readFile(legacyRejectedBlobPath), legacyRejectedPayload);
  assert.deepEqual(await readFile(unreferencedBlobPath), unreferencedPayload);

  // Exact byte-limit boundary: 513 bytes refused, 512 bytes admitted, next 16 bytes refused
  const blobsBeforeRefusal = new Set(await readdir(blobsDir));
  await assert.rejects(
    reopened.ingestBuffer(project.projectId, 'one-over.png', makeValidPng(513), false),
    /CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI/,
  );
  assert.deepEqual(new Set(await readdir(blobsDir)), blobsBeforeRefusal);

  const exactFit = await reopened.ingestBuffer(project.projectId, 'exact-fit.png', makeValidPng(512), false);
  assert.equal(exactFit.file.status, 'parsed');
  assert.equal(reopened.getSourceStorageAccounting().totalAccountedBytes, expectedTotal + 512);
  assert.equal(reopened.getSourceStorageAccounting().activeBytes, baselineActiveBytes + 512);

  await assert.rejects(
    reopened.ingestBuffer(project.projectId, 'after-exact-cap.png', makeValidPng(16), false),
    /CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI/,
  );
});

test('maxStoredFiles preserves logical active file-count semantics while retained and unreferenced blobs count toward maxStoredBytes', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-logical-count-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));

  const first = await createLeasedTestProjectRepository(path.dirname(root));
  await first.ensureInitialized();
  const project = await first.createProject({ name: 'Logical Count', publicationTitle: 'Journal' });
  const indd = await first.ingestBuffer(project.projectId, 'legacy.indd', Buffer.alloc(500, 0x11), false);
  await writeFile(path.join(root, 'source-bytes', `${indd.file.fileId}.blob`), Buffer.alloc(500, 0x11), { mode: 0o600 });
  await writeFile(path.join(root, 'source-bytes', 'file-11223344.blob'), Buffer.alloc(600, 0x22), { mode: 0o600 });

  // 5 demo active files exist; allow 6 active files so 1 more active upload must succeed despite 2 extra non-active blobs on disk
  await releaseLeasedTestProjectRepository(first);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root), { limits: { maxStoredFiles: 6, maxStoredBytes: 10 * 1024 * 1024 } });
  await reopened.ensureInitialized();
  const before = reopened.getSourceStorageAccounting();
  assert.equal(before.activeFileCount, 5);
  assert.equal(before.retainedLegacyBlobCount, 1);
  assert.equal(before.unreferencedBlobCount, 1);

  await reopened.ingestBuffer(project.projectId, 'sixth-active.png', makeValidPng(64), false);
  assert.equal(reopened.getSourceStorageAccounting().activeFileCount, 6);

  await assert.rejects(
    reopened.ingestBuffer(project.projectId, 'seventh-active.png', makeValidPng(64), false),
    /CALISMA_ALANI_DOSYA_LIMITI_ASILDI/,
  );
});

test('concurrent admissions within a single ProjectRepository instance enforce maxStoredBytes without oversubscription', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-concurrent-admission-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));

  const seed = await createLeasedTestProjectRepository(path.dirname(root));
  await seed.ensureInitialized();
  const project = await seed.createProject({ name: 'Concurrency', publicationTitle: 'Journal' });
  const baselineBytes = seed.getSourceStorageAccounting().totalAccountedBytes;

  const docxPayload = await buildSyntheticDocxBuffer('simple-article');
  const cap = baselineBytes + docxPayload.byteLength * 2;
  await releaseLeasedTestProjectRepository(seed);
  const repo = await createLeasedTestProjectRepository(path.dirname(root), { limits: { maxStoredBytes: cap } });
  await repo.ensureInitialized();

  // Launch 5 concurrent async DOCX admissions; at most 2 can fit under maxStoredBytes
  const outcomes = await Promise.allSettled(
    Array.from({ length: 5 }, (_, index) =>
      repo.ingestBuffer(project.projectId, `concurrent-${index}.docx`, docxPayload, false),
    ),
  );
  const fulfilled = outcomes.filter((r) => r.status === 'fulfilled');
  const rejected = outcomes.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(fulfilled.length, 2);
  assert.equal(rejected.length, 3);
  for (const failure of rejected) {
    assert.match(String(failure.reason), /CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI/);
  }
  const accounting = repo.getSourceStorageAccounting();
  assert.equal(accounting.totalAccountedBytes, cap);
  assert.equal(accounting.unreferencedBytes, 0);
  const diskBlobs = await readdir(path.join(root, 'source-bytes'));
  assert.equal(diskBlobs.length, accounting.activeFileCount);
});

test('definite pre-commit failure restores byte accounting on confirmed unlink while uncertain post-rename durability retains bytes', async (t) => {
  // 1. Definite pre-commit failures (manifest-write and manifest-rename) with confirmed unlink
  for (const stage of ['manifest-write', 'manifest-rename'] as const) {
    const root = path.join(await mkdtemp(path.join(os.tmpdir(), `folioweave-precommit-${stage}-`)), 'projects-v1');
    t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));
    let activeFault: string | null = null;
    const repo = await createLeasedTestProjectRepository(path.dirname(root), { fault: (current) => {
      if (current === activeFault) throw new Error(`injected ${current}`);
    } });
    await repo.ensureInitialized();
    const project = await repo.createProject({ name: 'Precommit', publicationTitle: 'Journal' });
    const before = repo.getSourceStorageAccounting();
    const blobsBefore = new Set(await readdir(path.join(root, 'source-bytes')));

    activeFault = stage;
    await assert.rejects(repo.ingestBuffer(project.projectId, 'rollback.png', makeValidPng(256), false), /injected/);
    activeFault = null;

    const after = repo.getSourceStorageAccounting();
    assert.equal(after.activeBytes, before.activeBytes);
    assert.equal(after.unreferencedBytes, 0);
    assert.equal(after.totalAccountedBytes, before.totalAccountedBytes);
    assert.equal(after.reliable, true);
    assert.deepEqual(new Set(await readdir(path.join(root, 'source-bytes'))), blobsBefore);
  }

  // 2. Uncertain post-rename durability (manifest-directory-fsync) preserves blob and retains its bytes in accounting
  const uncertainDataRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-uncertain-durability-'));
  const uncertainRoot = path.join(uncertainDataRoot, 'projects-v1');
  t.after(async () => rm(uncertainDataRoot, { recursive: true, force: true }));
  let failDirSync = false;
  const repo = await createLeasedTestProjectRepository(uncertainDataRoot, { fault: (stage) => {
    if (stage === 'manifest-directory-fsync' && failDirSync) throw new Error('injected dir fsync');
  } });
  await repo.ensureInitialized();
  const project = await repo.createProject({ name: 'Uncertain', publicationTitle: 'Journal' });
  const before = repo.getSourceStorageAccounting();
  const payload = makeValidPng(384);

  failDirSync = true;
  await assert.rejects(repo.ingestBuffer(project.projectId, 'uncertain.png', payload, false), /injected dir fsync/);
  failDirSync = false;

  const afterFailure = repo.getSourceStorageAccounting();
  assert.equal(afterFailure.activeBytes, before.activeBytes);
  assert.equal(afterFailure.unreferencedBytes, payload.byteLength);
  assert.equal(afterFailure.unreferencedBlobCount, 1);
  assert.equal(afterFailure.totalAccountedBytes, before.totalAccountedBytes + payload.byteLength);
  assert.equal(afterFailure.reliable, false);
  assert.equal(afterFailure.unreliableReason, 'PERSISTENCE_STATE_UNCERTAIN');

  // Existing data remains readable, new writes fail closed
  assert.ok(repo.getWorkspaceSnapshot(project.projectId));
  await assert.rejects(
    repo.ingestBuffer(project.projectId, 'blocked.png', makeValidPng(32), false),
    /PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED/,
  );

  // Restart reconciles the renamed manifest and promotes the preserved .blob into activeBytes
  await releaseLeasedTestProjectRepository(repo);
  const reopened = await createLeasedTestProjectRepository(uncertainDataRoot);
  await reopened.ensureInitialized();
  const reconciled = reopened.getSourceStorageAccounting();
  assert.equal(reconciled.reliable, true);
  assert.equal(reconciled.unreferencedBytes, 0);
  assert.equal(reconciled.activeBytes, before.activeBytes + payload.byteLength);
  assert.equal(reconciled.totalAccountedBytes, before.totalAccountedBytes + payload.byteLength);
});

test('failed blob cleanup retains unreferenced bytes against quota until subsequent reconciliation observes cleanup', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-failed-cleanup-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));

  const seed = await createLeasedTestProjectRepository(path.dirname(root));
  await seed.ensureInitialized();
  const project = await seed.createProject({ name: 'Cleanup Fault', publicationTitle: 'Journal' });
  const baselineBytes = seed.getSourceStorageAccounting().totalAccountedBytes;

  let failManifestWrite = false;
  let failBlobCleanup = false;
  const payloadSize = 512;
  await releaseLeasedTestProjectRepository(seed);
  const repo = await createLeasedTestProjectRepository(
    path.dirname(root),
    { fault: (stage) => {
      if (stage === 'manifest-write' && failManifestWrite) throw new Error('injected manifest-write');
      if (stage === 'blob-cleanup' && failBlobCleanup) throw new Error('injected blob-cleanup');
    }, limits: { maxStoredBytes: baselineBytes + payloadSize } },
  );
  await repo.ensureInitialized();
  const blobsBefore = new Set(await readdir(path.join(root, 'source-bytes')));

  failManifestWrite = true;
  failBlobCleanup = true;
  await assert.rejects(repo.ingestBuffer(project.projectId, 'leaked.png', makeValidPng(payloadSize), false), /injected manifest-write/);
  failManifestWrite = false;
  failBlobCleanup = false;

  const afterFailedCleanup = repo.getSourceStorageAccounting();
  assert.equal(afterFailedCleanup.activeBytes, baselineBytes);
  assert.equal(afterFailedCleanup.unreferencedBytes, payloadSize);
  assert.equal(afterFailedCleanup.unreferencedBlobCount, 1);
  assert.equal(afterFailedCleanup.totalAccountedBytes, baselineBytes + payloadSize);

  // Quota must refuse a new upload because the uncleaned .blob still consumes the remaining capacity
  await assert.rejects(
    repo.ingestBuffer(project.projectId, 'cannot-fit.png', makeValidPng(64), false),
    /CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI/,
  );

  // Reconciling while the leaked .blob still exists on disk confirms it remains accounted
  const stillLeaked = repo.reconcileSourceStorageAccounting();
  assert.equal(stillLeaked.unreferencedBytes, payloadSize);
  assert.equal(stillLeaked.unreferencedBlobCount, 1);
  assert.equal(stillLeaked.reliable, true);

  // Restart also discovers and accounts for the leaked .blob
  await releaseLeasedTestProjectRepository(repo);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root), { limits: { maxStoredBytes: baselineBytes + payloadSize } });
  await reopened.ensureInitialized();
  assert.equal(reopened.getSourceStorageAccounting().unreferencedBytes, payloadSize);
  await assert.rejects(
    reopened.ingestBuffer(project.projectId, 'still-blocked.png', makeValidPng(64), false),
    /CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI/,
  );
  await releaseLeasedTestProjectRepository(reopened);
  const repoAfterRestart = await createLeasedTestProjectRepository(path.dirname(root), { limits: { maxStoredBytes: baselineBytes + payloadSize } });
  await repoAfterRestart.ensureInitialized();

  // After manual operator removal of the orphan .blob, reconciliation reclaims quota cleanly
  const blobsAfter = await readdir(path.join(root, 'source-bytes'));
  const leakedName = blobsAfter.find((name) => !blobsBefore.has(name))!;
  assert.ok(leakedName);
  await unlink(path.join(root, 'source-bytes', leakedName));

  const reclaimed = repoAfterRestart.reconcileSourceStorageAccounting();
  assert.equal(reclaimed.unreferencedBytes, 0);
  assert.equal(reclaimed.unreferencedBlobCount, 0);
  assert.equal(reclaimed.totalAccountedBytes, baselineBytes);

  const admitted = await repoAfterRestart.ingestBuffer(project.projectId, 'now-fits.png', makeValidPng(payloadSize), false);
  assert.equal(admitted.file.status, 'parsed');
});

test('existing over-limit projects remain readable while new storage-increasing writes are refused', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-over-limit-readable-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));

  const first = await createLeasedTestProjectRepository(path.dirname(root));
  await first.ensureInitialized();
  const project = await first.createProject({ name: 'Existing Over Limit', publicationTitle: 'Journal' });
  const savedPng = makeValidPng(1024, 0x5a);
  const uploaded = await first.ingestBuffer(project.projectId, 'existing.png', savedPng, false);

  // Reopen with a cap far below current physical storage
  await releaseLeasedTestProjectRepository(first);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root), { limits: { maxStoredBytes: 64 } });
  await reopened.ensureInitialized();

  assert.equal(reopened.listProjects().some((p) => p.projectId === project.projectId), true);
  const snapshot = reopened.getWorkspaceSnapshot(project.projectId);
  assert.ok(snapshot);
  assert.deepEqual(reopened.getFileBuffer(uploaded.file.fileId), savedPng);
  assert.ok(reopened.getSourceStorageAccounting().totalAccountedBytes > 64);

  await assert.rejects(
    reopened.ingestBuffer(project.projectId, 'new-blocked.png', makeValidPng(32), false),
    /CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI/,
  );
});

test('unexpected symlinks, non-regular entries, hard-linked blobs, and metadata inconsistencies fail closed for writes without exposing paths or modifying data', async (t) => {
  const cases: Array<{
    name: string;
    expectedReason: string;
    setup: (root: string, blobsDir: string, projectId: string, repo: ProjectRepository) => Promise<string>;
  }> = [
    {
      name: 'unexpected symlink',
      expectedReason: 'UNEXPECTED_SYMLINK_IN_SOURCE_STORAGE',
      setup: async (root, blobsDir) => {
        const externalSecret = path.join(root, 'secret-outside-target.txt');
        await writeFile(externalSecret, 'TOP_SECRET_CONTENT_DO_NOT_LEAK', { mode: 0o600 });
        await symlink(externalSecret, path.join(blobsDir, 'file-aaaaaaaa.blob'));
        return externalSecret;
      },
    },
    {
      name: 'unexpected non-regular entry (subdirectory)',
      expectedReason: 'UNEXPECTED_NON_REGULAR_ENTRY_IN_SOURCE_STORAGE',
      setup: async (_root, blobsDir) => {
        const nestedDir = path.join(blobsDir, 'unexpected-subdir.blob');
        await mkdir(nestedDir, { mode: 0o700 });
        return nestedDir;
      },
    },
    {
      name: 'hard-linked blob entry',
      expectedReason: 'HARD_LINKED_SOURCE_BLOB_DETECTED',
      setup: async (root, blobsDir) => {
        const externalTarget = path.join(root, 'hardlink-origin.bin');
        await writeFile(externalTarget, Buffer.alloc(128, 0x77), { mode: 0o600 });
        await link(externalTarget, path.join(blobsDir, 'file-bbbbbbbb.blob'));
        return externalTarget;
      },
    },
    {
      name: 'retained legacy blob size metadata mismatch',
      expectedReason: 'RETAINED_LEGACY_BLOB_SIZE_MISMATCH',
      setup: async (_root, blobsDir, projectId, repo) => {
        const indd = await repo.ingestBuffer(projectId, 'mismatch.indd', Buffer.alloc(300, 0x33), false);
        const legacyPath = path.join(blobsDir, `${indd.file.fileId}.blob`);
        // Manifest records 300 bytes, physical blob on disk is 150 bytes
        await writeFile(legacyPath, Buffer.alloc(150, 0x33), { mode: 0o600 });
        return legacyPath;
      },
    },
  ];

  for (const testCase of cases) {
    const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-unexpected-fs-')), 'projects-v1');
    t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));

    const first = await createLeasedTestProjectRepository(path.dirname(root));
    await first.ensureInitialized();
    const project = await first.createProject({ name: `Case ${testCase.name}`, publicationTitle: 'Journal' });
    const existingPng = makeValidPng(128, 0x61);
    const existingFile = await first.ingestBuffer(project.projectId, 'readable.png', existingPng, false);

    const blobsDir = path.join(root, 'source-bytes');
    const plantedPath = await testCase.setup(root, blobsDir, project.projectId, first);
    const entriesBeforeReopen = new Set(await readdir(blobsDir));

  await releaseLeasedTestProjectRepository(first);
    const reopened = await createLeasedTestProjectRepository(path.dirname(root));
    await reopened.ensureInitialized();

    // Existing data remains readable and no historical/planted entries were deleted
    assert.deepEqual(reopened.getFileBuffer(existingFile.file.fileId), existingPng, `${testCase.name}: existing project must stay readable`);
    assert.deepEqual(new Set(await readdir(blobsDir)), entriesBeforeReopen, `${testCase.name}: must not delete unexpected entries`);

    const accounting = reopened.getSourceStorageAccounting();
    assert.equal(accounting.reliable, false, `${testCase.name}: accounting must be marked unreliable`);
    assert.equal(accounting.unreliableReason, testCase.expectedReason, `${testCase.name}: reason code mismatch`);

    // New storage-increasing writes fail closed without leaking sensitive paths or contents
    let thrownMessage = '';
    await assert.rejects(
      async () => {
        try {
          await reopened.ingestBuffer(project.projectId, 'blocked-write.png', makeValidPng(64), false);
        } catch (err) {
          thrownMessage = (err as Error).message;
          throw err;
        }
      },
      /CALISMA_ALANI_DEPOLAMA_MUHASEBESI_GUVENILIR_DEGIL/,
    );
    assert.equal(thrownMessage.includes(root), false, `${testCase.name}: error must not leak dataRoot path`);
    assert.equal(thrownMessage.includes(plantedPath), false, `${testCase.name}: error must not leak planted path`);
    assert.equal(thrownMessage.includes('TOP_SECRET_CONTENT'), false, `${testCase.name}: error must not leak file contents`);
    assert.deepEqual(new Set(await readdir(blobsDir)), entriesBeforeReopen, `${testCase.name}: failed write must not create new blobs`);
  }
});

test('FW-STITCH-REF-004-R2: read-only ProjectRepository fails closed on uninitialized roots, refuses writes, and preserves ordinary read-write app behavior', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'folioweave-r2-repo-ro-'));
  t.after(async () => rm(base, { recursive: true, force: true }));

  // 1. Missing root fails closed with WorkspaceNotInitializedError without creating anything
  const missingRoot = path.join(base, 'missing-projects-v1');
  const roMissing = new ProjectRepository(missingRoot, undefined, { accessMode: 'read-only' });
  assert.equal(roMissing.isReadOnly, true);
  assert.equal(roMissing.accessMode, 'read-only');
  await assert.rejects(
    () => roMissing.ensureInitialized(),
    (error: unknown) => error instanceof WorkspaceNotInitializedError && error.code === 'WORKSPACE_NOT_INITIALIZED',
  );
  assert.deepEqual(await readdir(base), []);

  // 2. Ordinary read-write app repository initializes, seeds sample data, and persists writes normally
  const appRoot = path.join(base, 'app-projects-v1', 'projects-v1');
  const appRepo = await createLeasedTestProjectRepository(path.dirname(appRoot));
  assert.equal(appRepo.isReadOnly, false);
  assert.equal(appRepo.accessMode, 'read-write');
  await appRepo.ensureInitialized();
  const project = await appRepo.createProject({ name: 'App Writer Project', publicationTitle: 'App Journal' });
  const pngBytes = makeValidPng(512);
  const uploaded = await appRepo.ingestBuffer(project.projectId, 'cover.png', pngBytes, false);
  const plan = appRepo.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  await appRepo.saveIssuePlan({ ...plan, issueTitle: 'Updated by App', version: plan.version + 1 });

  const manifestPath = path.join(appRoot, 'workspace-v1.json');
  const blobsDir = path.join(appRoot, 'source-bytes');
  const manifestBefore = await readFile(manifestPath);
  const blobsBefore = (await readdir(blobsDir)).sort();

  // 3. Read-only repository loads initialized workspace without modifying manifest or blobs
  const roLoaded = new ProjectRepository(appRoot, undefined, { accessMode: 'read-only' });
  await roLoaded.ensureInitialized();
  assert.equal(roLoaded.isInitialized, true);
  assert.equal(roLoaded.getWorkspaceSnapshot(project.projectId)?.issuePlans[0]?.issueTitle, 'Updated by App');
  assert.deepEqual(roLoaded.getFileBuffer(uploaded.file.fileId), pngBytes);
  assert.equal(roLoaded.getSourceStorageAccounting().reliable, true);

  // All mutating APIs fail closed on read-only repository
  await assert.rejects(() => roLoaded.createProject({ name: 'No', publicationTitle: 'No' }), /REPOSITORY_READ_ONLY/);
  await assert.rejects(() => roLoaded.ingestBuffer(project.projectId, 'no.png', pngBytes, false), /REPOSITORY_READ_ONLY/);
  await assert.rejects(() => roLoaded.saveIssuePlan({ ...plan, version: plan.version + 2 }), /REPOSITORY_READ_ONLY/);
  await assert.rejects(
    () => roLoaded.saveIssueComposition({} as IssueCompositionRecord),
    /REPOSITORY_READ_ONLY/,
  );

  assert.deepEqual(await readFile(manifestPath), manifestBefore);
  assert.deepEqual((await readdir(blobsDir)).sort(), blobsBefore);

  // 4. Read-only repository refuses loose source-bytes permissions without calling chmod
  await chmod(blobsDir, 0o755);
  t.after(async () => {
    try { await chmod(blobsDir, 0o700); } catch { /* ignore cleanup error */ }
  });
  const roLooseBlobs = new ProjectRepository(appRoot, undefined, { accessMode: 'read-only' });
  await assert.rejects(
    () => roLooseBlobs.ensureInitialized(),
    /Unsafe project source storage directory permissions/i,
  );
  assert.equal((await lstat(blobsDir)).mode & 0o777, 0o755);
});

test('FW-STITCH-R43 (1): mutating a buffer returned by getFileBuffer() cannot corrupt the committed snapshot across pre-commit rollback', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-r43-buffer-rollback-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));

  let failStage: 'manifest-write' | 'manifest-rename' | null = null;
  const repository = await createLeasedTestProjectRepository(path.dirname(root), { fault: (stage) => {
    if (failStage !== null && stage === failStage) {
      throw new Error(`injected ${stage} failure`);
    }
  } });
  await repository.ensureInitialized();

  const project = await repository.createProject({ name: 'Rollback Isolation', publicationTitle: 'Synthetic Journal' });
  const originalBytes = makeValidPng(64);
  const expectedSha256 = crypto.createHash('sha256').update(originalBytes).digest('hex');
  const ingested = await repository.ingestBuffer(project.projectId, 'immutable.png', originalBytes, false);
  assert.equal(ingested.file.sha256, expectedSha256);

  // Mutate the caller-held Buffer returned by getFileBuffer()
  const returned = repository.getFileBuffer(ingested.file.fileId);
  assert.ok(returned);
  returned[0] ^= 0xff;
  returned[returned.length - 1] ^= 0x55;

  // Even after an intermediate successful persist(), the committed snapshot must stay isolated
  await repository.createProject({ name: 'Intermediate Commit', publicationTitle: 'Synthetic Journal 2' });

  // Force a pre-commit manifest-write failure and verify live state, disk digest/metadata, and reopened repo
  const blobsBeforeFailure = (await readdir(path.join(root, 'source-bytes'))).sort();
  failStage = 'manifest-write';
  await assert.rejects(
    repository.ingestBuffer(project.projectId, 'failed-upload.png', makeValidPng(32), false),
    /injected manifest-write failure/,
  );
  failStage = null;

  const restoredLive = repository.getFileBuffer(ingested.file.fileId);
  assert.ok(restoredLive);
  assert.deepEqual(restoredLive, originalBytes);
  assert.equal(crypto.createHash('sha256').update(restoredLive).digest('hex'), expectedSha256);
  assert.equal(repository.getFile(ingested.file.fileId)?.sha256, expectedSha256);
  assert.equal(repository.getFile(ingested.file.fileId)?.sizeBytes, originalBytes.byteLength);
  assert.deepEqual((await readdir(path.join(root, 'source-bytes'))).sort(), blobsBeforeFailure);

  // Mutate the newly restored buffer again and force a manifest-rename failure to prove restore copied out safely
  restoredLive[1] ^= 0xaa;
  failStage = 'manifest-rename';
  await assert.rejects(
    () => repository.createProject({ name: 'Should Roll Back', publicationTitle: 'Rollback' }),
    /injected manifest-rename failure/,
  );
  failStage = null;

  const restoredSecond = repository.getFileBuffer(ingested.file.fileId);
  assert.ok(restoredSecond);
  assert.deepEqual(restoredSecond, originalBytes);
  assert.equal(crypto.createHash('sha256').update(restoredSecond).digest('hex'), expectedSha256);

  // Verify on-disk blob and manifest metadata match originalBytes
  const diskBlob = await readFile(path.join(root, 'source-bytes', `${ingested.file.fileId}.blob`));
  assert.deepEqual(diskBlob, originalBytes);
  const manifest = JSON.parse(await readFile(path.join(root, 'workspace-v1.json'), 'utf8')) as {
    files: Array<{ fileId: string; sha256: string; sizeBytes: number }>;
  };
  const persistedRecord = manifest.files.find((entry) => entry.fileId === ingested.file.fileId);
  assert.ok(persistedRecord);
  assert.equal(persistedRecord.sha256, expectedSha256);
  assert.equal(persistedRecord.sizeBytes, originalBytes.byteLength);

  // Reopened repository must load cleanly and return the exact original bytes
  await releaseLeasedTestProjectRepository(repository);
  const reopened = await createLeasedTestProjectRepository(path.dirname(root));
  await reopened.ensureInitialized();
  assert.deepEqual(reopened.getFileBuffer(ingested.file.fileId), originalBytes);
  assert.equal(reopened.getFile(ingested.file.fileId)?.sha256, expectedSha256);
});

test('FW-STITCH-R43 (2): bounded manifest limit prevents repeated rejected/unsupported uploads from creating an unopenable manifest', async (t) => {
  const root = path.join(await mkdtemp(path.join(os.tmpdir(), 'folioweave-r43-manifest-bound-')), 'projects-v1');
  t.after(async () => rm(path.dirname(root), { recursive: true, force: true }));

  // Invalid maxManifestBytes values are rejected at construction time
  assert.throws(() => new ProjectRepository(root, undefined, { maxManifestBytes: 0 }), /Invalid maxManifestBytes/);
  assert.throws(() => new ProjectRepository(root, undefined, { maxManifestBytes: -10 }), /Invalid maxManifestBytes/);
  assert.throws(
    () => new ProjectRepository(root, undefined, { maxManifestBytes: 64 * 1024 * 1024 + 1 }),
    /Invalid maxManifestBytes/,
  );

  // Bootstrap a valid workspace and measure its baseline manifest size
  const bootstrap = await createLeasedTestProjectRepository(path.dirname(root));
  await bootstrap.ensureInitialized();
  const project = await bootstrap.createProject({ name: 'Manifest Bound', publicationTitle: 'Synthetic Journal' });
  const manifestPath = path.join(root, 'workspace-v1.json');
  const blobsDir = path.join(root, 'source-bytes');
  const baselineSize = (await lstat(manifestPath)).size;
  const baselineBlobs = (await readdir(blobsDir)).sort();

  // Configure a small deterministic manifest ceiling above baseline (room for a few metadata records, not unbounded growth)
  const smallManifestLimit = baselineSize + 2200;
  await releaseLeasedTestProjectRepository(bootstrap);
  const repo = await createLeasedTestProjectRepository(path.dirname(root), { limits: { maxManifestBytes: smallManifestLimit } });
  await repo.ensureInitialized();

  // 1. Unsupported .indd and rejected .idml/.docx records stay explicit and never persist blobs while under the limit
  const inddRes = await repo.ingestBuffer(
    project.projectId,
    'unsupported-01.indd',
    Buffer.from('synthetic binary indd payload'),
    false,
  );
  assert.equal(inddRes.file.status, 'unsupported');
  assert.equal(repo.getFileBuffer(inddRes.file.fileId), undefined);

  await assert.rejects(
    repo.ingestBuffer(project.projectId, 'rejected-01.docx', Buffer.from('not-a-valid-docx'), false),
    /ZIP|DOCX|arşiv|imza/i,
  );
  await assert.rejects(
    repo.ingestBuffer(project.projectId, 'rejected-01.idml', Buffer.from('not-a-valid-idml'), false),
    /ZIP|IDML|arşiv|imza/i,
  );
  assert.deepEqual((await readdir(blobsDir)).sort(), baselineBlobs, 'rejected/unsupported uploads must not persist source blobs');

  // 2. Repeated unsupported/rejected uploads must eventually hit CALISMA_ALANI_MANIFEST_LIMITI_ASILDI
  //    before publishing a manifest exceeding smallManifestLimit
  let hitUnsupportedLimit = false;
  for (let i = 0; i < 30; i += 1) {
    const manifestBefore = await readFile(manifestPath);
    const filesBefore = repo.getWorkspaceSnapshot(project.projectId)!.files.map((f) => f.fileId);
    try {
      const res = await repo.ingestBuffer(
        project.projectId,
        `repeated-unsupported-${String(i).padStart(2, '0')}.indt`,
        Buffer.from(`synthetic indt ${i}`),
        false,
      );
      assert.equal(res.file.status, 'unsupported');
      assert.ok((await lstat(manifestPath)).size <= smallManifestLimit);
    } catch (error) {
      assert.match((error as Error).message, /CALISMA_ALANI_MANIFEST_LIMITI_ASILDI/);
      hitUnsupportedLimit = true;
      // Failed over-limit operation must leave prior manifest and in-memory state coherent
      assert.deepEqual(await readFile(manifestPath), manifestBefore);
      assert.deepEqual(
        repo.getWorkspaceSnapshot(project.projectId)!.files.map((f) => f.fileId),
        filesBefore,
      );
      break;
    }
  }
  assert.equal(hitUnsupportedLimit, true, 'repeated unsupported uploads must be bounded by maxManifestBytes');

  // 3. A subsequent rejected IDML/DOCX upload when already at the ceiling also fails closed without mutating manifest, memory, or blobs
  const lastValidManifest = await readFile(manifestPath);
  const lastValidFileIds = repo.getWorkspaceSnapshot(project.projectId)!.files.map((f) => f.fileId);
  assert.ok(lastValidManifest.byteLength <= smallManifestLimit);

  await assert.rejects(
    repo.ingestBuffer(project.projectId, 'over-limit-rejected.docx', Buffer.from('still-not-a-docx'), false),
    /CALISMA_ALANI_MANIFEST_LIMITI_ASILDI/,
  );
  await assert.rejects(
    repo.ingestBuffer(project.projectId, 'over-limit-rejected.idml', Buffer.from('still-not-an-idml'), false),
    /CALISMA_ALANI_MANIFEST_LIMITI_ASILDI/,
  );

  // 4. An accepted upload that would exceed maxManifestBytes also rolls back and cleans up its .blob
  const accountingBeforeAccepted = repo.getSourceStorageAccounting();
  await assert.rejects(
    repo.ingestBuffer(project.projectId, 'over-limit-valid.png', makeValidPng(64), false),
    /CALISMA_ALANI_MANIFEST_LIMITI_ASILDI/,
  );

  assert.deepEqual(await readFile(manifestPath), lastValidManifest);
  assert.deepEqual(
    repo.getWorkspaceSnapshot(project.projectId)!.files.map((f) => f.fileId),
    lastValidFileIds,
  );
  assert.deepEqual((await readdir(blobsDir)).sort(), baselineBlobs);
  assert.deepEqual(repo.getSourceStorageAccounting(), accountingBeforeAccepted);

  // 5. Reopening with both the configured small limit and the default startup limit must succeed cleanly
  await releaseLeasedTestProjectRepository(repo);
  const reopenedSmall = await createLeasedTestProjectRepository(path.dirname(root), { limits: { maxManifestBytes: smallManifestLimit } });
  await reopenedSmall.ensureInitialized();
  const reopenedFiles = reopenedSmall.getWorkspaceSnapshot(project.projectId)!.files;
  assert.deepEqual(reopenedFiles.map((f) => f.fileId), lastValidFileIds);
  assert.ok(reopenedFiles.some((f) => f.status === 'unsupported'));
  assert.ok(reopenedFiles.some((f) => f.status === 'rejected'));

  await releaseLeasedTestProjectRepository(reopenedSmall);
  const reopenedDefault = await createLeasedTestProjectRepository(path.dirname(root));
  await reopenedDefault.ensureInitialized();
  assert.deepEqual(
    reopenedDefault.getWorkspaceSnapshot(project.projectId)!.files.map((f) => f.fileId),
    lastValidFileIds,
  );
});

