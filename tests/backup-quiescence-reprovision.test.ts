import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  APP_DISPOSITIONS,
  AuditArchiveSchema,
  createApplicationBackup,
  restoreApplicationBackup,
} from '../src/server/local-backup.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { openExecutionAuthority, executionAdmissionRequestDigest } from '../src/server/execution-authority-store.ts';
import { initializeNativeApprovalKey } from '../src/server/native-approval-key.ts';
import { DurableRecoveryStore } from '../packages/native-bridge/src/recovery-engine.ts';
import { provisionExecutionAuthority } from '../tools/native-inspector/provision-execution-authority.ts';
import {
  createAppServer,
  listenLocalOnly,
  readApplicationRestoreState,
  resolveExecutionAuthorityRoot,
  resolveNativeApprovalKeyForDataRoot,
} from '../server.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);
const ZERO_DIGEST = '0'.repeat(64);

async function seedBaseDataRoot(dataRoot: string) {
  await mkdir(dataRoot, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(dataRoot);
  try {
    await repository.ensureInitialized();
    const project = repository.createProject({ name: 'Synthetic Quiescence', publicationTitle: 'Test Journal' });
    const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
    await artifacts.load();
    await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('synthetic source bytes') });
    const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
    await jobs.load();
    return { project, artifacts, jobs };
  } finally {
    await releaseLeasedTestProjectRepository(repository);
  }
}

function makeClaimEvent(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    sequence: 1,
    eventId: `evt_${randomUUID()}`,
    claimId: `claim_${randomUUID()}`,
    approvalId: `apr_${randomUUID()}`,
    actorId: 'synthetic-actor',
    projectId: 'proj_synthetic',
    idempotencyKey: 'synthetic-key-1',
    requestDigest: SHA_A,
    bindingDigest: SHA_B,
    operationDigest: SHA_C,
    resolvedTargetDigest: SHA_D,
    sourceArtifactId: `art_${randomUUID()}`,
    expiresAt: '2026-12-25T12:00:00.000Z',
    state: 'claim_pending',
    occurredAt: '2026-12-25T11:00:00.000Z',
    previousDigest: ZERO_DIGEST,
    digest: SHA_A,
    ...overrides,
  };
}

async function startTestServer(app: Awaited<ReturnType<typeof createAppServer>>) {
  const server = await new Promise<ReturnType<typeof listenLocalOnly>>((resolve) => {
    const s = listenLocalOnly(app, 0, () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  let closed = false;
  return {
    origin,
    localApiToken: String(app.locals.localApiToken),
    close: () => {
      if (closed) return Promise.resolve();
      closed = true;
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

async function pairLoopbackSession(origin: string, localApiToken: string, secret: string): Promise<string> {
  const response = await fetch(`${origin}/api/local-identity/pair`, {
    method: 'POST',
    headers: {
      Origin: origin,
      'X-FolioWeave-Local-Token': localApiToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ pairingSecret: secret }),
  });
  assert.equal(response.status, 200, `expected pairing 200, got ${response.status}`);
  const setCookie = response.headers.get('set-cookie');
  assert.ok(setCookie, 'pairing must return a session cookie');
  return setCookie.split(';')[0]!;
}

test('createApplicationBackup refuses backup when execution-authority-v1 has an unresolved run', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-quiesce-run-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await seedBaseDataRoot(dataRoot);

  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  const authority = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, now: () => 1000 });
  const run = authority.createRun({ actorId: 'synthetic-actor', scope: { productionRunId: randomUUID(), operation: 'synthetic' } });
  const approval = authority.issueApproval({ runId: run.runId, actorId: 'synthetic-actor', expiresAt: 5000 });
  const admission = authority.admit({
    runId: run.runId,
    actorId: 'synthetic-actor',
    approvalId: approval.approvalId,
    idempotencyKey: 'key-unresolved',
    requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, approval.approvalId, 'key-unresolved'),
  });
  const reservation = authority.reserve({ runId: run.runId, actorId: 'synthetic-actor', admissionId: admission.admissionId });
  authority.prepareHostLock({
    runId: run.runId,
    reservationId: reservation.reservationId,
    hostBinding: { jobId: admission.jobId, hostLockId: 'lock-1', runDir: '/tmp/synthetic-run' },
  });
  authority.beginDispatch({
    runId: run.runId,
    reservationId: reservation.reservationId,
    hostBinding: { jobId: admission.jobId, hostLockId: 'lock-1', runDir: '/tmp/synthetic-run' },
  });
  authority.finish({ runId: run.runId, reservationId: reservation.reservationId, outcome: 'unknown' });
  authority.close();

  const bundle = path.join(root, 'bundle-unresolved');
  await assert.rejects(
    createApplicationBackup(dataRoot, bundle),
    /unresolved execution-authority run/i,
  );
  await assert.rejects(lstat(bundle), { code: 'ENOENT' });
});

test('createApplicationBackup refuses backup when a DurableRecoveryStore barrier is active under execution-authority-v1', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-quiesce-barrier-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await seedBaseDataRoot(dataRoot);

  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  await mkdir(authorityRoot, { mode: 0o700 });
  const recoveryStore = new DurableRecoveryStore(authorityRoot);
  await recoveryStore.recordTransition('job-barrier-1', 'UNKNOWN_RECOVERY_BARRIER', {
    runId: 'run-barrier-1',
    details: { error: 'synthetic crash before reconciliation' },
  });

  const bundle = path.join(root, 'bundle-barrier');
  await assert.rejects(
    createApplicationBackup(dataRoot, bundle),
    /DurableRecoveryStore barrier/i,
  );
  await assert.rejects(lstat(bundle), { code: 'ENOENT' });
});

test('createApplicationBackup refuses backup when approval-claims-v1 has an active claim or writer lock', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-quiesce-claims-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await seedBaseDataRoot(dataRoot);

  const claimsRoot = path.join(dataRoot, 'approval-claims-v1');
  await mkdir(claimsRoot, { mode: 0o700 });
  const activeEvent = makeClaimEvent({ state: 'job_admitted' });
  await writeFile(path.join(claimsRoot, 'approval-claims.journal'), `${JSON.stringify(activeEvent)}\n`, { mode: 0o600 });

  const bundleActive = path.join(root, 'bundle-active-claim');
  await assert.rejects(
    createApplicationBackup(dataRoot, bundleActive),
    /active approval claim requires reconciliation/i,
  );
  await assert.rejects(lstat(bundleActive), { code: 'ENOENT' });

  // Transition claim to terminal, but add writer lock -> still refused.
  const terminalEvent = makeClaimEvent({
    sequence: 2,
    claimId: activeEvent.claimId,
    approvalId: activeEvent.approvalId,
    state: 'reconciled_aborted',
    previousDigest: activeEvent.digest,
    digest: SHA_B,
  });
  await writeFile(
    path.join(claimsRoot, 'approval-claims.journal'),
    `${JSON.stringify(activeEvent)}\n${JSON.stringify(terminalEvent)}\n`,
    { mode: 0o600 },
  );
  await writeFile(path.join(claimsRoot, 'claims.writer-lock'), '12345\n', { mode: 0o600 });

  const bundleLocked = path.join(root, 'bundle-claim-lock');
  await assert.rejects(
    createApplicationBackup(dataRoot, bundleLocked),
    /approval-claims-v1 writer lock is active/i,
  );
  await assert.rejects(lstat(bundleLocked), { code: 'ENOENT' });
});

test('createApplicationBackup exports read-only SHA-256 verified audit archive and restoreApplicationBackup verifies its integrity', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-audit-archive-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await seedBaseDataRoot(dataRoot);

  // Provision execution-authority-v1 with one succeeded run and one retired run.
  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  const authority = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, now: () => 1000 });
  const run1 = authority.createRun({ actorId: 'synthetic-actor', scope: { productionRunId: randomUUID(), operation: 'synthetic-ok' } });
  const apr1 = authority.issueApproval({ runId: run1.runId, actorId: 'synthetic-actor', expiresAt: 5000 });
  const adm1 = authority.admit({
    runId: run1.runId,
    actorId: 'synthetic-actor',
    approvalId: apr1.approvalId,
    idempotencyKey: 'key-ok',
    requestDigest: executionAdmissionRequestDigest(run1.runId, run1.scopeDigest, apr1.approvalId, 'key-ok'),
  });
  const res1 = authority.reserve({ runId: run1.runId, actorId: 'synthetic-actor', admissionId: adm1.admissionId });
  authority.prepareHostLock({
    runId: run1.runId,
    reservationId: res1.reservationId,
    hostBinding: { jobId: adm1.jobId, hostLockId: 'lock-ok', runDir: '/tmp/synthetic-ok' },
  });
  authority.beginDispatch({
    runId: run1.runId,
    reservationId: res1.reservationId,
    hostBinding: { jobId: adm1.jobId, hostLockId: 'lock-ok', runDir: '/tmp/synthetic-ok' },
  });
  authority.finish({ runId: run1.runId, reservationId: res1.reservationId, outcome: 'succeeded' });

  const run2 = authority.createRun({ actorId: 'synthetic-actor', scope: { productionRunId: randomUUID(), operation: 'synthetic-retired' } });
  const apr2 = authority.issueApproval({ runId: run2.runId, actorId: 'synthetic-actor', expiresAt: 5000 });
  const retirement = authority.revokeApproval({ runId: run2.runId, actorId: 'synthetic-actor', approvalId: apr2.approvalId });
  authority.close();

  const dbPath = path.join(authorityRoot, 'execution-authority-v1.sqlite');
  const dbStatBefore = await lstat(dbPath);
  const dbShaBefore = createHash('sha256').update(await readFile(dbPath)).digest('hex');

  // Seed terminal approval-claims-v1 history.
  const claimsRoot = path.join(dataRoot, 'approval-claims-v1');
  await mkdir(claimsRoot, { mode: 0o700 });
  const claimPending = makeClaimEvent({ state: 'claim_pending' });
  const claimDone = makeClaimEvent({
    sequence: 2,
    claimId: claimPending.claimId,
    approvalId: claimPending.approvalId,
    state: 'reconciled_completed',
    previousDigest: claimPending.digest,
    digest: SHA_B,
  });
  await writeFile(
    path.join(claimsRoot, 'approval-claims.journal'),
    `${JSON.stringify(claimPending)}\n${JSON.stringify(claimDone)}\n`,
    { mode: 0o600 },
  );

  // Seed native-approval-hmac.key (must be excluded and never leaked into bundle).
  const keyPath = await initializeNativeApprovalKey(dataRoot);
  const secretKeyText = (await readFile(keyPath, 'utf8')).trim();

  const bundle = path.join(root, 'bundle');
  const backup = await createApplicationBackup(dataRoot, bundle);

  // Verify live SQLite file was neither modified nor replaced.
  const dbStatAfter = await lstat(dbPath);
  const dbShaAfter = createHash('sha256').update(await readFile(dbPath)).digest('hex');
  assert.equal(dbStatAfter.ino, dbStatBefore.ino);
  assert.equal(dbStatAfter.mtimeMs, dbStatBefore.mtimeMs);
  assert.equal(dbShaAfter, dbShaBefore);

  // Verify manifest dispositions and tracked audit archive entry.
  const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as {
    backupId: string;
    stores: Array<{ id: string; disposition: string }>;
    files: Array<{ path: string; sha256: string; sizeBytes: number }>;
  };
  assert.deepEqual(manifest.stores, APP_DISPOSITIONS);
  assert.ok(manifest.stores.some((s) => s.id === 'execution-authority-v1' && s.disposition === 'excluded-reprovision-required'));
  assert.ok(manifest.stores.some((s) => s.id === 'approval-claims-v1' && s.disposition === 'excluded-reauthorize'));
  assert.ok(manifest.stores.some((s) => s.id === 'native-approval-hmac.key' && s.disposition === 'excluded-rotate-key'));
  assert.ok(manifest.stores.some((s) => s.id === 'audit-archive' && s.disposition === 'included-readonly-audit-archive'));

  const archiveManifestEntry = manifest.files.find((f) => f.path === 'audit-archive-v1/audit-archive-v1.json');
  assert.ok(archiveManifestEntry, 'manifest must track audit-archive-v1/audit-archive-v1.json');
  assert.equal(manifest.files.some((f) => f.path.startsWith('execution-authority-v1/')), false);
  assert.equal(manifest.files.some((f) => f.path.startsWith('approval-claims-v1/')), false);
  assert.equal(manifest.files.some((f) => f.path.includes('native-approval-hmac.key')), false);

  const bundleArchivePath = path.join(bundle, 'payload', 'audit-archive-v1', 'audit-archive-v1.json');
  assert.equal((await lstat(bundleArchivePath)).mode & 0o777, 0o400, 'audit archive must be read-only (0400)');
  const archiveBytes = await readFile(bundleArchivePath);
  assert.equal(archiveBytes.length, archiveManifestEntry.sizeBytes);
  assert.equal(createHash('sha256').update(archiveBytes).digest('hex'), archiveManifestEntry.sha256);
  assert.equal(archiveBytes.toString('utf8').includes(secretKeyText), false, 'HMAC key must never appear in audit archive');

  const archive = AuditArchiveSchema.parse(JSON.parse(archiveBytes.toString('utf8')));
  assert.equal(archive.readOnly, true);
  assert.equal(archive.executionAuthority.present, true);
  assert.ok(archive.executionAuthority.generation);
  assert.equal(archive.executionAuthority.runs.length, 2);
  assert.ok(archive.executionAuthority.runs.some((r) => r.runId === run1.runId && r.state === 'succeeded'));
  assert.ok(archive.executionAuthority.runs.some((r) => r.runId === run2.runId && r.state === 'retired'));
  assert.equal(archive.executionAuthority.retirements.length, 1);
  assert.equal(archive.executionAuthority.retirements[0]!.retirementDigest, retirement.retirementDigest);
  assert.ok(archive.executionAuthority.audit.length >= 4);
  assert.equal(archive.approvalClaims.present, true);
  assert.equal(archive.approvalClaims.events.length, 2);
  assert.equal(archive.approvalClaims.events[1]!.state, 'reconciled_completed');

  // Negative check: tampered audit archive fails restoreApplicationBackup.
  const tamperedTarget = path.join(root, 'restored-tampered');
  await chmod(bundleArchivePath, 0o600);
  await writeFile(bundleArchivePath, Buffer.from('{"tampered":true}'));
  await chmod(bundleArchivePath, 0o400);
  await assert.rejects(restoreApplicationBackup(bundle, tamperedTarget), /integrity check failed/i);
  await assert.rejects(lstat(tamperedTarget), { code: 'ENOENT' });

  // Restore original archive bytes and verify clean restore.
  await chmod(bundleArchivePath, 0o600);
  await writeFile(bundleArchivePath, archiveBytes);
  await chmod(bundleArchivePath, 0o400);

  const restoredTarget = path.join(root, 'restored-clean');
  await restoreApplicationBackup(bundle, restoredTarget);

  const restoredArchivePath = path.join(restoredTarget, 'audit-archive-v1', 'audit-archive-v1.json');
  assert.equal((await lstat(restoredArchivePath)).mode & 0o777, 0o400);
  assert.deepEqual(await readFile(restoredArchivePath), archiveBytes);
  await assert.rejects(lstat(path.join(restoredTarget, 'execution-authority-v1')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(restoredTarget, 'approval-claims-v1')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(restoredTarget, 'native-approval-hmac.key')), { code: 'ENOENT' });

  const restoreState = readApplicationRestoreState(restoredTarget);
  assert.ok(restoreState);
  assert.equal(restoreState.authorizationResetRequired, true);
  assert.equal(restoreState.executionAuthorityReprovisionRequired, true);
  assert.equal(restoreState.approvalHmacKeyRotationRequired, true);
  assert.equal(restoreState.backupId, manifest.backupId);
});

test('restored dataRoot fails closed on external executionAuthorityRoot and HMAC key overrides until cleared and re-provisioned', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-restore-fence-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  await seedBaseDataRoot(dataRoot);

  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);
  const restoredRoot = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restoredRoot);

  // Create an external provisioned execution-authority directory and an external HMAC key file.
  const externalAuthorityRoot = path.join(root, 'external-authority');
  await mkdir(externalAuthorityRoot, { mode: 0o700 });
  provisionExecutionAuthority(['--data-root', externalAuthorityRoot, '--confirm-initialize-execution-authority']);

  const externalKeyDir = path.join(root, 'external-key-dir');
  await mkdir(externalKeyDir, { mode: 0o700 });
  const externalKeyPath = await initializeNativeApprovalKey(externalKeyDir);
  const externalKeyValue = (await readFile(externalKeyPath, 'utf8')).trim();

  const prevEnvKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  const prevEnvKeyFile = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = externalKeyValue;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = externalKeyPath;
  t.after(() => {
    if (prevEnvKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = prevEnvKey;
    if (prevEnvKeyFile === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = prevEnvKeyFile;
  });

  // Verify helper fencing directly.
  const authResolution = resolveExecutionAuthorityRoot(restoredRoot, externalAuthorityRoot);
  assert.equal(authResolution.restoreReprovisionRequired, true);
  assert.equal(authResolution.externalOverrideBlocked, true);
  assert.equal(authResolution.root, path.join(restoredRoot, 'execution-authority-v1'));

  const keyResolution = await resolveNativeApprovalKeyForDataRoot({
    dataRoot: restoredRoot,
    envKey: externalKeyValue,
    keyFile: externalKeyPath,
  });
  assert.equal(keyResolution.restoreReprovisionRequired, true);
  assert.equal(keyResolution.externalOverrideBlocked, true);
  assert.equal(keyResolution.key, undefined);

  // Start server against restored dataRoot with external overrides -> routes must fail closed with 503.
  const pairingSecret = 'synthetic-pairing-secret-for-restore-fencing-test-12345';
  const restoredRepo = await createLeasedTestProjectRepository(restoredRoot);
  await restoredRepo.ensureInitialized();
  const fencedApp = await createAppServer({
    dataRoot: restoredRoot,
    projectRepository: restoredRepo,
    executionAuthorityRoot: externalAuthorityRoot,
    approvalHmacKey: externalKeyValue,
    pairingSecret,
  });
  const fencedServer = await startTestServer(fencedApp);
  t.after(() => fencedServer.close());

  const cookie = await pairLoopbackSession(fencedServer.origin, fencedServer.localApiToken, pairingSecret);

  // Projects remain readable while restore marker is present.
  const projectsRes = await fetch(`${fencedServer.origin}/api/projects`, {
    headers: {
      'X-FolioWeave-Local-Token': fencedServer.localApiToken,
    },
  });
  assert.equal(projectsRes.status, 200);

  // Execution-authority routes refuse external root & key with 503 actionable re-provisioning error.
  const statusRes = await fetch(`${fencedServer.origin}/api/operations/execution-authority/status`, {
    method: 'POST',
    headers: {
      Origin: fencedServer.origin,
      'X-FolioWeave-Local-Token': fencedServer.localApiToken,
      Cookie: cookie,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ runId: 'nonexistent-run' }),
  });
  assert.equal(statusRes.status, 503);
  const statusBody = await statusRes.json() as { error: string; action: string };
  assert.equal(statusBody.error, 'execution_authority_restore_reprovision_required');
  assert.match(statusBody.action, /application-restore-state-v1\.json/);
  assert.match(statusBody.action, /provision-execution-authority\.ts/);
  assert.match(statusBody.action, /native:approval-key:init/);

  await fencedServer.close();

  // Re-provisioning recovery: remove restore marker, provision fresh execution-authority-v1, rotate HMAC key.
  await rm(path.join(restoredRoot, 'application-restore-state-v1.json'));
  const freshAuthorityRoot = path.join(restoredRoot, 'execution-authority-v1');
  await mkdir(freshAuthorityRoot, { mode: 0o700 });
  provisionExecutionAuthority(['--data-root', freshAuthorityRoot, '--confirm-initialize-execution-authority']);

  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  const freshKeyPath = await initializeNativeApprovalKey(restoredRoot);
  const freshKey = (await readFile(freshKeyPath, 'utf8')).trim();
  assert.notEqual(freshKey, externalKeyValue);

  const recoveredKeyResolution = await resolveNativeApprovalKeyForDataRoot({ dataRoot: restoredRoot });
  assert.equal(recoveredKeyResolution.restoreReprovisionRequired, false);
  assert.equal(recoveredKeyResolution.key, freshKey);

  const recoveredApp = await createAppServer({
    dataRoot: restoredRoot,
    projectRepository: restoredRepo,
    pairingSecret,
  });
  const recoveredServer = await startTestServer(recoveredApp);
  t.after(() => recoveredServer.close());

  const recoveredCookie = await pairLoopbackSession(recoveredServer.origin, recoveredServer.localApiToken, pairingSecret);
  const recoveredStatusRes = await fetch(`${recoveredServer.origin}/api/operations/execution-authority/status`, {
    method: 'POST',
    headers: {
      Origin: recoveredServer.origin,
      'X-FolioWeave-Local-Token': recoveredServer.localApiToken,
      Cookie: recoveredCookie,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ runId: 'nonexistent-run' }),
  });
  // 409 authority_refused (RUN_NOT_FOUND) confirms the newly provisioned execution-authority store is open and operational.
  assert.equal(recoveredStatusRes.status, 409);
  const recoveredBody = await recoveredStatusRes.json() as { error: string };
  assert.equal(recoveredBody.error, 'authority_refused');
});

test('local-data-protection.md documents every store disposition, audit archive, single-file restore isolation, and re-provisioning runbook', async () => {
  const policy = await readFile('docs/security/local-data-protection.md', 'utf8');
  assert.match(policy, /execution-authority-v1/);
  assert.match(policy, /excluded-reprovision-required/);
  assert.match(policy, /approval-claims-v1/);
  assert.match(policy, /native-approval-hmac\.key/);
  assert.match(policy, /excluded-rotate-key/);
  assert.match(policy, /audit-archive-v1\/audit-archive-v1\.json/);
  assert.match(policy, /included-readonly-audit-archive/);
  assert.match(policy, /approval-records-restored-<approvalStoreId>\.json/);
  assert.match(policy, /reused across restarts/i);
  assert.match(policy, /tools\/native-inspector\/provision-execution-authority\.ts/);
  assert.match(policy, /native:approval-key:init/);
});
