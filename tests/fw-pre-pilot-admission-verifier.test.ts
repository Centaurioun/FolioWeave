import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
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
  ensureSafePublishingDirectory,
  executeSyntheticNativePublishingPipeline as syntheticPipeline,
  type AdmissionClaimBinding,
  type AdmissionClaimVerificationContext,
  type NativePublishingApproval,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import { createAppServer } from '../server.ts';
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
  createDurableJobLifecycleHooks,
  DurableAdmissionVerificationError,
} from '../src/server/native-admission-verifier.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { runSyntheticNativePublishingCli as syntheticCli } from '../tools/native-inspector/run-native-publishing-engine.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';


let activeTestLockFilePath: string | undefined;

// Validation-only cases receive a runner that fails closed if reached.
const executeNativePublishingPipeline = (request: Parameters<typeof syntheticPipeline>[0]) =>
  syntheticPipeline({
    ...request,
    options: {
      ...request.options,
      runner: request.options?.runner ?? (async () => { throw new Error('SYNTHETIC_TEST_RUNNER_NOT_CONFIGURED'); }),
      ...(activeTestLockFilePath
        ? { durableLockOptions: { ...request.options?.durableLockOptions, lockFilePath: request.options?.durableLockOptions?.lockFilePath ?? activeTestLockFilePath } }
        : {}),
    },
  });

const runNativePublishingCli = (args: string[], options?: Parameters<typeof syntheticCli>[1]) =>
  syntheticCli(args, {
    ...options,
    runner: options?.runner ?? (async () => { throw new Error('SYNTHETIC_TEST_RUNNER_NOT_CONFIGURED'); }),
    ...(activeTestLockFilePath && !options?.lockFilePath ? { lockFilePath: activeTestLockFilePath } : {}),
  });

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

  const repository = await createLeasedTestProjectRepository(root);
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

  // Tampered admitted document sourceSha256
  await assert.rejects(
    () => verifier({ ...f.binding, sourceSha256: '0'.repeat(64) }, f.context),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_APPROVAL_MISMATCH',
  );

  // Tampered optional sourceDocxSha256 mismatch
  await assert.rejects(
    () => verifier({ ...f.binding, sourceDocxSha256: '1'.repeat(64) }, f.context),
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
    sourceIdmlSha256: docxSha,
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

test('Integrated HTTP admit (IDML) + distinct DOCX + durable verifier + lifecycle hooks + concurrent reload + nested authorizedOutputRoot', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-pr91-integrated-')));
  const host = createMockExtendScriptHost();
  activeTestLockFilePath = path.join(root, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = APPROVAL_KEY;
  t.after(async () => {
    activeTestLockFilePath = undefined;
    host.cleanup();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });

  // Gap #4: ensureSafePublishingDirectory creates non-existent explicit authorizedOutputRoot recursively
  const nestedAuthRoot = path.join(root, 'new-auth-parent', 'publishing-root');
  const createdRunDir = await ensureSafePublishingDirectory(root, undefined, 'nested-init-01', nestedAuthRoot);
  assert.equal(createdRunDir, path.join(nestedAuthRoot, 'nested-init-01'));

  const now = () => Date.now();
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const ingested = await repository.ingestBuffer(project.projectId, 'integrated.idml', idmlBytes, true);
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
  await artifactStore.putSource({ projectId: project.projectId, bytes: idmlBytes });

  const approvalStorePath = path.join(root, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath, { now });
  await approvalStore.load();

  const jobStoreRoot = path.join(root, 'native-jobs-v1');
  const jobStore = new NativeJobStore(jobStoreRoot, { now });
  await jobStore.load();

  const claimJournalRoot = path.join(root, 'approval-claims-v1');
  const claimJournal = new ApprovalClaimJournal(claimJournalRoot, { now, approvalStorePath });
  await claimJournal.load();

  const app = await createAppServer({
    dataRoot: root,
    projectRepository: repository,
    approvalStore,
    jobStore,
    artifactStore,
    claimJournal,
    pairingSecret: PAIRING_SECRET,
    now,
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  const post = async (route: string, body: unknown, cookie?: string) => {
    const response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'X-FolioWeave-Local-Token': String(app.locals.localApiToken),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    });
    return { response, body: (await response.json()) as Record<string, any> };
  };

  const pairedRes = await post('/api/local-identity/pair', { pairingSecret: PAIRING_SECRET });
  assert.equal(pairedRes.response.status, 200);
  const cookie = pairedRes.response.headers.get('set-cookie')!.split(';', 1)[0]!;

  // Distinct real DOCX manuscript (different SHA-256 from IDML)
  const docxPath = path.join(root, 'distinct-manuscript.docx');
  const docxBuf = await buildSyntheticDocxBuffer('simple-article');
  await writeFile(docxPath, docxBuf);
  const docxSha = sha256Hex(docxBuf);
  assert.notEqual(docxSha, file.sha256);

  const admitViaHttp = async (opId: string, idemKey: string) => {
    const operation: EditOperation = {
      schemaVersion: SCHEMA_VERSION,
      operationId: opId,
      documentFingerprint: report.documentFingerprint,
      operation: 'replace_story_content',
      target: { storyId: activeStory.storyId, frameId: activeFrame.frameId },
      sourceArticleId: article.articleId,
      bindingState: 'confirmed',
      preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
      preserve: [],
      requiresApproval: true,
    };
    const created = await post(
      '/api/operations/approvals',
      {
        fileId: file.fileId,
        operation,
        planId: confirmedPlan.planId,
        expectedVersion: confirmedPlan.version,
      },
      cookie,
    );
    assert.equal(created.response.status, 201);
    const approvalId = created.body.approval.approvalId as string;
    const admitted = await post(
      '/api/operations/admit',
      {
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        fileId: file.fileId,
        planId: confirmedPlan.planId,
        expectedVersion: confirmedPlan.version,
        approvalId,
        idempotencyKey: idemKey,
        operation,
      },
      cookie,
    );
    assert.equal(admitted.response.status, 201);
    const job = admitted.body.job as { jobId: string; sourceSha256: string; approvalId: string; state: string };
    const claim = admitted.body.claim as {
      claimId: string;
      actorId: string;
      requestDigest: string;
      bindingDigest: string;
      operationDigest: string;
      resolvedTargetDigest: string;
      sourceArtifactId: string;
    };
    return { job, claim, operation };
  };

  const makeSigningApproval = (jobId: string, actorId: string, opId: string, outputScope: string): NativePublishingApproval => {
    const ts = Date.now();
    const scope = {
      jobId,
      actorId,
      operationId: opId,
      operation: 'native-publish',
      sourceDocxSha256: docxSha,
      sourceIdmlSha256: file.sha256,
      templateInddSha256: null,
      documentFingerprint: report.documentFingerprint,
      targetStoryId: activeStory.storyId,
      expectedVersion: confirmedPlan.version,
      planVersion: confirmedPlan.version,
      outputScope,
      pdfExportPreset: '[High Quality Print]',
      approvedAt: new Date(ts - 1_000).toISOString(),
      expiresAt: new Date(ts + 10 * 60_000).toISOString(),
    };
    return {
      ...scope,
      signature: createHmac('sha256', APPROVAL_KEY).update(canonicalizeUtf8NfcJson(scope)).digest('hex'),
    };
  };
  const syntheticNativeClaimVerifier = (binding: AdmissionClaimBinding, context: Parameters<typeof verifier>[1]) => {
    const scope = binding.nativePublishScope;
    if (
      binding.jobId !== context.jobId || binding.actorId !== context.actorId ||
      binding.operationId !== context.operationId || binding.sourceDocxSha256 !== context.sourceDocxSha256 ||
      binding.documentFingerprint !== context.documentFingerprint || binding.targetStoryId !== context.targetStoryId ||
      binding.expectedVersion !== context.expectedVersion || binding.planVersion !== context.planVersion ||
      binding.outputScope !== context.outputScope || !scope ||
      scope.sourceDocxSha256 !== context.sourceDocxSha256 ||
      scope.composedIdmlSha256 !== context.composedIdmlSha256 ||
      scope.runId !== path.basename(context.outputScope) ||
      scope.pdfExportPreset !== '[High Quality Print]'
    ) throw new Error('SYNTHETIC_NATIVE_CLAIM_SCOPE_MISMATCH');
  };
  const withSyntheticNativeScope = (claim: AdmissionClaimBinding): AdmissionClaimBinding => ({
    ...claim,
    nativePublishScope: {
      compositionId: `synthetic-${claim.jobId}`,
      sourceDocxSha256: docxSha,
      composedIdmlSha256: undefined as unknown as string,
      runId: path.basename(claim.outputScope),
      pdfExportPreset: '[High Quality Print]',
    },
  });

  // --- Scenario 1: Happy path (distinct DOCX + IDML HTTP admit -> queued -> running -> succeeded) ---
  const happy = await admitViaHttp('op-pr91-happy', 'idem-pr91-happy');
  const happyRunId = 'pr91-happy-run';
  const happyOutputRoot = path.join(root, 'happy-auth-root');
  const happyOutputDir = path.join(happyOutputRoot, happyRunId);
  const happyClaim: AdmissionClaimBinding = {
    claimId: happy.claim.claimId,
    jobId: happy.job.jobId,
    approvalId: happy.job.approvalId,
    actorId: happy.claim.actorId,
    operationId: happy.operation.operationId,
    requestDigest: happy.claim.requestDigest,
    bindingDigest: happy.claim.bindingDigest,
    operationDigest: happy.claim.operationDigest,
    resolvedTargetDigest: happy.claim.resolvedTargetDigest,
    sourceArtifactId: happy.claim.sourceArtifactId,
    sourceSha256: happy.job.sourceSha256,
    sourceDocxSha256: docxSha,
    documentFingerprint: report.documentFingerprint,
    targetStoryId: activeStory.storyId,
    expectedVersion: confirmedPlan.version,
    planVersion: confirmedPlan.version,
    outputScope: happyOutputDir,
    state: 'job_admitted',
  };

  const verifier = createDurableAdmissionClaimVerifier({
    claimJournal,
    approvalStore,
    jobStore,
    authorizedOutputRoot: happyOutputRoot,
    now,
  });

  // Gap #3: Concurrent dual calls to createDurableAdmissionClaimVerifier do NOT throw unloaded error
  await Promise.all([
    verifier(happyClaim, {
      jobId: happy.job.jobId,
      actorId: happy.claim.actorId,
      operationId: happy.operation.operationId,
      sourceDocxSha256: docxSha,
      templateInddSha256: null,
      documentFingerprint: report.documentFingerprint,
      targetStoryId: activeStory.storyId,
      expectedVersion: confirmedPlan.version,
      planVersion: confirmedPlan.version,
      outputScope: happyOutputDir,
    }),
    verifier(happyClaim, {
      jobId: happy.job.jobId,
      actorId: happy.claim.actorId,
      operationId: happy.operation.operationId,
      sourceDocxSha256: docxSha,
      templateInddSha256: null,
      documentFingerprint: report.documentFingerprint,
      targetStoryId: activeStory.storyId,
      expectedVersion: confirmedPlan.version,
      planVersion: confirmedPlan.version,
      outputScope: happyOutputDir,
    }),
  ]);

  const semanticContext = buildSemanticContext(
    report,
    file.sha256,
    new Set(snapshot.archetypes.map((a) => a.archetypeId)),
  );
  // Map admitted IDML storyId (u310) onto the mock VM fixture's synthetic storyId (401).
  let mockFixtureStoryId = '401';
  const mappedRunner: typeof host.runDispatch = async (input) => {
    const params =
      input.stepName === 'place-docx-target-story' && input.params.targetStoryId === activeStory.storyId
        ? { ...input.params, targetStoryId: mockFixtureStoryId }
        : input.params;
    const res = await host.runDispatch({ ...input, params });
    if (input.stepName === '02-create-fixture' && res.parsedResult?.ok) {
      const receipt = res.parsedResult.receipt as { storyId?: string } | undefined;
      if (receipt?.storyId) mockFixtureStoryId = receipt.storyId;
    }
    return res;
  };
  const receipt = await executeNativePublishingPipeline({
    jobId: happy.job.jobId,
    docxPath,
    targetStoryId: activeStory.storyId,
    semanticContext,
    expectedVersion: confirmedPlan.version,
    currentPlanVersion: confirmedPlan.version,
    approvedOperationId: happy.operation.operationId,
    approval: makeSigningApproval(happy.job.jobId, happy.claim.actorId, happy.operation.operationId, happyOutputDir),
    admissionClaim: withSyntheticNativeScope(happyClaim),
    options: {
      workspaceRoot: root,
      authorizedOutputRoot: happyOutputRoot,
      outputDir: happyOutputDir,
      runId: happyRunId,
      runner: mappedRunner,
      admissionClaimVerifier: syntheticNativeClaimVerifier,
      jobLifecycleHooks: createDurableJobLifecycleHooks(jobStore),
    },
  });
  assert.equal(receipt.ok, true);
  assert.equal((await jobStore.get(happy.job.jobId))?.state, 'succeeded');

  // --- Scenario 2: Post-dispatch failure transitions job to unknown-outcome & blocks replay after restart ---
  const failing = await admitViaHttp('op-pr91-fail', 'idem-pr91-fail');
  const failRunId = 'pr91-fail-run';
  const failOutputDir = path.join(happyOutputRoot, failRunId);
  const failClaim: AdmissionClaimBinding = {
    claimId: failing.claim.claimId,
    jobId: failing.job.jobId,
    approvalId: failing.job.approvalId,
    actorId: failing.claim.actorId,
    operationId: failing.operation.operationId,
    requestDigest: failing.claim.requestDigest,
    bindingDigest: failing.claim.bindingDigest,
    operationDigest: failing.claim.operationDigest,
    resolvedTargetDigest: failing.claim.resolvedTargetDigest,
    sourceArtifactId: failing.claim.sourceArtifactId,
    sourceSha256: failing.job.sourceSha256,
    sourceDocxSha256: docxSha,
    documentFingerprint: report.documentFingerprint,
    targetStoryId: activeStory.storyId,
    expectedVersion: confirmedPlan.version,
    planVersion: confirmedPlan.version,
    outputScope: failOutputDir,
    state: 'job_admitted',
  };
  const failingRunner: typeof host.runDispatch = async (input) => {
    if (input.stepName === '02-create-fixture') {
      throw new Error('SIMULATED_POST_DISPATCH_TIMEOUT');
    }
    return host.runDispatch(input);
  };
  await assert.rejects(
    () =>
      executeNativePublishingPipeline({
        jobId: failing.job.jobId,
        docxPath,
        targetStoryId: activeStory.storyId,
        semanticContext,
        expectedVersion: confirmedPlan.version,
        currentPlanVersion: confirmedPlan.version,
        approvedOperationId: failing.operation.operationId,
        approval: makeSigningApproval(failing.job.jobId, failing.claim.actorId, failing.operation.operationId, failOutputDir),
        admissionClaim: withSyntheticNativeScope(failClaim),
        options: {
          workspaceRoot: root,
          authorizedOutputRoot: happyOutputRoot,
          outputDir: failOutputDir,
          runId: failRunId,
          runner: failingRunner,
          admissionClaimVerifier: syntheticNativeClaimVerifier,
          jobLifecycleHooks: createDurableJobLifecycleHooks(jobStore),
        },
      }),
    /SIMULATED_POST_DISPATCH_TIMEOUT/,
  );

  // Reload fresh stores simulating restart -> job is in unknown-outcome, replay MUST be refused
  const restartedJobs = new NativeJobStore(jobStoreRoot, { now });
  await restartedJobs.load();
  const restartedApprovals = new LocalApprovalStore(approvalStorePath, { now });
  await restartedApprovals.load();
  const restartedClaims = new ApprovalClaimJournal(claimJournalRoot, { now, approvalStorePath });
  await restartedClaims.load();
  assert.equal((await restartedJobs.get(failing.job.jobId))?.state, 'unknown-outcome');

  const restartedVerifier = createDurableAdmissionClaimVerifier({
    claimJournal: restartedClaims,
    approvalStore: restartedApprovals,
    jobStore: restartedJobs,
    authorizedOutputRoot: happyOutputRoot,
    now,
  });
  await assert.rejects(
    () =>
      restartedVerifier(failClaim, {
        jobId: failing.job.jobId,
        actorId: failing.claim.actorId,
        operationId: failing.operation.operationId,
        sourceDocxSha256: docxSha,
        templateInddSha256: null,
        documentFingerprint: report.documentFingerprint,
        targetStoryId: activeStory.storyId,
        expectedVersion: confirmedPlan.version,
        planVersion: confirmedPlan.version,
        outputScope: failOutputDir,
      }),
    (err: unknown) => err instanceof DurableAdmissionVerificationError && err.code === 'ERR_DURABLE_JOB_NOT_ADMITTED',
  );
});
