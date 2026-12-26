import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RestorePostPublishSyncError, acquireLocalDataLease, createApplicationBackup, restoreApplicationBackup } from '../src/server/local-backup.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { resolveApprovalStorePath } from '../server.ts';

const hash = (letter: string) => letter.repeat(64);
async function workspace(dataRoot: string) {
  const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic', publicationTitle: 'Test Journal' });
  return { repository, project };
}

async function applicationBackupWithReport(root: string) {
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dataRoot, { mode: 0o700 }));
  const { project } = await workspace(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic report source') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const job = await jobs.create({ projectId: project.projectId, idempotencyKey: 'synthetic-report-job', requestDigest: hash('a'), mode: 'inspect', documentId: 'synthetic-document', sourceArtifactId: source.artifactId, sourceSha256: source.sha256, issuePlanId: 'synthetic-plan', issuePlanVersion: 1 });
  const reportBytes = Buffer.from('synthetic managed QC report');
  const report = await artifacts.putReport({ projectId: project.projectId, sourceArtifactId: source.artifactId, jobId: job.jobId, bytes: reportBytes });
  await createApplicationBackup(dataRoot, bundle);
  return { dataRoot, bundle, source, report, reportBytes };
}

async function updateApplicationBackupFileEntry(bundle: string, filePath: string, bytes?: Buffer) {
  const manifestPath = path.join(bundle, 'application-backup-manifest-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { fileCount: number; totalBytes: number; files: Array<{ path: string; sizeBytes: number; sha256: string }> };
  const existing = manifest.files.findIndex((file) => file.path === filePath);
  if (bytes === undefined) {
    if (existing >= 0) manifest.files.splice(existing, 1);
  } else {
    const entry = { path: filePath, sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    if (existing >= 0) manifest.files[existing] = entry;
    else manifest.files.push(entry);
  }
  manifest.fileCount = manifest.files.length;
  manifest.totalBytes = manifest.files.reduce((total, file) => total + file.sizeBytes, 0);
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
}

async function assertRestoreFailureLeavesNoResidue(root: string, target: string) {
  await assert.rejects(lstat(target), { code: 'ENOENT' });
  const entries = await readdir(root);
  assert.equal(entries.some((entry) => entry.startsWith(`.${path.basename(target)}.restore-`)), false, 'failed restore removed its staging directory');
  await assert.rejects(lstat(path.join(root, `.${path.basename(target)}.folioweave-active.lock`)), { code: 'ENOENT' });
}

test('application backup includes durable content and restores uncertain jobs only for reconciliation', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-backup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const target = path.join(root, 'restored');
  const bundle = path.join(root, 'bundle');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dataRoot, { mode: 0o700 }));
  const { repository, project } = await workspace(dataRoot);
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const sourceFile = await repository.ingestBuffer(project.projectId, 'synthetic.docx', docx, false);
  const issuePlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const sectionState = {
    articles: [{
      articleId: sourceFile.article!.articleId,
      position: 1,
      sectionId: 'section-backup-proof',
      sectionLabel: 'Synthetic Feature',
      archetypeCandidates: ['unassigned'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
      bindingStatus: 'unassigned' as const,
      locked: false,
      reviewRequired: true,
    }],
    sectionConstraints: [{ sectionId: 'section-backup-proof', sectionLabel: 'Synthetic Feature', locked: true, orderIndex: 0 }],
  };
  repository.saveIssuePlan({ ...issuePlan, ...sectionState, version: issuePlan.version + 1 });
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic source') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const pending = await jobs.create({ projectId: project.projectId, idempotencyKey: 'synthetic-job', requestDigest: hash('a'), mode: 'inspect', documentId: 'synthetic-document', sourceArtifactId: source.artifactId, sourceSha256: source.sha256, issuePlanId: 'synthetic-plan', issuePlanVersion: 1 });
  await jobs.transition(pending.jobId, 'running');
  const queued = await jobs.create({ projectId: project.projectId, idempotencyKey: 'synthetic-queued', requestDigest: hash('e'), mode: 'inspect', documentId: 'synthetic-document', sourceArtifactId: source.artifactId, sourceSha256: source.sha256, issuePlanId: 'synthetic-plan', issuePlanVersion: 1 });
  const materializationJob = await jobs.create({ projectId: project.projectId, idempotencyKey: 'synthetic-materialization', requestDigest: hash('f'), mode: 'inspect', documentId: 'synthetic-document', sourceArtifactId: source.artifactId, sourceSha256: source.sha256, issuePlanId: 'synthetic-plan', issuePlanVersion: 1 });
  const derivative = await artifacts.putDerivative({ projectId: project.projectId, sourceArtifactId: source.artifactId, jobId: materializationJob.jobId, bytes: Buffer.from('synthetic derivative') });
  await jobs.transition(materializationJob.jobId, 'running');
  await jobs.transition(materializationJob.jobId, 'succeeded', { resultArtifactIds: [derivative.artifactId] });
  const recoveryTail = 'jobs.recovery-tail.12345678-1234-1234-1234-123456789012';
  await writeFile(path.join(dataRoot, 'native-jobs-v1', recoveryTail), Buffer.from('synthetic torn journal suffix'), { mode: 0o600 });
  await artifacts.recordMaterialization({ materializationId: 'mat_12345678-1234-1234-1234-123456789012', projectId: project.projectId, sourceArtifactId: source.artifactId, derivativeArtifactId: derivative.artifactId, jobId: materializationJob.jobId, fileName: '12345678-1234-1234-1234-123456789012.idml', format: 'idml', sourceSha256: source.sha256, sha256: derivative.sha256, sizeBytes: Buffer.byteLength('synthetic derivative'), device: 1, inode: 1, linkCount: 1, createdAt: new Date().toISOString(), state: 'ready', cleanupEligible: false });

  const approvals = new LocalApprovalStore(path.join(dataRoot, 'approval-records-v1.json'));
  await approvals.load();
  await approvals.create({ projectId: project.projectId, documentId: 'synthetic-document', sourceSha256: hash('b'), documentFingerprint: hash('c'), operationDigest: hash('d'), planId: 'plan', planVersion: 1, capabilities: ['mutate'] }, 'synthetic-owner', new Date(Date.now() + 60_000).toISOString());
  const discovery = new NativeDiscoverySessionStore(path.join(dataRoot, 'native-discovery-v1', 'journal.json'), { enabled: true });
  await discovery.load();
  const ticket = await discovery.activate('21.6.0.57', '8.0.0');
  const materializations = path.join(dataRoot, 'native-materializations');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(materializations, { mode: 0o700 }));
  await writeFile(path.join(materializations, 'synthetic.idml'), 'recreatable derivative', { mode: 0o400 });
  await import('node:fs/promises').then(({ mkdir }) => mkdir(path.join(dataRoot, 'native-worker'), { mode: 0o700 }));
  await writeFile(path.join(dataRoot, 'native-worker', 'worker.lock'), 'ephemeral', { mode: 0o600 });

  const backup = await createApplicationBackup(dataRoot, bundle);
  const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as { stores: Array<{ id: string; disposition: string }>; files: Array<{ path: string }> };
  assert.equal((await lstat(backup.manifestPath)).mode & 0o777, 0o600);
  assert.ok(manifest.files.some((item) => item.path === 'artifacts-v1/objects/derivative/' + derivative.artifactId + '.blob'));
  assert.ok(manifest.files.some((item) => item.path === 'native-jobs-v1/jobs.journal'));
  assert.ok(manifest.files.some((item) => item.path === `native-jobs-v1/${recoveryTail}`));
  assert.equal(manifest.files.some((item) => item.path.startsWith('native-discovery-v1/')), false);
  assert.equal(manifest.files.some((item) => item.path.startsWith('approval-records')), false);
  assert.equal(manifest.files.some((item) => item.path.startsWith('native-materializations/')), false);
  assert.equal(manifest.files.some((item) => item.path.startsWith('native-worker/')), false);
  assert.ok(manifest.stores.some((item) => item.id === 'approvals' && item.disposition === 'excluded-reauthorize'));
  assert.ok(!(await readFile(backup.manifestPath, 'utf8')).includes(ticket.credential));
  for (const item of manifest.files) {
    const payloadPath = path.join(bundle, 'payload', ...item.path.split('/'));
    assert.equal((await readFile(payloadPath)).includes(Buffer.from(ticket.credential)), false, `excluded session credential must not appear in ${item.path}`);
  }

  await restoreApplicationBackup(bundle, target);
  const externalApprovalPath = path.join(root, 'external-approvals.json');
  const externalApprovals = new LocalApprovalStore(externalApprovalPath);
  await externalApprovals.load();
  await externalApprovals.create({ projectId: project.projectId, documentId: 'external-doc', sourceSha256: hash('1'), documentFingerprint: hash('2'), operationDigest: hash('3'), planId: 'external-plan', planVersion: 1, capabilities: ['mutate'] }, 'synthetic-external-owner', new Date(Date.now() + 60_000).toISOString());
  const externalBefore = await readFile(externalApprovalPath);
  const freshApprovalPath = resolveApprovalStorePath(target, externalApprovalPath);
  assert.equal(resolveApprovalStorePath(target, externalApprovalPath), freshApprovalPath, 'restore marker persists across server restarts');
  assert.ok(freshApprovalPath.startsWith(target + path.sep));
  assert.notEqual(freshApprovalPath, externalApprovalPath);
  const freshApprovals = new LocalApprovalStore(freshApprovalPath);
  await freshApprovals.load();
  assert.equal((await freshApprovals.load()).length, 0);
  assert.deepEqual(await readFile(externalApprovalPath), externalBefore, 'external approvals remain untouched');
  const restoredJobs = new NativeJobStore(path.join(target, 'native-jobs-v1'));
  await restoredJobs.load();
  await restoredJobs.recover();
  assert.equal((await restoredJobs.get(pending.jobId))?.state, 'reconciliation-required');
  assert.equal((await restoredJobs.get(queued.jobId))?.state, 'failed');
  assert.equal(await readFile(path.join(target, 'native-jobs-v1', recoveryTail), 'utf8'), 'synthetic torn journal suffix');
  const restoredArtifacts = new LocalArtifactStore(path.join(target, 'artifacts-v1'));
  await restoredArtifacts.load();
  assert.deepEqual(await restoredArtifacts.read(source.artifactId), Buffer.from('synthetic source'));
  assert.deepEqual(await restoredArtifacts.read(derivative.artifactId), Buffer.from('synthetic derivative'));
  assert.equal((await restoredArtifacts.get(derivative.artifactId))?.materializations, undefined);
  const restoredRepository = new ProjectRepository(path.join(target, 'projects-v1'));
  await restoredRepository.ensureInitialized();
  assert.deepEqual(restoredRepository.getFileBuffer(sourceFile.file.fileId), docx);
  const restoredPlan = restoredRepository.getIssuePlan(issuePlan.planId)!;
  assert.deepEqual(restoredPlan.sectionConstraints, sectionState.sectionConstraints);
  assert.equal(restoredPlan.articles[0]?.sectionId, 'section-backup-proof');
  await assert.rejects(lstat(path.join(target, 'approval-records-v1.json')));
  await assert.rejects(lstat(path.join(target, 'native-discovery-v1')));
  await assert.rejects(lstat(path.join(target, 'native-materializations')));
  assert.equal((await lstat(target)).mode & 0o777, 0o700);
  assert.equal((await lstat(path.join(target, 'application-restore-state-v1.json'))).mode & 0o777, 0o600);
  const restoredWorkspaceMode = await lstat(path.join(target, 'projects-v1', 'workspace-v1.json'));
  assert.equal(restoredWorkspaceMode.mode & 0o777, 0o600);
  await assert.rejects(restoreApplicationBackup(bundle, target), /exist/i);
});

test('application backup requires the exclusive offline lease and refuses existing destinations', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-lease-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dataRoot, { mode: 0o700 }));
  await workspace(dataRoot);
  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  const serverLease = await acquireLocalDataLease(dataRoot);
  await assert.rejects(createApplicationBackup(dataRoot, bundle), /lease|in use|offline/i);
  await serverLease.release();
  const staleLockPath = path.join(root, '.data.folioweave-active.lock');
  await writeFile(staleLockPath, 'synthetic stale pid\n', { mode: 0o600 });
  await assert.rejects(acquireLocalDataLease(dataRoot), /stale lease/i);
  assert.equal(await readFile(staleLockPath, 'utf8'), 'synthetic stale pid\n');
  await rm(staleLockPath);
  await createApplicationBackup(dataRoot, bundle);
  await assert.rejects(createApplicationBackup(dataRoot, bundle), /exist/i);
});

test('application restore rejects corruption, incomplete manifests, traversal and linked payloads without publishing', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-negative-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const target = path.join(root, 'restored');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dataRoot, { mode: 0o700 }));
  await workspace(dataRoot);
  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  await createApplicationBackup(dataRoot, bundle);
  const payloadFile = path.join(bundle, 'payload', 'projects-v1', 'workspace-v1.json');
  const original = await readFile(payloadFile);
  const manifestPath = path.join(bundle, 'application-backup-manifest-v1.json');
  const originalManifest = await readFile(manifestPath);

  await writeFile(payloadFile, 'corrupted', { mode: 0o600 });
  await assert.rejects(restoreApplicationBackup(bundle, target), /integrity|hash/i);
  await writeFile(payloadFile, original, { mode: 0o600 });

  const outside = path.join(root, 'outside');
  await writeFile(outside, original, { mode: 0o600 });
  await rm(payloadFile);
  await symlink(outside, payloadFile);
  await assert.rejects(restoreApplicationBackup(bundle, target), /unsafe|symlink/i);
  await rm(payloadFile);
  await link(outside, payloadFile);
  await assert.rejects(restoreApplicationBackup(bundle, target), /unsafe|hard.?link/i);
  await rm(payloadFile);
  await writeFile(payloadFile, original, { mode: 0o600 });

  const manifest = JSON.parse(originalManifest.toString('utf8')) as { files: Array<{ path: string }> };
  manifest.files[0]!.path = '../../outside';
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  await assert.rejects(restoreApplicationBackup(bundle, target), /unsafe path/i);
  await writeFile(manifestPath, originalManifest, { mode: 0o600 });
  await rm(manifestPath);
  await assert.rejects(restoreApplicationBackup(bundle, target), /manifest|incomplete|unsafe/i);
  await assert.rejects(lstat(target), { code: 'ENOENT' });
});

test('application restore accepts a valid manifest-referenced report', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-report-valid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle, report, reportBytes } = await applicationBackupWithReport(root);
  const target = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, target);
  const restored = new LocalArtifactStore(path.join(target, 'artifacts-v1'));
  await restored.load();
  assert.deepEqual(await restored.read(report.artifactId), reportBytes);
});

test('application restore rejects an orphan report and leaves destination absent', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-report-orphan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle } = await applicationBackupWithReport(root);
  const target = path.join(root, 'restored');
  const artifactId = `art_${randomUUID()}`;
  const filePath = `artifacts-v1/objects/report/${artifactId}.blob`;
  const orphanBytes = Buffer.from('orphan report');
  await writeFile(path.join(bundle, 'payload', filePath), orphanBytes, { mode: 0o600 });
  await updateApplicationBackupFileEntry(bundle, filePath, orphanBytes);
  await assert.rejects(restoreApplicationBackup(bundle, target), /Artifact backup failed integrity or orphan checks/i);
  await assertRestoreFailureLeavesNoResidue(root, target);
});

test('application restore rejects a corrupt referenced report and leaves destination absent', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-report-corrupt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle, report } = await applicationBackupWithReport(root);
  const target = path.join(root, 'restored');
  const filePath = `artifacts-v1/objects/report/${report.artifactId}.blob`;
  const corruptBytes = Buffer.alloc(report.sizeBytes, 0x78);
  await writeFile(path.join(bundle, 'payload', filePath), corruptBytes);
  await updateApplicationBackupFileEntry(bundle, filePath, corruptBytes);
  await assert.rejects(restoreApplicationBackup(bundle, target), /Artifact backup failed integrity or orphan checks/i);
  await assertRestoreFailureLeavesNoResidue(root, target);
});

test('application restore rejects a missing referenced report and leaves destination absent', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-report-missing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle, report } = await applicationBackupWithReport(root);
  const target = path.join(root, 'restored');
  const filePath = `artifacts-v1/objects/report/${report.artifactId}.blob`;
  await rm(path.join(bundle, 'payload', filePath));
  await updateApplicationBackupFileEntry(bundle, filePath);
  await assert.rejects(restoreApplicationBackup(bundle, target), /Artifact backup failed integrity or orphan checks/i);
  await assertRestoreFailureLeavesNoResidue(root, target);
});

test('application restore removes staging directory and releases lease after staged artifact validation failure', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-report-staged-validation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle } = await applicationBackupWithReport(root);
  const target = path.join(root, 'restored');
  const filePath = 'artifacts-v1/artifact-manifest-v1.json';
  const unsupportedManifest = Buffer.from(JSON.stringify({ schemaVersion: 2, artifacts: [] }));
  await writeFile(path.join(bundle, 'payload', filePath), unsupportedManifest, { mode: 0o600 });
  await updateApplicationBackupFileEntry(bundle, filePath, unsupportedManifest);
  await assert.rejects(restoreApplicationBackup(bundle, target), /Artifact backup manifest is invalid/i);
  await assertRestoreFailureLeavesNoResidue(root, target);
});

test('application restore rejection preserves an existing destination and its contents', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-report-existing-target-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle } = await applicationBackupWithReport(root);
  const target = path.join(root, 'restored');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(target, { mode: 0o700 }));
  const sentinel = path.join(target, 'owned.txt');
  const original = Buffer.from('existing destination remains caller-owned');
  await writeFile(sentinel, original, { mode: 0o600 });
  await assert.rejects(restoreApplicationBackup(bundle, target), /already exist/i);
  assert.deepEqual(await readdir(target), ['owned.txt']);
  assert.deepEqual(await readFile(sentinel), original);
});

test('application restore refuses a payload root symlink that points outside the backup', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-payload-root-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const target = path.join(root, 'restored');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dataRoot, { mode: 0o700 }));
  const { project } = await workspace(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic source') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  await jobs.create({ projectId: project.projectId, idempotencyKey: 'payload-root-link', requestDigest: hash('a'), mode: 'inspect', documentId: 'synthetic-document', sourceArtifactId: source.artifactId, sourceSha256: source.sha256, issuePlanId: 'synthetic-plan', issuePlanVersion: 1 });
  await createApplicationBackup(dataRoot, bundle);
  const payload = path.join(bundle, 'payload');
  const outside = path.join(root, 'payload-outside');
  await import('node:fs/promises').then(({ rename }) => rename(payload, outside));
  await symlink(outside, payload);
  await assert.rejects(restoreApplicationBackup(bundle, target), /unsafe|symlink/i);
  await assert.rejects(lstat(target), { code: 'ENOENT' });
});

test('application restore recreates empty mandatory stores omitted from the file manifest', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-empty-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const target = path.join(root, 'restored');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dataRoot, { mode: 0o700 }));
  await workspace(dataRoot);
  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  await createApplicationBackup(dataRoot, bundle);
  await restoreApplicationBackup(bundle, target);
  assert.ok((await lstat(path.join(target, 'native-jobs-v1'))).isDirectory());
  const restoredJobs = new NativeJobStore(path.join(target, 'native-jobs-v1'));
  await restoredJobs.load();
  assert.deepEqual(await restoredJobs.list(), []);
});

test('restored approval marker rejects malformed state instead of falling back to configured approval path', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-restore-marker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = path.join(root, 'application-restore-state-v1.json');
  await writeFile(marker, JSON.stringify({ schemaVersion: 1, format: 'folioweave-restore-state-v1', approvalStoreId: 'not-a-uuid', authorizationResetRequired: true }), { mode: 0o600 });
  assert.throws(() => resolveApprovalStorePath(root, path.join(root, '..', 'old-approvals.json')), /marker is invalid/i);
});

test('application backup enforces caller-provided size and file bounds without publishing a complete bundle', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-bounds-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dataRoot, { mode: 0o700 }));
  await workspace(dataRoot);
  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  await assert.rejects(createApplicationBackup(dataRoot, bundle, { maxBytes: 64 }), /limit/i);
  await assert.rejects(restoreApplicationBackup(bundle, path.join(root, 'restore-bytes')), /manifest|incomplete|unsafe/i);
  await rm(bundle, { recursive: true });
  await assert.rejects(createApplicationBackup(dataRoot, bundle, { maxFiles: 1 }), /limit/i);
  await assert.rejects(restoreApplicationBackup(bundle, path.join(root, 'restore-files')), /manifest|incomplete|unsafe/i);
});

test('application backup refuses a terminal job with a missing result artifact', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-dangling-result-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dataRoot, { mode: 0o700 }));
  const { project } = await workspace(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic source') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const job = await jobs.create({ projectId: project.projectId, idempotencyKey: 'dangling-synthetic', requestDigest: hash('a'),
    mode: 'inspect', documentId: 'synthetic', sourceArtifactId: source.artifactId, sourceSha256: source.sha256,
    issuePlanId: 'synthetic-plan', issuePlanVersion: 1 });
  await jobs.transition(job.jobId, 'running');
  await jobs.transition(job.jobId, 'succeeded', { resultArtifactIds: ['art_00000000-0000-0000-0000-000000000000'] });
  await assert.rejects(createApplicationBackup(dataRoot, path.join(root, 'backup')), /result artifact lineage is inconsistent/);
});

test('application backup, restore, and artifact audit enforce concurrency and memory ceilings with deterministic manifest ordering', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-streaming-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundleSerial = path.join(root, 'bundle-serial');
  const bundleConcurrent = path.join(root, 'bundle-concurrent');
  const restored = path.join(root, 'restored');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dataRoot, { mode: 0o700 }));
  const { project } = await workspace(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();

  // Create multi-chunk (> 64 KiB) artifacts of varying sizes so workers complete out of order.
  const sizes = [192 * 1024, 96 * 1024, 160 * 1024, 80 * 1024, 144 * 1024, 72 * 1024];
  const createdIds: string[] = [];
  for (let i = 0; i < sizes.length; i += 1) {
    const payload = Buffer.alloc(sizes[i]!, 0x41 + i);
    const src = await artifacts.putSource({ projectId: project.projectId, bytes: payload });
    createdIds.push(src.artifactId);
  }

  let auditPeakWorkers = 0;
  let auditPeakBytes = 0;
  const auditResult = await artifacts.audit({
    concurrency: 2,
    chunkBytes: 64 * 1024,
    maxInFlightBytes: 128 * 1024,
    onWorkerStart: (active) => { if (active > auditPeakWorkers) auditPeakWorkers = active; },
    onBudgetChange: (inFlight) => { if (inFlight > auditPeakBytes) auditPeakBytes = inFlight; },
  });
  assert.deepEqual(auditResult, { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] });
  assert.ok(auditPeakWorkers <= 2);
  assert.ok(auditPeakBytes <= 128 * 1024);

  const fixedNow = () => new Date('2026-01-01T00:00:00.000Z');
  await createApplicationBackup(dataRoot, bundleSerial, { concurrency: 1, now: fixedNow });

  let backupPeakWorkers = 0;
  let backupPeakBytes = 0;
  let backupEndBytes = -1;
  await createApplicationBackup(dataRoot, bundleConcurrent, {
    concurrency: 4,
    chunkBytes: 64 * 1024,
    maxInFlightBytes: 128 * 1024,
    now: fixedNow,
    onWorkerStart: (active) => { if (active > backupPeakWorkers) backupPeakWorkers = active; },
    onBudgetChange: (inFlight) => { if (inFlight > backupPeakBytes) backupPeakBytes = inFlight; backupEndBytes = inFlight; },
  });

  assert.ok(backupPeakWorkers <= 4);
  assert.ok(backupPeakBytes <= 128 * 1024, 'memory cap must throttle concurrent chunk buffers');
  assert.equal(backupEndBytes, 0);

  const serialManifest = JSON.parse(await readFile(path.join(bundleSerial, 'application-backup-manifest-v1.json'), 'utf8')) as {
    files: Array<{ path: string; sha256: string; sizeBytes: number }>;
  };
  const concurrentManifest = JSON.parse(await readFile(path.join(bundleConcurrent, 'application-backup-manifest-v1.json'), 'utf8')) as {
    files: Array<{ path: string; sha256: string; sizeBytes: number }>;
  };
  assert.deepEqual(concurrentManifest.files, serialManifest.files, 'application manifests must be byte-identical regardless of worker completion order');
  const sortedPaths = [...concurrentManifest.files.map((item) => item.path)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(concurrentManifest.files.map((item) => item.path), sortedPaths);

  let restorePeakWorkers = 0;
  let restorePeakBytes = 0;
  let restoreEndBytes = -1;
  await restoreApplicationBackup(bundleConcurrent, restored, {
    concurrency: 3,
    chunkBytes: 64 * 1024,
    maxInFlightBytes: 128 * 1024,
    onWorkerStart: (active) => { if (active > restorePeakWorkers) restorePeakWorkers = active; },
    onBudgetChange: (inFlight) => { if (inFlight > restorePeakBytes) restorePeakBytes = inFlight; restoreEndBytes = inFlight; },
  });
  assert.ok(restorePeakWorkers <= 3);
  assert.ok(restorePeakBytes <= 128 * 1024);
  assert.equal(restoreEndBytes, 0);

  const restoredArtifacts = new LocalArtifactStore(path.join(restored, 'artifacts-v1'));
  await restoredArtifacts.load();
  for (let i = 0; i < createdIds.length; i += 1) {
    assert.deepEqual(await restoredArtifacts.read(createdIds[i]!), Buffer.alloc(sizes[i]!, 0x41 + i));
  }
});

test('application restore aborts concurrent workers cleanly and leaves zero staging or lock residue on mid-stream corruption', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-abort-cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const target = path.join(root, 'restored');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dataRoot, { mode: 0o700 }));
  const { project } = await workspace(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();

  const artifactIds: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const src = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.alloc(128 * 1024, 0x30 + i) });
    artifactIds.push(src.artifactId);
  }
  await createApplicationBackup(dataRoot, bundle, { concurrency: 4 });

  // Corrupt one artifact in place with the exact same byte length so corruption is detected during streaming hash.
  const corruptPath = path.join(bundle, 'payload', 'artifacts-v1', 'objects', 'source', `${artifactIds[2]}.blob`);
  await writeFile(corruptPath, Buffer.alloc(128 * 1024, 0xff), { mode: 0o600 });

  let endBytes = -1;
  await assert.rejects(
    restoreApplicationBackup(bundle, target, {
      concurrency: 4,
      chunkBytes: 64 * 1024,
      maxInFlightBytes: 256 * 1024,
      onBudgetChange: (inFlight) => { endBytes = inFlight; },
    }),
    /integrity check failed/i,
  );
  assert.equal(endBytes, 0, 'all chunk buffers must be released before restore error returns');
  await assertRestoreFailureLeavesNoResidue(root, target);
});

test('application restore cleans up completely on injected rename failure and retries cleanly', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-rename-fault-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle, report, reportBytes } = await applicationBackupWithReport(root);
  const target = path.join(root, 'restored');

  let checkedPreRenameState = false;
  await assert.rejects(
    restoreApplicationBackup(bundle, target, {
      fault: async (point) => {
        if (point === 'before-publish-rename') {
          await assert.rejects(lstat(target), { code: 'ENOENT' });
          const stagedName = (await readdir(root)).find((name) => name.startsWith('.restored.restore-'));
          assert.ok(stagedName, 'expected staged directory before rename');
          assert.equal((await lstat(path.join(root, stagedName))).mode & 0o777, 0o700);
          checkedPreRenameState = true;
          throw new Error('Simulated application rename failure');
        }
      },
    }),
    /Simulated application rename failure/,
  );
  assert.equal(checkedPreRenameState, true);
  await assertRestoreFailureLeavesNoResidue(root, target);

  // Immediate retry succeeds without manual cleanup
  await restoreApplicationBackup(bundle, target);
  assert.equal((await lstat(target)).mode & 0o777, 0o700);
  const restored = new LocalArtifactStore(path.join(target, 'artifacts-v1'));
  await restored.load();
  assert.deepEqual(await restored.read(report.artifactId), reportBytes);
});

test('application restore reports post-rename parent sync failure explicitly without deleting published target', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-sync-fault-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle, report, reportBytes } = await applicationBackupWithReport(root);
  const target = path.join(root, 'restored');

  let caught: unknown;
  try {
    await restoreApplicationBackup(bundle, target, {
      fault: (point) => {
        if (point === 'after-publish-rename-before-parent-sync') {
          throw new Error('Simulated application parent sync EIO');
        }
      },
    });
    assert.fail('expected RestorePostPublishSyncError');
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof RestorePostPublishSyncError);
  assert.equal(caught.published, true);
  assert.equal(caught.target, path.join(await realpath(root), 'restored'));
  assert.equal(caught.parent, await realpath(root));
  assert.match(caught.message, /Simulated application parent sync EIO/);

  // Published target remains intact, no staging directory or stale lease lock remains
  assert.equal((await lstat(target)).mode & 0o777, 0o700);
  const entries = await readdir(root);
  assert.equal(entries.some((entry) => entry.startsWith('.restored.restore-')), false);
  await assert.rejects(lstat(path.join(root, '.restored.folioweave-active.lock')), { code: 'ENOENT' });
  const restored = new LocalArtifactStore(path.join(target, 'artifacts-v1'));
  await restored.load();
  assert.deepEqual(await restored.read(report.artifactId), reportBytes);
  await assert.rejects(restoreApplicationBackup(bundle, target), /exist/i);
});

test('application restore detects pre-lease target creation under the lease before staging', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-prelease-target-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle } = await applicationBackupWithReport(root);
  const target = path.join(root, 'restored');
  const sentinel = path.join(target, 'created-before-lease.txt');

  await assert.rejects(
    restoreApplicationBackup(bundle, target, {
      fault: async (point) => {
        if (point === 'before-acquire-lease') {
          await mkdir(target, { mode: 0o755 });
          await chmod(target, 0o755);
          await writeFile(sentinel, 'preserve-existing', { mode: 0o600 });
        }
      },
    }),
    /already exist/i,
  );
  assert.equal((await lstat(target)).mode & 0o777, 0o755);
  assert.equal(await readFile(sentinel, 'utf8'), 'preserve-existing');
  const entries = await readdir(root);
  assert.equal(entries.some((entry) => entry.startsWith('.restored.restore-')), false);
  await assert.rejects(lstat(path.join(root, '.restored.folioweave-active.lock')), { code: 'ENOENT' });
});

test('application restore rejects parent path symlink swap before publishing', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-parent-swap-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { bundle } = await applicationBackupWithReport(root);
  const restoreParent = path.join(root, 'parent');
  const movedParent = path.join(root, 'parent-moved');
  await mkdir(restoreParent, { mode: 0o700 });
  const target = path.join(restoreParent, 'restored');

  await assert.rejects(
    restoreApplicationBackup(bundle, target, {
      fault: async (point) => {
        if (point === 'after-acquire-lease-before-stage') {
          await rename(restoreParent, movedParent);
          await symlink(movedParent, restoreParent);
        }
      },
    }),
    /changed or already exists/i,
  );
  await assert.rejects(lstat(path.join(movedParent, 'restored')), { code: 'ENOENT' });
  const movedEntries = await readdir(movedParent);
  assert.equal(movedEntries.some((entry) => entry.startsWith('.restored.restore-')), false);
  await assert.rejects(lstat(path.join(movedParent, '.restored.folioweave-active.lock')), { code: 'ENOENT' });
});
