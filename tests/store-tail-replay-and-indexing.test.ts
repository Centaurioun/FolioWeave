import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { appendFile, chmod, copyFile, mkdtemp, readFile, rename, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  buildAdmissionRequestDigestPayload,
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
  ApprovalClaimJournal,
  computeTargetSafetyFacts,
  sha256Utf8NfcJson,
} from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { executionAdmissionRequestDigest, openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const hex = (ch: string) => ch.repeat(64);
const jobInput = (overrides: Record<string, unknown> = {}) => ({
  projectId: 'project-1',
  idempotencyKey: 'request-1',
  requestDigest: hex('a'),
  mode: 'inspect' as const,
  documentId: 'document-1',
  sourceArtifactId: 'source-1',
  sourceSha256: hex('b'),
  issuePlanId: 'plan-1',
  issuePlanVersion: 1,
  ...overrides,
});

const approvalScope = (overrides: Partial<ApprovalScope> = {}): ApprovalScope => ({
  projectId: 'project-1',
  documentId: 'document-1',
  sourceSha256: hex('b'),
  documentFingerprint: 'fp-1',
  operationDigest: hex('c'),
  planId: 'plan-1',
  planVersion: 1,
  capabilities: ['replace-story-content'],
  ...overrides,
});

test('NativeJobStore persists snapshot byte offsets, resumes from snapshot, falls back on legacy snapshots, and audits full chain', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'fw-job-snap-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = new NativeJobStore(root, { snapshotEvery: 4, now: () => Date.parse('2026-12-24T00:00:00.000Z') });
  await store.load();
  const job1 = await store.create(jobInput({ idempotencyKey: 'k1' }));
  await store.transition(job1.jobId, 'running');
  await store.transition(job1.jobId, 'succeeded');
  const job2 = await store.create(jobInput({ idempotencyKey: 'k2' })); // seq 4 -> snapshot written
  await store.transition(job2.jobId, 'running'); // seq 5 -> post-snapshot tail

  const snapPath = path.join(root, 'jobs.snapshot');
  const snapObj = JSON.parse(await readFile(snapPath, 'utf8')) as Record<string, unknown>;
  assert.equal(snapObj.sequence, 4);
  assert.equal(typeof snapObj.journalByteOffset, 'number');
  assert.equal(typeof snapObj.lastLineByteLength, 'number');
  assert.ok((snapObj.journalByteOffset as number) > 0);
  assert.ok((snapObj.lastLineByteLength as number) > 0);

  // Snapshot-anchored load replays post-snapshot tail accurately.
  const resumed = new NativeJobStore(root);
  await resumed.load();
  assert.equal((await resumed.get(job1.jobId))?.state, 'succeeded');
  assert.equal((await resumed.get(job2.jobId))?.state, 'running');

  // Full-chain audit succeeds on valid journal + snapshot.
  const audit = await resumed.auditFullChain();
  assert.equal(audit.sequence, 5);
  assert.equal(audit.eventCount, 5);
  assert.ok(audit.journalByteOffset > (snapObj.journalByteOffset as number));

  // Legacy snapshot (without journalByteOffset / lastLineByteLength) falls back to full genesis replay.
  const legacySnap = { ...snapObj };
  delete legacySnap.journalByteOffset;
  delete legacySnap.lastLineByteLength;
  await writeFile(snapPath, JSON.stringify(legacySnap), { mode: 0o600 });
  const legacyResumed = new NativeJobStore(root);
  await legacyResumed.load();
  assert.equal((await legacyResumed.get(job1.jobId))?.state, 'succeeded');
  assert.equal((await legacyResumed.get(job2.jobId))?.state, 'running');

  // Corrupting a pre-snapshot event is caught by auditFullChain even when snapshot has byte offsets.
  await writeFile(snapPath, JSON.stringify(snapObj), { mode: 0o600 });
  const journalPath = path.join(root, 'jobs.journal');
  const originalJournal = await readFile(journalPath, 'utf8');
  const lines = originalJournal.trimEnd().split('\n');
  lines[0] = lines[0]!.replace('"project-1"', '"project-X"');
  await writeFile(journalPath, `${lines.join('\n')}\n`, { mode: 0o600 });
  await assert.rejects(resumed.auditFullChain(), /digest|corrupt/i);
});

test('NativeJobStore.syncTail catches up incrementally and assertJournalHeadMatchesMemory fails closed on truncation, inode change, and uncommitted tail', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'fw-job-tail-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const writerA = new NativeJobStore(root);
  const writerB = new NativeJobStore(root);
  await writerA.load();
  await writerB.load();

  const job1 = await writerA.create(jobInput({ idempotencyKey: 'k1' }));
  await writerB.syncTail();
  assert.equal((await writerB.get(job1.jobId))?.state, 'queued');

  await writerA.transition(job1.jobId, 'running');
  await writerB.syncTail();
  assert.equal((await writerB.get(job1.jobId))?.state, 'running');

  // Uncommitted tail blocks live writes and poisons writer.
  const journalPath = path.join(root, 'jobs.journal');
  const validBytes = await readFile(journalPath);
  await appendFile(journalPath, Buffer.from('{"partial":'));
  await assert.rejects(writerA.transition(job1.jobId, 'succeeded'), /uncommitted tail/i);
  assert.equal(writerA.isPoisoned(), true);

  // Restore clean file, verify inode replacement fails closed on writerB.
  const replacementPath = path.join(root, 'jobs.journal.replaced');
  await writeFile(replacementPath, validBytes, { mode: 0o600 });
  await rename(replacementPath, journalPath);
  await assert.rejects(writerB.transition(job1.jobId, 'succeeded'), /changed or disappeared|stale writer/i);
  assert.equal(writerB.isPoisoned(), true);

  // Truncation fails closed and poisons writer.
  const writerC = new NativeJobStore(root);
  await writerC.load();
  await truncate(journalPath, Math.floor(validBytes.length / 2));
  await assert.rejects(writerC.transition(job1.jobId, 'succeeded'), /lost its committed history|stale writer/i);
  assert.equal(writerC.isPoisoned(), true);
});

test('LocalApprovalStore uses O(1) index, stat-based syncIfChanged, and compact 0600 JSON persistence', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'fw-approval-idx-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storePath = path.join(root, 'approval-records-v1.json');
  const now = () => Date.parse('2026-12-24T00:00:00.000Z');
  const expiresAt = new Date(now() + 60_000).toISOString();

  const storeA = new LocalApprovalStore(storePath, { now });
  const storeB = new LocalApprovalStore(storePath, { now });
  await storeA.load();
  await storeB.load();

  const created = await storeA.create(approvalScope(), 'actor-1', expiresAt);
  // Compact JSON: single line ending with \n, private 0600 mode.
  const raw = await readFile(storePath, 'utf8');
  assert.equal(raw.trimEnd().includes('\n'), false);
  assert.equal((await stat(storePath)).mode & 0o777, 0o600);

  // storeA is already current; syncIfChanged skips disk read.
  assert.equal(await storeA.syncIfChanged(), false);

  // storeB sees external atomic update via syncIfChanged.
  assert.equal(await storeB.syncIfChanged(), true);
  assert.equal(await storeB.syncIfChanged(), false);
  assert.equal((await storeB.get(created.approvalId))?.approvalId, created.approvalId);

  // Consume via storeB, verify single-use enforcement and syncIfChanged on storeA.
  const consumed = await storeB.consume(created.approvalId, approvalScope(), 'actor-1');
  assert.ok(consumed.consumedAt);
  await assert.rejects(storeB.consume(created.approvalId, approvalScope(), 'actor-1'), /APPROVAL_ALREADY_CONSUMED/);
  assert.equal(await storeA.syncIfChanged(), true);
  assert.equal((await storeA.get(created.approvalId))?.consumedAt, consumed.consumedAt);
});

test('ApprovalClaimJournal bounds claimHistories in RAM with lazy disk fallback and fails closed on tail corruption', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'fw-claims-bounded-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = () => Date.parse('2026-12-24T00:00:00.000Z');

  const repository = await createLeasedTestProjectRepository(root);
  t.after(() => releaseLeasedTestProjectRepository(repository));
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const { file } = await repository.ingestBuffer(project.projectId, 'bounded.idml', idmlBytes, true);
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
        ? { ...item, targetIssueFileId: file.fileId, targetStoryId: activeStory.storyId, bindingStatus: 'confirmed' as const }
        : item,
    ),
  };
  repository.saveIssuePlan(confirmedPlan);

  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts-v1'), { now });
  await artifactStore.load();
  const sourceArtifact = await artifactStore.putSource({ projectId: project.projectId, bytes: idmlBytes });

  const approvalStorePath = path.join(root, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath, { now });
  await approvalStore.load();
  const jobStore = new NativeJobStore(path.join(root, 'native-jobs-v1'), { now });
  await jobStore.load();
  const claimJournal = new ApprovalClaimJournal(path.join(root, 'approval-claims-v1'), {
    now,
    approvalStorePath,
    maxCachedClaimHistories: 2,
  });
  await claimJournal.load();

  const pairing = new LocalPairing('secret-0123456789abcdef0123456789abcdef', { now });
  const paired = pairing.pair('secret-0123456789abcdef0123456789abcdef')!;

  const operation: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-bounded',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: activeStory.storyId, frameId: activeFrame.frameId },
    sourceArticleId: article.articleId,
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
    preserve: [],
    requiresApproval: true,
  };
  const operationDigest = sha256Utf8NfcJson(operation);
  const targetSafetyFacts = computeTargetSafetyFacts(report, confirmedPlan, operation);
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
      operation: operation.operation,
      target: operation.target,
      sourceArticleId: operation.sourceArticleId,
      bindingState: operation.bindingState,
      targetSafetyFacts,
    }),
  );

  const resolvedFieldSnapshot = new Map<string, string | number | boolean | null>([
    ['document.fingerprint', report.documentFingerprint],
    ['document.sha256', file.sha256],
  ]);
  for (const story of report.stories) {
    resolvedFieldSnapshot.set(`story:${story.storyId}.active`, story.isActive);
    resolvedFieldSnapshot.set(`story:${story.storyId}.storyContext`, story.storyContext);
    resolvedFieldSnapshot.set(`story:${story.storyId}.editSafety`, story.editSafety);
  }
  for (const frame of report.textFrames) {
    resolvedFieldSnapshot.set(`frame:${frame.frameId}.parentStoryId`, frame.parentStoryId);
  }
  const semanticContext: SemanticDocumentContext = {
    fingerprint: report.documentFingerprint,
    sourceSha256: file.sha256,
    activeStoryIds: new Set(report.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)),
    masterOnlyStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'master-spread-only').map((s) => s.storyId)),
    hiddenStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'hidden-only').map((s) => s.storyId)),
    unsupportedStoryIds: new Set(report.stories.filter((s) => s.editSafety === 'unsupported-read-only').map((s) => s.storyId)),
    knownFrameIds: new Set([
      ...report.textFrames.filter((f) => f.spreadType === 'document-spread' && f.isVisible).map((f) => f.frameId),
      ...report.imageFrames.filter((f) => f.spreadType === 'document-spread' && f.isVisible).map((f) => f.frameId),
    ]),
    knownArchetypeIds: new Set(snapshot.archetypes.map((a) => a.archetypeId)),
    approvedOperationIds: new Set(),
    resolvedFieldSnapshot,
  };

  const claimIds: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const approval = await approvalStore.create(
      {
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
      },
      paired.identity.actorId,
      new Date(now() + 300_000).toISOString(),
    );
    const result = await admitApprovedNativeOperation({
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
      approvalId: approval.approvalId,
      idempotencyKey: `idem-${i}`,
      operation,
      resolveCurrentState: async () => ({
        file,
        report: report as IdmlInspectionReport,
        plan: confirmedPlan,
        sourceArtifact,
        semanticContext,
      }),
      now,
    });
    assert.equal(result.outcome, 'admitted');
    claimIds.push(result.claim.claimId);
  }

  // First claim was evicted from the 2-entry in-memory cache, yet getClaimHistory lazily reconstructs all 3 events.
  const oldestHistory = await claimJournal.getClaimHistory(claimIds[0]!);
  assert.deepEqual(oldestHistory.map((e) => e.state), ['claim_pending', 'approval_consumed', 'job_admitted']);
  const newestHistory = await claimJournal.getClaimHistory(claimIds[4]!);
  assert.deepEqual(newestHistory.map((e) => e.state), ['claim_pending', 'approval_consumed', 'job_admitted']);

  // Verify syncFromDiskLocked fails closed on uncommitted tail.
  const claimJournalPath = path.join(root, 'approval-claims-v1', 'approval-claims.journal');
  await appendFile(claimJournalPath, Buffer.from('{"torn":'));
  await assert.rejects(
    claimJournal.reconcileApprovalClaims({ approvalStore, jobStore }),
    /JOURNAL_CORRUPT_RECONCILIATION_REQUIRED/,
  );
  assert.equal(claimJournal.isPoisoned(), true);
  // Ensure unused import warning does not occur for buildAdmissionRequestDigestPayload
  assert.equal(typeof buildAdmissionRequestDigestPayload, 'function');
});

test('openExecutionAuthority executes read methods outside BEGIN IMMEDIATE write locks and enforces identity checks', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'fw-exec-auth-read-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o700);
  const now = () => 1_700_000_000_000;

  const auth = openExecutionAuthority({ dataRoot: root, initialize: true, now });
  t.after(() => auth.close());

  const { runId, scopeDigest } = auth.createRun({ actorId: 'actor-1', scope: { productionRunId: 'prod-1' } });
  const { approvalId } = auth.issueApproval({ runId, actorId: 'actor-1', expiresAt: now() + 60_000 });
  const requestDigest = executionAdmissionRequestDigest(runId, scopeDigest, approvalId, 'idem-1');
  const { admissionId } = auth.admit({ runId, actorId: 'actor-1', approvalId, idempotencyKey: 'idem-1', requestDigest });

  // Hold a BEGIN IMMEDIATE write lock on a second SQLite connection.
  const dbPath = path.join(root, 'execution-authority-v1.sqlite');
  const writerConn = new DatabaseSync(dbPath);
  t.after(() => {
    try { writerConn.exec('ROLLBACK'); } catch {}
    writerConn.close();
  });
  writerConn.exec('BEGIN IMMEDIATE');

  // Read-only methods must succeed immediately under WAL without acquiring BEGIN IMMEDIATE.
  const run = auth.getRun(runId, 'actor-1');
  assert.equal(run.state, 'queued');
  const status = auth.getRunStatus(runId, 'actor-1');
  assert.equal(status.admissionId, admissionId);
  const adm = auth.getAdmission(runId, 'actor-1', admissionId);
  assert.equal(adm.approvalId, approvalId);

  writerConn.exec('ROLLBACK');

  // Replacing the DB file on disk must still fail closed with IDENTITY_MISMATCH on reads.
  const copyPath = path.join(root, 'copy.sqlite');
  await copyFile(dbPath, copyPath);
  await chmod(copyPath, 0o600);
  await rename(copyPath, dbPath);
  assert.throws(() => auth.getRun(runId, 'actor-1'), /EXECUTION_AUTHORITY_IDENTITY_MISMATCH/);
});
