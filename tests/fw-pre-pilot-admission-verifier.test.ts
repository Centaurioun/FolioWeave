import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  buildAdmissionBindingDigestPayload,
  buildAdmissionRequestDigestPayload,
  buildResolvedTargetProjection,
  canonicalizeUtf8NfcJson,
  SCHEMA_VERSION,
  type EditOperation,
  type IdmlInspectionReport,
  type SemanticDocumentContext,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  assertApprovedPdfExportPreset,
  APPROVED_PDF_EXPORT_PRESETS,
  DEFAULT_PDF_EXPORT_PRESET,
  executeNativePublishingPipeline,
  type AdmissionClaimBinding,
  type AdmissionClaimVerificationContext,
  type NativePublishingApproval,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import {
  admitApprovedNativeOperation,
  ApprovalClaimJournal,
  computeTargetSafetyFacts,
  sha256Utf8NfcJson,
} from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import {
  createDurableAdmissionClaimVerifier,
  DurableAdmissionVerificationError,
} from '../src/server/native-admission-verifier.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { runNativePublishingCli } from '../tools/native-inspector/run-native-publishing-engine.ts';

const PAIRING_SECRET = 'pre-pilot-synthetic-pairing-secret-0123456789abcdef';
const APPROVAL_KEY = 'pre-pilot-synthetic-approval-hmac-key';

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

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

async function createAdmittedDurableFixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-pre-pilot-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  let nowMs = Date.parse('2026-12-23T21:00:00.000Z');
  const now = () => nowMs;
  const advanceTime = (deltaMs: number) => {
    nowMs += deltaMs;
  };

  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const ingested = await repository.ingestBuffer(project.projectId, 'pre-pilot.idml', idmlBytes, true);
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

  const approvalStorePath = path.join(root, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath, { now });
  await approvalStore.load();

  const jobStoreRoot = path.join(root, 'native-jobs-v1');
  const jobStore = new NativeJobStore(jobStoreRoot, { now });
  await jobStore.load();

  const claimJournalRoot = path.join(root, 'approval-claims-v1');
  const claimJournal = new ApprovalClaimJournal(claimJournalRoot, { now, approvalStorePath });
  await claimJournal.load();

  const pairing = new LocalPairing(PAIRING_SECRET, { now });
  const paired = pairing.pair(PAIRING_SECRET)!;

  const operation: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-pre-pilot-01',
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

  const approval = await approvalStore.create(
    scope,
    paired.identity.actorId,
    new Date(now() + 300_000).toISOString(),
  );

  const requestDigest = sha256Utf8NfcJson(
    buildAdmissionRequestDigestPayload({
      projectId: project.projectId,
      mode: 'mutate',
      documentId: file.fileId,
      sourceArtifactId: sourceArtifact.artifactId,
      sourceSha256: file.sha256,
      issuePlanId: confirmedPlan.planId,
      issuePlanVersion: confirmedPlan.version,
      operationDigest,
      resolvedTargetDigest,
      approvalId: approval.approvalId,
    }),
  );

  const idempotencyKey = 'idem-pre-pilot-01';
  const bindingDigest = sha256Utf8NfcJson(
    buildAdmissionBindingDigestPayload({
      approvalId: approval.approvalId,
      actorId: paired.identity.actorId,
      projectId: project.projectId,
      documentId: file.fileId,
      sourceArtifactId: sourceArtifact.artifactId,
      sourceSha256: file.sha256,
      documentFingerprint: report.documentFingerprint,
      planId: confirmedPlan.planId,
      planVersion: confirmedPlan.version,
      capabilities: scope.capabilities,
      operationDigest,
      resolvedTargetDigest,
      idempotencyKey,
      requestDigest,
      expiresAt: approval.expiresAt,
    }),
  );

  const admitted = await admitApprovedNativeOperation({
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
    idempotencyKey,
    mode: 'mutate',
    operation,
    expectedBindingDigest: bindingDigest,
    expectedOperationDigest: operationDigest,
    expectedResolvedTargetDigest: resolvedTargetDigest,
    expectedSourceSha256: file.sha256,
    expectedSourceArtifactId: sourceArtifact.artifactId,
    expectedDocumentFingerprint: report.documentFingerprint,
    resolveCurrentState: async () => ({
      file: repository.getFile(file.fileId)!,
      report: repository.getIdmlReport(file.fileId)!,
      plan: repository.getIssuePlan(confirmedPlan.planId)!,
      sourceArtifact,
      semanticContext: buildSemanticContext(
        report,
        file.sha256,
        new Set(snapshot.archetypes.map((a) => a.archetypeId)),
      ),
    }),
    now,
  });

  assert.equal(admitted.outcome, 'admitted');
  assert.ok(admitted.job);
  assert.equal(admitted.claim.state, 'job_admitted');

  const authorizedOutputRoot = path.join(root, '.local', 'artifacts', 'publishing');
  const outputScope = path.join(authorizedOutputRoot, 'pre-pilot-run-01');

  const binding: AdmissionClaimBinding = {
    claimId: admitted.claim.claimId,
    jobId: admitted.job.jobId,
    approvalId: admitted.claim.approvalId,
    actorId: admitted.claim.actorId,
    operationId: operation.operationId,
    requestDigest: admitted.claim.requestDigest,
    bindingDigest: admitted.claim.bindingDigest,
    operationDigest: admitted.claim.operationDigest,
    resolvedTargetDigest: admitted.claim.resolvedTargetDigest,
    sourceArtifactId: admitted.claim.sourceArtifactId,
    sourceSha256: file.sha256,
    documentFingerprint: report.documentFingerprint,
    targetStoryId: activeStory.storyId,
    expectedVersion: confirmedPlan.version,
    planVersion: confirmedPlan.version,
    outputScope,
    state: 'job_admitted',
  };

  const context: AdmissionClaimVerificationContext = {
    jobId: admitted.job.jobId,
    actorId: admitted.claim.actorId,
    operationId: operation.operationId,
    sourceDocxSha256: file.sha256,
    templateInddSha256: null,
    documentFingerprint: report.documentFingerprint,
    targetStoryId: activeStory.storyId,
    expectedVersion: confirmedPlan.version,
    planVersion: confirmedPlan.version,
    outputScope,
  };

  return {
    root,
    now,
    advanceTime,
    approvalStorePath,
    approvalStore,
    jobStoreRoot,
    jobStore,
    claimJournalRoot,
    claimJournal,
    authorizedOutputRoot,
    outputScope,
    admitted,
    binding,
    context,
  };
}

test('createDurableAdmissionClaimVerifier accepts valid admitted record and rejects tampered scope fields', async (t) => {
  const f = await createAdmittedDurableFixture(t);
  const verifier = createDurableAdmissionClaimVerifier({
    claimJournal: f.claimJournal,
    approvalStore: f.approvalStore,
    jobStore: f.jobStore,
    authorizedOutputRoot: f.authorizedOutputRoot,
    now: f.now,
  });

  // Happy path
  await assert.doesNotReject(() => verifier(f.binding, f.context));

  // Missing claim ID
  await assert.rejects(
    () => verifier({ ...f.binding, claimId: 'claim-does-not-exist' }, f.context),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_CLAIM_NOT_FOUND',
  );

  // Tampered actorId
  await assert.rejects(
    () => verifier({ ...f.binding, actorId: 'actor-evil' }, { ...f.context, actorId: 'actor-evil' }),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_CLAIM_STATE_INVALID',
  );

  // Tampered requestDigest
  await assert.rejects(
    () => verifier({ ...f.binding, requestDigest: 'f'.repeat(64) }, f.context),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_CLAIM_STATE_INVALID',
  );

  // Tampered jobId
  await assert.rejects(
    () => verifier({ ...f.binding, jobId: 'job-wrong' }, { ...f.context, jobId: 'job-wrong' }),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_CLAIM_STATE_INVALID',
  );

  // Tampered approvalId
  await assert.rejects(
    () => verifier({ ...f.binding, approvalId: 'appr-wrong' }, f.context),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_CLAIM_STATE_INVALID',
  );

  // Tampered sourceSha256
  await assert.rejects(
    () => verifier({ ...f.binding, sourceSha256: '0'.repeat(64) }, { ...f.context, sourceDocxSha256: '0'.repeat(64) }),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_APPROVAL_MISMATCH',
  );

  // Tampered documentFingerprint
  await assert.rejects(
    () => verifier({ ...f.binding, documentFingerprint: 'wrong-fp' }, { ...f.context, documentFingerprint: 'wrong-fp' }),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_APPROVAL_MISMATCH',
  );

  // Tampered outputScope (outside authorized root)
  const escapedScope = path.join(f.root, 'outside-root', 'run-01');
  await assert.rejects(
    () => verifier({ ...f.binding, outputScope: escapedScope }, { ...f.context, outputScope: escapedScope }),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_OUTPUT_POLICY_VIOLATION',
  );

  // Mismatched outputScope between binding and context
  await assert.rejects(
    () => verifier(f.binding, { ...f.context, outputScope: path.join(f.authorizedOutputRoot, 'other-run') }),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_OUTPUT_POLICY_VIOLATION',
  );

  // Expired claim / approval
  f.advanceTime(600_000);
  await assert.rejects(
    () => verifier(f.binding, f.context),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_CLAIM_EXPIRED',
  );
});

test('createDurableAdmissionClaimVerifier enforces at-most-once across simulated restart', async (t) => {
  const f = await createAdmittedDurableFixture(t);

  // Simulate process restart by opening fresh instances against the same disk directories
  const reloadedApprovalStore = new LocalApprovalStore(f.approvalStorePath, { now: f.now });
  await reloadedApprovalStore.load();
  const reloadedJobStore = new NativeJobStore(f.jobStoreRoot, { now: f.now });
  await reloadedJobStore.load();
  const reloadedClaimJournal = new ApprovalClaimJournal(f.claimJournalRoot, {
    now: f.now,
    approvalStorePath: f.approvalStorePath,
  });
  await reloadedClaimJournal.load();

  const restartedVerifier = createDurableAdmissionClaimVerifier({
    claimJournal: reloadedClaimJournal,
    approvalStore: reloadedApprovalStore,
    jobStore: reloadedJobStore,
    authorizedOutputRoot: f.authorizedOutputRoot,
    now: f.now,
  });

  // Still queued and admitted -> passes once after restart
  await assert.doesNotReject(() => restartedVerifier(f.binding, f.context));

  // Transition job to running -> unknown-outcome (simulating ambiguous dispatch before crash)
  await reloadedJobStore.transition(f.binding.jobId, 'running');
  await assert.rejects(
    () => restartedVerifier(f.binding, f.context),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_JOB_NOT_ADMITTED',
  );

  await reloadedJobStore.transition(f.binding.jobId, 'unknown-outcome');

  // Simulate a second restart observing unknown-outcome
  const cj = new ApprovalClaimJournal(f.claimJournalRoot, { now: f.now, approvalStorePath: f.approvalStorePath });
  const as = new LocalApprovalStore(f.approvalStorePath, { now: f.now });
  const js = new NativeJobStore(f.jobStoreRoot, { now: f.now });
  await cj.load();
  await as.load();
  await js.load();
  const postCrashVerifier = createDurableAdmissionClaimVerifier({
    claimJournal: cj,
    approvalStore: as,
    jobStore: js,
    authorizedOutputRoot: f.authorizedOutputRoot,
    now: f.now,
  });
  await assert.rejects(
    () => postCrashVerifier(f.binding, f.context),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_JOB_NOT_ADMITTED',
  );
});

test('pdfExportPreset policy rejects unapproved presets and CLI creates zero directories on rejection', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-pre-pilot-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = APPROVAL_KEY;

  // Preset policy allowlist checks
  assert.equal(assertApprovedPdfExportPreset(undefined), DEFAULT_PDF_EXPORT_PRESET);
  for (const preset of APPROVED_PDF_EXPORT_PRESETS) {
    assert.equal(assertApprovedPdfExportPreset(preset), preset);
  }
  for (const badPreset of ['../evil', 'Custom;doScript()', '[Unknown Preset]', '']) {
    assert.throws(() => assertApprovedPdfExportPreset(badPreset), /ERR_PDF_EXPORT_PRESET_UNAPPROVED/);
  }

  const docxPath = path.join(root, 'article.docx');
  const docxBuf = await buildSyntheticDocxBuffer('simple-article');
  await writeFile(docxPath, docxBuf);
  const docxSha = sha256Hex(docxBuf);
  const runId = 'cli-no-side-effect-01';
  const expectedOutputDir = path.join(root, '.local', 'artifacts', 'publishing', runId);

  const semanticContext: SemanticDocumentContext = {
    fingerprint: 'fp-cli-test',
    activeStoryIds: new Set(['401']),
    orphanStoryIds: new Set(),
    knownFrameIds: new Set(),
    knownArchetypeIds: new Set(),
    approvedOperationIds: new Set(),
  };

  const now = Date.now();
  const baseScope = {
    jobId: 'job-cli-neg',
    actorId: 'actor-cli-1',
    operationId: 'op-cli-neg',
    operation: 'native-publish',
    sourceDocxSha256: docxSha,
    templateInddSha256: null,
    documentFingerprint: 'fp-cli-test',
    targetStoryId: '401',
    expectedVersion: 1,
    planVersion: 1,
    outputScope: expectedOutputDir,
    approvedAt: new Date(now - 1_000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  };
  const validApproval: NativePublishingApproval = {
    ...baseScope,
    signature: createHmac('sha256', APPROVAL_KEY).update(canonicalizeUtf8NfcJson(baseScope)).digest('hex'),
  };
  const forgedApproval: NativePublishingApproval = {
    ...validApproval,
    signature: '0'.repeat(64),
  };
  const claim: AdmissionClaimBinding = {
    claimId: 'claim-cli-neg',
    jobId: 'job-cli-neg',
    approvalId: 'appr-cli-neg',
    actorId: 'actor-cli-1',
    operationId: 'op-cli-neg',
    requestDigest: sha256Hex('req'),
    bindingDigest: sha256Hex('bind'),
    operationDigest: sha256Hex('op'),
    resolvedTargetDigest: sha256Hex('target'),
    sourceArtifactId: 'art-cli-neg',
    sourceSha256: docxSha,
    documentFingerprint: 'fp-cli-test',
    targetStoryId: '401',
    expectedVersion: 1,
    planVersion: 1,
    outputScope: expectedOutputDir,
    state: 'job_admitted',
  };
  const noopVerifier = async () => undefined;

  // 1. CLI with forged approval signature -> rejected, zero directories created
  await assert.rejects(
    () =>
      runNativePublishingCli(
        ['--docx', docxPath, '--story', '401', '--run-id', runId, '--job-id', 'job-cli-neg'],
        {
          workspaceRoot: root,
          approval: forgedApproval,
          admissionClaim: claim,
          admissionClaimVerifier: noopVerifier,
          semanticContext,
          printStdout: false,
        },
      ),
    /ONAY_GEREKLI/,
  );

  // 2. CLI with unapproved pdfExportPreset -> rejected, zero directories created
  await assert.rejects(
    () =>
      runNativePublishingCli(
        ['--docx', docxPath, '--story', '401', '--run-id', runId, '--job-id', 'job-cli-neg', '--preset', '[Injected Preset]'],
        {
          workspaceRoot: root,
          approval: validApproval,
          admissionClaim: claim,
          admissionClaimVerifier: noopVerifier,
          semanticContext,
          printStdout: false,
        },
      ),
    /ERR_PDF_EXPORT_PRESET_UNAPPROVED/,
  );

  // 3. Pipeline with valid approval for default preset but request asking for different approved preset -> rejected
  await assert.rejects(
    () =>
      executeNativePublishingPipeline({
        jobId: 'job-cli-neg',
        docxPath,
        targetStoryId: '401',
        semanticContext,
        expectedVersion: 1,
        currentPlanVersion: 1,
        approvedOperationId: 'op-cli-neg',
        approval: validApproval,
        admissionClaim: claim,
        options: {
          workspaceRoot: root,
          runId,
          pdfExportPreset: '[Press Quality]',
          admissionClaimVerifier: noopVerifier,
        },
      }),
    /ONAY_GEREKLI/,
  );

  // Assert zero .local directory was created on disk!
  const rootEntries = await readdir(root);
  assert.deepEqual(rootEntries, ['article.docx']);
});
