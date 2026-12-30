import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';

const digest = (ch: string) => ch.repeat(64);
const NOW_MS = Date.parse('2026-12-23T20:00:00.000Z');
const PROJECT_ID = 'project-poisoned-dispatch';
const DOCUMENT_ID = 'doc-poisoned-dispatch';
const PLAN_ID = 'plan-poisoned-dispatch';
const PLAN_VERSION = 1;

function buildApprovalScope(): ApprovalScope {
  return {
    projectId: PROJECT_ID,
    documentId: DOCUMENT_ID,
    sourceSha256: digest('a'),
    documentFingerprint: 'fp-poisoned-dispatch',
    operationDigest: digest('b'),
    planId: PLAN_ID,
    planVersion: PLAN_VERSION,
    capabilities: ['replace-story-content'],
    sourceArtifactId: 'artifact-1',
    resolvedTargetDigest: digest('c'),
  };
}

async function createAdmittedClaimFixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-poisoned-dispatch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = () => NOW_MS;

  const approvalStorePath = path.join(root, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath, { now });
  await approvalStore.load();

  const jobStoreRoot = path.join(root, 'native-jobs-v1');
  const jobStore = new NativeJobStore(jobStoreRoot, { now });
  await jobStore.load();

  const claimJournal = new ApprovalClaimJournal(path.join(root, 'approval-claims-v1'), {
    now,
    approvalStorePath,
  });
  await claimJournal.load();

  const scope = buildApprovalScope();
  const approval = await approvalStore.create(scope, 'actor-1', new Date(NOW_MS + 300_000).toISOString());
  const admitted = await claimJournal.executeFencedAdmission({
    approvalStore,
    jobStore,
    projectId: PROJECT_ID,
    idempotencyKey: 'poisoned-mark-dispatched',
    approvalId: approval.approvalId,
    actorId: 'actor-1',
    mode: 'mutate',
    documentId: DOCUMENT_ID,
    sourceArtifactId: 'artifact-1',
    sourceSha256: scope.sourceSha256,
    documentFingerprint: scope.documentFingerprint,
    planId: PLAN_ID,
    planVersion: PLAN_VERSION,
    capabilities: scope.capabilities,
    operationDigest: scope.operationDigest,
    resolvedTargetDigest: digest('c'),
    requestDigest: digest('d'),
  });
  return { jobStoreRoot, jobStore, claimJournal, admitted, now };
}

async function poisonJobStoreViaStaleHead(
  jobStoreRoot: string,
  jobStore: NativeJobStore,
  now: () => number,
) {
  const otherWriter = new NativeJobStore(jobStoreRoot, { now });
  await otherWriter.load();
  await otherWriter.create({
    projectId: PROJECT_ID,
    idempotencyKey: 'other-writer-job',
    requestDigest: digest('1'),
    mode: 'inspect',
    documentId: DOCUMENT_ID,
    sourceArtifactId: 'artifact-other',
    sourceSha256: digest('2'),
    issuePlanId: PLAN_ID,
    issuePlanVersion: PLAN_VERSION,
  });
  await assert.rejects(
    jobStore.create({
      projectId: PROJECT_ID,
      idempotencyKey: 'stale-trigger-job',
      requestDigest: digest('3'),
      mode: 'inspect',
      documentId: DOCUMENT_ID,
      sourceArtifactId: 'artifact-stale',
      sourceSha256: digest('4'),
      issuePlanId: PLAN_ID,
      issuePlanVersion: PLAN_VERSION,
    }),
    /stale writer/i,
  );
  assert.equal(jobStore.isPoisoned(), true);
}

test('markDispatched refuses a poisoned NativeJobStore fail-closed without clearing poisoned state', async (t) => {
  const fixture = await createAdmittedClaimFixture(t);
  await poisonJobStoreViaStaleHead(fixture.jobStoreRoot, fixture.jobStore, fixture.now);

  await assert.rejects(
    fixture.claimJournal.markDispatched(fixture.admitted.claim.claimId, fixture.jobStore),
    /JOURNAL_CORRUPT_RECONCILIATION_REQUIRED/,
  );
  assert.equal(fixture.jobStore.isPoisoned(), true);
  assert.equal((await fixture.claimJournal.getClaim(fixture.admitted.claim.claimId))?.state, 'job_admitted');
  assert.equal((await fixture.jobStore.get(fixture.admitted.job!.jobId))?.state, 'queued');
});
