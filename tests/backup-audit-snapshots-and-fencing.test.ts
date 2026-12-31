import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import {
  APP_DISPOSITIONS,
  completeRestoreReprovision,
  createApplicationBackup,
  restoreApplicationBackup,
} from '../src/server/local-backup.ts';
import { initializeNativeApprovalKey } from '../src/server/native-approval-key.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { encodeApprovalClaimEvent, ZERO_DIGEST } from '../src/server/r02/claim-journal-codec.ts';
import { CLAIM_JOURNAL_FILENAME, CLAIM_WRITER_LOCK_FILENAME } from '../src/server/r02/claim-journal-io.ts';
import {
  APPROVAL_CLAIMS_AUDIT_FILE,
  AUDIT_ARCHIVE_DIR,
  EXECUTION_AUTHORITY_AUDIT_FILE,
  LEGACY_APP_DISPOSITIONS,
  RESTORED_AUDIT_ARCHIVE_DIR,
} from '../src/server/r03/backup-contracts.ts';
import {
  initializeAutoModeAuthority,
  loadFencedNativeApprovalKey,
  resolveExecutionAuthorityRoot,
} from '../r01/server-startup-helpers.ts';
import { createAppServer } from '../server.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

async function buildMinimalDataRoot(baseDir: string) {
  const dataRoot = path.join(baseDir, 'data');
  await mkdir(dataRoot, { mode: 0o700 });
  const repo = await createLeasedTestProjectRepository(dataRoot);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Audit Snapshot', publicationTitle: 'Forensic Journal' });
  const docx = await buildSyntheticDocxBuffer('simple-article');
  await repo.ingestBuffer(project.projectId, 'story.docx', docx, false);
  await releaseLeasedTestProjectRepository(repo);

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  await artifacts.putSource({ projectId: project.projectId, bytes: docx });
  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  return { dataRoot, project };
}

async function seedQuiescentAuthorityStore(authorityRoot: string) {
  await mkdir(authorityRoot, { mode: 0o700 });
  const store = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, now: () => 1_700_000_000_000 });
  const created = store.createRun({
    actorId: 'operator-1',
    scope: { productionRunId: 'prod-run-1', projectId: 'proj-1', action: 'export' },
  });
  const approved = store.issueApproval({
    runId: created.runId,
    actorId: 'operator-1',
    expiresAt: 1_700_000_060_000,
  });
  const retired = store.revokeApproval({
    runId: created.runId,
    actorId: 'operator-1',
    approvalId: approved.approvalId,
  });
  store.close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  return { runId: created.runId, retirementDigest: retired.retirementDigest };
}

async function writeTerminalClaimsJournal(claimsRoot: string, projectId: string, state: 'reconciled_completed' | 'claim_pending') {
  await mkdir(claimsRoot, { recursive: true, mode: 0o700 });
  const first = encodeApprovalClaimEvent({
    input: {
      claimId: 'claim-1',
      approvalId: 'appr-1',
      actorId: 'operator-1',
      projectId,
      idempotencyKey: 'idem-1',
      requestDigest: sha('req-1'),
      mode: 'inspect',
      bindingDigest: sha('bind-1'),
      operationDigest: sha('op-1'),
      resolvedTargetDigest: sha('target-1'),
      sourceArtifactId: 'art_11111111-1111-4111-8111-111111111111',
      expiresAt: '2026-12-31T23:59:59.000Z',
      state: 'claim_pending',
      approvalStorePath: '/private/host/approval-records-v1.json',
    },
    sequence: 1,
    previousDigest: ZERO_DIGEST,
    occurredAtMs: 1_700_000_001_000,
  });
  if (state === 'claim_pending') {
    await writeFile(path.join(claimsRoot, CLAIM_JOURNAL_FILENAME), first.line, { mode: 0o600 });
    return;
  }
  const second = encodeApprovalClaimEvent({
    input: {
      claimId: 'claim-1',
      approvalId: 'appr-1',
      actorId: 'operator-1',
      projectId,
      idempotencyKey: 'idem-1',
      requestDigest: sha('req-1'),
      mode: 'inspect',
      bindingDigest: sha('bind-1'),
      operationDigest: sha('op-1'),
      resolvedTargetDigest: sha('target-1'),
      sourceArtifactId: 'art_11111111-1111-4111-8111-111111111111',
      expiresAt: '2026-12-31T23:59:59.000Z',
      state: 'approval_consumed',
    },
    sequence: 2,
    previousDigest: first.event.digest,
    occurredAtMs: 1_700_000_002_000,
  });
  const third = encodeApprovalClaimEvent({
    input: {
      claimId: 'claim-1',
      approvalId: 'appr-1',
      actorId: 'operator-1',
      projectId,
      idempotencyKey: 'idem-1',
      requestDigest: sha('req-1'),
      mode: 'inspect',
      bindingDigest: sha('bind-1'),
      operationDigest: sha('op-1'),
      resolvedTargetDigest: sha('target-1'),
      sourceArtifactId: 'art_11111111-1111-4111-8111-111111111111',
      expiresAt: '2026-12-31T23:59:59.000Z',
      state: 'reconciled_aborted',
      reason: 'reconciled_before_backup',
    },
    sequence: 3,
    previousDigest: second.event.digest,
    occurredAtMs: 1_700_000_003_000,
  });
  await writeFile(path.join(claimsRoot, CLAIM_JOURNAL_FILENAME), `${first.line}${second.line}${third.line}`, { mode: 0o600 });
}

test('APP_DISPOSITIONS explicitly classifies execution-authority, approval-claims, and approval-hmac-key', () => {
  const byId = new Map<string, string>(APP_DISPOSITIONS.map((entry) => [entry.id, entry.disposition]));
  assert.equal(byId.get('execution-authority'), 'excluded-live-audit-exported');
  assert.equal(byId.get('approval-claims'), 'excluded-live-audit-exported');
  assert.equal(byId.get('approval-hmac-key'), 'excluded-reprovision-required');
});

test('createApplicationBackup refuses unquiesced execution-authority-v1 stores', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-audit-auth-barrier-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await buildMinimalDataRoot(root);
  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');

  // 1. Active run blocks backup
  await mkdir(authorityRoot, { mode: 0o700 });
  const store = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true, now: () => 1_700_000_000_000 });
  const run = store.createRun({ actorId: 'op-1', scope: { productionRunId: 'prod-active-1', k: 'v' } });
  const approval = store.issueApproval({ runId: run.runId, actorId: 'op-1', expiresAt: 1_700_000_060_000 });
  store.close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });

  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'backup-active-run')),
    /active or unresolved runs/i,
  );
  await assert.rejects(lstat(path.join(root, 'backup-active-run')), { code: 'ENOENT' });

  // Retire the run so DB is quiescent, then test recovery-receipts barrier
  const reopen = openExecutionAuthority({ dataRoot: authorityRoot, now: () => 1_700_000_000_100 });
  reopen.revokeApproval({ runId: run.runId, actorId: 'op-1', approvalId: approval.approvalId });
  reopen.close();

  const receiptPath = path.join(authorityRoot, 'recovery-receipts', 'receipt-1.json');
  await writeFile(receiptPath, '{"barrier":true}', { mode: 0o600 });
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'backup-receipt')),
    /active recovery receipts/i,
  );
  await rm(receiptPath);

  // SQLite WAL sidecar blocks backup
  const walPath = path.join(authorityRoot, 'execution-authority-v1.sqlite-wal');
  await writeFile(walPath, 'wal-bytes', { mode: 0o600 });
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'backup-wal')),
    /active SQLite journal files/i,
  );
});

test('createApplicationBackup refuses unquiesced approval-claims-v1 stores', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-audit-claims-barrier-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildMinimalDataRoot(root);
  const claimsRoot = path.join(dataRoot, 'approval-claims-v1');

  // 1. Unreconciled non-terminal claim blocks backup
  await writeTerminalClaimsJournal(claimsRoot, project.projectId, 'claim_pending');
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'backup-unreconciled')),
    /unreconciled or active claims/i,
  );

  // 2. Torn tail without newline blocks backup
  await writeFile(path.join(claimsRoot, CLAIM_JOURNAL_FILENAME), '{"torn":true', { mode: 0o600 });
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'backup-torn')),
    /unterminated tail/i,
  );

  // 3. Active claims.writer-lock blocks backup
  await writeTerminalClaimsJournal(claimsRoot, project.projectId, 'reconciled_completed');
  await writeFile(path.join(claimsRoot, CLAIM_WRITER_LOCK_FILENAME), '{"pid":999}', { mode: 0o600 });
  await assert.rejects(
    createApplicationBackup(dataRoot, path.join(root, 'backup-lock')),
    /active writer lock/i,
  );
});

test('quiescent backup exports sanitized audit snapshots and restores them read-only with zero live carryover', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-audit-roundtrip-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildMinimalDataRoot(root);

  const seeded = await seedQuiescentAuthorityStore(path.join(dataRoot, 'execution-authority-v1'));
  await writeTerminalClaimsJournal(path.join(dataRoot, 'approval-claims-v1'), project.projectId, 'reconciled_completed');
  await initializeNativeApprovalKey(dataRoot);
  const keyText = (await readFile(path.join(dataRoot, 'native-approval-hmac.key'), 'utf8')).trim();

  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);

  const authAuditPath = path.join(bundle, 'payload', AUDIT_ARCHIVE_DIR, EXECUTION_AUTHORITY_AUDIT_FILE);
  const claimsAuditPath = path.join(bundle, 'payload', AUDIT_ARCHIVE_DIR, APPROVAL_CLAIMS_AUDIT_FILE);
  const authAuditText = await readFile(authAuditPath, 'utf8');
  const claimsAuditText = await readFile(claimsAuditPath, 'utf8');

  assert.equal(authAuditText.includes(keyText), false);
  assert.equal(authAuditText.includes('root_ino'), false);
  assert.equal(authAuditText.includes('db_ino'), false);
  assert.equal(claimsAuditText.includes(keyText), false);
  assert.equal(claimsAuditText.includes('approvalStorePath'), false);

  const authAudit = JSON.parse(authAuditText) as {
    readOnlyForensicArchive: boolean;
    runs: Array<{ runId: string; state: string }>;
    retirements: Array<{ retirementDigest: string }>;
    audit: Array<{ seq: number }>;
  };
  assert.equal(authAudit.readOnlyForensicArchive, true);
  assert.equal(authAudit.runs.length, 1);
  assert.equal(authAudit.runs[0]?.runId, seeded.runId);
  assert.equal(authAudit.runs[0]?.state, 'retired');
  assert.equal(authAudit.retirements[0]?.retirementDigest, seeded.retirementDigest);
  assert.ok(authAudit.audit.length >= 1);

  const claimsAudit = JSON.parse(claimsAuditText) as {
    readOnlyForensicArchive: boolean;
    claims: Array<{ claimId: string; state: string }>;
  };
  assert.equal(claimsAudit.readOnlyForensicArchive, true);
  assert.equal(claimsAudit.claims.length, 1);
  assert.equal(claimsAudit.claims[0]?.state, 'reconciled_aborted');

  const restored = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restored);

  const restoredAuditDir = path.join(restored, RESTORED_AUDIT_ARCHIVE_DIR);
  const restoredAuthPath = path.join(restoredAuditDir, EXECUTION_AUTHORITY_AUDIT_FILE);
  const restoredClaimsPath = path.join(restoredAuditDir, APPROVAL_CLAIMS_AUDIT_FILE);
  assert.equal((await lstat(restoredAuditDir)).mode & 0o777, 0o700);
  assert.equal((await lstat(restoredAuthPath)).mode & 0o777, 0o400);
  assert.equal((await lstat(restoredClaimsPath)).mode & 0o777, 0o400);
  assert.equal(await readFile(restoredAuthPath, 'utf8'), authAuditText);
  assert.equal(await readFile(restoredClaimsPath, 'utf8'), claimsAuditText);

  await assert.rejects(lstat(path.join(restored, 'execution-authority-v1')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(restored, 'approval-claims-v1')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(restored, 'native-approval-hmac.key')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(restored, AUDIT_ARCHIVE_DIR)), { code: 'ENOENT' });
});

test('restoreApplicationBackup rejects tampered audit-archive-v1 schema and restores legacy v1 archives cleanly', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-audit-compat-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await buildMinimalDataRoot(root);

  // 1. Legacy v1 archive (10-entry LEGACY_APP_DISPOSITIONS, no audit-archive-v1) restores cleanly
  const legacyBundle = path.join(root, 'legacy-bundle');
  await createApplicationBackup(dataRoot, legacyBundle);
  const manifestPath = path.join(legacyBundle, 'application-backup-manifest-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
  manifest.stores = [...LEGACY_APP_DISPOSITIONS];
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });

  const legacyRestored = path.join(root, 'legacy-restored');
  await restoreApplicationBackup(legacyBundle, legacyRestored);
  await assert.rejects(lstat(path.join(legacyRestored, RESTORED_AUDIT_ARCHIVE_DIR)), { code: 'ENOENT' });

  // 2. Tampered audit archive schema (non-terminal run state) is rejected on restore
  await seedQuiescentAuthorityStore(path.join(dataRoot, 'execution-authority-v1'));
  const badBundle = path.join(root, 'bad-audit-bundle');
  await createApplicationBackup(dataRoot, badBundle);
  const badAuthPath = path.join(badBundle, 'payload', AUDIT_ARCHIVE_DIR, EXECUTION_AUTHORITY_AUDIT_FILE);
  const badPayload = JSON.parse(await readFile(badAuthPath, 'utf8')) as { runs: Array<{ state: string }> };
  badPayload.runs[0]!.state = 'dispatching';
  const badBytes = Buffer.from(JSON.stringify(badPayload), 'utf8');
  await writeFile(badAuthPath, badBytes, { mode: 0o600 });
  const badManifestPath = path.join(badBundle, 'application-backup-manifest-v1.json');
  const badManifest = JSON.parse(await readFile(badManifestPath, 'utf8')) as {
    totalBytes: number;
    files: Array<{ path: string; sizeBytes: number; sha256: string }>;
  };
  const entry = badManifest.files.find((f) => f.path === `${AUDIT_ARCHIVE_DIR}/${EXECUTION_AUTHORITY_AUDIT_FILE}`)!;
  badManifest.totalBytes = badManifest.totalBytes - entry.sizeBytes + badBytes.length;
  entry.sizeBytes = badBytes.length;
  entry.sha256 = sha(badBytes);
  await writeFile(badManifestPath, JSON.stringify(badManifest), { mode: 0o600 });

  await assert.rejects(
    restoreApplicationBackup(badBundle, path.join(root, 'bad-restored')),
    /Audit archive snapshot violates schema/i,
  );
});

test('completeRestoreReprovision rejects carried-over approval-claims-v1 entries and locks', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprovision-claims-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot, project } = await buildMinimalDataRoot(root);

  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);
  const restored = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restored);

  const claimsRoot = path.join(restored, 'approval-claims-v1');
  await writeTerminalClaimsJournal(claimsRoot, project.projectId, 'reconciled_completed');
  await assert.rejects(
    completeRestoreReprovision(restored, { initializeIfMissing: true }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*approval claims/i,
  );

  // Replace journal with empty file, add writer lock -> still rejected
  await writeFile(path.join(claimsRoot, CLAIM_JOURNAL_FILENAME), '', { mode: 0o600 });
  await writeFile(path.join(claimsRoot, CLAIM_WRITER_LOCK_FILENAME), '{"pid":1}', { mode: 0o600 });
  await assert.rejects(
    completeRestoreReprovision(restored, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL.*writer lock/i,
  );

  // Remove lock (empty journal remains) -> succeeds and removes restore marker
  await rm(path.join(claimsRoot, CLAIM_WRITER_LOCK_FILENAME));
  const result = await completeRestoreReprovision(restored, { initializeIfMissing: false });
  assert.equal(result.markerRemoved, true);
  await assert.rejects(lstat(path.join(restored, 'application-restore-state-v1.json')), { code: 'ENOENT' });
});

test('startup fences external executionAuthorityRoot and HMAC key overrides while restore marker exists', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-startup-fence-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { dataRoot } = await buildMinimalDataRoot(root);

  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);
  const restored = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restored);

  const externalAuthority = path.join(root, 'external-authority');
  await seedQuiescentAuthorityStore(externalAuthority);
  const externalKey = 'a'.repeat(64);
  const previousEnvKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = externalKey;
  t.after(() => {
    if (previousEnvKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = previousEnvKey;
  });

  // External executionAuthorityRoot is fenced to the restored dataRoot default
  assert.equal(
    resolveExecutionAuthorityRoot(restored, externalAuthority),
    path.join(restored, 'execution-authority-v1'),
  );
  assert.equal(await loadFencedNativeApprovalKey(restored), undefined);

  // initializeAutoModeAuthority returns undefined and does NOT auto-create key or authority while marker exists
  const repo = await createLeasedTestProjectRepository(restored);
  await repo.ensureInitialized();
  const fencedKey = await initializeAutoModeAuthority({
    dataRoot: restored,
    executionAuthorityRoot: externalAuthority,
    explicitAuthorityRoot: true,
    envApprovalHmacKey: externalKey,
    automaticLocal: true,
    readOnly: false,
    repository: repo,
  });
  assert.equal(fencedKey, undefined);
  await assert.rejects(lstat(path.join(restored, 'execution-authority-v1')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(restored, 'native-approval-hmac.key')), { code: 'ENOENT' });

  // createAppServer also boots cleanly with fenced authority & key
  const app = await createAppServer({
    dataRoot: restored,
    projectRepository: repo,
    executionAuthorityRoot: externalAuthority,
    approvalHmacKey: externalKey,
    localMode: 'manual',
    pairingSecret: 'test-pairing-secret-1234567890abcdef',
  });
  assert.ok(app);
  await releaseLeasedTestProjectRepository(repo);

  // After reprovision-restored removes marker, external executionAuthorityRoot resolves normally
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  await completeRestoreReprovision(restored, { initializeIfMissing: true });
  assert.equal(resolveExecutionAuthorityRoot(restored, externalAuthority), externalAuthority);
  assert.ok(await loadFencedNativeApprovalKey(restored));
});
