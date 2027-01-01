import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RestorePostPublishSyncError, acquireLocalDataLease, createApplicationBackup as createApplicationBackupWithoutProjectLease, restoreApplicationBackup } from '../src/server/local-backup.ts';
import { STREAM_CHUNK_BYTES, verifyAndNormalizeApplicationPayload, verifyProjectStore, type RepositoryDryRunResult } from '../src/server/backup-verifier.ts';
import type { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { createEmptyNativeStageLedger, writeNativeStageLedger } from '../src/server/production/neon106/native-run-stages.ts';
import { NATIVE_RUN_STEPS } from '../src/server/production/neon106/run-steps.ts';
import { Recipe, saveRecipe } from '../src/server/production/run.ts';
import { PRODUCTION_RECOVERY } from '../src/server/r03/backup-contracts.ts';
import { captureProductionHistory } from '../src/server/r03/production-archive.ts';
import { resolveApprovalStorePath } from '../server.ts';

const hash = (letter: string) => letter.repeat(64);
const repositoriesByDataRoot = new Map<string, ProjectRepository>();

async function releaseWorkspace(dataRoot: string): Promise<void> {
  const repository = repositoriesByDataRoot.get(dataRoot);
  if (!repository) return;
  repositoriesByDataRoot.delete(dataRoot);
  await releaseLeasedTestProjectRepository(repository);
}

async function createApplicationBackup(
  dataRoot: string,
  destination: string,
  options?: Parameters<typeof createApplicationBackupWithoutProjectLease>[2],
) {
  await releaseWorkspace(dataRoot);
  return createApplicationBackupWithoutProjectLease(dataRoot, destination, options);
}

async function workspace(dataRoot: string) {
  const repository = await createLeasedTestProjectRepository(dataRoot);
  repositoriesByDataRoot.set(dataRoot, repository);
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
  const discovery = new NativeDiscoverySessionStore(path.join(dataRoot, 'native-discovery-v1', 'journal.json'), {
    enabled: true,
    fencePolicy: { mode: 'explicit-unfenced', reason: 'unit-test' },
  });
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

  const restored = await restoreApplicationBackup(bundle, target, { maxDryRunBlobBytes: 0 });
  assert.equal(restored.projectStoreVerification?.repositoryDryRun.executed, false);
  assert.equal(restored.projectStoreVerification?.repositoryDryRun.skippedReason, 'blob-bytes-exceed-threshold');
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
  const restoredRepository = await createLeasedTestProjectRepository(target);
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
  await releaseWorkspace(dataRoot);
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

test('createApplicationBackup verifies persisted payload bytes and delta-rehashes only normalization-modified and newly added files', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-delta-hash-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const restored = path.join(root, 'restored');
  await mkdir(dataRoot, { mode: 0o700 });
  const { repository, project } = await workspace(dataRoot);
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const sourceFile = await repository.ingestBuffer(project.projectId, 'delta-test.docx', docx, false);

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic delta source blob') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const queued = await jobs.create({
    projectId: project.projectId, idempotencyKey: 'delta-queued', requestDigest: hash('a'),
    mode: 'inspect', documentId: 'synthetic-doc', sourceArtifactId: source.artifactId, sourceSha256: source.sha256,
    issuePlanId: 'synthetic-plan', issuePlanVersion: 1,
  });
  const doneJob = await jobs.create({
    projectId: project.projectId, idempotencyKey: 'delta-done', requestDigest: hash('b'),
    mode: 'inspect', documentId: 'synthetic-doc', sourceArtifactId: source.artifactId, sourceSha256: source.sha256,
    issuePlanId: 'synthetic-plan', issuePlanVersion: 1,
  });
  const derivative = await artifacts.putDerivative({
    projectId: project.projectId, sourceArtifactId: source.artifactId, jobId: doneJob.jobId,
    bytes: Buffer.from('synthetic delta derivative blob'),
  });
  await jobs.transition(doneJob.jobId, 'running');
  await jobs.transition(doneJob.jobId, 'succeeded', { resultArtifactIds: [derivative.artifactId] });
  await artifacts.recordMaterialization({
    materializationId: 'mat_12345678-1234-1234-1234-123456789012',
    projectId: project.projectId, sourceArtifactId: source.artifactId, derivativeArtifactId: derivative.artifactId,
    jobId: doneJob.jobId, fileName: '12345678-1234-1234-1234-123456789012.idml', format: 'idml',
    sourceSha256: source.sha256, sha256: derivative.sha256, sizeBytes: derivative.sizeBytes,
    device: 1, inode: 1, linkCount: 1, createdAt: new Date().toISOString(), state: 'ready', cleanupEligible: false,
  });

  // Append a torn trailing line to jobs.journal so recovery also produces a newly added recovery-tail file.
  const journalPath = path.join(dataRoot, 'native-jobs-v1', 'jobs.journal');
  const existingJournal = await readFile(journalPath);
  await writeFile(journalPath, Buffer.concat([existingJournal, Buffer.from('{"torn":true')]), { mode: 0o600 });

  const backupEvents: Array<{ path: string; phase: string }> = [];
  const backup = await createApplicationBackup(dataRoot, bundle, {
    onFileHashed: (event) => backupEvents.push(event),
  });

  // Every payload file is hashed during transfer and re-verified from persisted bytes at the verification boundary.
  const transferBlobs = backupEvents.filter((event) => event.phase === 'transfer' && event.path.endsWith('.blob'));
  const verifyBlobs = backupEvents.filter((event) => event.phase === 'verify' && event.path.endsWith('.blob'));
  assert.ok(transferBlobs.length >= 3);
  assert.deepEqual(verifyBlobs.map((event) => event.path).sort(), transferBlobs.map((event) => event.path).sort());
  assert.ok(verifyBlobs.some((event) => event.path === `projects-v1/source-bytes/${sourceFile.file.fileId}.blob`));
  assert.ok(verifyBlobs.some((event) => event.path === `artifacts-v1/objects/source/${source.artifactId}.blob`));
  assert.ok(verifyBlobs.some((event) => event.path === `artifacts-v1/objects/derivative/${derivative.artifactId}.blob`));
  assert.ok(backupEvents.some((event) => event.phase === 'verify' && event.path === 'projects-v1/workspace-v1.json'));
  assert.ok(backupEvents.some((event) => event.phase === 'verify' && event.path === 'artifacts-v1/artifact-manifest-v1.json'));
  assert.ok(backupEvents.some((event) => event.phase === 'verify' && event.path === 'native-jobs-v1/jobs.journal'));

  // Only normalization-modified and newly added files are re-hashed in delta-rehash phase (never unchanged blobs).
  const deltaPaths = backupEvents.filter((event) => event.phase === 'delta-rehash').map((event) => event.path).sort();
  assert.equal(deltaPaths.some((p) => p.endsWith('.blob')), false, 'unchanged .blob files must not be delta-rehashed');
  assert.ok(deltaPaths.includes('artifacts-v1/artifact-manifest-v1.json'));
  assert.ok(deltaPaths.includes('native-jobs-v1/jobs.journal'));
  const addedRecoveryTail = deltaPaths.find((p) => p.startsWith('native-jobs-v1/jobs.recovery-tail.'));
  assert.ok(addedRecoveryTail, 'expected newly added recovery-tail file to be delta-rehashed');
  assert.equal(deltaPaths.length, 3);

  // Every manifest entry must match the exact persisted bytes on disk (blobs, manifests, normalized & added job files).
  const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as { files: Array<{ path: string; sizeBytes: number; sha256: string }> };
  assert.ok(manifest.files.some((entry) => entry.path === addedRecoveryTail));
  for (const entry of manifest.files) {
    const persisted = await readFile(path.join(bundle, 'payload', ...entry.path.split('/')));
    assert.equal(persisted.length, entry.sizeBytes, `size mismatch for ${entry.path}`);
    assert.equal(createHash('sha256').update(persisted).digest('hex'), entry.sha256, `sha256 mismatch for ${entry.path}`);
  }

  // Restore streams payload files and verifies persisted staged bytes before publication.
  const restoreEvents: Array<{ path: string; phase: string }> = [];
  await restoreApplicationBackup(bundle, restored, {
    onFileHashed: (event) => restoreEvents.push(event),
  });
  const restoreVerifyBlobs = restoreEvents.filter((event) => event.phase === 'verify' && event.path.endsWith('.blob'));
  assert.equal(restoreVerifyBlobs.length, transferBlobs.length);
  const restoredJobs = new NativeJobStore(path.join(restored, 'native-jobs-v1'));
  await restoredJobs.load();
  assert.equal((await restoredJobs.get(queued.jobId))?.state, 'failed');
});

test('verifyAndNormalizeApplicationPayload enforces parity with LocalArtifactStore for corrupt manifests, hash mismatches, foreign references, and orphan blobs', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-verifier-parity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const { repository, project: projectA } = await workspace(dataRoot);
  const projectB = repository.createProject({ name: 'Second Project', publicationTitle: 'Journal B' });

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const sourceA = await artifacts.putSource({ projectId: projectA.projectId, bytes: Buffer.from('source A bytes') });
  const sourceB = await artifacts.putSource({ projectId: projectB.projectId, bytes: Buffer.from('source B bytes') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const jobA = await jobs.create({
    projectId: projectA.projectId, idempotencyKey: 'parity-job-a', requestDigest: hash('a'),
    mode: 'inspect', documentId: 'doc-a', sourceArtifactId: sourceA.artifactId, sourceSha256: sourceA.sha256,
    issuePlanId: 'plan-a', issuePlanVersion: 1,
  });
  const derivativeA = await artifacts.putDerivative({
    projectId: projectA.projectId, sourceArtifactId: sourceA.artifactId, jobId: jobA.jobId,
    bytes: Buffer.from('derivative A bytes'),
  });
  await jobs.transition(jobA.jobId, 'running');
  await jobs.transition(jobA.jobId, 'succeeded', { resultArtifactIds: [derivativeA.artifactId] });

  const clonePayload = async (name: string): Promise<string> => {
    const dest = path.join(root, name);
    await mkdir(dest, { mode: 0o700 });
    for (const store of ['projects-v1', 'artifacts-v1', 'native-jobs-v1']) {
      await cp(path.join(dataRoot, store), path.join(dest, store), { recursive: true });
    }
    const tighten = async (dir: string): Promise<void> => {
      await chmod(dir, 0o700);
      for (const entry of await readdir(dir)) {
        const full = path.join(dir, entry);
        const st = await lstat(full);
        if (st.isDirectory()) await tighten(full);
        else await chmod(full, 0o600);
      }
    };
    await tighten(dest);
    return dest;
  };

  // Standalone verification on valid payload hashes all blobs via streaming and returns empty delta when already normalized.
  const validCopy = await clonePayload('valid-standalone');
  const hashedStandalone: string[] = [];
  const delta = await verifyAndNormalizeApplicationPayload(validCopy, {
    onFileHashed: (relPath) => hashedStandalone.push(relPath),
  });
  assert.deepEqual(delta, { modifiedPaths: [], addedPaths: [] });
  assert.ok(hashedStandalone.includes(`artifacts-v1/objects/source/${sourceA.artifactId}.blob`));
  assert.ok(hashedStandalone.includes(`artifacts-v1/objects/derivative/${derivativeA.artifactId}.blob`));

  // 1. Corrupted artifact manifest (duplicate artifactId)
  const dupManifestCopy = await clonePayload('dup-artifact-manifest');
  const dupManifestPath = path.join(dupManifestCopy, 'artifacts-v1', 'artifact-manifest-v1.json');
  const parsedManifest = JSON.parse(await readFile(dupManifestPath, 'utf8')) as { schemaVersion: number; artifacts: Array<Record<string, unknown>> };
  parsedManifest.artifacts.push({ ...parsedManifest.artifacts[0]! });
  await writeFile(dupManifestPath, JSON.stringify(parsedManifest), { mode: 0o600 });
  await assert.rejects(new LocalArtifactStore(path.join(dupManifestCopy, 'artifacts-v1')).load(), /duplicate artifact identity/i);
  await assert.rejects(verifyAndNormalizeApplicationPayload(dupManifestCopy), /Artifact backup manifest is invalid/i);

  // 2. Mismatched artifact blob SHA-256 hash
  const corruptBlobCopy = await clonePayload('corrupt-artifact-blob');
  const sourceBlobPath = path.join(corruptBlobCopy, 'artifacts-v1', 'objects', 'source', `${sourceA.artifactId}.blob`);
  await writeFile(sourceBlobPath, Buffer.alloc(sourceA.sizeBytes, 0x5a), { mode: 0o600 });
  const storeForCorrupt = new LocalArtifactStore(path.join(corruptBlobCopy, 'artifacts-v1'));
  await storeForCorrupt.load();
  assert.deepEqual((await storeForCorrupt.audit()).corruptArtifactIds, [sourceA.artifactId]);
  await assert.rejects(verifyAndNormalizeApplicationPayload(corruptBlobCopy), /Artifact backup failed integrity or orphan checks/i);

  // 3. Orphan artifact blob
  const orphanCopy = await clonePayload('orphan-artifact-blob');
  const orphanId = `art_${randomUUID()}`;
  await writeFile(path.join(orphanCopy, 'artifacts-v1', 'objects', 'source', `${orphanId}.blob`), Buffer.from('orphan'), { mode: 0o600 });
  const storeForOrphan = new LocalArtifactStore(path.join(orphanCopy, 'artifacts-v1'));
  await storeForOrphan.load();
  assert.deepEqual((await storeForOrphan.audit()).orphanFileIds, [orphanId]);
  await assert.rejects(verifyAndNormalizeApplicationPayload(orphanCopy), /Artifact backup failed integrity or orphan checks/i);

  // 4. Foreign project reference on artifact
  const foreignProjectCopy = await clonePayload('foreign-artifact-project');
  const foreignProjectManifestPath = path.join(foreignProjectCopy, 'artifacts-v1', 'artifact-manifest-v1.json');
  const foreignProjectManifest = JSON.parse(await readFile(foreignProjectManifestPath, 'utf8')) as { schemaVersion: number; artifacts: Array<{ artifactId: string; projectId: string }> };
  foreignProjectManifest.artifacts.find((a) => a.artifactId === sourceB.artifactId)!.projectId = 'project-outside-workspace';
  await writeFile(foreignProjectManifestPath, JSON.stringify(foreignProjectManifest), { mode: 0o600 });
  await assert.rejects(verifyAndNormalizeApplicationPayload(foreignProjectCopy), /project reference outside the workspace/i);

  // 5. Foreign source lineage on derivative artifact (derivative in projectA referencing source in projectB)
  const foreignLineageCopy = await clonePayload('foreign-artifact-lineage');
  const foreignLineageManifestPath = path.join(foreignLineageCopy, 'artifacts-v1', 'artifact-manifest-v1.json');
  const foreignLineageManifest = JSON.parse(await readFile(foreignLineageManifestPath, 'utf8')) as { schemaVersion: number; artifacts: Array<{ artifactId: string; sourceArtifactId?: string }> };
  foreignLineageManifest.artifacts.find((a) => a.artifactId === derivativeA.artifactId)!.sourceArtifactId = sourceB.artifactId;
  await writeFile(foreignLineageManifestPath, JSON.stringify(foreignLineageManifest), { mode: 0o600 });
  await assert.rejects(verifyAndNormalizeApplicationPayload(foreignLineageCopy), /missing or foreign source lineage/i);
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

test('createApplicationBackup fails closed when an output artifact blob is mutated with the same size after transfer hashing and before verification', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-same-size-blob-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await mkdir(dataRoot, { mode: 0o700 });
  const { project } = await workspace(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic source payload bytes') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();

  const targetRelPath = `artifacts-v1/objects/source/${source.artifactId}.blob`;
  let mutated = false;
  let sameSize = false;

  await assert.rejects(
    createApplicationBackup(dataRoot, bundle, {
      onFileHashed: (event) => {
        if (event.phase === 'transfer' && event.path === targetRelPath && !mutated) {
          const copiedPath = path.join(bundle, 'payload', ...event.path.split('/'));
          const original = readFileSync(copiedPath);
          const tampered = Buffer.from(original);
          tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
          sameSize = tampered.length === original.length;
          writeFileSync(copiedPath, tampered, { mode: 0o600 });
          mutated = true;
        }
      },
    }),
    /Artifact backup failed integrity or orphan checks/i,
  );

  assert.equal(mutated, true);
  assert.equal(sameSize, true);
  await assert.rejects(lstat(path.join(bundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
});

test('createApplicationBackup fails closed on same-size post-transfer mutation across project blobs, manifests, and native job data', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-same-size-all-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const { repository, project } = await workspace(dataRoot);
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const sourceFile = await repository.ingestBuffer(project.projectId, 'same-size.docx', docx, false);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic source bytes') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const job = await jobs.create({
    projectId: project.projectId, idempotencyKey: 'same-size-job', requestDigest: hash('a'),
    mode: 'inspect', documentId: 'synthetic-doc', sourceArtifactId: source.artifactId, sourceSha256: source.sha256,
    issuePlanId: 'synthetic-plan', issuePlanVersion: 1,
  });
  await jobs.transition(job.jobId, 'running');
  await jobs.transition(job.jobId, 'succeeded');

  const cases: Array<{ name: string; relPath: string; mutate: (original: Buffer) => Buffer; expectedError: RegExp }> = [
    {
      name: 'project-blob',
      relPath: `projects-v1/source-bytes/${sourceFile.file.fileId}.blob`,
      mutate: (original) => {
        const tampered = Buffer.from(original);
        tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
        return tampered;
      },
      expectedError: /Persisted source integrity check failed/i,
    },
    {
      name: 'workspace-manifest',
      relPath: 'projects-v1/workspace-v1.json',
      mutate: (original) => {
        const text = original.toString('utf8');
        assert.ok(text.includes('"Synthetic"'));
        return Buffer.from(text.replace('"Synthetic"', '"Synthetik"'), 'utf8');
      },
      expectedError: /Persisted workspace manifest integrity check failed/i,
    },
    {
      name: 'artifact-manifest',
      relPath: 'artifacts-v1/artifact-manifest-v1.json',
      mutate: (original) => {
        const text = original.toString('utf8');
        const idx = text.lastIndexOf('}');
        assert.ok(idx > 0);
        // Replace a harmless character inside a JSON string? Or flip a byte in createdAt?
        // Replace the trailing millisecond digit in createdAt (keeps valid ISO datetime and exact byte length).
        const replaced = text.replace(/(\d)Z"/, (_m, digit: string) => `${digit === '0' ? '1' : '0'}Z"`);
        assert.notEqual(replaced, text);
        return Buffer.from(replaced, 'utf8');
      },
      expectedError: /Artifact backup manifest integrity check failed/i,
    },
    {
      name: 'native-jobs-journal',
      relPath: 'native-jobs-v1/jobs.journal',
      mutate: (original) => {
        const text = original.toString('utf8');
        assert.ok(text.includes('synthetic-doc'));
        return Buffer.from(text.replace('synthetic-doc', 'synthetik-doc'), 'utf8');
      },
      expectedError: /Native job backup integrity check failed/i,
    },
  ];

  for (const testCase of cases) {
    const bundle = path.join(root, `bundle-${testCase.name}`);
    let mutated = false;
    await assert.rejects(
      createApplicationBackup(dataRoot, bundle, {
        onFileHashed: (event) => {
          if (event.phase === 'transfer' && event.path === testCase.relPath && !mutated) {
            const copiedPath = path.join(bundle, 'payload', ...event.path.split('/'));
            const original = readFileSync(copiedPath);
            const tampered = testCase.mutate(original);
            assert.equal(tampered.length, original.length, `expected same-size mutation for ${testCase.name}`);
            assert.notEqual(Buffer.compare(tampered, original), 0, `expected content change for ${testCase.name}`);
            writeFileSync(copiedPath, tampered, { mode: 0o600 });
            mutated = true;
          }
        },
      }),
      testCase.expectedError,
    );
    assert.equal(mutated, true, `expected mutation hook to run for ${testCase.name}`);
    await assert.rejects(lstat(path.join(bundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
  }
});

test('createApplicationBackup fails closed on same-size post-verification mutation before manifest publication across all payload file categories', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-post-verify-mutation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const { repository, project } = await workspace(dataRoot);
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const sourceFile = await repository.ingestBuffer(project.projectId, 'post-verify.docx', docx, false);

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic post-verify source blob') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const job = await jobs.create({
    projectId: project.projectId, idempotencyKey: 'post-verify-job', requestDigest: hash('a'),
    mode: 'inspect', documentId: 'synthetic-doc', sourceArtifactId: source.artifactId, sourceSha256: source.sha256,
    issuePlanId: 'synthetic-plan', issuePlanVersion: 1,
  });
  const derivative = await artifacts.putDerivative({
    projectId: project.projectId, sourceArtifactId: source.artifactId, jobId: job.jobId,
    bytes: Buffer.from('synthetic post-verify derivative blob'),
  });
  const report = await artifacts.putReport({
    projectId: project.projectId, sourceArtifactId: source.artifactId, jobId: job.jobId,
    bytes: Buffer.from('synthetic post-verify report blob'),
  });
  await jobs.transition(job.jobId, 'running');
  await jobs.transition(job.jobId, 'succeeded', { resultArtifactIds: [derivative.artifactId] });
  const existingRecoveryTail = 'jobs.recovery-tail.aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  await writeFile(path.join(dataRoot, 'native-jobs-v1', existingRecoveryTail), Buffer.from('existing recovery sidecar'), { mode: 0o600 });

  const flipFirstByte = (original: Buffer): Buffer => {
    const tampered = Buffer.from(original);
    tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
    return tampered;
  };

  const cases: Array<{ name: string; relPath: string; mutate: (original: Buffer) => Buffer; expectedError: RegExp }> = [
    { name: 'project-source-blob', relPath: `projects-v1/source-bytes/${sourceFile.file.fileId}.blob`, mutate: flipFirstByte, expectedError: /final pre-publication integrity check failed/i },
    { name: 'artifact-source-blob', relPath: `artifacts-v1/objects/source/${source.artifactId}.blob`, mutate: flipFirstByte, expectedError: /final pre-publication integrity check failed/i },
    { name: 'artifact-derivative-blob', relPath: `artifacts-v1/objects/derivative/${derivative.artifactId}.blob`, mutate: flipFirstByte, expectedError: /final pre-publication integrity check failed/i },
    { name: 'artifact-report-blob', relPath: `artifacts-v1/objects/report/${report.artifactId}.blob`, mutate: flipFirstByte, expectedError: /final pre-publication integrity check failed/i },
    {
      name: 'workspace-manifest',
      relPath: 'projects-v1/workspace-v1.json',
      mutate: (original) => Buffer.from(original.toString('utf8').replace('"Synthetic"', '"Synthetik"'), 'utf8'),
      expectedError: /final pre-publication integrity check failed/i,
    },
    {
      name: 'artifact-manifest',
      relPath: 'artifacts-v1/artifact-manifest-v1.json',
      mutate: (original) => {
        const text = original.toString('utf8');
        const replaced = text.replace(/(\d)Z"/, (_m, digit: string) => `${digit === '0' ? '1' : '0'}Z"`);
        assert.notEqual(replaced, text);
        return Buffer.from(replaced, 'utf8');
      },
      expectedError: /final pre-publication integrity check failed/i,
    },
    {
      name: 'native-jobs-journal',
      relPath: 'native-jobs-v1/jobs.journal',
      mutate: (original) => Buffer.from(original.toString('utf8').replace('synthetic-doc', 'synthetik-doc'), 'utf8'),
      expectedError: /Native job journal.*digest mismatch|final pre-publication integrity check failed/i,
    },
    {
      name: 'native-jobs-recovery-tail',
      relPath: `native-jobs-v1/${existingRecoveryTail}`,
      mutate: flipFirstByte,
      expectedError: /final pre-publication integrity check failed/i,
    },
  ];

  for (const testCase of cases) {
    const bundle = path.join(root, `bundle-${testCase.name}`);
    let mutated = false;
    let sameSize = false;
    await assert.rejects(
      createApplicationBackup(dataRoot, bundle, {
        onFileHashed: (event) => {
          if (event.phase === 'verify' && event.path === testCase.relPath && !mutated) {
            const copiedPath = path.join(bundle, 'payload', ...event.path.split('/'));
            const original = readFileSync(copiedPath);
            const tampered = testCase.mutate(original);
            sameSize = tampered.length === original.length;
            assert.equal(sameSize, true, `expected same-size mutation for ${testCase.name}`);
            assert.notEqual(Buffer.compare(tampered, original), 0, `expected content change for ${testCase.name}`);
            writeFileSync(copiedPath, tampered, { mode: 0o600 });
            mutated = true;
          }
        },
      }),
      testCase.expectedError,
    );
    assert.equal(mutated, true, `expected verify mutation hook to run for ${testCase.name}`);
    assert.equal(sameSize, true);
    await assert.rejects(lstat(path.join(bundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
  }
});

test('createApplicationBackup fails closed on same-size post-delta-rehash mutation of normalized and newly added files', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-post-delta-mutation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const { project } = await workspace(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('delta source bytes') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  await jobs.create({
    projectId: project.projectId, idempotencyKey: 'delta-queued', requestDigest: hash('a'),
    mode: 'inspect', documentId: 'synthetic-doc', sourceArtifactId: source.artifactId, sourceSha256: source.sha256,
    issuePlanId: 'synthetic-plan', issuePlanVersion: 1,
  });
  const doneJob = await jobs.create({
    projectId: project.projectId, idempotencyKey: 'delta-done', requestDigest: hash('b'),
    mode: 'inspect', documentId: 'synthetic-doc', sourceArtifactId: source.artifactId, sourceSha256: source.sha256,
    issuePlanId: 'synthetic-plan', issuePlanVersion: 1,
  });
  const derivative = await artifacts.putDerivative({
    projectId: project.projectId, sourceArtifactId: source.artifactId, jobId: doneJob.jobId,
    bytes: Buffer.from('delta derivative bytes'),
  });
  await jobs.transition(doneJob.jobId, 'running');
  await jobs.transition(doneJob.jobId, 'succeeded', { resultArtifactIds: [derivative.artifactId] });
  await artifacts.recordMaterialization({
    materializationId: 'mat_12345678-1234-1234-1234-123456789012',
    projectId: project.projectId, sourceArtifactId: source.artifactId, derivativeArtifactId: derivative.artifactId,
    jobId: doneJob.jobId, fileName: '12345678-1234-1234-1234-123456789012.idml', format: 'idml',
    sourceSha256: source.sha256, sha256: derivative.sha256, sizeBytes: derivative.sizeBytes,
    device: 1, inode: 1, linkCount: 1, createdAt: new Date().toISOString(), state: 'ready', cleanupEligible: false,
  });
  const journalPath = path.join(dataRoot, 'native-jobs-v1', 'jobs.journal');
  await writeFile(journalPath, Buffer.concat([await readFile(journalPath), Buffer.from('{"torn":true')]), { mode: 0o600 });

  const targets: Array<{ name: string; matches: (relPath: string) => boolean }> = [
    { name: 'normalized-artifact-manifest', matches: (p) => p === 'artifacts-v1/artifact-manifest-v1.json' },
    { name: 'normalized-jobs-journal', matches: (p) => p === 'native-jobs-v1/jobs.journal' },
    { name: 'added-recovery-tail', matches: (p) => p.startsWith('native-jobs-v1/jobs.recovery-tail.') },
  ];

  for (const target of targets) {
    const bundle = path.join(root, `bundle-${target.name}`);
    let mutated = false;
    await assert.rejects(
      createApplicationBackup(dataRoot, bundle, {
        onFileHashed: (event) => {
          if (event.phase === 'delta-rehash' && target.matches(event.path) && !mutated) {
            const copiedPath = path.join(bundle, 'payload', ...event.path.split('/'));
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
    assert.equal(mutated, true, `expected delta-rehash mutation hook to run for ${target.name}`);
    await assert.rejects(lstat(path.join(bundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
  }
});

test('createApplicationBackup fails closed on post-verification filename, inode, symlink, and hardlink replacement', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-fs-replace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const { repository, project } = await workspace(dataRoot);
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const sourceFile = await repository.ingestBuffer(project.projectId, 'replace-test.docx', docx, false);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic replace source') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();

  const targetRelPath = `projects-v1/source-bytes/${sourceFile.file.fileId}.blob`;

  // 1. Atomic inode replacement with modified same-size bytes (rename over path)
  {
    const bundle = path.join(root, 'bundle-inode-modified');
    let replaced = false;
    await assert.rejects(
      createApplicationBackup(dataRoot, bundle, {
        onFileHashed: (event) => {
          if (event.phase === 'verify' && event.path === targetRelPath && !replaced) {
            const copiedPath = path.join(bundle, 'payload', ...event.path.split('/'));
            const original = readFileSync(copiedPath);
            const tampered = Buffer.from(original);
            tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
            const replacement = path.join(root, 'inode-modified.tmp');
            writeFileSync(replacement, tampered, { mode: 0o600 });
            renameSync(replacement, copiedPath);
            replaced = true;
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    assert.equal(replaced, true);
    await assert.rejects(lstat(path.join(bundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
  }

  // 2. Atomic inode replacement with identical bytes (rename over path changes inode)
  {
    const bundle = path.join(root, 'bundle-inode-identical');
    let replaced = false;
    await assert.rejects(
      createApplicationBackup(dataRoot, bundle, {
        onFileHashed: (event) => {
          if (event.phase === 'verify' && event.path === targetRelPath && !replaced) {
            const copiedPath = path.join(bundle, 'payload', ...event.path.split('/'));
            const original = readFileSync(copiedPath);
            const replacement = path.join(root, 'inode-identical.tmp');
            writeFileSync(replacement, original, { mode: 0o600 });
            renameSync(replacement, copiedPath);
            replaced = true;
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    assert.equal(replaced, true);
    await assert.rejects(lstat(path.join(bundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
  }

  // 3. Symlink replacement pointing to an external file with identical bytes
  {
    const bundle = path.join(root, 'bundle-symlink-replace');
    const outside = path.join(root, 'outside-identical.blob');
    let replaced = false;
    await assert.rejects(
      createApplicationBackup(dataRoot, bundle, {
        onFileHashed: (event) => {
          if (event.phase === 'verify' && event.path === targetRelPath && !replaced) {
            const copiedPath = path.join(bundle, 'payload', ...event.path.split('/'));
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
    await assert.rejects(lstat(path.join(bundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
  }

  // 4. Hardlink replacement (nlink === 2) with identical bytes
  {
    const bundle = path.join(root, 'bundle-hardlink-replace');
    const outsideHardlink = path.join(root, 'outside-hardlink.blob');
    let replaced = false;
    await assert.rejects(
      createApplicationBackup(dataRoot, bundle, {
        onFileHashed: (event) => {
          if (event.phase === 'verify' && event.path === targetRelPath && !replaced) {
            const copiedPath = path.join(bundle, 'payload', ...event.path.split('/'));
            writeFileSync(outsideHardlink, readFileSync(copiedPath), { mode: 0o600 });
            unlinkSync(copiedPath);
            linkSync(outsideHardlink, copiedPath);
            replaced = true;
          }
        },
      }),
      /unsafe|hard.?link|final pre-publication integrity check failed/i,
    );
    assert.equal(replaced, true);
    await assert.rejects(lstat(path.join(bundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
  }

  // 5. Filename replacement (rename target file to another filename under source-bytes)
  {
    const bundle = path.join(root, 'bundle-filename-replace');
    let replaced = false;
    await assert.rejects(
      createApplicationBackup(dataRoot, bundle, {
        onFileHashed: (event) => {
          if (event.phase === 'verify' && event.path === targetRelPath && !replaced) {
            const copiedPath = path.join(bundle, 'payload', ...event.path.split('/'));
            const renamedPath = path.join(path.dirname(copiedPath), 'file-deadbeef.blob');
            renameSync(copiedPath, renamedPath);
            replaced = true;
          }
        },
      }),
      /untracked|changed unexpectedly|final pre-publication integrity check failed/i,
    );
    assert.equal(replaced, true);
    await assert.rejects(lstat(path.join(bundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
  }
});

test('createApplicationBackup and restoreApplicationBackup stream multi-chunk non-aligned payloads accurately and fail closed on mid-stream byte limits', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-multichunk-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const restored = path.join(root, 'restored');
  await mkdir(dataRoot, { mode: 0o700 });
  const { project } = await workspace(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  // 2 full 64 KiB chunks + 137-byte partial trailing chunk exercises multi-chunk streaming and partial final reads/writes.
  const multiChunkBytes = Buffer.alloc(STREAM_CHUNK_BYTES * 2 + 137);
  for (let i = 0; i < multiChunkBytes.length; i += 1) {
    multiChunkBytes[i] = (i * 31 + 7) & 0xff;
  }
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: multiChunkBytes });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();

  const backup = await createApplicationBackup(dataRoot, bundle);
  const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as {
    files: Array<{ path: string; sizeBytes: number; sha256: string }>;
  };
  const blobEntry = manifest.files.find((entry) => entry.path === `artifacts-v1/objects/source/${source.artifactId}.blob`);
  assert.ok(blobEntry);
  assert.equal(blobEntry.sizeBytes, multiChunkBytes.length);
  assert.equal(blobEntry.sha256, createHash('sha256').update(multiChunkBytes).digest('hex'));

  await restoreApplicationBackup(bundle, restored);
  const restoredArtifacts = new LocalArtifactStore(path.join(restored, 'artifacts-v1'));
  await restoredArtifacts.load();
  assert.deepEqual(await restoredArtifacts.read(source.artifactId), multiChunkBytes);

  // Mid-stream byte limit failure leaves no completion manifest and cannot be restored.
  const boundedBundle = path.join(root, 'bundle-bounded');
  await assert.rejects(
    createApplicationBackup(dataRoot, boundedBundle, { maxBytes: STREAM_CHUNK_BYTES + 1024 }),
    /limit/i,
  );
  await assert.rejects(lstat(path.join(boundedBundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
  await assert.rejects(restoreApplicationBackup(boundedBundle, path.join(root, 'restore-bounded')), /manifest|incomplete|unsafe/i);
});

test('application backup and restore support unsupported INDD, rejected uploads, retained legacy blobs, issuePlanTransitions, and designDnaStates', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-contract-parity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const restored = path.join(root, 'restored');
  await mkdir(dataRoot, { mode: 0o700 });

  const { repository, project } = await workspace(dataRoot);
  const idml = await buildSyntheticIdmlBuffer('minimal-valid');
  const docx = await buildSyntheticDocxBuffer('simple-article');
  await repository.ingestBuffer(project.projectId, 'issue.idml', idml, false);
  const docxIngest = await repository.ingestBuffer(project.projectId, 'article.docx', docx, false);
  const inddBytes = Buffer.from('synthetic-app-indd-binary');
  const inddIngest = await repository.ingestBuffer(project.projectId, 'layout.indd', inddBytes, false);
  assert.equal(inddIngest.file.status, 'unsupported');

  const malformedIdmlBytes = Buffer.from('malformed-app-idml');
  await assert.rejects(repository.ingestBuffer(project.projectId, 'bad.idml', malformedIdmlBytes, false));
  const malformedDocxBytes = Buffer.from('malformed-app-docx');
  await assert.rejects(repository.ingestBuffer(project.projectId, 'bad.docx', malformedDocxBytes, false));

  const rejectedDocx = repository.getWorkspaceSnapshot(project.projectId)!.files.find(
    (file) => file.status === 'rejected' && file.kind === 'docx',
  )!;
  const rejectedIdml = repository.getWorkspaceSnapshot(project.projectId)!.files.find(
    (file) => file.status === 'rejected' && file.kind === 'idml',
  )!;

  const initialPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const nextPlan = {
    ...initialPlan,
    version: initialPlan.version + 1,
    articles: [{
      articleId: docxIngest.article!.articleId,
      position: 1,
      sectionId: 'sec-app-parity',
      sectionLabel: 'App Parity Section',
      archetypeCandidates: ['unassigned'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
      bindingStatus: 'unassigned' as const,
      locked: false,
      reviewRequired: true,
    }],
    sectionConstraints: [{ sectionId: 'sec-app-parity', sectionLabel: 'App Parity Section', locked: false, orderIndex: 0 }],
  };
  repository.saveIssuePlan(nextPlan, {
    transitionId: 'app-trans-1',
    planId: nextPlan.planId,
    projectId: project.projectId,
    priorVersion: initialPlan.version,
    nextVersion: nextPlan.version,
    transitionType: 'reassign-membership',
    affectedSectionIds: ['sec-app-parity'],
    reason: 'App backup parity check',
    recordedAt: new Date().toISOString(),
  });
  assert.ok(repository.getDesignDnaSummary(project.projectId));

  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  await releaseWorkspace(dataRoot);

  // Add an optional retained legacy .blob for the rejected DOCX only; leave INDD and rejected IDML blobless.
  const retainedLegacyPath = path.join(dataRoot, 'projects-v1', 'source-bytes', `${rejectedDocx.fileId}.blob`);
  await writeFile(retainedLegacyPath, malformedDocxBytes, { mode: 0o600 });

  const backup = await createApplicationBackup(dataRoot, bundle);
  const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as {
    files: Array<{ path: string }>;
  };
  assert.equal(manifest.files.some((item) => item.path === `projects-v1/source-bytes/${inddIngest.file.fileId}.blob`), false);
  assert.equal(manifest.files.some((item) => item.path === `projects-v1/source-bytes/${rejectedIdml.fileId}.blob`), false);
  assert.equal(manifest.files.some((item) => item.path === `projects-v1/source-bytes/${rejectedDocx.fileId}.blob`), true);

  const dryRunEvents: RepositoryDryRunResult[] = [];
  await restoreApplicationBackup(bundle, restored, {
    onRepositoryDryRun: (result) => dryRunEvents.push(result),
  });
  assert.equal(dryRunEvents.length, 1);
  assert.equal(dryRunEvents[0]!.executed, true);
  const restoredRepo = await createLeasedTestProjectRepository(restored);
  await restoredRepo.ensureInitialized();
  const snapshot = restoredRepo.getWorkspaceSnapshot(project.projectId)!;
  assert.equal(snapshot.files.find((f) => f.fileId === inddIngest.file.fileId)?.status, 'unsupported');
  assert.equal(snapshot.files.filter((f) => f.status === 'rejected').length, 2);
  assert.equal(restoredRepo.listIssuePlanTransitions(nextPlan.planId)[0]?.transitionId, 'app-trans-1');
  assert.ok(restoredRepo.getDesignDnaSummary(project.projectId));
  assert.deepEqual(
    await readFile(path.join(restored, 'projects-v1', 'source-bytes', `${rejectedDocx.fileId}.blob`)),
    malformedDocxBytes,
  );
  await releaseLeasedTestProjectRepository(restoredRepo);

  // Restore above maxDryRunBlobBytes skips dry-run without failing.
  const skippedEvents: RepositoryDryRunResult[] = [];
  await restoreApplicationBackup(bundle, path.join(root, 'restored-over-threshold'), {
    maxDryRunBlobBytes: 1,
    onRepositoryDryRun: (result) => skippedEvents.push(result),
  });
  assert.equal(skippedEvents.length, 1);
  assert.equal(skippedEvents[0]!.executed, false);
  assert.equal(skippedEvents[0]!.skippedReason, 'blob-bytes-exceed-threshold');

  // Tampering the retained legacy blob inside the bundle (even with updated application manifest) must fail restore.
  const tamperedBundle = path.join(root, 'bundle-tampered-legacy');
  await cp(bundle, tamperedBundle, { recursive: true });
  await chmod(tamperedBundle, 0o700);
  const tamperedBlobRelPath = `projects-v1/source-bytes/${rejectedDocx.fileId}.blob`;
  const tamperedBlobBytes = Buffer.from(malformedDocxBytes);
  tamperedBlobBytes[0] = (tamperedBlobBytes[0]! ^ 0xff) & 0xff;
  await writeFile(path.join(tamperedBundle, 'payload', ...tamperedBlobRelPath.split('/')), tamperedBlobBytes, { mode: 0o600 });
  await updateApplicationBackupFileEntry(tamperedBundle, tamperedBlobRelPath, tamperedBlobBytes);
  const tamperedTarget = path.join(root, 'restored-tampered-legacy');
  await assert.rejects(restoreApplicationBackup(tamperedBundle, tamperedTarget), /Persisted source integrity check failed/i);
  await assertRestoreFailureLeavesNoResidue(root, tamperedTarget);

  // Tampering the retained legacy blob in source dataRoot must fail createApplicationBackup.
  await writeFile(retainedLegacyPath, tamperedBlobBytes, { mode: 0o600 });
  const failedBundle = path.join(root, 'bundle-failed-legacy');
  await assert.rejects(createApplicationBackup(dataRoot, failedBundle), /Persisted source integrity check failed/i);
  await assert.rejects(lstat(path.join(failedBundle, 'application-backup-manifest-v1.json')), { code: 'ENOENT' });
});

test('application restore rejects corrupt issuePlanTransitions and designDnaStates before publication', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-corrupt-dna-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await mkdir(dataRoot, { mode: 0o700 });

  const { repository, project } = await workspace(dataRoot);
  const secondProject = repository.createProject({ name: 'Second Project', publicationTitle: 'Second Journal' });
  const idml = await buildSyntheticIdmlBuffer('minimal-valid');
  const docx = await buildSyntheticDocxBuffer('simple-article');
  await repository.ingestBuffer(project.projectId, 'issue.idml', idml, false);
  const docxIngest = await repository.ingestBuffer(project.projectId, 'article.docx', docx, false);
  const planA = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const planB = repository.getWorkspaceSnapshot(secondProject.projectId)!.issuePlans[0]!;
  repository.saveIssuePlan(
    {
      ...planA,
      version: planA.version + 1,
      articles: [{
        articleId: docxIngest.article!.articleId,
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
      transitionId: 'app-corrupt-trans-1',
      planId: planA.planId,
      projectId: project.projectId,
      priorVersion: planA.version,
      nextVersion: planA.version + 1,
      transitionType: 'reassign-membership',
      affectedSectionIds: ['sec-dna'],
      reason: 'Initial valid transition',
      recordedAt: new Date().toISOString(),
    },
  );
  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  await releaseWorkspace(dataRoot);

  await createApplicationBackup(dataRoot, bundle);

  const cloneBundleWithMutatedWorkspace = async (
    name: string,
    mutate: (raw: Record<string, unknown>) => void,
  ): Promise<string> => {
    const dest = path.join(root, name);
    await cp(bundle, dest, { recursive: true });
    await chmod(dest, 0o700);
    const workspaceRelPath = 'projects-v1/workspace-v1.json';
    const workspacePath = path.join(dest, 'payload', ...workspaceRelPath.split('/'));
    const raw = JSON.parse(await readFile(workspacePath, 'utf8')) as Record<string, unknown>;
    mutate(raw);
    const mutatedBytes = Buffer.from(JSON.stringify(raw));
    await writeFile(workspacePath, mutatedBytes, { mode: 0o600 });
    await updateApplicationBackupFileEntry(dest, workspaceRelPath, mutatedBytes);
    return dest;
  };

  // 1. Cross-project issuePlanTransitions plan reference
  {
    const badBundle = await cloneBundleWithMutatedWorkspace('bundle-bad-transition', (raw) => {
      const transitions = raw.issuePlanTransitions as Array<{ planId: string }>;
      transitions[0]!.planId = planB.planId;
    });
    const target = path.join(root, 'restore-bad-transition');
    await assert.rejects(restoreApplicationBackup(badBundle, target), /transition reference is invalid/i);
    await assertRestoreFailureLeavesNoResidue(root, target);
  }

  // 2. Duplicate Design DNA project key
  {
    const badBundle = await cloneBundleWithMutatedWorkspace('bundle-dup-dna', (raw) => {
      const states = raw.designDnaStates as Array<[string, unknown]>;
      states.push(states[0]!);
    });
    const target = path.join(root, 'restore-dup-dna');
    await assert.rejects(restoreApplicationBackup(badBundle, target), /duplicate project key/i);
    await assertRestoreFailureLeavesNoResidue(root, target);
  }

  // 3. Design DNA publication mismatch
  {
    const badBundle = await cloneBundleWithMutatedWorkspace('bundle-bad-dna-pub', (raw) => {
      const states = raw.designDnaStates as Array<[string, { library: { publicationName: string } }]>;
      states[0]![1].library.publicationName = 'Corrupt Publication';
    });
    const target = path.join(root, 'restore-bad-dna-pub');
    await assert.rejects(restoreApplicationBackup(badBundle, target), /PERSISTED_DESIGN_DNA_PUBLICATION_MISMATCH/i);
    await assertRestoreFailureLeavesNoResidue(root, target);
  }
});

test('application restore succeeds when all workspace files are blobless unsupported/rejected records', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-only-blobless-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const restored = path.join(root, 'restored');
  await mkdir(dataRoot, { mode: 0o700 });

  const { repository, project } = await workspace(dataRoot);
  const unsupported = await repository.ingestBuffer(project.projectId, 'only.indd', Buffer.from('indd-only'), false);
  assert.equal(unsupported.file.status, 'unsupported');
  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  await releaseWorkspace(dataRoot);

  // Strip seeded sample files and blobs to simulate a workspace whose only file record is blobless.
  const wsPath = path.join(dataRoot, 'projects-v1', 'workspace-v1.json');
  const ws = JSON.parse(await readFile(wsPath, 'utf8')) as {
    projects: Array<{ projectId: string }>;
    files: Array<{ fileId: string }>;
    idmlReports: unknown[];
    articles: unknown[];
    issuePlans: unknown[];
    designProfiles: unknown[];
    issueCompositions: unknown[];
    designDnaStates?: unknown[];
  };
  ws.projects = ws.projects.filter((p) => p.projectId === project.projectId);
  ws.files = ws.files.filter((f) => f.fileId === unsupported.file.fileId);
  ws.idmlReports = [];
  ws.articles = [];
  ws.issuePlans = [];
  ws.designProfiles = [];
  ws.issueCompositions = [];
  ws.designDnaStates = [];
  await writeFile(wsPath, JSON.stringify(ws), { mode: 0o600 });
  const sourceDir = path.join(dataRoot, 'projects-v1', 'source-bytes');
  await rm(sourceDir, { recursive: true });

  const readOnlyVerification = await verifyProjectStore(path.join(dataRoot, 'projects-v1'), { dryRunRepositoryLoad: true });
  assert.equal(readOnlyVerification.verifiedBlobTotalBytes, 0);
  assert.deepEqual(readOnlyVerification.dryRun, {
    executed: false,
    skippedReason: 'source-bytes-directory-missing',
    totalBlobBytes: 0,
    maxBlobBytes: 64 * 1024 * 1024,
  });
  await assert.rejects(lstat(sourceDir), { code: 'ENOENT' });
  await assert.rejects(
    verifyProjectStore(path.join(dataRoot, 'projects-v1'), {
      verifiedDigests: new Map([[`source-bytes/${unsupported.file.fileId}.blob`, {
        sizeBytes: 9,
        sha256: 'a'.repeat(64),
      }]]),
      dryRunRepositoryLoad: true,
    }),
    /Persisted source integrity check failed/i,
  );

  await createApplicationBackup(dataRoot, bundle);
  const restoreResult = await restoreApplicationBackup(bundle, restored);
  assert.equal(restoreResult.projectStoreVerification?.repositoryDryRun.executed, true);
  assert.ok((await lstat(path.join(restored, 'projects-v1', 'source-bytes'))).isDirectory());
  const reopened = await createLeasedTestProjectRepository(restored);
  await reopened.ensureInitialized();
  assert.equal(reopened.getFile(unsupported.file.fileId)?.status, 'unsupported');
  await releaseLeasedTestProjectRepository(reopened);
});

test('restored approval marker accepts enriched fingerprints and rejects malformed optional fields', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-restore-marker-enriched-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = path.join(root, 'application-restore-state-v1.json');
  const approvalStoreId = '22222222-2222-4222-8222-222222222222';
  await writeFile(marker, JSON.stringify({
    schemaVersion: 1,
    format: 'folioweave-restore-state-v1',
    approvalStoreId,
    authorizationResetRequired: true,
    restoredAt: '2026-12-31T00:00:00.000Z',
    priorApprovalKeySha256: 'a'.repeat(64),
    priorAuthorityGeneration: '33333333-3333-4333-8333-333333333333',
  }), { mode: 0o600 });
  assert.equal(
    resolveApprovalStorePath(root, path.join(root, '..', 'old-approvals.json')),
    path.join(root, `approval-records-restored-${approvalStoreId}.json`),
  );

  await rm(marker);
  await writeFile(marker, JSON.stringify({
    schemaVersion: 1,
    format: 'folioweave-restore-state-v1',
    approvalStoreId,
    authorizationResetRequired: true,
    priorApprovalKeySha256: 'not-a-sha256',
  }), { mode: 0o600 });
  assert.throws(() => resolveApprovalStorePath(root, path.join(root, '..', 'old-approvals.json')), /marker is invalid/i);
});

test('restoreApplicationBackup fails closed on post-verification mutation, inode swap, symlink/hardlink replacement, and untracked files', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-restore-seal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await mkdir(dataRoot, { mode: 0o700 });

  const { repository, project } = await workspace(dataRoot);
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const sourceFile = await repository.ingestBuffer(project.projectId, 'restore-seal.docx', docx, false);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic restore seal artifact') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  await createApplicationBackup(dataRoot, bundle);

  const targetRelPath = `projects-v1/source-bytes/${sourceFile.file.fileId}.blob`;
  const findStaged = (parentDir: string, base: string): string => {
    const entry = readdirSync(parentDir).find((name) => name.startsWith(`.${base}.restore-`));
    assert.ok(entry, `expected staged directory for ${base}`);
    return path.join(parentDir, entry);
  };

  // 1. Same-size content mutation after verification & dry-run
  {
    const target = path.join(root, 'restore-mutate');
    let mutated = false;
    await assert.rejects(
      restoreApplicationBackup(bundle, target, {
        onRepositoryDryRun: () => {
          if (!mutated) {
            const staged = findStaged(root, 'restore-mutate');
            const stagedFile = path.join(staged, ...targetRelPath.split('/'));
            const tampered = Buffer.from(readFileSync(stagedFile));
            tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
            writeFileSync(stagedFile, tampered, { mode: 0o600 });
            mutated = true;
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    assert.equal(mutated, true);
    await assertRestoreFailureLeavesNoResidue(root, target);
  }

  // 2. Atomic inode swap with identical bytes
  {
    const target = path.join(root, 'restore-inode');
    let swapped = false;
    await assert.rejects(
      restoreApplicationBackup(bundle, target, {
        onRepositoryDryRun: () => {
          if (!swapped) {
            const staged = findStaged(root, 'restore-inode');
            const stagedFile = path.join(staged, ...targetRelPath.split('/'));
            const replacement = path.join(root, 'app-restore-inode.tmp');
            writeFileSync(replacement, readFileSync(stagedFile), { mode: 0o600 });
            renameSync(replacement, stagedFile);
            swapped = true;
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    assert.equal(swapped, true);
    await assertRestoreFailureLeavesNoResidue(root, target);
  }

  // 3. Symlink replacement with identical bytes
  {
    const target = path.join(root, 'restore-symlink');
    const outside = path.join(root, 'app-restore-outside.blob');
    let replaced = false;
    await assert.rejects(
      restoreApplicationBackup(bundle, target, {
        onRepositoryDryRun: () => {
          if (!replaced) {
            const staged = findStaged(root, 'restore-symlink');
            const stagedFile = path.join(staged, ...targetRelPath.split('/'));
            writeFileSync(outside, readFileSync(stagedFile), { mode: 0o600 });
            unlinkSync(stagedFile);
            symlinkSync(outside, stagedFile);
            replaced = true;
          }
        },
      }),
      /unsafe|symlink|final pre-publication integrity check failed/i,
    );
    assert.equal(replaced, true);
    await assertRestoreFailureLeavesNoResidue(root, target);
  }

  // 4. Hardlink replacement (nlink === 2) with identical bytes
  {
    const target = path.join(root, 'restore-hardlink');
    const outside = path.join(root, 'app-restore-hardlink.blob');
    let replaced = false;
    await assert.rejects(
      restoreApplicationBackup(bundle, target, {
        onRepositoryDryRun: () => {
          if (!replaced) {
            const staged = findStaged(root, 'restore-hardlink');
            const stagedFile = path.join(staged, ...targetRelPath.split('/'));
            writeFileSync(outside, readFileSync(stagedFile), { mode: 0o600 });
            unlinkSync(stagedFile);
            linkSync(outside, stagedFile);
            replaced = true;
          }
        },
      }),
      /unsafe|hard.?link|final pre-publication integrity check failed/i,
    );
    assert.equal(replaced, true);
    await assertRestoreFailureLeavesNoResidue(root, target);
  }

  // 5. Untracked file injected into staged root
  {
    const target = path.join(root, 'restore-untracked-root');
    let injected = false;
    await assert.rejects(
      restoreApplicationBackup(bundle, target, {
        onRepositoryDryRun: () => {
          if (!injected) {
            const staged = findStaged(root, 'restore-untracked-root');
            writeFileSync(path.join(staged, 'rogue-file.json'), '{}', { mode: 0o600 });
            injected = true;
          }
        },
      }),
      /unexpected or missing root entries|changed unexpectedly before publication|untracked/i,
    );
    assert.equal(injected, true);
    await assertRestoreFailureLeavesNoResidue(root, target);
  }
});

test('restoreApplicationBackup fails closed on normalization delta tampering after delta-rehash', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-restore-delta-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await mkdir(dataRoot, { mode: 0o700 });

  const { project } = await workspace(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('restore delta source') });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const job = await jobs.create({
    projectId: project.projectId, idempotencyKey: 'restore-delta-job', requestDigest: hash('c'),
    mode: 'inspect', documentId: 'synthetic-doc', sourceArtifactId: source.artifactId, sourceSha256: source.sha256,
    issuePlanId: 'synthetic-plan', issuePlanVersion: 1,
  });
  const derivative = await artifacts.putDerivative({
    projectId: project.projectId, sourceArtifactId: source.artifactId, jobId: job.jobId,
    bytes: Buffer.from('restore delta derivative'),
  });
  await jobs.transition(job.jobId, 'running');
  await jobs.transition(job.jobId, 'succeeded', { resultArtifactIds: [derivative.artifactId] });
  await createApplicationBackup(dataRoot, bundle);

  // Inject pre-normalization state into the backup payload and update its manifest so restore triggers normalization deltas.
  const artifactManifestRel = 'artifacts-v1/artifact-manifest-v1.json';
  const artifactManifestPath = path.join(bundle, 'payload', ...artifactManifestRel.split('/'));
  const rawManifest = JSON.parse(await readFile(artifactManifestPath, 'utf8')) as {
    schemaVersion: number;
    artifacts: Array<Record<string, unknown>>;
  };
  rawManifest.artifacts[0]!.materializations = [{ materializationId: 'mat_12345678-1234-1234-1234-123456789012' }];
  const denormalizedArtifactBytes = Buffer.from(JSON.stringify(rawManifest));
  await writeFile(artifactManifestPath, denormalizedArtifactBytes, { mode: 0o600 });
  await updateApplicationBackupFileEntry(bundle, artifactManifestRel, denormalizedArtifactBytes);

  const journalRel = 'native-jobs-v1/jobs.journal';
  const journalPath = path.join(bundle, 'payload', ...journalRel.split('/'));
  const tornJournalBytes = Buffer.concat([await readFile(journalPath), Buffer.from('{"torn":true')]);
  await writeFile(journalPath, tornJournalBytes, { mode: 0o600 });
  await updateApplicationBackupFileEntry(bundle, journalRel, tornJournalBytes);

  const findStaged = (base: string): string => {
    const entry = readdirSync(root).find((name) => name.startsWith(`.${base}.restore-`));
    assert.ok(entry, `expected staged directory for ${base}`);
    return path.join(root, entry);
  };

  const cases: Array<{ name: string; matches: (relPath: string) => boolean }> = [
    { name: 'delta-artifact-manifest', matches: (p) => p === artifactManifestRel },
    { name: 'delta-jobs-journal', matches: (p) => p === journalRel },
    { name: 'delta-recovery-tail', matches: (p) => p.startsWith('native-jobs-v1/jobs.recovery-tail.') },
  ];

  for (const testCase of cases) {
    const target = path.join(root, `restore-${testCase.name}`);
    let mutated = false;
    await assert.rejects(
      restoreApplicationBackup(bundle, target, {
        onFileHashed: (event) => {
          if (event.phase === 'delta-rehash' && testCase.matches(event.path) && !mutated) {
            const staged = findStaged(`restore-${testCase.name}`);
            const stagedFile = path.join(staged, ...event.path.split('/'));
            const tampered = Buffer.from(readFileSync(stagedFile));
            tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
            writeFileSync(stagedFile, tampered, { mode: 0o600 });
            mutated = true;
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    assert.equal(mutated, true, `expected delta-rehash hook to fire for ${testCase.name}`);
    await assertRestoreFailureLeavesNoResidue(root, target);
  }
});

test('restoreApplicationBackup seals application-restore-state-v1.json, rejects pre-rename collisions, and verifies post-rename root and marker identity', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'folioweave-app-restore-marker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await mkdir(dataRoot, { mode: 0o700 });

  await workspace(dataRoot);
  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  await createApplicationBackup(dataRoot, bundle);

  const findStaged = (parentDir: string, base: string): string => {
    const entry = readdirSync(parentDir).find((name) => name.startsWith(`.${base}.restore-`));
    assert.ok(entry, `expected staged directory for ${base}`);
    return path.join(parentDir, entry);
  };

  // 1. Removal of application-restore-state-v1.json before pre-publication seal fails closed
  {
    const target = path.join(root, 'restore-missing-marker');
    await assert.rejects(
      restoreApplicationBackup(bundle, target, {
        fault: (point) => {
          if (point === 'before-publish-staged-sync') {
            unlinkSync(path.join(findStaged(root, 'restore-missing-marker'), 'application-restore-state-v1.json'));
          }
        },
      }),
      /changed unexpectedly before publication|final pre-publication integrity check failed/i,
    );
    await assertRestoreFailureLeavesNoResidue(root, target);
  }

  // 2. Same-size tampering of application-restore-state-v1.json before pre-publication seal fails closed
  {
    const target = path.join(root, 'restore-tampered-marker');
    await assert.rejects(
      restoreApplicationBackup(bundle, target, {
        fault: (point) => {
          if (point === 'before-publish-staged-sync') {
            const markerPath = path.join(findStaged(root, 'restore-tampered-marker'), 'application-restore-state-v1.json');
            const original = readFileSync(markerPath, 'utf8');
            const tampered = original.replace('folioweave-restore-state-v1', 'folioweave-restore-state-v2');
            assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(original));
            writeFileSync(markerPath, tampered, { mode: 0o600 });
          }
        },
      }),
      /final pre-publication integrity check failed/i,
    );
    await assertRestoreFailureLeavesNoResidue(root, target);
  }

  // 3. Pre-rename empty directory collision at target does not overwrite existing target
  {
    const target = path.join(root, 'restore-collision');
    let createdIno = -1;
    await assert.rejects(
      restoreApplicationBackup(bundle, target, {
        fault: async (point) => {
          if (point === 'before-publish-rename') {
            await mkdir(target, { mode: 0o755 });
            await chmod(target, 0o755);
            createdIno = (await lstat(target)).ino;
          }
        },
      }),
      /changed or already exists/i,
    );
    const stat = await lstat(target);
    assert.equal(stat.ino, createdIno);
    assert.equal(stat.mode & 0o777, 0o755);
    assert.equal(readdirSync(root).some((name) => name.startsWith('.restore-collision.restore-')), false);
  }

  // 4. Post-rename root identity mismatch throws published=true error without deleting target
  {
    const target = path.join(root, 'restore-post-rename-root');
    const aside = path.join(root, 'restore-post-rename-aside');
    let caught: unknown;
    try {
      await restoreApplicationBackup(bundle, target, {
        fault: async (point) => {
          if (point === 'after-publish-rename-before-parent-sync') {
            renameSync(target, aside);
            await mkdir(target, { mode: 0o700 });
          }
        },
      });
      assert.fail('expected RestorePostPublishSyncError');
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof RestorePostPublishSyncError);
    assert.equal(caught.published, true);
    assert.match(caught.message, /post-rename verification failed/i);
    assert.ok((await lstat(target)).isDirectory());
  }

  // 5. Post-rename restore-marker tampering throws published=true error without deleting target
  {
    const target = path.join(root, 'restore-post-rename-marker');
    let caught: unknown;
    try {
      await restoreApplicationBackup(bundle, target, {
        fault: (point) => {
          if (point === 'after-publish-rename-before-parent-sync') {
            const markerPath = path.join(target, 'application-restore-state-v1.json');
            const tampered = Buffer.from(readFileSync(markerPath));
            tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
            writeFileSync(markerPath, tampered, { mode: 0o600 });
          }
        },
      });
      assert.fail('expected RestorePostPublishSyncError');
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof RestorePostPublishSyncError);
    assert.equal(caught.published, true);
    assert.match(caught.message, /post-rename verification failed/i);
    assert.ok((await lstat(target)).isDirectory());
  }
});

test('streaming draft backup accepts 0644 multi-chunk drafts, deduplicates identical stage blobs, and cleans up tampered or empty drafts', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'folioweave-stream-drafts-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await mkdir(dataRoot, { mode: 0o700 });

  const { repository, project } = await workspace(dataRoot);
  const { file: idmlFile } = await repository.ingestBuffer(
    project.projectId,
    'template.idml',
    await buildSyntheticIdmlBuffer('minimal-valid'),
    false,
  );
  await repository.ingestBuffer(project.projectId, 'text.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const plan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const recipe = Recipe.parse({
    requestKey: randomUUID(),
    nativeWordStructures: true,
    source: { kind: 'existing', projectId: project.projectId, planId: plan.planId, expectedVersion: plan.version },
    layout: { layoutFileId: idmlFile.fileId, layoutSha256: idmlFile.sha256 },
  });
  const fencePolicy = { mode: 'explicit-unfenced', reason: 'unit-test' } as const;
  const { runRef } = await saveRecipe(dataRoot, repository, recipe, fencePolicy);
  await releaseWorkspace(dataRoot);
  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();

  const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
  const runDir = path.join(dataRoot, '.local', 'artifacts', 'publishing', `run-${runRef.slice(0, 16)}`);
  const attempt1 = `${runRef.slice(0, 12)}-${randomUUID()}`;
  const attempt2 = `${runRef.slice(0, 12)}-${randomUUID()}`;

  const indd1Path = path.join(runDir, `derivative-${attempt1}.indd`);
  const pdf1Path = path.join(runDir, `proof-${attempt1}.pdf`);
  const png1Path = path.join(runDir, `proof-pages-${attempt1}`, 'page-001.png');
  const indd2Path = path.join(runDir, `revised-${attempt2}.indd`);
  const pdf2Path = path.join(runDir, `proof-${attempt2}.pdf`);
  const png2Path = path.join(runDir, `proof-pages-${attempt2}`, 'page-001.png');

  await mkdir(path.dirname(png1Path), { mode: 0o700, recursive: true });
  await mkdir(path.dirname(png2Path), { mode: 0o700, recursive: true });

  // Multi-chunk (> 64 KiB) synthetic draft payloads with 0644 permissions inside owner-only dirs
  const indd1Bytes = Buffer.alloc(STREAM_CHUNK_BYTES * 2 + 511, 0x41);
  const pdfSharedBytes = Buffer.alloc(STREAM_CHUNK_BYTES * 2 + 127, 0x42);
  const pngSharedBytes = Buffer.alloc(STREAM_CHUNK_BYTES + 333, 0x43);
  const indd2Bytes = Buffer.alloc(STREAM_CHUNK_BYTES * 2 + 777, 0x44);

  for (const [filePath, bytes] of [
    [indd1Path, indd1Bytes],
    [pdf1Path, pdfSharedBytes],
    [png1Path, pngSharedBytes],
    [indd2Path, indd2Bytes],
    [pdf2Path, pdfSharedBytes],
    [png2Path, pngSharedBytes],
  ] as const) {
    await writeFile(filePath, bytes, { mode: 0o644 });
    await chmod(filePath, 0o644);
  }

  const ledger = createEmptyNativeStageLedger({
    projectId: project.projectId,
    runRef,
    planId: plan.planId,
    planVersion: plan.version,
    compositionId: 'native-word-' + sha('synthetic-layout'),
    derivativeSha256: idmlFile.sha256,
  });
  for (const stage of NATIVE_RUN_STEPS.slice(0, 6)) {
    ledger.stages[stage] = {
      stage,
      digest: sha(stage),
      status: 'completed',
      updatedAt: ledger.updatedAt,
    };
  }
  Object.assign(ledger.stages.native_proof_render!, {
    derivativeInddPath: indd1Path,
    derivativeInddSha256: sha(indd1Bytes),
    pdfProofPath: pdf1Path,
    pdfProofSha256: sha(pdfSharedBytes),
    workingDocumentPath: indd1Path,
    pageCount: 1,
    proofPages: [{
      pageNumber: 1,
      pageLabel: null,
      pngArtifactId: 'page-001',
      pngSha256: sha(pngSharedBytes),
      widthPx: 100,
      heightPx: 100,
      dpi: 150,
    }],
  });
  Object.assign(ledger.stages.three_way_revision!, {
    derivativeInddPath: indd2Path,
    derivativeInddSha256: sha(indd2Bytes),
    pdfProofPath: pdf2Path,
    pdfProofSha256: sha(pdfSharedBytes),
    workingDocumentPath: indd2Path,
    pageCount: 1,
    proofPages: [{
      pageNumber: 1,
      pageLabel: null,
      pngArtifactId: 'page-001',
      pngSha256: sha(pngSharedBytes),
      widthPx: 100,
      heightPx: 100,
      dpi: 150,
    }],
  });
  await writeNativeStageLedger(dataRoot, ledger, fencePolicy);

  // 1. Streaming backup with 0644 multi-chunk drafts and duplicate PDF/PNG blobs across stages
  const transferredRecoveryPaths: string[] = [];
  const bundle = path.join(root, 'bundle-stream');
  const backup = await createApplicationBackup(dataRoot, bundle, {
    onFileHashed: (event) => {
      if (event.phase === 'transfer' && event.path.startsWith(`${PRODUCTION_RECOVERY}/`)) {
        transferredRecoveryPaths.push(event.path);
      }
    },
  });
  assert.equal(backup.productionRecovery?.draftBlobs, 4, 'duplicate PDF and PNG blobs should be stored once');
  const sharedPdfRel = `${PRODUCTION_RECOVERY}/${sha(pdfSharedBytes)}.blob`;
  const sharedPngRel = `${PRODUCTION_RECOVERY}/${sha(pngSharedBytes)}.blob`;
  assert.equal(transferredRecoveryPaths.filter((p) => p === sharedPdfRel).length, 1);
  assert.equal(transferredRecoveryPaths.filter((p) => p === sharedPngRel).length, 1);

  const restored = path.join(root, 'restored-stream');
  await restoreApplicationBackup(bundle, restored);
  for (const bytes of [indd1Bytes, indd2Bytes, pdfSharedBytes, pngSharedBytes]) {
    const blobPath = path.join(restored, PRODUCTION_RECOVERY, `${sha(bytes)}.blob`);
    assert.equal((await lstat(blobPath)).mode & 0o777, 0o600);
    assert.deepEqual(await readFile(blobPath), bytes);
  }

  // 2. Reject group-writable (0664) native draft
  await chmod(indd1Path, 0o664);
  await assert.rejects(createApplicationBackup(dataRoot, path.join(root, 'bundle-0664')), /INVALID_NATIVE_ARTIFACT/);
  await chmod(indd1Path, 0o644);

  // 3. Tampered duplicate source (second stage) is still stream-verified and rejected
  const tamperedPdf2 = Buffer.from(pdfSharedBytes);
  tamperedPdf2[tamperedPdf2.length - 1] ^= 0xff;
  await writeFile(pdf2Path, tamperedPdf2, { mode: 0o644 });
  await chmod(pdf2Path, 0o644);
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'bundle-dup-tampered')),
    /PRODUCTION_RECOVERY_DRAFT_CHANGED/,
  );
  await writeFile(pdf2Path, pdfSharedBytes, { mode: 0o644 });
  await chmod(pdf2Path, 0o644);

  // 4. Tampered primary draft unlinks staged .blob immediately on PRODUCTION_RECOVERY_DRAFT_CHANGED
  const tamperedIndd1 = Buffer.from(indd1Bytes);
  tamperedIndd1[tamperedIndd1.length - 1] ^= 0xff;
  await writeFile(indd1Path, tamperedIndd1, { mode: 0o644 });
  await chmod(indd1Path, 0o644);
  const stagedTampered = path.join(root, 'staged-tampered');
  await mkdir(stagedTampered, { mode: 0o700 });
  await assert.rejects(
    captureProductionHistory({
      source: dataRoot,
      payload: stagedTampered,
      state: { fileMap: new Map(), identityMap: new Map(), totalBytes: 0 },
      maxBytes: 64 * 1024 * 1024,
      maxFiles: 100,
    }),
    /PRODUCTION_RECOVERY_DRAFT_CHANGED/,
  );
  const tamperedStagedFiles = await readdir(path.join(stagedTampered, PRODUCTION_RECOVERY));
  assert.deepEqual(tamperedStagedFiles, [], 'tampered draft must not leave a staged .blob file');

  // 5. Zero-length draft rejects with PRODUCTION_RECOVERY_DRAFT_CHANGED and leaves no staged .blob
  await writeFile(indd1Path, Buffer.alloc(0), { mode: 0o644 });
  await chmod(indd1Path, 0o644);
  const stagedZero = path.join(root, 'staged-zero');
  await mkdir(stagedZero, { mode: 0o700 });
  await assert.rejects(
    captureProductionHistory({
      source: dataRoot,
      payload: stagedZero,
      state: { fileMap: new Map(), identityMap: new Map(), totalBytes: 0 },
      maxBytes: 64 * 1024 * 1024,
      maxFiles: 100,
    }),
    /PRODUCTION_RECOVERY_DRAFT_CHANGED/,
  );
  const zeroStagedFiles = await readdir(path.join(stagedZero, PRODUCTION_RECOVERY));
  assert.deepEqual(zeroStagedFiles, [], 'zero-length draft must not leave a staged .blob file');
});
