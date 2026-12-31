import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { createAppServer } from '../server.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import {
  APP_DISPOSITIONS,
  ApplicationManifestSchema,
  completeRestoreReprovision,
  createApplicationBackup,
  restoreApplicationBackup,
} from '../src/server/local-backup.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { encodeApprovalClaimEvent, ZERO_DIGEST } from '../src/server/r02/claim-journal-codec.ts';
import { CLAIM_JOURNAL_FILENAME, CLAIM_WRITER_LOCK_FILENAME } from '../src/server/r02/claim-journal-io.ts';
import { LEGACY_APP_DISPOSITIONS } from '../src/server/r03/backup-contracts.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

async function createMinimalDataRoot(baseDir: string, name = 'data') {
  const dataRoot = path.join(baseDir, name);
  await mkdir(dataRoot, { mode: 0o700 });
  const repo = await createLeasedTestProjectRepository(dataRoot);
  await repo.ensureInitialized();
  const project = repo.createProject({ name: 'Barrier Test', publicationTitle: 'Journal' });
  const docx = await buildSyntheticDocxBuffer('simple-article');
  const idml = await buildSyntheticIdmlBuffer('minimal-valid');
  await repo.ingestBuffer(project.projectId, 'story.docx', docx, false);
  await repo.ingestBuffer(project.projectId, 'template.idml', idml, false);
  await releaseLeasedTestProjectRepository(repo);

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  await artifacts.putSource({ projectId: project.projectId, bytes: docx });

  const jobs = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobs.load();
  return { dataRoot, projectId: project.projectId };
}

async function initCleanAuthority(dataRoot: string): Promise<string> {
  const authorityRoot = path.join(dataRoot, 'execution-authority-v1');
  await mkdir(authorityRoot, { mode: 0o700 });
  openExecutionAuthority({ dataRoot: authorityRoot, initialize: true }).close();
  await mkdir(path.join(authorityRoot, 'recovery-receipts'), { mode: 0o700 });
  return authorityRoot;
}

function seedAuthorityRunRow(authorityRoot: string, runId: string, state: string): void {
  const dbPath = path.join(authorityRoot, 'execution-authority-v1.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      'INSERT INTO runs(run_id, production_run_id, actor_id, scope_json, scope_digest, state, retirement_digest) ' +
      'VALUES(?, ?, ?, ?, ?, ?, NULL)',
    ).run(runId, `prod-${runId}`, 'operator-1', '{}', sha(runId), state);
  } finally {
    db.close();
  }
}

function seedActiveReservationRow(authorityRoot: string, runId: string): void {
  const dbPath = path.join(authorityRoot, 'execution-authority-v1.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    const scopeDigest = sha(runId);
    db.prepare(
      'INSERT INTO approvals(approval_id, run_id, actor_id, scope_digest, issued_at, expires_at, retirement_digest, used) ' +
      'VALUES(?, ?, ?, ?, 1000, 9999999, NULL, 1)',
    ).run(`appr-${runId}`, runId, 'operator-1', scopeDigest);
    db.prepare(
      'INSERT INTO admissions(admission_id, run_id, approval_id, job_id, idempotency_key, request_digest, state) ' +
      'VALUES(?, ?, ?, ?, ?, ?, ?)',
    ).run(`adm-${runId}`, runId, `appr-${runId}`, `job-${runId}`, `idem-${runId}`, sha('req'), 'reserved');
    db.prepare(
      'INSERT INTO reservations(reservation_id, admission_id, run_id, state, host_slot) VALUES(?, ?, ?, ?, 1)',
    ).run(`res-${runId}`, `adm-${runId}`, runId, 'reserved');
  } finally {
    db.close();
  }
}

function buildClaimJournalLines(states: ReadonlyArray<'claim_pending' | 'rejected_before_consume'>): string {
  let prevDigest = ZERO_DIGEST;
  let seq = 0;
  const lines: string[] = [];
  for (const state of states) {
    seq += 1;
    const encoded = encodeApprovalClaimEvent({
      input: {
        claimId: 'claim-1',
        approvalId: 'approval-1',
        actorId: 'operator-1',
        projectId: 'project-1',
        idempotencyKey: 'idem-1',
        requestDigest: sha('req'),
        bindingDigest: sha('bind'),
        operationDigest: sha('op'),
        resolvedTargetDigest: sha('target'),
        sourceArtifactId: 'art-1',
        expiresAt: '2027-01-01T00:00:00.000Z',
        state,
      },
      sequence: seq,
      previousDigest: prevDigest,
      occurredAtMs: 1_700_000_000_000 + seq * 1000,
    });
    prevDigest = encoded.event.digest;
    lines.push(encoded.line);
  }
  return lines.join('');
}

test('APP_DISPOSITIONS classifies zero-carryover stores and restore accepts both 13-entry and legacy 10-entry v1 manifests', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-disp-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dispositionById = new Map<string, string>(APP_DISPOSITIONS.map((entry) => [entry.id, entry.disposition]));
  assert.equal(dispositionById.get('execution-authority'), 'excluded-reprovision-offline');
  assert.equal(dispositionById.get('approval-claims'), 'excluded-zero-carryover');
  assert.equal(dispositionById.get('approval-hmac-key'), 'excluded-reprovision-offline');
  assert.equal(APP_DISPOSITIONS.length, 13);
  assert.equal(LEGACY_APP_DISPOSITIONS.length, 10);

  const { dataRoot } = await createMinimalDataRoot(root);
  const bundle = path.join(root, 'bundle-v13');
  await createApplicationBackup(dataRoot, bundle);

  const manifestPath = path.join(bundle, 'application-backup-manifest-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.stores.length, 13);

  const restoredV13 = path.join(root, 'restored-v13');
  await restoreApplicationBackup(bundle, restoredV13);
  assert.ok((await lstat(path.join(restoredV13, 'application-restore-state-v1.json'))).isFile());

  const legacyManifest = { ...manifest, stores: [...LEGACY_APP_DISPOSITIONS] };
  assert.equal(ApplicationManifestSchema.safeParse(legacyManifest).success, true);
  await writeFile(manifestPath, JSON.stringify(legacyManifest), { mode: 0o600 });

  const restoredLegacy = path.join(root, 'restored-legacy');
  await restoreApplicationBackup(bundle, restoredLegacy);
  assert.ok((await lstat(path.join(restoredLegacy, 'application-restore-state-v1.json'))).isFile());

  const tamperedManifest = { ...manifest, stores: [...LEGACY_APP_DISPOSITIONS.slice(0, 9), { id: 'fake', disposition: 'bad' }] };
  await writeFile(manifestPath, JSON.stringify(tamperedManifest), { mode: 0o600 });
  await assert.rejects(restoreApplicationBackup(bundle, path.join(root, 'restored-tampered')), /inconsistent/i);
});

test('createApplicationBackup refuses non-terminal authority runs, active host_slot reservations, and pending recovery receipts', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-auth-barrier-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const { dataRoot } = await createMinimalDataRoot(root);
  const authorityRoot = await initCleanAuthority(dataRoot);

  // Pending recovery receipt blocks backup
  const receiptPath = path.join(authorityRoot, 'recovery-receipts', 'pending-receipt.json');
  await writeFile(receiptPath, '{"pending":true}', { mode: 0o600 });
  await assert.rejects(createApplicationBackup(dataRoot, path.join(root, 'b-receipt')), /pending recovery receipts/i);
  await assert.rejects(lstat(path.join(root, 'b-receipt')), { code: 'ENOENT' });
  await rm(receiptPath);

  // Non-terminal run blocks backup
  seedAuthorityRunRow(authorityRoot, 'run-active', 'dispatching');
  await assert.rejects(createApplicationBackup(dataRoot, path.join(root, 'b-run')), /unresolved run/i);

  // Terminal run with active host_slot reservation still blocks backup
  const dbPath = path.join(authorityRoot, 'execution-authority-v1.sqlite');
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE runs SET state='succeeded' WHERE run_id='run-active'").run();
  db.close();
  seedActiveReservationRow(authorityRoot, 'run-active');
  await assert.rejects(createApplicationBackup(dataRoot, path.join(root, 'b-slot')), /host_slot/i);

  // Releasing host_slot allows clean backup
  const db2 = new DatabaseSync(dbPath);
  db2.prepare("UPDATE reservations SET state='retired', host_slot=NULL WHERE reservation_id='res-run-active'").run();
  db2.close();
  const okBundle = path.join(root, 'b-ok');
  const result = await createApplicationBackup(dataRoot, okBundle);
  assert.ok(result.fileCount > 0);
});

test('createApplicationBackup refuses approval-claims-v1 writer locks, unreconciled claims, and corrupt journals read-only', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-claim-barrier-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const { dataRoot } = await createMinimalDataRoot(root);
  const claimsRoot = path.join(dataRoot, 'approval-claims-v1');
  await mkdir(claimsRoot, { mode: 0o700 });

  // Active writer lock blocks backup without auto-breaking lock
  const lockPath = path.join(claimsRoot, CLAIM_WRITER_LOCK_FILENAME);
  await writeFile(lockPath, '999999\n', { mode: 0o600 });
  await assert.rejects(createApplicationBackup(dataRoot, path.join(root, 'b-lock')), /claims\.writer-lock/i);
  assert.equal(await readFile(lockPath, 'utf8'), '999999\n');
  await rm(lockPath);

  // Unreconciled claim blocks backup
  const journalPath = path.join(claimsRoot, CLAIM_JOURNAL_FILENAME);
  const pendingContent = buildClaimJournalLines(['claim_pending']);
  await writeFile(journalPath, pendingContent, { mode: 0o600 });
  await assert.rejects(createApplicationBackup(dataRoot, path.join(root, 'b-unreconciled')), /unreconciled approval claim/i);

  // Torn/corrupt journal blocks backup without mutating journal
  const tornContent = `${pendingContent}{"partial":`;
  await writeFile(journalPath, tornContent, { mode: 0o600 });
  await assert.rejects(createApplicationBackup(dataRoot, path.join(root, 'b-torn')), /torn tail/i);
  assert.equal(await readFile(journalPath, 'utf8'), tornContent);

  // Reconciled terminal claim allows backup
  const reconciledContent = buildClaimJournalLines(['claim_pending', 'rejected_before_consume']);
  await writeFile(journalPath, reconciledContent, { mode: 0o600 });
  const result = await createApplicationBackup(dataRoot, path.join(root, 'b-reconciled'));
  assert.ok(result.fileCount > 0);
});

test('completeRestoreReprovision refuses marker removal if approval-claims-v1 has a writer lock or carried-over claims', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-reprov-claims-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const { dataRoot } = await createMinimalDataRoot(root);
  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);
  const restoredRoot = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restoredRoot);

  const markerPath = path.join(restoredRoot, 'application-restore-state-v1.json');
  const claimsRoot = path.join(restoredRoot, 'approval-claims-v1');
  await mkdir(claimsRoot, { mode: 0o700 });

  // 1. Writer lock blocks marker removal
  const lockPath = path.join(claimsRoot, CLAIM_WRITER_LOCK_FILENAME);
  await writeFile(lockPath, '12345\n', { mode: 0o600 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: true }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  assert.ok((await lstat(markerPath)).isFile());
  await rm(lockPath);

  // 2. Carried-over claim journal blocks marker removal
  const journalPath = path.join(claimsRoot, CLAIM_JOURNAL_FILENAME);
  await writeFile(journalPath, buildClaimJournalLines(['claim_pending', 'rejected_before_consume']), { mode: 0o600 });
  await assert.rejects(
    completeRestoreReprovision(restoredRoot, { initializeIfMissing: false }),
    /PREMATURE_RESTORE_MARKER_REMOVAL/,
  );
  assert.ok((await lstat(markerPath)).isFile());

  // 3. Clearing carried-over claims allows reprovisioning to unlink marker
  await rm(journalPath);
  const result = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: false });
  assert.equal(result.markerRemoved, true);
  await assert.rejects(lstat(markerPath), { code: 'ENOENT' });
});

test('createAppServer fences external authority and HMAC key overrides while application-restore-state-v1.json exists', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-startup-fence-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const { dataRoot } = await createMinimalDataRoot(root);
  const bundle = path.join(root, 'bundle');
  await createApplicationBackup(dataRoot, bundle);
  const restoredRoot = path.join(root, 'restored');
  await restoreApplicationBackup(bundle, restoredRoot);

  const externalAuthority = path.join(root, 'external-authority');
  await mkdir(externalAuthority, { mode: 0o700 });
  openExecutionAuthority({ dataRoot: externalAuthority, initialize: true }).close();
  await mkdir(path.join(externalAuthority, 'recovery-receipts'), { mode: 0o700 });

  const prevKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  const prevKeyFile = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  t.after(() => {
    if (prevKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = prevKey;
    if (prevKeyFile === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = prevKeyFile;
  });

  const repo = await createLeasedTestProjectRepository(restoredRoot);
  let repoReleased = false;
  t.after(async () => {
    if (!repoReleased) await releaseLeasedTestProjectRepository(repo);
  });

  // 1. Explicit external executionAuthorityRoot is refused
  await assert.rejects(
    createAppServer({ dataRoot: restoredRoot, projectRepository: repo, executionAuthorityRoot: externalAuthority }),
    /RESTORE_REPROVISION_REQUIRED/,
  );

  // 2. Explicit options.approvalHmacKey is refused
  await assert.rejects(
    createAppServer({ dataRoot: restoredRoot, projectRepository: repo, approvalHmacKey: 'k'.repeat(48) }),
    /RESTORE_REPROVISION_REQUIRED/,
  );

  // 3. FOLIOWEAVE_APPROVAL_HMAC_KEY env override is refused
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = 'e'.repeat(48);
  await assert.rejects(
    createAppServer({ dataRoot: restoredRoot, projectRepository: repo }),
    /RESTORE_REPROVISION_REQUIRED/,
  );
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;

  // 4. FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE env override is refused
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = path.join(root, 'external.key');
  await assert.rejects(
    createAppServer({ dataRoot: restoredRoot, projectRepository: repo }),
    /RESTORE_REPROVISION_REQUIRED/,
  );
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;

  // 5. Starting without external overrides succeeds for inspection and does NOT auto-initialize authority or key
  const app = await createAppServer({ dataRoot: restoredRoot, projectRepository: repo, automaticLocal: true });
  assert.ok(app);
  await assert.rejects(lstat(path.join(restoredRoot, 'execution-authority-v1')), { code: 'ENOENT' });
  await assert.rejects(lstat(path.join(restoredRoot, 'native-approval-hmac.key')), { code: 'ENOENT' });

  // 6. After offline reprovision-restored removes marker, startup works normally
  await releaseLeasedTestProjectRepository(repo);
  repoReleased = true;
  const reprov = await completeRestoreReprovision(restoredRoot, { initializeIfMissing: true });
  assert.equal(reprov.markerRemoved, true);

  const repoAfter = await createLeasedTestProjectRepository(restoredRoot);
  t.after(() => releaseLeasedTestProjectRepository(repoAfter));
  const appAfter = await createAppServer({
    dataRoot: restoredRoot,
    projectRepository: repoAfter,
    executionAuthorityRoot: externalAuthority,
    localMode: 'manual',
    pairingSecret: randomUUID(),
  });
  assert.ok(appAfter);
});
