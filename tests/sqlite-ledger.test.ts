import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  buildResolvedTargetProjection,
  SCHEMA_VERSION,
  type EditOperation,
  type IdmlInspectionReport,
  type SemanticDocumentContext,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  admitApprovedNativeOperation,
  ApprovalAdmissionError,
  ApprovalClaimJournal,
  computeTargetSafetyFacts,
  sha256Utf8NfcJson,
} from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { executionAdmissionRequestDigest, openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { createApplicationBackup, restoreApplicationBackup } from '../src/server/local-backup.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { IdempotencyConflictError, NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import {
  importLegacyLedgersIntoSqlite,
  LEDGER_FILENAME,
  UnifiedSqliteLedger,
} from '../src/server/sqlite-ledger.ts';

const hash = (ch: string) => ch.repeat(64);
const PAIRING_SECRET = 'sqlite-ledger-test-pairing-secret-0123456789abcdef';

function buildSemanticContext(
  report: IdmlInspectionReport,
  sourceSha256: string,
  knownArchetypeIds: ReadonlySet<string>,
): SemanticDocumentContext {
  const resolvedFieldSnapshot = new Map<string, string | number | boolean | null>([
    ['document.fingerprint', report.documentFingerprint],
    ['document.sha256', sourceSha256],
  ]);
  for (const story of report.stories) {
    resolvedFieldSnapshot.set(`story:${story.storyId}.active`, story.isActive);
    resolvedFieldSnapshot.set(`story:${story.storyId}.storyContext`, story.storyContext);
    resolvedFieldSnapshot.set(`story:${story.storyId}.editSafety`, story.editSafety);
  }
  for (const frame of report.textFrames) {
    resolvedFieldSnapshot.set(`frame:${frame.frameId}.parentStoryId`, frame.parentStoryId);
  }
  return {
    fingerprint: report.documentFingerprint,
    sourceSha256,
    activeStoryIds: new Set(report.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)),
    masterOnlyStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'master-spread-only').map((s) => s.storyId)),
    hiddenStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'hidden-only').map((s) => s.storyId)),
    unsupportedStoryIds: new Set(report.stories.filter((s) => s.editSafety === 'unsupported-read-only').map((s) => s.storyId)),
    knownFrameIds: new Set([
      ...report.textFrames.filter((f) => f.spreadType === 'document-spread' && f.isVisible).map((f) => f.frameId),
      ...report.imageFrames.filter((f) => f.spreadType === 'document-spread' && f.isVisible).map((f) => f.frameId),
    ]),
    knownArchetypeIds,
    approvedOperationIds: new Set(),
    resolvedFieldSnapshot,
  };
}

async function createAdmissionFixture(t: test.TestContext, options: { useSqlite: boolean }) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-sqlite-fixture-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  let nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  const now = () => nowMs;

  const repository = await createLeasedTestProjectRepository(root);
  t.after(() => releaseLeasedTestProjectRepository(repository));
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const ingested = await repository.ingestBuffer(project.projectId, 'sqlite-test.idml', idmlBytes, true);
  const file = ingested.file;
  const report = repository.getIdmlReport(file.fileId)!;
  const activeStory = report.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  const activeFrame = report.textFrames.find((f) => f.parentStoryId === activeStory.storyId && f.isVisible)!;

  const basePlan = snapshot.issuePlans[0]!;
  const article = basePlan.articles[0]!;
  const confirmedPlan: VersionedIssuePlan = {
    ...basePlan,
    version: basePlan.version + 1,
    articles: basePlan.articles.map((item) =>
      item.articleId === article.articleId
        ? {
            ...item,
            targetIssueFileId: file.fileId,
            targetStoryId: activeStory.storyId,
            bindingStatus: 'confirmed' as const,
          }
        : item,
    ),
  };
  repository.saveIssuePlan(confirmedPlan);

  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts-v1'), { now });
  await artifactStore.load();
  const sourceArtifact = await artifactStore.putSource({ projectId: project.projectId, bytes: idmlBytes });

  const jobsRoot = path.join(root, 'native-jobs-v1');
  const claimsRoot = path.join(root, 'approval-claims-v1');
  const approvalStorePath = path.join(root, 'approval-records-v1.json');

  let ledger: UnifiedSqliteLedger | undefined;
  if (options.useSqlite) {
    ledger = new UnifiedSqliteLedger(path.join(jobsRoot, LEDGER_FILENAME));
    t.after(() => ledger!.close());
  }

  const approvalStore = new LocalApprovalStore(approvalStorePath, { now, ...(ledger ? { ledger } : {}) });
  const jobStore = new NativeJobStore(jobsRoot, { now, ...(ledger ? { ledger } : {}) });
  const claimJournal = new ApprovalClaimJournal(claimsRoot, { now, approvalStorePath, ...(ledger ? { ledger } : {}) });
  await Promise.all([approvalStore.load(), jobStore.load(), claimJournal.load()]);

  const pairing = new LocalPairing(PAIRING_SECRET, { now });
  const paired = pairing.pair(PAIRING_SECRET)!;

  const operation: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-sqlite-01',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: activeStory.storyId, frameId: activeFrame.frameId },
    sourceArticleId: article.articleId,
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
    preserve: [],
    requiresApproval: true,
  };

  const createApproval = async (op: EditOperation = operation) => {
    const effectiveOp: EditOperation = { ...op, requiresApproval: true };
    const operationDigest = sha256Utf8NfcJson(effectiveOp);
    const targetSafetyFacts = computeTargetSafetyFacts(report, confirmedPlan, effectiveOp);
    const resolvedTargetDigest = sha256Utf8NfcJson(
      buildResolvedTargetProjection({
        projectId: project.projectId,
        documentId: file.fileId,
        documentFingerprint: report.documentFingerprint,
        sourceArtifactId: sourceArtifact.artifactId,
        sourceSha256: file.sha256,
        planId: confirmedPlan.planId,
        planVersion: confirmedPlan.version,
        operationDigest,
        operation: effectiveOp.operation,
        target: effectiveOp.target,
        ...(effectiveOp.sourceArticleId !== undefined ? { sourceArticleId: effectiveOp.sourceArticleId } : {}),
        ...(effectiveOp.bindingState !== undefined ? { bindingState: effectiveOp.bindingState } : {}),
        targetSafetyFacts,
      }),
    );
    const scope: ApprovalScope = {
      projectId: project.projectId,
      documentId: file.fileId,
      sourceSha256: file.sha256,
      documentFingerprint: report.documentFingerprint,
      operationDigest,
      planId: confirmedPlan.planId,
      planVersion: confirmedPlan.version,
      capabilities: ['replace-story-content'],
      sourceArtifactId: sourceArtifact.artifactId,
      resolvedTargetDigest,
    };
    return approvalStore.create(scope, paired.identity.actorId, new Date(now() + 300_000).toISOString());
  };

  const resolveCurrentState = async () => {
    const currentFile = repository.getFile(file.fileId)!;
    const currentReport = repository.getIdmlReport(file.fileId)!;
    const currentPlan = repository.getIssuePlan(confirmedPlan.planId)!;
    const snap = repository.getWorkspaceSnapshot(project.projectId)!;
    const semanticContext = buildSemanticContext(
      currentReport,
      currentFile.sha256,
      new Set(snap.archetypes.map((a) => a.archetypeId)),
    );
    return {
      file: currentFile,
      report: currentReport,
      plan: currentPlan,
      sourceArtifact,
      semanticContext,
    };
  };

  const admit = (params: {
    approvalId: string;
    idempotencyKey: string;
    op?: EditOperation;
    fault?: (point: string) => void | Promise<void>;
  }) =>
    admitApprovedNativeOperation({
      claimJournal,
      approvalStore,
      jobStore,
      sessionIdentity: paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: project.projectId,
      fileId: file.fileId,
      planId: confirmedPlan.planId,
      expectedVersion: confirmedPlan.version,
      approvalId: params.approvalId,
      idempotencyKey: params.idempotencyKey,
      mode: 'mutate',
      operation: params.op ?? operation,
      resolveCurrentState,
      now,
      ...(params.fault ? { fault: params.fault } : {}),
    });

  return {
    root,
    jobsRoot,
    claimsRoot,
    approvalStorePath,
    ledger,
    project,
    approvalStore,
    jobStore,
    claimJournal,
    operation,
    createApproval,
    admit,
  };
}

test('UnifiedSqliteLedger enforces 0600 permissions, WAL mode, cached statements, and append-only event triggers', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-sqlite-ledger-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledgerDir = path.join(root, 'native-jobs-v1');
  const dbPath = path.join(ledgerDir, LEDGER_FILENAME);

  const ledger = new UnifiedSqliteLedger(dbPath);
  t.after(() => ledger.close());

  const dirStat = await lstat(ledgerDir);
  assert.equal(dirStat.mode & 0o777, 0o700);
  const fileStat = await lstat(dbPath);
  assert.equal(fileStat.mode & 0o777, 0o600);

  // Verify WAL mode via a separate inspection connection.
  const inspectDb = new DatabaseSync(dbPath);
  t.after(() => inspectDb.close());
  const journalMode = (inspectDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
  assert.equal(journalMode.toLowerCase(), 'wal');

  const jobs = new NativeJobStore(ledgerDir, { ledger });
  await jobs.load();
  const job = await jobs.create({
    projectId: 'proj_1',
    idempotencyKey: 'idem_1',
    requestDigest: hash('1'),
    mode: 'inspect',
    documentId: 'doc_1',
    sourceArtifactId: 'art_1',
    sourceSha256: hash('2'),
    issuePlanId: 'plan_1',
    issuePlanVersion: 1,
  });
  await jobs.transition(job.jobId, 'running');
  await jobs.transition(job.jobId, 'succeeded');

  const cachedAfterFirst = ledger.getCachedStatementCount();
  assert.ok(cachedAfterFirst > 0, 'prepared statements should be cached');

  // Repeating identical operations reuses cached prepared statements without unbounded growth.
  const job2 = await jobs.create({
    projectId: 'proj_1',
    idempotencyKey: 'idem_2',
    requestDigest: hash('3'),
    mode: 'inspect',
    documentId: 'doc_1',
    sourceArtifactId: 'art_1',
    sourceSha256: hash('2'),
    issuePlanId: 'plan_1',
    issuePlanVersion: 1,
  });
  await jobs.transition(job2.jobId, 'running');
  await jobs.transition(job2.jobId, 'succeeded');
  assert.equal(ledger.getCachedStatementCount(), cachedAfterFirst);

  // Immutability triggers prevent updating or deleting job_events rows.
  assert.throws(
    () => inspectDb.exec("UPDATE job_events SET digest = 'tampered' WHERE sequence = 1"),
    /IMMUTABLE_JOB_EVENTS/,
  );
  assert.throws(
    () => inspectDb.exec('DELETE FROM job_events WHERE sequence = 1'),
    /IMMUTABLE_JOB_EVENTS/,
  );

  // Hash-chain verification succeeds on intact ledger.
  const integrity = ledger.verifyIntegrity();
  assert.equal(integrity.jobEvents.count, 6);
  assert.equal(integrity.claimEvents.count, 0);
});

test('UnifiedSqliteLedger detects hash-chain tampering in job_events', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-sqlite-tamper-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledgerDir = path.join(root, 'native-jobs-v1');
  const dbPath = path.join(ledgerDir, LEDGER_FILENAME);

  const ledger = new UnifiedSqliteLedger(dbPath);
  const jobs = new NativeJobStore(ledgerDir, { ledger });
  await jobs.load();
  await jobs.create({
    projectId: 'proj_t',
    idempotencyKey: 'idem_t1',
    requestDigest: hash('a'),
    mode: 'inspect',
    documentId: 'doc_t',
    sourceArtifactId: 'art_t',
    sourceSha256: hash('b'),
    issuePlanId: 'plan_t',
    issuePlanVersion: 1,
  });
  ledger.close();

  // Drop trigger on an external connection to simulate on-disk tampering.
  const tamperDb = new DatabaseSync(dbPath);
  tamperDb.exec('DROP TRIGGER IF EXISTS immutable_job_events_update');
  tamperDb.exec(`UPDATE job_events SET digest = '${hash('f')}' WHERE sequence = 1`);
  tamperDb.close();

  const reopened = new UnifiedSqliteLedger(dbPath);
  t.after(() => reopened.close());
  assert.throws(() => reopened.verifyIntegrity(), /hash|digest|mismatch|corrupt/i);
});

test('SQLite WAL admission preserves FW-1.3.1 single-use approval consumption, idempotency, and crash-window reconciliation', async (t) => {
  const fx = await createAdmissionFixture(t, { useSqlite: true });
  const approval = await fx.createApproval();

  // 1. Atomic admission succeeds.
  const admitted = await fx.admit({
    approvalId: approval.approvalId,
    idempotencyKey: 'idem_sqlite_1',
  });
  assert.equal(admitted.outcome, 'admitted');
  assert.equal(admitted.claim.state, 'job_admitted');
  assert.ok(admitted.job);
  assert.equal(admitted.job.state, 'queued');

  // 2. Same idempotency key + same request/binding digests replays deterministically.
  const replayed = await fx.admit({
    approvalId: approval.approvalId,
    idempotencyKey: 'idem_sqlite_1',
  });
  assert.equal(replayed.outcome, 'existing-job');
  assert.equal(replayed.job?.jobId, admitted.job.jobId);
  assert.equal(replayed.claim.claimId, admitted.claim.claimId);

  // 3. Conflicting idempotency key with different operation fails closed.
  const conflictingOp: EditOperation = { ...fx.operation, operationId: 'op-sqlite-conflict' };
  await assert.rejects(
    () => fx.admit({
      approvalId: approval.approvalId,
      idempotencyKey: 'idem_sqlite_1',
      op: conflictingOp,
    }),
    (err: unknown) => err instanceof IdempotencyConflictError,
  );

  // 4. Reusing already-consumed approval under a new idempotency key fails closed (FW-1.3.1).
  await assert.rejects(
    () => fx.admit({
      approvalId: approval.approvalId,
      idempotencyKey: 'idem_sqlite_reuse_attempt',
    }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_APPROVAL_NOT_ACTIVE',
  );

  // 5. Crash window after-consume-before-claim-consumed reconciles cleanly.
  const approval2 = await fx.createApproval();
  await assert.rejects(
    () => fx.admit({
      approvalId: approval2.approvalId,
      idempotencyKey: 'idem_cw03',
      fault: (point) => {
        if (point === 'after-consume-before-claim-consumed') throw new Error('simulated crash CW-03');
      },
    }),
    /simulated crash CW-03/,
  );

  const reconciled = await fx.claimJournal.reconcileApprovalClaims({
    approvalStore: fx.approvalStore,
    jobStore: fx.jobStore,
  });
  assert.ok(reconciled.some((c) => c.idempotencyKey === 'idem_cw03' && c.state === 'reconciled_aborted'));
  const cw03Claim = await fx.claimJournal.findByIdempotency(fx.project.projectId, 'idem_cw03');
  assert.equal(cw03Claim?.state, 'reconciled_aborted');

  // 5b. Dispatched claim reconciles to reconciliation_required (never blind retry).
  await fx.claimJournal.markDispatched(admitted.claim.claimId, fx.jobStore);
  const dispatchedReconciled = await fx.claimJournal.reconcileApprovalClaims({
    approvalStore: fx.approvalStore,
    jobStore: fx.jobStore,
  });
  assert.ok(dispatchedReconciled.some((c) => c.claimId === admitted.claim.claimId && c.state === 'reconciliation_required'));

  // 6. Verify SHA-256 hash chains on both job_events and claim_events.
  const integrity = fx.ledger!.verifyIntegrity();
  assert.ok(integrity.jobEvents.count >= 1);
  assert.ok(integrity.claimEvents.count >= 4);
});

test('importLegacyLedgersIntoSqlite migrates legacy files deterministically, is idempotent, and rejects tampered journals', async (t) => {
  const fx = await createAdmissionFixture(t, { useSqlite: false });
  const approval = await fx.createApproval();
  const admitted = await fx.admit({
    approvalId: approval.approvalId,
    idempotencyKey: 'idem_legacy_1',
  });
  assert.ok(admitted.job);
  await fx.jobStore.transition(admitted.job.jobId, 'running');
  await fx.jobStore.transition(admitted.job.jobId, 'succeeded');

  const dbPath = path.join(fx.jobsRoot, LEDGER_FILENAME);
  const ledger = new UnifiedSqliteLedger(dbPath);
  t.after(() => ledger.close());

  const firstImport = await importLegacyLedgersIntoSqlite({
    ledger,
    jobsRoot: fx.jobsRoot,
    claimsRoot: fx.claimsRoot,
    approvalStorePath: fx.approvalStorePath,
  });
  assert.equal(firstImport.imported, true);
  assert.equal(firstImport.approvalsImported, 1);
  assert.equal(firstImport.claimsImported, 1);
  assert.equal(firstImport.jobsImported, 1);
  assert.ok(firstImport.jobEventsImported >= 3);
  assert.ok(firstImport.claimEventsImported >= 3);

  // Second run is a deterministic no-op.
  const secondImport = await importLegacyLedgersIntoSqlite({
    ledger,
    jobsRoot: fx.jobsRoot,
    claimsRoot: fx.claimsRoot,
    approvalStorePath: fx.approvalStorePath,
  });
  assert.equal(secondImport.imported, false);
  assert.equal(secondImport.jobsImported, 0);

  // SQLite-backed stores read back the exact migrated state.
  const sqliteApprovals = new LocalApprovalStore(fx.approvalStorePath, { ledger });
  const sqliteJobs = new NativeJobStore(fx.jobsRoot, { ledger });
  const sqliteClaims = new ApprovalClaimJournal(fx.claimsRoot, { ledger });
  await Promise.all([sqliteApprovals.load(), sqliteJobs.load(), sqliteClaims.load()]);

  const migratedJob = await sqliteJobs.get(admitted.job.jobId);
  assert.equal(migratedJob?.state, 'succeeded');
  assert.equal(migratedJob?.idempotencyKey, 'idem_legacy_1');
  const migratedClaim = await sqliteClaims.getClaim(admitted.claim.claimId);
  assert.equal(migratedClaim?.state, 'job_admitted');
  const migratedApproval = await sqliteApprovals.get(approval.approvalId);
  assert.ok(migratedApproval?.consumedAt);
  ledger.verifyIntegrity();

  // Tampered legacy journal fails closed during import.
  const tamperRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-sqlite-import-tamper-')));
  t.after(() => rm(tamperRoot, { recursive: true, force: true }));
  const tamperDir = path.join(tamperRoot, 'native-jobs-v1');
  const tamperJobs = new NativeJobStore(tamperDir);
  await tamperJobs.load();
  await tamperJobs.create({
    projectId: 'proj_bad',
    idempotencyKey: 'idem_bad',
    requestDigest: hash('7'),
    mode: 'inspect',
    documentId: 'doc_bad',
    sourceArtifactId: 'art_bad',
    sourceSha256: hash('8'),
    issuePlanId: 'plan_bad',
    issuePlanVersion: 1,
  });
  const journalPath = path.join(tamperDir, 'jobs.journal');
  const rawJournal = await readFile(journalPath, 'utf8');
  await writeFile(journalPath, rawJournal.replace(hash('7'), hash('9')), { mode: 0o600 });

  const tamperLedger = new UnifiedSqliteLedger(path.join(tamperDir, LEDGER_FILENAME));
  t.after(() => tamperLedger.close());
  await assert.rejects(
    () => importLegacyLedgersIntoSqlite({
      ledger: tamperLedger,
      jobsRoot: tamperDir,
      approvalStorePath: path.join(tamperRoot, 'approval-records-v1.json'),
    }),
    /hash|digest|tamper|corrupt/i,
  );
});

test('createApplicationBackup and restoreApplicationBackup checkpoint SQLite WAL ledger, strip approvals, and reconcile jobs', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-sqlite-backup-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const bundle = path.join(root, 'bundle');
  const restored = path.join(root, 'restored');
  await mkdir(dataRoot, { mode: 0o700 });

  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'SQLite Backup', publicationTitle: 'WAL Journal' });

  const artifacts = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifacts.load();
  const source = await artifacts.putSource({ projectId: project.projectId, bytes: Buffer.from('sqlite source bytes') });

  const nativeJobsDir = path.join(dataRoot, 'native-jobs-v1');
  const ledger = new UnifiedSqliteLedger(path.join(nativeJobsDir, LEDGER_FILENAME));
  const jobs = new NativeJobStore(nativeJobsDir, { ledger });
  const approvals = new LocalApprovalStore(path.join(dataRoot, 'approval-records-v1.json'), { ledger });
  await Promise.all([jobs.load(), approvals.load()]);

  const runningJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'sqlite-running',
    requestDigest: hash('a'),
    mode: 'inspect',
    documentId: 'doc_b',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan_b',
    issuePlanVersion: 1,
  });
  await jobs.transition(runningJob.jobId, 'running');

  const queuedJob = await jobs.create({
    projectId: project.projectId,
    idempotencyKey: 'sqlite-queued',
    requestDigest: hash('b'),
    mode: 'inspect',
    documentId: 'doc_b',
    sourceArtifactId: source.artifactId,
    sourceSha256: source.sha256,
    issuePlanId: 'plan_b',
    issuePlanVersion: 1,
  });

  const approval = await approvals.create(
    {
      projectId: project.projectId,
      documentId: 'doc_b',
      sourceSha256: source.sha256,
      documentFingerprint: hash('c'),
      operationDigest: hash('d'),
      planId: 'plan_b',
      planVersion: 1,
      capabilities: ['mutate'],
    },
    'backup-owner',
    new Date(Date.now() + 300_000).toISOString(),
  );
  ledger.close();
  await releaseLeasedTestProjectRepository(repository);

  const backup = await createApplicationBackup(dataRoot, bundle);
  const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as {
    files: Array<{ path: string }>;
  };
  assert.ok(manifest.files.some((f) => f.path === `native-jobs-v1/${LEDGER_FILENAME}`));
  assert.equal(manifest.files.some((f) => f.path.endsWith('-wal') || f.path.endsWith('-shm')), false);

  await restoreApplicationBackup(bundle, restored);

  const restoredLedger = new UnifiedSqliteLedger(path.join(restored, 'native-jobs-v1', LEDGER_FILENAME));
  t.after(() => restoredLedger.close());
  const restoredJobs = new NativeJobStore(path.join(restored, 'native-jobs-v1'), { ledger: restoredLedger });
  const restoredApprovals = new LocalApprovalStore(path.join(restored, 'approval-records-v1.json'), { ledger: restoredLedger });
  await Promise.all([restoredJobs.load(), restoredApprovals.load()]);

  // Approvals must be stripped (excluded-reauthorize).
  assert.equal(await restoredApprovals.get(approval.approvalId), null);
  // Running job must require reconciliation; queued job must be failed with restore_requires_new_operation.
  assert.equal((await restoredJobs.get(runningJob.jobId))?.state, 'reconciliation-required');
  assert.equal((await restoredJobs.get(queuedJob.jobId))?.state, 'failed');
  assert.equal((await restoredJobs.get(queuedJob.jobId))?.failureCode, 'restore_requires_new_operation');
  restoredLedger.verifyIntegrity();
});

test('openExecutionAuthority serves read-only queries without BEGIN IMMEDIATE write locks', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'folioweave-authority-ro-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const authority = openExecutionAuthority({ dataRoot: root, initialize: true });
  t.after(() => authority.close());

  const actorId = 'actor_ro';
  const run = authority.createRun({
    actorId,
    scope: { productionRunId: randomUUID(), projectId: 'synthetic', operation: 'inspect' },
  });
  const approval = authority.issueApproval({
    runId: run.runId,
    actorId,
    expiresAt: Date.now() + 600_000,
  });
  const admission = authority.admit({
    runId: run.runId,
    actorId,
    approvalId: approval.approvalId,
    idempotencyKey: 'idem_ro_1',
    requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, approval.approvalId, 'idem_ro_1'),
  });
  assert.ok(admission.admissionId);

  // Hold a write lock from a second connection using BEGIN IMMEDIATE.
  const writerConn = new DatabaseSync(path.join(root, 'execution-authority-v1.sqlite'));
  t.after(() => {
    try {
      writerConn.exec('ROLLBACK');
    } catch {
      // ignore if already rolled back
    }
    writerConn.close();
  });
  writerConn.exec('PRAGMA busy_timeout = 100');
  writerConn.exec('BEGIN IMMEDIATE');

  // Read-only methods must succeed immediately under WAL without acquiring BEGIN IMMEDIATE.
  const fetchedRun = authority.getRun(run.runId, actorId);
  const fetchedStatus = authority.getRunStatus(run.runId, actorId);
  const fetchedAdmission = authority.getAdmission(run.runId, actorId, admission.admissionId);

  assert.equal(fetchedRun?.runId, run.runId);
  assert.equal(fetchedStatus?.runId, run.runId);
  assert.equal(fetchedAdmission?.admissionId, admission.admissionId);

  writerConn.exec('ROLLBACK');
});
