import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, readFile, writeFile, readdir, lstat, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ProjectRepository } from '../src/server/repository.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { SCHEMA_VERSION, type IssueCompositionRecord } from '../packages/contracts/src/index.ts';

test('projects, original source bytes, parsed data, and plans survive repository restart', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-store-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const first = new ProjectRepository(root);
  await first.ensureInitialized();
  const project = await first.createProject({ name: 'Persisted issue', publicationTitle: 'Local Journal' });
  const idml = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const idmlResult = await first.ingestBuffer(project.projectId, 'layout.idml', idml, false);
  const docxResult = await first.ingestBuffer(project.projectId, 'story.docx', docx, false);
  const plan = first.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  await first.saveIssuePlan({ ...plan, issueTitle: 'Persisted title', version: plan.version + 1 });

  const reopened = new ProjectRepository(root);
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

  const missingBlobRoot = path.join(base, 'missing-blob-root');
  const missingBlobWriter = new ProjectRepository(missingBlobRoot);
  await missingBlobWriter.ensureInitialized();
  const missingBlobProject = await missingBlobWriter.createProject({ name: 'Partial store', publicationTitle: 'Synthetic Journal' });
  const missingBlobDocx = await buildSyntheticDocxBuffer('simple-article');
  const missingBlobFile = await missingBlobWriter.ingestBuffer(missingBlobProject.projectId, 'missing.docx', missingBlobDocx, false);
  const missingBlobPath = path.join(missingBlobRoot, 'source-bytes', `${missingBlobFile.file.fileId}.blob`);
  const missingBlobManifest = path.join(missingBlobRoot, 'workspace-v1.json');
  const missingBlobManifestBefore = await readFile(missingBlobManifest);
  await rm(missingBlobPath);
  const missingBlobReader = new ProjectRepository(missingBlobRoot, undefined, { accessMode: 'read-only' });
  await assert.rejects(() => missingBlobReader.ensureInitialized(), { code: 'ENOENT' });
  await assert.rejects(lstat(missingBlobPath), { code: 'ENOENT' });
  assert.deepEqual(await readFile(missingBlobManifest), missingBlobManifestBefore);

  const validRoot = path.join(base, 'valid-root');
  const appRepository = new ProjectRepository(validRoot);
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
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-section-persistence-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const first = new ProjectRepository(root);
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

  const reopened = new ProjectRepository(root);
  await reopened.ensureInitialized();
  const restored = reopened.getIssuePlan(plan.planId)!;
  assert.deepEqual(restored.sectionConstraints, withSections.sectionConstraints);
  assert.equal(restored.articles[0]?.sectionId, 'section-architecture');
  assert.equal(restored.articles[1]?.sectionId, 'section-interview');
});

test('repository refuses a persisted source whose bytes no longer match its recorded hash', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-corrupt-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const first = new ProjectRepository(root);
  await first.ensureInitialized();
  const project = await first.createProject({ name: 'Integrity', publicationTitle: 'Journal' });
  const bytes = await buildSyntheticDocxBuffer('simple-article');
  const result = await first.ingestBuffer(project.projectId, 'story.docx', bytes, false);
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path.join(root, 'source-bytes', `${result.file.fileId}.blob`), Buffer.from('tampered'));
  const reopened = new ProjectRepository(root);
  await assert.rejects(reopened.ensureInitialized(), /integrity check failed/i);
});

test('repository refuses traversal identities in its persisted manifest before opening source paths', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-path-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const first = new ProjectRepository(root);
  await first.ensureInitialized();
  const project = await first.createProject({ name: 'Path validation', publicationTitle: 'Journal' });
  const bytes = await buildSyntheticDocxBuffer('simple-article');
  await first.ingestBuffer(project.projectId, 'article.docx', bytes, false);
  const manifestPath = path.join(root, 'workspace-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { files: Array<{ fileId: string }> };
  manifest.files[0]!.fileId = '../../outside';
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  const reopened = new ProjectRepository(root);
  await assert.rejects(reopened.ensureInitialized(), /file identity|source file/i);
  await assert.rejects(readFile(path.join(root, 'outside.blob')));
});

test('repository preserves the explicit unsupported native INDD status and refuses malformed PDF before writing a blob', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-unsupported-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(root);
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
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-plan-scope-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(root);
  await repository.ensureInitialized();
  const first = await repository.createProject({ name: 'First', publicationTitle: 'First Journal' });
  const second = await repository.createProject({ name: 'Second', publicationTitle: 'Second Journal' });
  const firstPlan = repository.getWorkspaceSnapshot(first.projectId)!.issuePlans[0]!;
  await assert.rejects(() => repository.saveIssuePlan({ ...firstPlan, projectId: second.projectId, version: firstPlan.version + 1 }), /PROJECT|KIMLIGI/);
});

test('manifest write and rename failures roll back project state before returning failure', async (t) => {
  for (const stage of ['manifest-write', 'manifest-rename'] as const) {
    const root = await mkdtemp(path.join(os.tmpdir(), `folioweave-project-${stage}-`));
    t.after(async () => rm(root, { recursive: true, force: true }));
    let activeFailure: string | null = null;
    const repository = new ProjectRepository(root, (current) => {
      if (current === activeFailure) throw new Error(`injected ${current}`);
    });
    await repository.ensureInitialized();
    activeFailure = stage;
    await assert.rejects(() => repository.createProject({ name: 'Must roll back', publicationTitle: 'Journal' }), /injected/);
    assert.equal(repository.listProjects().some((project) => project.name === 'Must roll back'), false);
  }
});

test('failed section-constraint writes restore the previously committed plan in memory and on disk', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-section-write-rollback-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  let failWrite = false;
  const repository = new ProjectRepository(root, (stage) => {
    if (stage === 'manifest-write' && failWrite) throw new Error('injected section manifest failure');
  });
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

  const reopened = new ProjectRepository(root);
  await reopened.ensureInitialized();
  assert.deepEqual(reopened.getIssuePlan(original.planId), original);
});

test('repository rejects an article section identity with no persisted constraint before mutation', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-section-reference-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(root);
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
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-fsync-failure-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  let failDirectorySync = false;
  const repository = new ProjectRepository(root, (stage) => {
    if (stage === 'manifest-directory-fsync' && failDirectorySync) throw new Error('injected directory fsync');
  });
  await repository.ensureInitialized();
  failDirectorySync = true;
  await assert.rejects(() => repository.createProject({ name: 'Not durable', publicationTitle: 'Journal' }), /injected directory fsync/);
  assert.equal(repository.listProjects().some((project) => project.name === 'Not durable'), false);
  await assert.rejects(() => repository.createProject({ name: 'Blocked after uncertain durability', publicationTitle: 'Journal' }), /PERSISTENCE_STATE_UNCERTAIN/);
});

test('rejected DOCX imports remain visible after restart with their original bytes and rejection status', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-rejected-docx-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(root);
  await repository.ensureInitialized();
  const project = await repository.createProject({ name: 'Rejected import', publicationTitle: 'Journal' });
  const rejectedBytes = Buffer.from('not a DOCX archive');
  await assert.rejects(repository.ingestBuffer(project.projectId, 'broken.docx', rejectedBytes, false));
  const rejected = repository.getWorkspaceSnapshot(project.projectId)!.files.find((file) => file.originalName === 'broken.docx');
  assert.equal(rejected?.status, 'rejected');
  const reopened = new ProjectRepository(root);
  await reopened.ensureInitialized();
  assert.equal(reopened.getFile(rejected!.fileId)?.status, 'rejected');
  assert.deepEqual(reopened.getFileBuffer(rejected!.fileId), rejectedBytes);
});

test('V2 composition lifecycle and artifact identities survive restart with job lookup', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-composition-record-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(root);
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

  const reopened = new ProjectRepository(root);
  await reopened.ensureInitialized();
  const restored = reopened.findCompositionByJobId('job-v2-test');
  assert.equal(restored?.lifecycleStatus, 'completed');
  assert.equal(restored?.derivativeArtifactId, 'art_derivative');
  assert.equal(restored?.qcArtifactId, 'art_qc');
  assert.equal(reopened.findCompositionByRequestDigest(project.projectId, record.requestDigest)?.jobId, 'job-v2-test');
  await assert.rejects(() => reopened.saveIssueComposition({ ...record, lifecycleStatus: 'reconciliation-required', ...artifactIds, updatedAt: now }), /LIFECYCLE_TRANSITION_INVALID/);
  await assert.rejects(() => reopened.saveIssueComposition({ ...record, lifecycleStatus: 'completed', ...artifactIds, derivativeSha256: crypto.createHash('sha256').update('different').digest('hex'), updatedAt: now }), /ARTIFACT_IDENTITY_CHANGED/);
});
