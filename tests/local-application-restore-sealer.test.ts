import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import {
  acquireLocalDataLease,
  completeRestoreReprovision,
  createApplicationBackup,
  createLocalBackup,
  restoreApplicationBackup,
  restoreLocalBackup,
} from '../src/server/local-backup.ts';
import { initializeNativeApprovalKey } from '../src/server/native-approval-key.ts';
import { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { recoverLatest } from '../src/server/recovery-vault.ts';
import {
  RestorePostPublishVerificationError,
  restoreApplicationBackup as restoreAppWithSealOptions,
  restoreLocalBackup as restoreLocalWithSealOptions,
} from '../src/server/r03/restore-staging.ts';
import { createRecoveryPoint } from '../src/server/verified-backup-cycle.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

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
  const priorDiscovery = new NativeDiscoverySessionStore(path.join(dataRoot, 'native-discovery-v1', 'journal.json'), { enabled: true });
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

  // Verify parity across project / source / plan / profile / version / artifact SHA-256s
  const restoredRepo = await createLeasedTestProjectRepository(recovered.destination);
  await restoredRepo.ensureInitialized();
  const snap = restoredRepo.getWorkspaceSnapshot(project.projectId)!;
  assert.equal(snap.project.projectId, project.projectId);
  assert.equal(snap.files.find((f) => f.fileId === docxIngest.file.fileId)?.sha256, docxIngest.file.sha256);
  assert.equal(snap.files.find((f) => f.fileId === idmlIngest.file.fileId)?.sha256, idmlIngest.file.sha256);
  assert.equal(snap.issuePlans.find((p) => p.planId === plan.planId)?.version, plan.version + 1);
  assert.equal(sha(JSON.stringify(snap.designProfile)), profileSha);
  await releaseLeasedTestProjectRepository(restoredRepo);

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

const execFileAsync = promisify(execFile);

async function plantApprovalRecord(filePath: string, projectId: string, actor = 'stale-grant'): Promise<void> {
  const store = new LocalApprovalStore(filePath);
  await store.load();
  await store.create({
    projectId,
    documentId: 'doc-1',
    sourceSha256: 'b'.repeat(64),
    documentFingerprint: 'c'.repeat(64),
    operationDigest: 'd'.repeat(64),
    planId: 'plan-1',
    planVersion: 1,
    capabilities: ['mutate'],
  }, actor, new Date(Date.now() + 60_000).toISOString());
}

async function plantPopulatedAuthority(authorityRoot: string): Promise<void> {
  await mkdir(authorityRoot, { mode: 0o700 });
  const auth = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true });
  const run = auth.createRun({ actorId: 'prior-operator', scope: { productionRunId: 'prod-run-1', action: 'mutate' } });
  auth.issueApproval({ runId: run.runId, actorId: 'prior-operator', expiresAt: Date.now() + 60_000 });
  auth.close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  await writeFile(path.join(authorityRoot, 'recovery-receipts', 'old-receipt.json'), '{"stale":true}\n', { mode: 0o600 });
}

test('completeRestoreReprovision without quarantine rejects populated SQLite authority, unrotated HMAC key, restored/external approvals, claims, and proposals without mutating files', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprov-reject-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildSampleDataRoot(root);

  const appBundle = path.join(root, 'app-bundle');
  await createApplicationBackup(dataRoot, appBundle);
  const restoredRoot = path.join(root, 'restored-data');
  await restoreApplicationBackup(appBundle, restoredRoot);

  const markerPath = path.join(restoredRoot, 'application-restore-state-v1.json');
  const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { approvalStoreId: string };
  const markerStat = await lstat(markerPath);

  // Plant populated authority + non-empty recovery-receipts
  const authorityRoot = path.join(restoredRoot, 'execution-authority-v1');
  await plantPopulatedAuthority(authorityRoot);

  // Plant unrotated HMAC key predating restore marker
  const keyPath = await initializeNativeApprovalKey(restoredRoot);
  const olderDate = new Date(markerStat.mtimeMs - 60_000);
  await utimes(keyPath, olderDate, olderDate);

  // Plant restored approval file, claims journal, agent proposal, and external approval store
  const restoredApprovalPath = path.join(restoredRoot, `approval-records-restored-${marker.approvalStoreId}.json`);
  await plantApprovalRecord(restoredApprovalPath, project.projectId, 'restored-stale');

  const claimsDir = path.join(restoredRoot, 'approval-claims-v1');
  await mkdir(claimsDir, { mode: 0o700 });
  const claimJournalPath = path.join(claimsDir, 'approval-claims.journal');
  await writeFile(claimJournalPath, '{"claimId":"stale-claim"}\n', { mode: 0o600 });

  const proposalsDir = path.join(restoredRoot, 'agent-proposals-v1');
  await mkdir(proposalsDir, { mode: 0o700 });
  const proposalPath = path.join(proposalsDir, `${'a'.repeat(64)}.proposal`);
  await writeFile(proposalPath, '{"requestId":"stale"}\n', { mode: 0o600 });

  const externalApprovalPath = path.join(root, 'external-approvals.json');
  await plantApprovalRecord(externalApprovalPath, project.projectId, 'external-stale');

  const prevApprovalEnv = process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;
  const prevKeyFileEnv = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  process.env.FOLIOWEAVE_APPROVAL_STORE_PATH = externalApprovalPath;
  try {
    // Rejects with external approval store before mutating anything
    await assert.rejects(
      completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
      /PREMATURE_RESTORE_MARKER_REMOVAL:.*external-approval-records/,
    );
    assert.ok((await lstat(markerPath)).isFile());

    // Now clear external env so full local category list is reported
    delete process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;
    let err: unknown;
    try {
      await completeRestoreReprovision(restoredRoot, { initializeIfMissing: false });
      assert.fail('expected PREMATURE_RESTORE_MARKER_REMOVAL');
    } catch (caught) {
      err = caught;
    }
    const message = err instanceof Error ? err.message : String(err);
    assert.match(message, /PREMATURE_RESTORE_MARKER_REMOVAL/);
    assert.match(message, /execution-authority/);
    assert.match(message, /approval-hmac-key/);
    assert.match(message, /restored-approval-records/);
    assert.match(message, /approval-claims/);
    assert.match(message, /agent-proposals/);

    // Verify all files and restore marker were left completely untouched
    assert.ok((await lstat(markerPath)).isFile());
    assert.ok((await lstat(restoredApprovalPath)).isFile());
    assert.ok((await lstat(claimJournalPath)).isFile());
    assert.ok((await lstat(proposalPath)).isFile());
    assert.ok((await lstat(keyPath)).isFile());

    // External HMAC key conflict fails closed
    const externalKeyPath = path.join(root, 'external.key');
    await writeFile(externalKeyPath, `${'k'.repeat(44)}\n`, { mode: 0o600 });
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = externalKeyPath;
    await assert.rejects(
      completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
      /PREMATURE_RESTORE_MARKER_REMOVAL:.*FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE/,
    );
    assert.ok((await lstat(externalKeyPath)).isFile());
    assert.ok((await lstat(markerPath)).isFile());
  } finally {
    if (prevApprovalEnv === undefined) delete process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;
    else process.env.FOLIOWEAVE_APPROVAL_STORE_PATH = prevApprovalEnv;
    if (prevKeyFileEnv === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = prevKeyFileEnv;
  }
});

test('completeRestoreReprovision with quarantineCarryoverDir isolates local carry-over into 0o700 dir with SHA-256 manifest, initializes fresh stores, and removes marker', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprov-quarantine-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildSampleDataRoot(root);

  const appBundle = path.join(root, 'app-bundle');
  await createApplicationBackup(dataRoot, appBundle);
  const restoredRoot = path.join(root, 'restored-data');
  await restoreApplicationBackup(appBundle, restoredRoot);

  const markerPath = path.join(restoredRoot, 'application-restore-state-v1.json');
  const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { approvalStoreId: string };

  // Plant all 6 local carry-over categories
  const authorityRoot = path.join(restoredRoot, 'execution-authority-v1');
  await plantPopulatedAuthority(authorityRoot);
  const keyPath = await initializeNativeApprovalKey(restoredRoot);
  const oldKeyRaw = (await readFile(keyPath, 'utf8')).trim();
  const oldKeySha = sha(await readFile(keyPath));

  const defaultApprovalPath = path.join(restoredRoot, 'approval-records-v1.json');
  await plantApprovalRecord(defaultApprovalPath, project.projectId, 'stale-default');
  const restoredApprovalPath = path.join(restoredRoot, `approval-records-restored-${marker.approvalStoreId}.json`);
  await plantApprovalRecord(restoredApprovalPath, project.projectId, 'stale-restored');

  const claimsDir = path.join(restoredRoot, 'approval-claims-v1');
  await mkdir(claimsDir, { mode: 0o700 });
  await writeFile(path.join(claimsDir, 'approval-claims.journal'), '{"claimId":"c1"}\n', { mode: 0o600 });

  const proposalsDir = path.join(restoredRoot, 'agent-proposals-v1');
  await mkdir(proposalsDir, { mode: 0o700 });
  await writeFile(path.join(proposalsDir, `${'b'.repeat(64)}.proposal`), '{"requestId":"p1"}\n', { mode: 0o600 });

  const quarantineDir = path.join(root, 'carryover-quarantine');
  const result = await completeRestoreReprovision(restoredRoot, {
    initializeIfMissing: true,
    quarantineCarryoverDir: quarantineDir,
  });

  assert.equal(result.markerRemoved, true);
  assert.equal(result.approvalKeyVerified, true);
  assert.equal(result.quarantineRoot, quarantineDir);
  assert.equal(result.quarantineManifestPath, path.join(quarantineDir, 'quarantine-manifest-v1.json'));
  assert.ok(result.quarantinedEntries && result.quarantinedEntries.length >= 6);

  // Verify 0o700 quarantine dir & 0o600 manifest
  const qStat = await lstat(quarantineDir);
  assert.equal(qStat.mode & 0o777, 0o700);
  const manifestRaw = await readFile(result.quarantineManifestPath!, 'utf8');
  const manifestStat = await lstat(result.quarantineManifestPath!);
  assert.equal(manifestStat.mode & 0o777, 0o600);

  // Raw HMAC key bytes must NEVER appear in manifest or result JSON
  assert.ok(!manifestRaw.includes(oldKeyRaw));
  assert.ok(!JSON.stringify(result).includes(oldKeyRaw));

  const manifest = JSON.parse(manifestRaw) as {
    schemaVersion: number;
    format: string;
    entries: Array<{ category: string; relativePath: string; sizeBytes: number; sha256: string }>;
  };
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.format, 'folioweave-restore-carryover-quarantine-v1');

  const categories = new Set(manifest.entries.map((entry) => entry.category));
  for (const expected of [
    'approval-records',
    'restored-approval-records',
    'approval-claims',
    'agent-proposals',
    'execution-authority',
    'approval-hmac-key',
  ]) {
    assert.ok(categories.has(expected), `expected category ${expected} in quarantine manifest`);
  }

  for (const entry of manifest.entries) {
    const qFile = path.join(quarantineDir, entry.relativePath);
    const fStat = await lstat(qFile);
    assert.equal(fStat.mode & 0o777, 0o600);
    const fBytes = await readFile(qFile);
    assert.equal(fBytes.length, entry.sizeBytes);
    assert.equal(sha(fBytes), entry.sha256);
  }
  const keyEntry = manifest.entries.find((entry) => entry.relativePath === 'native-approval-hmac.key');
  assert.equal(keyEntry?.sha256, oldKeySha);

  // Verify fresh stores initialized and carry-over + restore marker removed
  await assert.rejects(lstat(markerPath), { code: 'ENOENT' });
  await assert.rejects(lstat(defaultApprovalPath), { code: 'ENOENT' });
  await assert.rejects(lstat(restoredApprovalPath), { code: 'ENOENT' });
  await assert.rejects(lstat(claimsDir), { code: 'ENOENT' });
  await assert.rejects(lstat(proposalsDir), { code: 'ENOENT' });

  const newKeyRaw = (await readFile(keyPath, 'utf8')).trim();
  assert.notEqual(newKeyRaw, oldKeyRaw);

  const db = new DatabaseSync(path.join(authorityRoot, 'execution-authority-v1.sqlite'), { readOnly: true });
  try {
    for (const table of ['runs', 'approvals', 'admissions', 'reservations', 'dispatch_bindings', 'pre_intent_bindings', 'recovery_receipts', 'retirements', 'audit']) {
      const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
      assert.equal(row.count, 0, `expected fresh authority table ${table} to be empty`);
    }
  } finally {
    db.close();
  }
  assert.deepEqual(await readdir(path.join(authorityRoot, 'recovery-receipts')), []);
});

test('completeRestoreReprovision enforces quarantine path safety and refuses to mutate external approval store', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprov-guardrails-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildSampleDataRoot(root);

  const appBundle = path.join(root, 'app-bundle');
  await createApplicationBackup(dataRoot, appBundle);
  const restoredRoot = path.join(root, 'restored-data');
  await restoreApplicationBackup(appBundle, restoredRoot);
  const markerPath = path.join(restoredRoot, 'application-restore-state-v1.json');

  // 1. Existing quarantine directory is rejected
  const existingDir = path.join(root, 'already-exists');
  await mkdir(existingDir, { mode: 0o700 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: true, quarantineCarryoverDir: existingDir }),
    /already exists/i,
  );

  // 2. Symlink quarantine destination is rejected
  const symlinkDest = path.join(root, 'symlink-quarantine');
  await symlink(path.join(root, 'nonexistent-target'), symlinkDest);
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: true, quarantineCarryoverDir: symlinkDest }),
    /symlink/i,
  );

  // 3. Quarantine directory inside dataRoot is rejected
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, {
      initializeIfMissing: true,
      quarantineCarryoverDir: path.join(restoredRoot, 'inside-quarantine'),
    }),
    /outside the data root/i,
  );

  // 4. External non-empty FOLIOWEAVE_APPROVAL_STORE_PATH fails closed even with quarantineCarryoverDir and is never modified
  const externalApprovalPath = path.join(root, 'external-approvals.json');
  await plantApprovalRecord(externalApprovalPath, project.projectId, 'external-immutable');
  const beforeBytes = await readFile(externalApprovalPath);
  const unusedQuarantine = path.join(root, 'unused-quarantine');

  const prevEnv = process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;
  process.env.FOLIOWEAVE_APPROVAL_STORE_PATH = externalApprovalPath;
  try {
    await assert.rejects(
      completeRestoreReprovision(restoredRoot, {
        initializeIfMissing: true,
        quarantineCarryoverDir: unusedQuarantine,
      }),
      /PREMATURE_RESTORE_MARKER_REMOVAL:.*external-approval-records/,
    );
  } finally {
    if (prevEnv === undefined) delete process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;
    else process.env.FOLIOWEAVE_APPROVAL_STORE_PATH = prevEnv;
  }

  assert.deepEqual(await readFile(externalApprovalPath), beforeBytes);
  await assert.rejects(lstat(unusedQuarantine), { code: 'ENOENT' });
  assert.ok((await lstat(markerPath)).isFile());
});

test('tools/local-backup.ts reprovision-restored CLI supports --init-missing, --quarantine-carryover, --authority-root, and --approval-store', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprov-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildSampleDataRoot(root);

  const appBundle = path.join(root, 'app-bundle');
  await createApplicationBackup(dataRoot, appBundle);
  const restoredRoot = path.join(root, 'restored-data');
  await restoreApplicationBackup(appBundle, restoredRoot);

  await plantApprovalRecord(path.join(restoredRoot, 'approval-records-v1.json'), project.projectId, 'cli-stale');
  const keyPath = await initializeNativeApprovalKey(restoredRoot);
  const oldKeyRaw = (await readFile(keyPath, 'utf8')).trim();

  const externalAuthorityRoot = path.join(root, 'external-authority');
  const emptyExternalApprovalPath = path.join(root, 'empty-external-approvals.json');
  await writeFile(emptyExternalApprovalPath, JSON.stringify({ schemaVersion: 1, records: [] }), { mode: 0o600 });
  const quarantineDir = path.join(root, 'cli-quarantine');

  const tsxBin = path.resolve(process.cwd(), 'node_modules/.bin/tsx');
  const cliScript = path.resolve(process.cwd(), 'tools/local-backup.ts');
  const { stdout } = await execFileAsync(tsxBin, [
    cliScript,
    'reprovision-restored',
    restoredRoot,
    '--init-missing',
    '--quarantine-carryover',
    quarantineDir,
    '--authority-root',
    externalAuthorityRoot,
    '--approval-store',
    emptyExternalApprovalPath,
  ]);

  assert.ok(!stdout.includes(oldKeyRaw));
  const parsed = JSON.parse(stdout) as {
    markerRemoved: boolean;
    authorityRoot: string;
    quarantineRoot: string;
    quarantinedEntries: Array<{ relativePath: string }>;
  };
  assert.equal(parsed.markerRemoved, true);
  assert.equal(parsed.authorityRoot, externalAuthorityRoot);
  assert.equal(parsed.quarantineRoot, quarantineDir);
  assert.ok(parsed.quarantinedEntries.some((entry) => entry.relativePath === 'approval-records-v1.json'));
  assert.ok(parsed.quarantinedEntries.some((entry) => entry.relativePath === 'native-approval-hmac.key'));
  await assert.rejects(lstat(path.join(restoredRoot, 'application-restore-state-v1.json')), { code: 'ENOENT' });
});
