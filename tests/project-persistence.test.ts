import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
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
  const project = first.createProject({ name: 'Persisted issue', publicationTitle: 'Local Journal' });
  const idml = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const idmlResult = await first.ingestBuffer(project.projectId, 'layout.idml', idml, false);
  const docxResult = await first.ingestBuffer(project.projectId, 'story.docx', docx, false);
  const plan = first.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  first.saveIssuePlan({ ...plan, issueTitle: 'Persisted title', version: plan.version + 1 });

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
  first.saveIssuePlan(withSections);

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
  const project = first.createProject({ name: 'Integrity', publicationTitle: 'Journal' });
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
  const project = first.createProject({ name: 'Path validation', publicationTitle: 'Journal' });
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
  const project = repository.createProject({ name: 'Unsupported native', publicationTitle: 'Journal' });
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
  const first = repository.createProject({ name: 'First', publicationTitle: 'First Journal' });
  const second = repository.createProject({ name: 'Second', publicationTitle: 'Second Journal' });
  const firstPlan = repository.getWorkspaceSnapshot(first.projectId)!.issuePlans[0]!;
  assert.throws(() => repository.saveIssuePlan({ ...firstPlan, projectId: second.projectId, version: firstPlan.version + 1 }), /PROJECT|KIMLIGI/);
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
    assert.throws(() => repository.createProject({ name: 'Must roll back', publicationTitle: 'Journal' }), /injected/);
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
  assert.throws(() => repository.saveIssuePlan(changed), /injected section manifest failure/);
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
  assert.throws(() => repository.saveIssuePlan(invalid));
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
  assert.throws(() => repository.createProject({ name: 'Not durable', publicationTitle: 'Journal' }), /injected directory fsync/);
  assert.equal(repository.listProjects().some((project) => project.name === 'Not durable'), false);
  assert.throws(() => repository.createProject({ name: 'Blocked after uncertain durability', publicationTitle: 'Journal' }), /PERSISTENCE_STATE_UNCERTAIN/);
});

test('rejected DOCX imports remain visible after restart with rejection status without persisting .blob or heap buffer', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-rejected-docx-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Rejected import', publicationTitle: 'Journal' });
  const blobsBefore = new Set(await readdir(path.join(root, 'source-bytes')));
  const rejectedBytes = Buffer.from('not a DOCX archive');
  await assert.rejects(repository.ingestBuffer(project.projectId, 'broken.docx', rejectedBytes, false));
  const rejected = repository.getWorkspaceSnapshot(project.projectId)!.files.find((file) => file.originalName === 'broken.docx');
  assert.equal(rejected?.status, 'rejected');
  assert.equal(repository.getFileBuffer(rejected!.fileId), undefined);
  assert.deepEqual(new Set(await readdir(path.join(root, 'source-bytes'))), blobsBefore);

  const reopened = new ProjectRepository(root);
  await reopened.ensureInitialized();
  assert.equal(reopened.getFile(rejected!.fileId)?.status, 'rejected');
  assert.equal(reopened.getFileBuffer(rejected!.fileId), undefined);
});

test('rejected IDML, forged PNG/JPEG, and unsupported INDD leave no .blob or fileBuffers entry while valid images persist', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-project-upload-validation-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Upload validation', publicationTitle: 'Journal' });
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

  const reopened = new ProjectRepository(root);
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
  const countRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-quota-count-'));
  t.after(async () => rm(countRoot, { recursive: true, force: true }));
  const countRepo = new ProjectRepository(countRoot, undefined, { maxStoredFiles: 6 });
  await countRepo.ensureInitialized();
  const countProject = countRepo.createProject({ name: 'Count Quota', publicationTitle: 'Journal' });
  await countRepo.ingestBuffer(countProject.projectId, 'ok.png', validPng, false);
  const blobsAtCountLimit = new Set(await readdir(path.join(countRoot, 'source-bytes')));
  await assert.rejects(
    countRepo.ingestBuffer(countProject.projectId, 'over-limit.png', validPng, false),
    /CALISMA_ALANI_DOSYA_LIMITI_ASILDI/,
  );
  assert.deepEqual(new Set(await readdir(path.join(countRoot, 'source-bytes'))), blobsAtCountLimit);

  // Byte quota
  const byteRoot = await mkdtemp(path.join(os.tmpdir(), 'folioweave-quota-bytes-'));
  t.after(async () => rm(byteRoot, { recursive: true, force: true }));
  const byteRepo = new ProjectRepository(byteRoot, undefined, { maxStoredBytes: 256 * 1024 });
  await byteRepo.ensureInitialized();
  const byteProject = byteRepo.createProject({ name: 'Byte Quota', publicationTitle: 'Journal' });
  const blobsBeforeOversized = new Set(await readdir(path.join(byteRoot, 'source-bytes')));
  const oversizedPng = Buffer.concat([validPng, Buffer.alloc(256 * 1024)]);
  await assert.rejects(
    byteRepo.ingestBuffer(byteProject.projectId, 'too-big.png', oversizedPng, false),
    /CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI/,
  );
  assert.deepEqual(new Set(await readdir(path.join(byteRoot, 'source-bytes'))), blobsBeforeOversized);
});

test('repeated persist() calls share immutable buffer references without cloning and preserve rollback isolation', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-buffer-sharing-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  let failWrite = false;
  const repository = new ProjectRepository(root, (stage) => {
    if (stage === 'manifest-write' && failWrite) throw new Error('injected manifest-write failure');
  });
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Buffer Sharing', publicationTitle: 'Journal' });
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x10, 0x20]);
  const ingested = await repository.ingestBuffer(project.projectId, 'asset.png', validPng, false);
  const firstRef = repository.getFileBuffer(ingested.file.fileId);
  assert.ok(firstRef);

  // Trigger multiple persist() cycles
  repository.createProject({ name: 'Second Project', publicationTitle: 'Journal 2' });
  repository.createProject({ name: 'Third Project', publicationTitle: 'Journal 3' });
  const afterPersistRef = repository.getFileBuffer(ingested.file.fileId);
  assert.equal(afterPersistRef, firstRef, 'persist() must not clone immutable upload buffers');

  // Trigger rollback on manifest-write failure: existing buffer reference stays intact and failed blob is cleaned up
  const blobsBeforeFailure = new Set(await readdir(path.join(root, 'source-bytes')));
  failWrite = true;
  await assert.rejects(
    repository.ingestBuffer(project.projectId, 'rolled-back.png', validPng, false),
    /injected manifest-write failure/,
  );
  failWrite = false;
  assert.equal(repository.getFileBuffer(ingested.file.fileId), firstRef);
  assert.deepEqual(new Set(await readdir(path.join(root, 'source-bytes'))), blobsBeforeFailure);
});

test('V2 composition lifecycle and artifact identities survive restart with job lookup', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-composition-record-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Composition persistence', publicationTitle: 'Synthetic Journal' });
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

  repository.saveIssueComposition(record);
  repository.saveIssueComposition({ ...record, lifecycleStatus: 'running', updatedAt: now });
  const artifactIds = { derivativeArtifactId: 'art_derivative', derivativeSha256: crypto.createHash('sha256').update('derivative').digest('hex'), qcArtifactId: 'art_qc', classification: 'structurally-composed' as const };
  repository.saveIssueComposition({ ...record, ...artifactIds, lifecycleStatus: 'artifacts-published', updatedAt: now });
  repository.saveIssueComposition({ ...record, ...artifactIds, lifecycleStatus: 'completed', updatedAt: now });

  const reopened = new ProjectRepository(root);
  await reopened.ensureInitialized();
  const restored = reopened.findCompositionByJobId('job-v2-test');
  assert.equal(restored?.lifecycleStatus, 'completed');
  assert.equal(restored?.derivativeArtifactId, 'art_derivative');
  assert.equal(restored?.qcArtifactId, 'art_qc');
  assert.equal(reopened.findCompositionByRequestDigest(project.projectId, record.requestDigest)?.jobId, 'job-v2-test');
  assert.throws(() => reopened.saveIssueComposition({ ...record, lifecycleStatus: 'reconciliation-required', ...artifactIds, updatedAt: now }), /LIFECYCLE_TRANSITION_INVALID/);
  assert.throws(() => reopened.saveIssueComposition({ ...record, lifecycleStatus: 'completed', ...artifactIds, derivativeSha256: crypto.createHash('sha256').update('different').digest('hex'), updatedAt: now }), /ARTIFACT_IDENTITY_CHANGED/);
});
