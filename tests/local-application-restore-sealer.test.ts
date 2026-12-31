import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
const execFileAsync = promisify(execFile);
const TSX_BIN = path.resolve('node_modules/.bin/tsx');
const LOCAL_BACKUP_CLI = path.resolve('tools/local-backup.ts');

async function plantApprovalGrant(filePath: string, projectId: string, actor = 'stale-grant'): Promise<void> {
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

async function restoreCleanBackup(root: string, name: string) {
  const { dataRoot, project } = await buildSampleDataRoot(path.join(root, `${name}-src`));
  const appBundle = path.join(root, `${name}-bundle`);
  await createApplicationBackup(dataRoot, appBundle);
  const restoredRoot = path.join(root, `${name}-restored`);
  await restoreApplicationBackup(appBundle, restoredRoot);
  const markerPath = path.join(restoredRoot, 'application-restore-state-v1.json');
  const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { approvalStoreId: string };
  return { restoredRoot, markerPath, approvalStoreId: marker.approvalStoreId, project };
}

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

test('completeRestoreReprovision rejects populated SQLite execution authority tables and non-empty recovery-receipts', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprov-auth-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'auth-src'), { mode: 0o700 });
  const { restoredRoot, markerPath } = await restoreCleanBackup(root, 'auth');

  // Provision authority with an existing run (populates runs + audit) and a fresh key
  const authorityRoot = path.join(restoredRoot, 'execution-authority-v1');
  await mkdir(authorityRoot, { mode: 0o700 });
  const authority = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true });
  authority.createRun({ actorId: 'prior-operator', scope: { productionRunId: 'prod-run-1' } });
  const stateCheck = authority.inspectEmptyState();
  assert.equal(stateCheck.empty, false);
  assert.ok(stateCheck.nonEmptyTables.includes('runs'));
  assert.ok(stateCheck.nonEmptyTables.includes('audit'));
  authority.close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  await initializeNativeApprovalKey(restoredRoot);

  // 1. Populated SQLite authority must fail closed and preserve marker
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*prior state/,
  );
  assert.ok((await lstat(markerPath)).isFile());

  // 2. Replace with empty authority DB, but plant a stale recovery receipt file
  await rm(authorityRoot, { recursive: true, force: true });
  await mkdir(authorityRoot, { mode: 0o700 });
  const emptyAuthority = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true });
  assert.deepEqual(emptyAuthority.inspectEmptyState(), { empty: true, nonEmptyTables: [] });
  emptyAuthority.close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  const receiptFile = path.join(authorityRoot, 'recovery-receipts', 'stale-receipt.json');
  await writeFile(receiptFile, '{"receipt":"stale"}', { mode: 0o600 });

  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*recovery-receipts/,
  );
  assert.ok((await lstat(markerPath)).isFile());
  assert.ok((await lstat(receiptFile)).isFile());

  // 3. Clearing recovery-receipts allows reprovisioning to succeed
  await rm(receiptFile);
  const result = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: false });
  assert.equal(result.markerRemoved, true);
  await assert.rejects(lstat(markerPath), { code: 'ENOENT' });
});

test('completeRestoreReprovision enforces HMAC key freshness, previousKeySha256 rotation, and env var override guards', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprov-key-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'key-src'), { mode: 0o700 });
  const { restoredRoot, markerPath } = await restoreCleanBackup(root, 'key');

  const authorityRoot = path.join(restoredRoot, 'execution-authority-v1');
  await mkdir(authorityRoot, { mode: 0o700 });
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true }).close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  const keyPath = await initializeNativeApprovalKey(restoredRoot);
  const keyText = (await readFile(keyPath, 'utf8')).trim();
  const keySha256 = sha(keyText);
  const otherKeySha256 = sha('different-previous-key-material-0000000000');

  // 1. Key whose mtime predates the restore marker must be rejected
  const markerStat = await lstat(markerPath);
  const olderTime = new Date(markerStat.mtimeMs - 5_000);
  await utimes(keyPath, olderTime, olderTime);
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*predates or matches/,
  );
  assert.ok((await lstat(markerPath)).isFile());

  // Restore fresh timestamp strictly newer than marker
  const newerTime = new Date(markerStat.mtimeMs + 5_000);
  await utimes(keyPath, newerTime, newerTime);

  // 2. Matching previousKeySha256 must be rejected without leaking raw key bytes
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false, previousKeySha256: keySha256 }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /PREMATURE_RESTORE_MARKER_REMOVAL.*previousKeySha256/);
      assert.equal(err.message.includes(keyText), false);
      return true;
    },
  );
  assert.ok((await lstat(markerPath)).isFile());

  // 3. FOLIOWEAVE_APPROVAL_HMAC_KEY without previousKeySha256 must be rejected
  const prevEnvKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  const prevEnvKeyFile = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  t.after(() => {
    if (prevEnvKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = prevEnvKey;
    if (prevEnvKeyFile === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = prevEnvKeyFile;
  });

  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = keyText;
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*external approval HMAC key override/,
  );
  assert.ok((await lstat(markerPath)).isFile());

  // 4. Conflicting FOLIOWEAVE_APPROVAL_HMAC_KEY even with previousKeySha256 must be rejected
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = 'c'.repeat(44);
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false, previousKeySha256: otherKeySha256 }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  assert.ok((await lstat(markerPath)).isFile());
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;

  // 5. FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE without previousKeySha256 and conflicting file with previousKeySha256 must be rejected
  const externalKeyDir = path.join(root, 'external-key-dir');
  await mkdir(externalKeyDir, { mode: 0o700 });
  const externalKeyFile = await initializeNativeApprovalKey(externalKeyDir);
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = externalKeyFile;
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*external approval HMAC key override/,
  );
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false, previousKeySha256: otherKeySha256 }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*conflicts/,
  );
  assert.ok((await lstat(markerPath)).isFile());
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;

  // 6. Fresh key with non-matching previousKeySha256 succeeds
  const result = await completeRestoreReprovision(restoredRoot, {
    initializeIfMissing: false,
    previousKeySha256: otherKeySha256,
  });
  assert.equal(result.markerRemoved, true);
  await assert.rejects(lstat(markerPath), { code: 'ENOENT' });
});

test('completeRestoreReprovision blocks restored/external approval stores, approval-claims-v1, and agent-proposals-v1 without deleting them', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprov-carryover-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'carry-src'), { mode: 0o700 });
  const { restoredRoot, markerPath, approvalStoreId, project } = await restoreCleanBackup(root, 'carry');

  const authorityRoot = path.join(restoredRoot, 'execution-authority-v1');
  await mkdir(authorityRoot, { mode: 0o700 });
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true }).close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  await initializeNativeApprovalKey(restoredRoot);

  // 1. approval-records-restored-<approvalStoreId>.json
  const restoredApprovalFile = path.join(restoredRoot, `approval-records-restored-${approvalStoreId}.json`);
  await plantApprovalGrant(restoredApprovalFile, project.projectId);
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  assert.ok((await lstat(markerPath)).isFile());
  assert.ok((await lstat(restoredApprovalFile)).isFile());
  await rm(restoredApprovalFile);

  // 2. Any other approval-records-restored-*.json
  const otherRestoredApprovalFile = path.join(restoredRoot, 'approval-records-restored-11111111-1111-4111-8111-111111111111.json');
  await plantApprovalGrant(otherRestoredApprovalFile, project.projectId);
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  assert.ok((await lstat(markerPath)).isFile());
  assert.ok((await lstat(otherRestoredApprovalFile)).isFile());
  await rm(otherRestoredApprovalFile);

  // 3. External approval store via options.approvalStorePath and FOLIOWEAVE_APPROVAL_STORE_PATH
  const externalStoreDir = path.join(root, 'external-approvals');
  await mkdir(externalStoreDir, { mode: 0o700 });
  const externalApprovalFile = path.join(externalStoreDir, 'external-approval-records.json');
  await plantApprovalGrant(externalApprovalFile, project.projectId);
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false, approvalStorePath: externalApprovalFile }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  assert.ok((await lstat(markerPath)).isFile());
  assert.ok((await lstat(externalApprovalFile)).isFile());

  const prevApprovalStoreEnv = process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;
  t.after(() => {
    if (prevApprovalStoreEnv === undefined) delete process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;
    else process.env.FOLIOWEAVE_APPROVAL_STORE_PATH = prevApprovalStoreEnv;
  });
  process.env.FOLIOWEAVE_APPROVAL_STORE_PATH = externalApprovalFile;
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  assert.ok((await lstat(markerPath)).isFile());
  delete process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;

  // 4. approval-claims-v1 journal, writer-lock, and recovery-tail sidecar
  const claimsDir = path.join(restoredRoot, 'approval-claims-v1');
  await mkdir(claimsDir, { mode: 0o700 });
  const claimsJournal = path.join(claimsDir, 'approval-claims.journal');
  await writeFile(claimsJournal, '{"claimId":"stale-claim"}\n', { mode: 0o600 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*approval claims journal/,
  );
  assert.ok((await lstat(markerPath)).isFile());
  assert.ok((await lstat(claimsJournal)).isFile());
  await writeFile(claimsJournal, '', { mode: 0o600 });

  const claimsLock = path.join(claimsDir, 'claims.writer-lock');
  await writeFile(claimsLock, '99999\n', { mode: 0o600 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*lock files or recovery sidecars/,
  );
  assert.ok((await lstat(claimsLock)).isFile());
  await rm(claimsLock);

  const claimsSidecar = path.join(claimsDir, 'claims.recovery-tail.11111111-1111-4111-8111-111111111111');
  await writeFile(claimsSidecar, '{"torn":true', { mode: 0o600 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*lock files or recovery sidecars/,
  );
  assert.ok((await lstat(claimsSidecar)).isFile());
  await rm(claimsSidecar);

  // 5. agent-proposals-v1 proposal, claim, and receipt files
  const proposalsDir = path.join(restoredRoot, 'agent-proposals-v1');
  await mkdir(proposalsDir, { mode: 0o700 });
  const proposalFile = path.join(proposalsDir, `${'a'.repeat(64)}.request`);
  await writeFile(proposalFile, '{"requestKey":"stale"}', { mode: 0o600 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*agent proposals/,
  );
  assert.ok((await lstat(markerPath)).isFile());
  assert.ok((await lstat(proposalFile)).isFile());
  await rm(proposalFile);

  // 6. Once all carry-over artifacts are removed (leaving empty claims journal & empty proposals dir), reprovisioning succeeds
  const result = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: false });
  assert.equal(result.markerRemoved, true);
  await assert.rejects(lstat(markerPath), { code: 'ENOENT' });
});

test('tools/local-backup.ts reprovision-restored forwards --init-missing, --authority-root, --approval-store, and --previous-key-sha256', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprov-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'cli-src'), { mode: 0o700 });
  const { restoredRoot, markerPath, project } = await restoreCleanBackup(root, 'cli');

  const customAuthorityRoot = path.join(root, 'custom-authority');
  const externalStoreDir = path.join(root, 'cli-external-store');
  await mkdir(externalStoreDir, { mode: 0o700 });
  const externalApprovalFile = path.join(externalStoreDir, 'approvals.json');
  await plantApprovalGrant(externalApprovalFile, project.projectId);

  // Failing CLI run exits non-zero and preserves restore marker
  await assert.rejects(
    execFileAsync(TSX_BIN, [
      LOCAL_BACKUP_CLI,
      'reprovision-restored',
      restoredRoot,
      '--init-missing',
      '--authority-root',
      customAuthorityRoot,
      '--approval-store',
      externalApprovalFile,
      '--previous-key-sha256',
      sha('prior-key-before-restore'),
    ]),
    (err: unknown) => {
      const execErr = err as { code?: number; stderr?: string };
      assert.notEqual(execErr.code, 0);
      assert.match(execErr.stderr ?? '', /PREMATURE_RESTORE_MARKER_REMOVAL/);
      return true;
    },
  );
  assert.ok((await lstat(markerPath)).isFile());

  // Removing external approval grants allows CLI run to succeed cleanly
  await rm(externalApprovalFile);
  const { stdout } = await execFileAsync(TSX_BIN, [
    LOCAL_BACKUP_CLI,
    'reprovision-restored',
    restoredRoot,
    '--authority-root',
    customAuthorityRoot,
    '--approval-store',
    externalApprovalFile,
    '--previous-key-sha256',
    sha('prior-key-before-restore'),
  ]);
  const parsed = JSON.parse(stdout) as {
    markerRemoved: boolean;
    authorityRoot: string;
    approvalKeyVerified: boolean;
  };
  assert.equal(parsed.markerRemoved, true);
  assert.equal(parsed.authorityRoot, customAuthorityRoot);
  assert.equal(parsed.approvalKeyVerified, true);
  await assert.rejects(lstat(markerPath), { code: 'ENOENT' });
});
