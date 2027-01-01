import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { resolveApprovalStorePath } from '../r01/server-startup-helpers.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { inspectExecutionAuthority, openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import {
  acquireLocalDataLease,
  completeRestoreReprovision,
  createApplicationBackup,
  createLocalBackup,
  restoreApplicationBackup,
  restoreLocalBackup,
} from '../src/server/local-backup.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from '../src/server/native-approval-key.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { recoverLatest } from '../src/server/recovery-vault.ts';
import {
  RestorePostPublishVerificationError,
  restoreApplicationBackup as restoreAppWithSealOptions,
  restoreLocalBackup as restoreLocalWithSealOptions,
} from '../src/server/r03/restore-staging.ts';
import { createRecoveryPoint } from '../src/server/verified-backup-cycle.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const execFileAsync = promisify(execFile);
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function buildSampleDataRoot(baseDir: string) {
  const dataRoot = path.join(baseDir, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const repo = await createLeasedTestProjectRepository(dataRoot);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Recovery Parity', publicationTitle: 'Vault Journal' });
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const idml = await buildSyntheticIdmlBuffer('minimal-valid');
  const docxIngest = await repo.ingestBuffer(project.projectId, 'story.docx', docx, false);
  const idmlIngest = await repo.ingestBuffer(project.projectId, 'template.idml', idml, false);
  const plan = repo.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  repo.saveIssuePlan({
    ...plan,
    version: plan.version + 1,
    articles: [{
      articleId: docxIngest.article!.articleId,
      position: 1,
      sectionId: 'sec-feature',
      sectionLabel: 'Feature',
      archetypeCandidates: ['unassigned'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
      bindingStatus: 'unassigned',
      locked: false,
      reviewRequired: true,
    }],
    sectionConstraints: [{ sectionId: 'sec-feature', sectionLabel: 'Feature', locked: false, orderIndex: 0 }],
  });
  const profileSha = sha(JSON.stringify(repo.getWorkspaceSnapshot(project.projectId)!.designProfile));
  await releaseLeasedTestProjectRepository(repo);

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const sourceArt = await artifacts.putSource({ projectId: project.projectId, bytes: docx });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const completedJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'job-done-1',
    requestDigest: sha('req-1'),
    mode: 'compose-idml',
    documentId: idmlIngest.file.fileId,
    sourceArtifactId: sourceArt.artifactId,
    sourceSha256: sourceArt.sha256,
    issuePlanId: plan.planId,
    issuePlanVersion: plan.version + 1,
  });
  const derivativeArt = await artifacts.putDerivative({
    projectId: project.projectId,
    sourceArtifactId: sourceArt.artifactId,
    jobId: completedJob.jobId,
    bytes: Buffer.from('composed-idml-bytes'),
  });
  await jobs.transition(completedJob.jobId, 'running');
  await jobs.transition(completedJob.jobId, 'succeeded', { resultArtifactIds: [derivativeArt.artifactId] });

  return { dataRoot, project, docxIngest, idmlIngest, plan, profileSha, sourceArt, derivativeArt, completedJob };
}

test('restore sealing emits pre-publish/post-rename receipt and fails closed on seal or post-rename faults', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-seal-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await buildSampleDataRoot(root);

  const localBundle = path.join(root, 'local-bundle');
  await createLocalBackup(path.join(dataRoot, 'projects-v1'), localBundle);

  // Local restore emits full RestoreVerificationReceipt
  const localRestored = await restoreLocalBackup(localBundle, path.join(root, 'local-restored'));
  assert.equal(localRestored.restoreVerification.prePublishSealed, true);
  assert.equal(localRestored.restoreVerification.postPublishRootVerified, true);
  assert.ok(localRestored.restoreVerification.anchorCount >= 1);

  // Mutating staged workspace before pre-publish seal fails closed and removes staging dir
  const failedSealTarget = path.join(root, 'failed-seal-local');
  await assert.rejects(
    restoreLocalWithSealOptions(localBundle, failedSealTarget, {
      sealFault: async (point) => {
        if (point !== 'before-pre-publish-seal') return;
        const stagedName = (await readdir(root)).find((n) => n.startsWith('.failed-seal-local.restore-'))!;
        const wsPath = path.join(root, stagedName, 'workspace-v1.json');
        const original = await readFile(wsPath);
        const tampered = Buffer.from(original);
        tampered[tampered.length - 2] = 0x20;
        await writeFile(wsPath, tampered, { mode: 0o600 });
      },
    }),
    /final pre-publication integrity check failed/i,
  );
  await assert.rejects(lstat(failedSealTarget), { code: 'ENOENT' });

  // Mutating live anchor after rename throws RestorePostPublishVerificationError while preserving published target
  const appBundle = path.join(root, 'app-bundle');
  await createApplicationBackup(dataRoot, appBundle);
  const postVerifyTarget = path.join(root, 'post-verify-fail');
  let caught: unknown;
  try {
    await restoreAppWithSealOptions(appBundle, postVerifyTarget, {
      sealFault: async (point) => {
        if (point !== 'after-publish-parent-sync-before-verify') return;
        await writeFile(path.join(postVerifyTarget, 'application-restore-state-v1.json'), '{"tampered":true}', { mode: 0o600 });
      },
    });
    assert.fail('expected RestorePostPublishVerificationError');
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof RestorePostPublishVerificationError);
  assert.equal(caught.published, true);
  assert.ok((await lstat(postVerifyTarget)).isDirectory());
});

test('FW-BACKUP-FINDING-REPROVISION-004 keeps restore marker until fresh authority and key material are established and verified', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprovision-004-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildSampleDataRoot(root);

  // Add prior session grants, discovery ticket, authority, and key to original dataRoot
  const priorApprovals = new LocalApprovalStore(path.join(dataRoot, 'approval-records-v1.json'));
  await priorApprovals.load();
  await priorApprovals.create({
    projectId: project.projectId,
    documentId: 'doc-1',
    sourceSha256: 'b'.repeat(64),
    documentFingerprint: 'c'.repeat(64),
    operationDigest: 'd'.repeat(64),
    planId: 'plan-1',
    planVersion: 1,
    capabilities: ['mutate'],
  }, 'prior-operator', new Date(Date.now() + 60_000).toISOString());
  const priorDiscovery = new NativeDiscoverySessionStore(path.join(dataRoot, 'native-discovery-v1', 'journal.json'), {
    enabled: true,
    fencePolicy: { mode: 'explicit-unfenced', reason: 'unit-test' },
  });
  await priorDiscovery.load();
  await priorDiscovery.activate('21.6.0.57', '8.0.0');

  const appBundle = path.join(root, 'app-bundle');
  await createApplicationBackup(dataRoot, appBundle);
  const restoredRoot = path.join(root, 'restored-data');
  await restoreApplicationBackup(appBundle, restoredRoot);

  const markerPath = path.join(restoredRoot, 'application-restore-state-v1.json');
  assert.ok((await lstat(markerPath)).isFile());

  // 1. Running server (active lease) blocks reprovision & marker remains
  const activeLease = await acquireLocalDataLease(restoredRoot);
  await assert.rejects(completeRestoreReprovision(restoredRoot, { initializeIfMissing: true }), /lease|active/i);
  assert.ok((await lstat(markerPath)).isFile());
  await activeLease.release();

  // 2. Missing execution authority refuses marker removal & marker remains
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  assert.ok((await lstat(markerPath)).isFile());

  // 3. Authority provisioned alone (without approval key) still refuses marker removal & marker remains
  const authorityRoot = path.join(restoredRoot, 'execution-authority-v1');
  await mkdir(authorityRoot, { mode: 0o700 });
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true }).close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  assert.ok((await lstat(markerPath)).isFile());

  // 4. Planted non-empty approval-records-v1.json refuses marker removal even with key + authority
  await initializeNativeApprovalKey(restoredRoot);
  const plantedApprovals = new LocalApprovalStore(path.join(restoredRoot, 'approval-records-v1.json'));
  await plantedApprovals.load();
  await plantedApprovals.create({
    projectId: project.projectId,
    documentId: 'doc-1',
    sourceSha256: 'b'.repeat(64),
    documentFingerprint: 'c'.repeat(64),
    operationDigest: 'd'.repeat(64),
    planId: 'plan-1',
    planVersion: 1,
    capabilities: ['mutate'],
  }, 'stale-grant', new Date(Date.now() + 60_000).toISOString());
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  assert.ok((await lstat(markerPath)).isFile());

  // 5. Once prior grants are cleared and both fresh authority & key are verified, marker is safely removed
  await rm(path.join(restoredRoot, 'approval-records-v1.json'));
  const result = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: false });
  assert.equal(result.markerRemoved, true);
  assert.equal(result.approvalKeyVerified, true);
  await assert.rejects(lstat(markerPath), { code: 'ENOENT' });
});

test('P39/V14 fault-tolerant recovery rolls back from corrupt latest generation with zero duplicate jobs, full SHA-256 parity, and zero grant carryover', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-p39-vault-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vault = path.join(root, 'vault');
  const recoveryParent = path.join(root, 'recovered');
  await mkdir(vault, { mode: 0o700 });
  await mkdir(recoveryParent, { mode: 0o700 });

  const { dataRoot, project, docxIngest, idmlIngest, plan, profileSha, sourceArt, derivativeArt, completedJob } =
    await buildSampleDataRoot(root);

  // Add in-flight crash/cancel jobs + prior grants before taking recovery point 1 (last verified good)
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  const runningJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'job-crash-running',
    requestDigest: sha('req-run'),
    mode: 'inspect',
    documentId: idmlIngest.file.fileId,
    sourceArtifactId: sourceArt.artifactId,
    sourceSha256: sourceArt.sha256,
    issuePlanId: plan.planId,
    issuePlanVersion: plan.version + 1,
  });
  await jobs.transition(runningJob.jobId, 'running');
  const queuedJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'job-cancel-queued',
    requestDigest: sha('req-queue'),
    mode: 'inspect',
    documentId: idmlIngest.file.fileId,
    sourceArtifactId: sourceArt.artifactId,
    sourceSha256: sourceArt.sha256,
    issuePlanId: plan.planId,
    issuePlanVersion: plan.version + 1,
  });

  // Append torn tail simulating crash mid-write
  const journalPath = path.join(dataRoot, 'native-jobs-v1', 'jobs.journal');
  await writeFile(journalPath, Buffer.concat([await readFile(journalPath), Buffer.from('{"partial_crash":')]), { mode: 0o600 });

  // Prior session approvals & authority must NOT carry over
  const priorApprovals = new LocalApprovalStore(path.join(dataRoot, 'approval-records-v1.json'));
  await priorApprovals.load();
  await priorApprovals.create({
    projectId: project.projectId,
    documentId: 'doc-1',
    sourceSha256: 'e'.repeat(64),
    documentFingerprint: 'f'.repeat(64),
    operationDigest: '1'.repeat(64),
    planId: plan.planId,
    planVersion: plan.version + 1,
    capabilities: ['mutate'],
  }, 'prior-session', new Date(Date.now() + 60_000).toISOString());
  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  await mkdir(authorityRoot, { mode: 0o700 });
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true }).close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  await initializeNativeApprovalKey(dataRoot);

  const verifiedPoint = await createRecoveryPoint(dataRoot, vault);
  assert.equal(verifiedPoint.verified, true);
  assert.equal(verifiedPoint.authorizationResetRequired, true);

  // Create a newer corrupt generation (simulating disk corruption / partial delivery)
  const corruptGenDir = path.join(vault, '9999-12-31T23-59-59.000Z-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  await mkdir(corruptGenDir, { mode: 0o700 });
  await createApplicationBackup(dataRoot, path.join(corruptGenDir, 'backup'));
  const badManifest = Buffer.from('corrupt');
  await writeFile(path.join(corruptGenDir, 'backup', 'payload', 'projects-v1', 'workspace-v1.json'), badManifest, { mode: 0o600 });
  const corruptManifestBytes = await readFile(path.join(corruptGenDir, 'backup', 'application-backup-manifest-v1.json'));
  await writeFile(path.join(corruptGenDir, 'restore-receipt.json'), JSON.stringify({
    version: 1,
    backupId: '11111111-1111-4111-8111-111111111111',
    manifestSha256: sha(corruptManifestBytes),
    fileCount: 1,
    totalBytes: 1,
  }), { mode: 0o600 });

  // Roll back from corrupt latest version to last verified version
  const recovered = await recoverLatest(vault, recoveryParent);
  assert.ok('destination' in recovered && recovered.destination);
  assert.ok('usedOlderGeneration' in recovered && recovered.usedOlderGeneration === true);
  assert.ok('authorizationResetRequired' in recovered && recovered.authorizationResetRequired === true);
  assert.equal(recovered.verified, true);
  assert.equal(recovered.activated, false);

  // Verify parity across project / source / plan / profile / version / artifact SHA-256s (read-only while quarantined)
  const restoredRepo = new ProjectRepository(path.join(recovered.destination, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await restoredRepo.ensureInitialized();
  const snap = restoredRepo.getWorkspaceSnapshot(project.projectId)!;
  assert.equal(snap.project.projectId, project.projectId);
  assert.equal(snap.files.find((f) => f.fileId === docxIngest.file.fileId)?.sha256, docxIngest.file.sha256);
  assert.equal(snap.files.find((f) => f.fileId === idmlIngest.file.fileId)?.sha256, idmlIngest.file.sha256);
  assert.equal(snap.issuePlans.find((p) => p.planId === plan.planId)?.version, plan.version + 1);
  assert.equal(sha(JSON.stringify(snap.designProfile)), profileSha);

  const restoredArtifacts = new LocalArtifactStore(path.join(recovered.destination, 'artifacts-v1'));
  await restoredArtifacts.load();
  assert.equal((await restoredArtifacts.get(sourceArt.artifactId))?.sha256, sourceArt.sha256);
  assert.equal((await restoredArtifacts.get(derivativeArt.artifactId))?.sha256, derivativeArt.sha256);

  // Verify zero duplicate jobs and deterministic state transitions (no replay)
  const restoredJobs = new NativeJobStore(path.join(recovered.destination, 'native-jobs-v1'));
  await restoredJobs.load();
  const jobList = await restoredJobs.list();
  assert.equal(jobList.length, 3);
  assert.equal(new Set(jobList.map((j) => j.idempotencyKey)).size, 3);
  assert.equal((await restoredJobs.get(completedJob.jobId))?.state, 'succeeded');
  assert.equal((await restoredJobs.get(runningJob.jobId))?.state, 'reconciliation-required');
  assert.equal((await restoredJobs.get(queuedJob.jobId))?.state, 'failed');

  // Verify zero carryover of prior session grants, approvals, or authority
  await assert.rejects(lstat(path.join(recovered.destination, 'approval-records-v1.json')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(recovered.destination, 'execution-authority-v1')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(recovered.destination, 'native-approval-hmac.key')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(recovered.destination, 'native-discovery-v1')), { code: 'ENOENT' });
  assert.ok((await lstat(path.join(recovered.destination, 'application-restore-state-v1.json'))).isFile());
});

async function initializeFreshAuthorityRoot(authorityRoot: string): Promise<string> {
  await mkdir(authorityRoot, { mode: 0o700 });
  const store = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true });
  const generation = store.inspectState().generation;
  store.close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  return generation;
}

async function seedNonEmptyApprovalStore(approvalPath: string, projectId: string): Promise<void> {
  const store = new LocalApprovalStore(approvalPath);
  await store.load();
  await store.create({
    projectId,
    documentId: 'doc-carryover',
    sourceSha256: 'b'.repeat(64),
    documentFingerprint: 'c'.repeat(64),
    operationDigest: 'd'.repeat(64),
    planId: 'plan-1',
    planVersion: 1,
    capabilities: ['mutate'],
  }, 'prior-operator', new Date(Date.now() + 60_000).toISOString());
}

async function prepareRestoredApplicationRoot(root: string, label: string) {
  const { dataRoot, project } = await buildSampleDataRoot(root);
  const bundle = path.join(root, `${label}-bundle`);
  await createApplicationBackup(dataRoot, bundle);
  const restoredRoot = path.join(root, `${label}-restored`);
  await restoreApplicationBackup(bundle, restoredRoot);
  const markerPath = path.join(restoredRoot, 'application-restore-state-v1.json');
  const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { approvalStoreId: string };
  return { dataRoot, project, bundle, restoredRoot, markerPath, marker };
}

test('backup manifest and restore marker bind non-secret pre-restore fingerprints without leaking secrets', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprovision-fp-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await buildSampleDataRoot(root);

  const priorGeneration = await initializeFreshAuthorityRoot(path.join(dataRoot, 'execution-authority-v1'));
  await initializeNativeApprovalKey(dataRoot);
  const priorKeyMaterial = (await loadNativeApprovalKey({ dataRoot }))!;
  const priorKeySha256 = sha(priorKeyMaterial);

  const bundle = path.join(root, 'app-bundle');
  await createApplicationBackup(dataRoot, bundle);
  const manifestRaw = await readFile(path.join(bundle, 'application-backup-manifest-v1.json'), 'utf8');
  assert.equal(manifestRaw.includes(priorKeyMaterial), false);
  const manifest = JSON.parse(manifestRaw) as {
    authorizationBoundary?: { priorApprovalKeySha256?: string; priorAuthorityGeneration?: string };
    files: Array<{ path: string }>;
  };
  assert.equal(manifest.authorizationBoundary?.priorApprovalKeySha256, priorKeySha256);
  assert.equal(manifest.authorizationBoundary?.priorAuthorityGeneration, priorGeneration);
  assert.equal(manifest.files.some((f) => f.path.includes('native-approval-hmac.key')), false);
  assert.equal(manifest.files.some((f) => f.path.includes('execution-authority-v1')), false);

  const restoredRoot = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restoredRoot);
  const markerRaw = await readFile(path.join(restoredRoot, 'application-restore-state-v1.json'), 'utf8');
  assert.equal(markerRaw.includes(priorKeyMaterial), false);
  const marker = JSON.parse(markerRaw) as Record<string, unknown>;
  assert.equal(marker.priorApprovalKeySha256, priorKeySha256);
  assert.equal(marker.priorAuthorityGeneration, priorGeneration);
  assert.equal(typeof marker.restoredAt, 'string');
  assert.equal(
    resolveApprovalStorePath(restoredRoot),
    path.join(restoredRoot, `approval-records-restored-${String(marker.approvalStoreId)}.json`),
  );
});

test('completeRestoreReprovision rejects reused prior authority epoch or unrotated HMAC key and accepts rotated credentials', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprovision-epoch-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await buildSampleDataRoot(root);

  const priorAuthorityRoot = path.join(dataRoot, 'execution-authority-v1');
  const priorGeneration = await initializeFreshAuthorityRoot(priorAuthorityRoot);
  await initializeNativeApprovalKey(dataRoot);
  const priorKeySha256 = sha((await loadNativeApprovalKey({ dataRoot }))!);

  const bundle = path.join(root, 'app-bundle');
  await createApplicationBackup(dataRoot, bundle);
  const restoredRoot = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restoredRoot);
  const markerPath = path.join(restoredRoot, 'application-restore-state-v1.json');

  await initializeNativeApprovalKey(restoredRoot);
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { authorityRoot: priorAuthorityRoot, initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*generation matches/i,
  );
  assert.ok((await lstat(markerPath)).isFile());

  const freshGeneration = await initializeFreshAuthorityRoot(path.join(restoredRoot, 'execution-authority-v1'));
  await rm(path.join(restoredRoot, 'native-approval-hmac.key'));
  await copyFile(path.join(dataRoot, 'native-approval-hmac.key'), path.join(restoredRoot, 'native-approval-hmac.key'));
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*rotated/i,
  );
  assert.ok((await lstat(markerPath)).isFile());

  await rm(path.join(restoredRoot, 'native-approval-hmac.key'));
  await initializeNativeApprovalKey(restoredRoot);
  const rotatedKeySha256 = sha((await loadNativeApprovalKey({ dataRoot: restoredRoot }))!);
  const result = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: false });
  assert.equal(result.markerRemoved, true);
  assert.equal(result.authorityGeneration, freshGeneration);
  assert.equal(result.approvalKeySha256, rotatedKeySha256);
  assert.notEqual(result.authorityGeneration, priorGeneration);
  assert.notEqual(result.approvalKeySha256, priorKeySha256);
});

test('completeRestoreReprovision rejects non-empty authority tables and non-empty recovery-receipts directory', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprovision-auth-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { restoredRoot, markerPath } = await prepareRestoredApplicationRoot(root, 'auth');

  await initializeNativeApprovalKey(restoredRoot);
  const authorityRoot = path.join(restoredRoot, 'execution-authority-v1');
  await initializeFreshAuthorityRoot(authorityRoot);

  const populated = openExecutionAuthority({ dataRoot: authorityRoot });
  populated.createRun({ actorId: 'operator-1', scope: { productionRunId: 'prod-run-1' } });
  const inspected = populated.inspectState();
  populated.close();
  assert.equal(inspected.tableRowCounts.runs, 1);
  assert.equal(inspected.tableRowCounts.audit, 1);
  assert.ok(inspected.totalStateRows >= 2);
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*empty/i,
  );
  assert.ok((await lstat(markerPath)).isFile());

  await rm(authorityRoot, { recursive: true });
  await initializeFreshAuthorityRoot(authorityRoot);
  const receiptFile = path.join(authorityRoot, 'recovery-receipts', 'stale-receipt.json');
  await writeFile(receiptFile, '{"stale":true}', { mode: 0o600 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*recovery-receipts/i,
  );
  await rm(receiptFile);

  const result = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: false });
  assert.equal(result.markerRemoved, true);
  assert.equal(inspectExecutionAuthority(authorityRoot).totalStateRows, 0);
});

test('completeRestoreReprovision rejects carried-over restored/external approvals, claims, and agent proposals', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprovision-carryover-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { project, restoredRoot, marker } = await prepareRestoredApplicationRoot(root, 'carryover');

  await initializeNativeApprovalKey(restoredRoot);
  await initializeFreshAuthorityRoot(path.join(restoredRoot, 'execution-authority-v1'));

  const restoredApprovalFile = path.join(restoredRoot, `approval-records-restored-${marker.approvalStoreId}.json`);
  await seedNonEmptyApprovalStore(restoredApprovalFile, project.projectId);
  await assert.rejects(completeRestoreReprovision(restoredRoot), /PREMATURE_RESTORE_MARKER_REMOVAL/);
  await rm(restoredApprovalFile);

  const externalApprovalFile = path.join(root, 'external-approvals.json');
  await seedNonEmptyApprovalStore(externalApprovalFile, project.projectId);
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { approvalStorePath: externalApprovalFile }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  await rm(externalApprovalFile);

  const claimsDir = path.join(restoredRoot, 'approval-claims-v1');
  await mkdir(claimsDir, { mode: 0o700 });
  await writeFile(path.join(claimsDir, 'approval-claims.journal'), '{"event":"claimed"}\n', { mode: 0o600 });
  await assert.rejects(completeRestoreReprovision(restoredRoot), /PREMATURE_RESTORE_MARKER_REMOVAL.*claims/i);
  await rm(claimsDir, { recursive: true });

  const proposalsDir = path.join(restoredRoot, 'agent-proposals-v1');
  await mkdir(proposalsDir, { mode: 0o700 });
  await writeFile(path.join(proposalsDir, `${'a'.repeat(64)}.request`), '{"stale":true}', { mode: 0o600 });
  await assert.rejects(completeRestoreReprovision(restoredRoot), /PREMATURE_RESTORE_MARKER_REMOVAL.*proposals/i);
  await rm(proposalsDir, { recursive: true });

  const result = await completeRestoreReprovision(restoredRoot);
  assert.equal(result.markerRemoved, true);
});

test('legacy v1 4-key restore marker stays backward-compatible and enforces mtime fallback + CLI flags', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprovision-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { project, restoredRoot, markerPath } = await prepareRestoredApplicationRoot(root, 'legacy');

  const legacyApprovalId = '11111111-1111-4111-8111-111111111111';
  await rm(markerPath);
  await writeFile(markerPath, JSON.stringify({
    schemaVersion: 1,
    format: 'folioweave-restore-state-v1',
    approvalStoreId: legacyApprovalId,
    authorizationResetRequired: true,
  }), { mode: 0o600 });
  assert.equal(
    resolveApprovalStorePath(restoredRoot),
    path.join(restoredRoot, `approval-records-restored-${legacyApprovalId}.json`),
  );

  const customAuthorityRoot = path.join(root, 'custom-authority');
  await initializeFreshAuthorityRoot(customAuthorityRoot);
  const keyPath = await initializeNativeApprovalKey(restoredRoot);
  const oldDate = new Date(Date.now() - 120_000);
  await utimes(keyPath, oldDate, oldDate);
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { authorityRoot: customAuthorityRoot }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*predates/i,
  );

  const freshDate = new Date(Date.now() + 1_000);
  await utimes(keyPath, freshDate, freshDate);
  const externalStore = path.join(root, 'cli-external-approvals.json');
  await seedNonEmptyApprovalStore(externalStore, project.projectId);
  const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'tsx');
  const cliArgs = [
    'tools/local-backup.ts', 'reprovision-restored', restoredRoot,
    '--authority-root', customAuthorityRoot, '--approval-store', externalStore,
  ];
  await assert.rejects(execFileAsync(tsxBin, cliArgs));
  await rm(externalStore);

  const { stdout } = await execFileAsync(tsxBin, cliArgs);
  const cliResult = JSON.parse(stdout) as { markerRemoved: boolean; authorityGeneration: string; approvalKeySha256: string };
  const keyMaterial = (await loadNativeApprovalKey({ dataRoot: restoredRoot }))!;
  assert.equal(cliResult.markerRemoved, true);
  assert.equal(cliResult.authorityGeneration, inspectExecutionAuthority(customAuthorityRoot).generation);
  assert.equal(cliResult.approvalKeySha256, sha(keyMaterial));
  assert.equal(stdout.includes(keyMaterial), false);
});
