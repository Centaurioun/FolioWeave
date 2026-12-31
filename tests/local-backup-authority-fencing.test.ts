import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  APP_DISPOSITIONS,
  createApplicationBackup,
  restoreApplicationBackup,
} from '../src/server/local-backup.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal, sha256Utf8NfcJson } from '../src/server/approval-claim-journal.ts';
import {
  executionAdmissionRequestDigest,
  openExecutionAuthority,
} from '../src/server/execution-authority-store.ts';
import { initializeNativeApprovalKey } from '../src/server/native-approval-key.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { DurableRecoveryStore } from '../packages/native-bridge/src/recovery-engine.ts';
import { createAppServer, resolveApprovalStorePath } from '../server.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);

async function makePrivateTempRoot(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function seedBaseDataRoot(dataRoot: string) {
  await mkdir(dataRoot, { mode: 0o700 });
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Authority Backup Test', publicationTitle: 'Synthetic Journal' });
  await releaseLeasedTestProjectRepository(repository);
  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  return { repository, project, artifacts, jobs };
}

function makeHostBinding(jobId: string, runDir: string) {
  return {
    jobId,
    hostLockId: randomUUID(),
    runDir,
  };
}

function createReservedRun(authority: ReturnType<typeof openExecutionAuthority>, actorId: string, prodId: string, nowMs: number) {
  const { runId, scopeDigest } = authority.createRun({ actorId, scope: { productionRunId: prodId, fixture: 'synthetic' } });
  const { approvalId } = authority.issueApproval({ runId, actorId, expiresAt: nowMs + 60_000 });
  const idempotencyKey = `idem-${prodId}`;
  const requestDigest = executionAdmissionRequestDigest(runId, scopeDigest, approvalId, idempotencyKey);
  const { admissionId, jobId } = authority.admit({ runId, actorId, approvalId, idempotencyKey, requestDigest });
  const { reservationId } = authority.reserve({ runId, actorId, admissionId });
  return { runId, approvalId, admissionId, jobId, reservationId };
}

function buildClaimJournalLine(overrides: {
  sequence: number;
  claimId: string;
  approvalId: string;
  projectId: string;
  state: 'claim_pending' | 'reconciled_completed' | 'rejected_before_consume';
  previousDigest: string;
  occurredAt: string;
}) {
  const body = {
    schemaVersion: 1 as const,
    sequence: overrides.sequence,
    eventId: `evt-${overrides.sequence}`,
    claimId: overrides.claimId,
    approvalId: overrides.approvalId,
    actorId: 'local-operator',
    projectId: overrides.projectId,
    idempotencyKey: `claim-key-${overrides.claimId}`,
    requestDigest: SHA_A,
    bindingDigest: SHA_B,
    operationDigest: SHA_C,
    resolvedTargetDigest: SHA_D,
    sourceArtifactId: 'art_11111111-1111-4111-8111-111111111111',
    expiresAt: '2026-12-31T00:00:00.000Z',
    state: overrides.state,
    occurredAt: overrides.occurredAt,
    previousDigest: overrides.previousDigest,
  };
  const digest = sha256Utf8NfcJson(body);
  return { line: JSON.stringify({ ...body, digest }), digest };
}

async function updateManifestEntry(bundle: string, filePath: string, bytes: Buffer) {
  const manifestPath = path.join(bundle, 'application-backup-manifest-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    fileCount: number;
    totalBytes: number;
    files: Array<{ path: string; sizeBytes: number; sha256: string }>;
  };
  const idx = manifest.files.findIndex((f) => f.path === filePath);
  const entry = { path: filePath, sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  if (idx >= 0) manifest.files[idx] = entry;
  else manifest.files.push(entry);
  manifest.fileCount = manifest.files.length;
  manifest.totalBytes = manifest.files.reduce((sum, f) => sum + f.sizeBytes, 0);
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
}

test('APP_DISPOSITIONS explicitly classifies execution-authority-v1, approval-claims-v1, and native-approval-hmac.key and legacy v1 bundles fail closed', async (t) => {
  assert.ok(APP_DISPOSITIONS.some((d) => d.id === 'execution-authority-v1' && d.disposition === 'included-audit-rebound-no-replay'));
  assert.ok(APP_DISPOSITIONS.some((d) => d.id === 'approval-claims-v1' && d.disposition === 'included-audit-no-replay'));
  assert.ok(APP_DISPOSITIONS.some((d) => d.id === 'native-approval-hmac.key' && d.disposition === 'excluded-rotate-and-reauthorize'));

  const root = await makePrivateTempRoot(t, 'fw-v1-legacy-');
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const restored = path.join(root, 'restored');
  await seedBaseDataRoot(dataRoot);
  await createApplicationBackup(dataRoot, bundle);

  const manifestPath = path.join(bundle, 'application-backup-manifest-v1.json');
  const v2Manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
  assert.equal(v2Manifest.schemaVersion, 2);

  // Downgrade manifest to legacy schemaVersion 1 and confirm restore fails closed with clear message.
  await writeFile(manifestPath, JSON.stringify({ ...v2Manifest, schemaVersion: 1 }), { mode: 0o600 });
  await assert.rejects(
    restoreApplicationBackup(bundle, restored),
    /Legacy application backup manifest \(schemaVersion 1\) is unsupported/i,
  );
  await assert.rejects(lstat(restored), { code: 'ENOENT' });
});

type NonTerminalAuthorityState = 'reserved' | 'retiring' | 'dispatching' | 'unknown';

function transitionReservedRunToState(
  authority: ReturnType<typeof openExecutionAuthority>,
  run: ReturnType<typeof createReservedRun>,
  stateCase: NonTerminalAuthorityState,
  actorId: string,
  runDir: string,
): void {
  if (stateCase === 'reserved') return;
  const binding = makeHostBinding(run.jobId, runDir);
  authority.prepareHostLock({ runId: run.runId, reservationId: run.reservationId, hostBinding: binding });
  if (stateCase === 'retiring') {
    authority.beginPreIntentRecovery({ runId: run.runId, actorId, reservationId: run.reservationId });
    return;
  }
  authority.beginDispatch({ runId: run.runId, reservationId: run.reservationId, hostBinding: binding });
  if (stateCase === 'unknown') {
    authority.finish({ runId: run.runId, reservationId: run.reservationId, outcome: 'unknown' });
  }
}

async function assertExecutionAuthorityStateBlocksBackup(
  t: test.TestContext,
  stateCase: NonTerminalAuthorityState,
  actorId: string,
  nowMs: number,
): Promise<void> {
  const root = await makePrivateTempRoot(t, `fw-quiesce-${stateCase}-`);
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await seedBaseDataRoot(dataRoot);
  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  const authority = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, now: () => nowMs });
  const run = createReservedRun(authority, actorId, `prod-${stateCase}`, nowMs);
  transitionReservedRunToState(authority, run, stateCase, actorId, path.join(root, 'run-dir'));
  authority.close();

  await assert.rejects(
    createApplicationBackup(dataRoot, bundle),
    new RegExp(`EXECUTION_AUTHORITY_NOT_QUIESCENT.*${stateCase}`),
  );
  await assert.rejects(lstat(bundle), { code: 'ENOENT' });
}

test('createApplicationBackup enforces quiescence across execution-authority-v1 non-terminal states', async (t) => {
  const actorId = 'local-operator';
  const nowMs = Date.parse('2026-12-25T00:00:00.000Z');
  for (const stateCase of ['reserved', 'retiring', 'dispatching', 'unknown'] as const) {
    await assertExecutionAuthorityStateBlocksBackup(t, stateCase, actorId, nowMs);
  }
});

test('createApplicationBackup enforces quiescence across recovery-receipts in-progress and unmatched prepared files', async (t) => {
  const nowMs = Date.parse('2026-12-25T00:00:00.000Z');
  const root = await makePrivateTempRoot(t, 'fw-quiesce-receipts-');
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await seedBaseDataRoot(dataRoot);
  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, now: () => nowMs }).close();
  const receiptsDir = path.join(authorityRoot, 'recovery-receipts');
  await mkdir(receiptsDir, { mode: 0o700 });
  const inProgress = path.join(receiptsDir, `${SHA_A}.in-progress`);
  await writeFile(inProgress, 'in progress\n', { mode: 0o600 });
  await assert.rejects(createApplicationBackup(dataRoot, bundle), /coordinated recovery is in progress/i);
  await rm(inProgress);

  const preparedOnly = path.join(receiptsDir, `${SHA_B}.prepared`);
  await writeFile(preparedOnly, '{}', { mode: 0o600 });
  await assert.rejects(createApplicationBackup(dataRoot, bundle), /uncompleted coordinated recovery receipt/i);
});

test('createApplicationBackup enforces quiescence across DurableRecoveryStore active barriers', async (t) => {
  const nowMs = Date.parse('2026-12-25T00:00:00.000Z');
  const root = await makePrivateTempRoot(t, 'fw-quiesce-barrier-');
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  await seedBaseDataRoot(dataRoot);
  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, now: () => nowMs }).close();
  const recoveryStore = new DurableRecoveryStore(authorityRoot);
  await recoveryStore.recordTransition('job-barrier-1', 'PENDING');
  await recoveryStore.recordTransition('job-barrier-1', 'UNKNOWN_RECOVERY_BARRIER', {
    details: { error: 'simulated crash during dispatch' },
  });

  await assert.rejects(createApplicationBackup(dataRoot, bundle), /DurableRecoveryStore barrier/i);
  await assert.rejects(lstat(bundle), { code: 'ENOENT' });
});

test('createApplicationBackup enforces quiescence across approval-claims-v1 writer lock and active non-terminal claims', async (t) => {
  const root = await makePrivateTempRoot(t, 'fw-quiesce-claims-');
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const { project } = await seedBaseDataRoot(dataRoot);
  const claimsRoot = path.join(dataRoot, 'approval-claims-v1');
  await mkdir(claimsRoot, { mode: 0o700 });
  const writerLock = path.join(claimsRoot, 'claims.writer-lock');
  await writeFile(writerLock, 'locked', { mode: 0o600 });
  await assert.rejects(createApplicationBackup(dataRoot, bundle), /claims\.writer-lock/i);
  await rm(writerLock);

  const pending = buildClaimJournalLine({
    sequence: 1,
    claimId: 'claim-active-1',
    approvalId: 'appr-1',
    projectId: project.projectId,
    state: 'claim_pending',
    previousDigest: '0'.repeat(64),
    occurredAt: '2026-12-25T00:00:00.000Z',
  });
  await writeFile(path.join(claimsRoot, 'approval-claims.journal'), `${pending.line}\n`, { mode: 0o600 });
  await assert.rejects(createApplicationBackup(dataRoot, bundle), /active non-terminal claim.*claim_pending/i);
  await assert.rejects(lstat(bundle), { code: 'ENOENT' });
});

test('round-trip backup and restore preserves execution-authority audit history with re-bound inodes, retires pre-restore authorizations, and fences old keys and external paths', async (t) => {
  const root = await makePrivateTempRoot(t, 'fw-roundtrip-authority-');
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const restored = path.join(root, 'restored');
  const nowMs = Date.parse('2026-12-25T00:00:00.000Z');
  const pairingSecret = 'synthetic-roundtrip-pairing-secret-32';
  const actorId = new LocalPairing(pairingSecret).pair(pairingSecret)!.identity.actorId;

  const { project } = await seedBaseDataRoot(dataRoot);

  // Provision pre-restore HMAC key inside dataRoot
  const oldKeyPath = await initializeNativeApprovalKey(dataRoot);
  const oldKey = (await readFile(oldKeyPath, 'utf8')).trim();

  // Populate execution-authority-v1 with:
  //  - a completed ('succeeded') run
  //  - a retired run (immutable retirement row)
  //  - an 'approved' run (unused pre-restore approval)
  //  - a 'queued' run (pre-restore queued admission)
  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  const authority = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, now: () => nowMs });
  const succeededRun = createReservedRun(authority, actorId, 'prod-completed', nowMs);
  const hostBinding = makeHostBinding(succeededRun.jobId, path.join(root, 'completed-run-dir'));
  authority.prepareHostLock({ runId: succeededRun.runId, reservationId: succeededRun.reservationId, hostBinding });
  authority.beginDispatch({ runId: succeededRun.runId, reservationId: succeededRun.reservationId, hostBinding });
  authority.finish({ runId: succeededRun.runId, reservationId: succeededRun.reservationId, outcome: 'succeeded' });

  const revokedRun = authority.createRun({ actorId, scope: { productionRunId: 'prod-retired', fixture: 'synthetic' } });
  const revokedApproval = authority.issueApproval({ runId: revokedRun.runId, actorId, expiresAt: nowMs + 60_000 });
  const { retirementDigest: originalRetirementDigest } = authority.revokeApproval({
    runId: revokedRun.runId, actorId, approvalId: revokedApproval.approvalId,
  });

  const approvedRun = authority.createRun({ actorId, scope: { productionRunId: 'prod-approved', fixture: 'synthetic' } });
  authority.issueApproval({ runId: approvedRun.runId, actorId, expiresAt: nowMs + 60_000 });

  const queuedRun = authority.createRun({ actorId, scope: { productionRunId: 'prod-queued', fixture: 'synthetic' } });
  const queuedApproval = authority.issueApproval({ runId: queuedRun.runId, actorId, expiresAt: nowMs + 60_000 });
  const queuedDigest = executionAdmissionRequestDigest(queuedRun.runId, queuedRun.scopeDigest, queuedApproval.approvalId, 'idem-queued');
  authority.admit({ runId: queuedRun.runId, actorId, approvalId: queuedApproval.approvalId, idempotencyKey: 'idem-queued', requestDigest: queuedDigest });
  authority.close();

  // Record original generation & audit count
  const srcDb = new DatabaseSync(path.join(authorityRoot, 'execution-authority-v1.sqlite'));
  const originalIdentity = srcDb.prepare('SELECT * FROM identity WHERE singleton=1').get() as Record<string, unknown>;
  const originalAuditCount = (srcDb.prepare('SELECT COUNT(*) AS c FROM audit').get() as { c: number }).c;
  srcDb.close();

  // Populate approval-claims-v1 with a terminal claim
  const claimsRoot = path.join(dataRoot, 'approval-claims-v1');
  await mkdir(claimsRoot, { mode: 0o700 });
  const e1 = buildClaimJournalLine({
    sequence: 1,
    claimId: 'claim-terminal-1',
    approvalId: 'appr-terminal-1',
    projectId: project.projectId,
    state: 'claim_pending',
    previousDigest: '0'.repeat(64),
    occurredAt: '2026-12-25T00:00:00.000Z',
  });
  const e2 = buildClaimJournalLine({
    sequence: 2,
    claimId: 'claim-terminal-1',
    approvalId: 'appr-terminal-1',
    projectId: project.projectId,
    state: 'rejected_before_consume',
    previousDigest: e1.digest,
    occurredAt: '2026-12-25T00:00:01.000Z',
  });
  await writeFile(path.join(claimsRoot, 'approval-claims.journal'), `${e1.line}\n${e2.line}\n`, { mode: 0o600 });

  // Execute cold application backup
  const backupResult = await createApplicationBackup(dataRoot, bundle);
  const manifestRaw = await readFile(backupResult.manifestPath, 'utf8');
  const manifest = JSON.parse(manifestRaw) as {
    schemaVersion: number;
    fencedApprovalKeyFingerprints?: string[];
    files: Array<{ path: string }>;
  };
  assert.equal(manifest.schemaVersion, 2);
  assert.ok(manifest.files.some((f) => f.path === 'execution-authority-v1/execution-authority-v1.sqlite'));
  assert.ok(manifest.files.some((f) => f.path === 'approval-claims-v1/approval-claims.journal'));
  assert.equal(manifest.files.some((f) => f.path.includes('-wal') || f.path.includes('-shm')), false);
  assert.equal(manifest.files.some((f) => f.path.includes('native-approval-hmac.key')), false);
  assert.equal(manifestRaw.includes(oldKey), false, 'raw pre-restore HMAC key must never appear in manifest');
  assert.equal(manifest.fencedApprovalKeyFingerprints?.length, 1);

  // Restore into a new directory with different inodes
  await restoreApplicationBackup(bundle, restored);
  await assert.rejects(lstat(path.join(restored, 'native-approval-hmac.key')), { code: 'ENOENT' });

  // Verify re-bound identity, preserved audit & retirements, and retirement of pre-restore approved/queued runs
  const restoredAuthorityRoot = path.join(restored, 'execution-authority-v1');
  const restoredDb = new DatabaseSync(path.join(restoredAuthorityRoot, 'execution-authority-v1.sqlite'));
  const restoredIdentity = restoredDb.prepare('SELECT * FROM identity WHERE singleton=1').get() as Record<string, unknown>;
  assert.equal(restoredIdentity.root, restoredAuthorityRoot);
  assert.notEqual(restoredIdentity.generation, originalIdentity.generation);
  assert.notEqual(restoredIdentity.root_ino, originalIdentity.root_ino);
  const restoredAuditCount = (restoredDb.prepare('SELECT COUNT(*) AS c FROM audit').get() as { c: number }).c;
  assert.ok(restoredAuditCount >= originalAuditCount + 2, 'historical audit rows preserved and restore retirements appended');
  const originalRetirement = restoredDb.prepare('SELECT * FROM retirements WHERE retirement_digest=?').get(originalRetirementDigest);
  assert.ok(originalRetirement, 'immutable pre-restore retirement row preserved');
  const unusedApprovals = (restoredDb.prepare('SELECT COUNT(*) AS c FROM approvals WHERE used=0').get() as { c: number }).c;
  assert.equal(unusedApprovals, 0, 'all pre-restore approvals marked used');
  restoredDb.close();

  const reopened = openExecutionAuthority({ dataRoot: restoredAuthorityRoot });
  assert.equal(reopened.getRun(approvedRun.runId, actorId).state, 'retired');
  assert.equal(reopened.getRun(queuedRun.runId, actorId).state, 'retired');
  reopened.close();

  // Verify restored claim journal preserves historical claim
  const restoredClaims = new ApprovalClaimJournal(path.join(restored, 'approval-claims-v1'));
  await restoredClaims.load();
  const preservedClaim = await restoredClaims.getClaim('claim-terminal-1');
  assert.equal(preservedClaim?.state, 'rejected_before_consume');

  // Replay fencing checks while application-restore-state-v1.json is active
  const restoredRepository = await createLeasedTestProjectRepository(restored);
  const externalAuthorityRoot = path.join(root, 'external-authority');
  await assert.rejects(
    createAppServer({
      dataRoot: restored,
      projectRepository: restoredRepository,
      executionAuthorityRoot: externalAuthorityRoot,
      pairingSecret: 'synthetic-pairing-secret-32-bytes',
    }),
    /RESTORE_FENCING_EXTERNAL_EXECUTION_AUTHORITY_FORBIDDEN/,
  );

  const priorKeyEnv = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  const priorKeyFileEnv = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  try {
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = oldKeyPath;
    delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    await assert.rejects(
      createAppServer({
        dataRoot: restored,
        projectRepository: restoredRepository,
        pairingSecret: 'synthetic-pairing-secret-32-bytes',
      }),
      /RESTORE_FENCING_EXTERNAL_APPROVAL_KEY_FILE_FORBIDDEN/,
    );

    delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = oldKey;
    await assert.rejects(
      createAppServer({
        dataRoot: restored,
        projectRepository: restoredRepository,
        pairingSecret: 'synthetic-pairing-secret-32-bytes',
      }),
      /RESTORE_FENCING_APPROVAL_KEY_ENV_OVERRIDE_FORBIDDEN/,
    );

    delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    await assert.rejects(
      createAppServer({
        dataRoot: restored,
        projectRepository: restoredRepository,
        approvalHmacKey: oldKey,
        pairingSecret: 'synthetic-pairing-secret-32-bytes',
      }),
      /RESTORE_FENCING_PRE_RESTORE_APPROVAL_KEY_FORBIDDEN/,
    );
  } finally {
    if (priorKeyEnv === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = priorKeyEnv;
    if (priorKeyFileEnv === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = priorKeyFileEnv;
  }

  // Rotate to a fresh HMAC key in restored dataRoot and start server cleanly
  await initializeNativeApprovalKey(restored);
  const app = await createAppServer({ dataRoot: restored, projectRepository: restoredRepository, pairingSecret });
  const localApiToken = app.locals.localApiToken as string;
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;

  const pairResp = await fetch(`${base}/api/local-identity/pair`, {
    method: 'POST',
    headers: { Origin: base, [LOCAL_API_TOKEN_HEADER]: localApiToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingSecret }),
  });
  assert.equal(pairResp.status, 200);
  const cookie = pairResp.headers.get('set-cookie')!.split(';', 1)[0]!;

  const statusResp = await fetch(`${base}/api/operations/execution-authority/status`, {
    method: 'POST',
    headers: { Origin: base, Cookie: cookie, [LOCAL_API_TOKEN_HEADER]: localApiToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId: succeededRun.runId }),
  });
  assert.equal(statusResp.status, 200, 'restored execution authority status must succeed instead of 503');
  const statusBody = (await statusResp.json()) as {
    runId: string;
    state: string;
    admissionId: string;
    jobId: string;
    reservationId: string;
  };
  assert.equal(statusBody.runId, succeededRun.runId);
  assert.equal(statusBody.state, 'succeeded');
  assert.equal(statusBody.admissionId, succeededRun.admissionId);
  assert.equal(statusBody.jobId, succeededRun.jobId);
  assert.equal(statusBody.reservationId, succeededRun.reservationId);
});

test('approval store restart semantics consistently reuse the isolated restored approval file across multiple restarts', async (t) => {
  const root = await makePrivateTempRoot(t, 'fw-restart-semantics-');
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const restored = path.join(root, 'restored');
  const { project } = await seedBaseDataRoot(dataRoot);
  await createApplicationBackup(dataRoot, bundle);
  await restoreApplicationBackup(bundle, restored);

  const externalApprovalPath = path.join(root, 'external-approvals.json');
  const externalStore = new LocalApprovalStore(externalApprovalPath);
  await externalStore.load();
  await externalStore.create(
    {
      projectId: project.projectId,
      documentId: 'external-doc',
      sourceSha256: SHA_A,
      documentFingerprint: SHA_B,
      operationDigest: SHA_C,
      planId: 'external-plan',
      planVersion: 1,
      capabilities: ['mutate'],
    },
    'external-owner',
    new Date(Date.now() + 60_000).toISOString(),
  );
  const externalBytesBefore = await readFile(externalApprovalPath);

  // Simulate three consecutive server restarts with external FOLIOWEAVE_APPROVAL_STORE_PATH configured
  const restart1 = resolveApprovalStorePath(restored, externalApprovalPath);
  const restart2 = resolveApprovalStorePath(restored, externalApprovalPath);
  const restart3 = resolveApprovalStorePath(restored, externalApprovalPath);
  assert.equal(restart1, restart2);
  assert.equal(restart2, restart3);
  assert.ok(restart1.startsWith(restored + path.sep));
  assert.match(path.basename(restart1), /^approval-records-restored-[a-f0-9-]{36}\.json$/);
  assert.notEqual(restart1, externalApprovalPath);
  assert.deepEqual(await readFile(externalApprovalPath), externalBytesBefore);
});

test('tampering with restored SQLite file, claim journal, or restore marker fails closed', async (t) => {
  const root = await makePrivateTempRoot(t, 'fw-tamper-fail-closed-');
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const nowMs = Date.parse('2026-12-25T00:00:00.000Z');
  const { project } = await seedBaseDataRoot(dataRoot);

  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, now: () => nowMs }).close();

  const claimsRoot = path.join(dataRoot, 'approval-claims-v1');
  await mkdir(claimsRoot, { mode: 0o700 });
  const e1 = buildClaimJournalLine({
    sequence: 1,
    claimId: 'claim-tamper-1',
    approvalId: 'appr-tamper-1',
    projectId: project.projectId,
    state: 'claim_pending',
    previousDigest: '0'.repeat(64),
    occurredAt: '2026-12-25T00:00:00.000Z',
  });
  const e2 = buildClaimJournalLine({
    sequence: 2,
    claimId: 'claim-tamper-1',
    approvalId: 'appr-tamper-1',
    projectId: project.projectId,
    state: 'rejected_before_consume',
    previousDigest: e1.digest,
    occurredAt: '2026-12-25T00:00:01.000Z',
  });
  await writeFile(path.join(claimsRoot, 'approval-claims.journal'), `${e1.line}\n${e2.line}\n`, { mode: 0o600 });

  await createApplicationBackup(dataRoot, bundle);

  // 1. Tamper with SQLite file AND update manifest digest -> fails closed on staged PRAGMA integrity_check
  const dbRel = 'execution-authority-v1/execution-authority-v1.sqlite';
  const dbPath = path.join(bundle, 'payload', dbRel);
  const origDb = await readFile(dbPath);
  const corruptDb = Buffer.from('not-a-valid-sqlite-database-file');
  await writeFile(dbPath, corruptDb, { mode: 0o600 });
  await updateManifestEntry(bundle, dbRel, corruptDb);
  const targetDb = path.join(root, 'restored-corrupt-db');
  await assert.rejects(restoreApplicationBackup(bundle, targetDb));
  await assert.rejects(lstat(targetDb), { code: 'ENOENT' });
  assert.equal((await readdir(root)).some((e) => e.startsWith('.restored-corrupt-db.restore-')), false);
  await writeFile(dbPath, origDb, { mode: 0o600 });
  await updateManifestEntry(bundle, dbRel, origDb);

  // 2. Tamper with claim journal hash chain AND update manifest digest -> fails closed on staged load
  const claimsRel = 'approval-claims-v1/approval-claims.journal';
  const claimsPath = path.join(bundle, 'payload', claimsRel);
  const origClaims = await readFile(claimsPath);
  const tamperedClaims = Buffer.from(origClaims.toString('utf8').replace('claim-tamper-1', 'claim-forged-1'));
  await writeFile(claimsPath, tamperedClaims, { mode: 0o600 });
  await updateManifestEntry(bundle, claimsRel, tamperedClaims);
  const targetClaims = path.join(root, 'restored-corrupt-claims');
  await assert.rejects(restoreApplicationBackup(bundle, targetClaims));
  await assert.rejects(lstat(targetClaims), { code: 'ENOENT' });
  await writeFile(claimsPath, origClaims, { mode: 0o600 });
  await updateManifestEntry(bundle, claimsRel, origClaims);

  // 3. Valid restore, then tamper with application-restore-state-v1.json -> server startup fails closed
  const targetValid = path.join(root, 'restored-valid');
  await restoreApplicationBackup(bundle, targetValid);
  const markerPath = path.join(targetValid, 'application-restore-state-v1.json');
  const marker = JSON.parse(await readFile(markerPath, 'utf8')) as Record<string, unknown>;
  await writeFile(markerPath, JSON.stringify({ ...marker, fencedExternalApprovalKey: false }), { mode: 0o600 });
  const targetValidRepository = await createLeasedTestProjectRepository(targetValid);
  await assert.rejects(
    createAppServer({
      dataRoot: targetValid,
      projectRepository: targetValidRepository,
      pairingSecret: 'synthetic-tamper-pairing-secret-32',
    }),
    /marker is invalid/i,
  );
});
