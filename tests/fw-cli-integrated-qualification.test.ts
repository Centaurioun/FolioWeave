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
  canonicalizeUtf8NfcJson,
  SCHEMA_VERSION,
  type EditOperation,
  type IdmlInspectionReport,
  type SemanticDocumentContext,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  executeSyntheticNativePublishingPipeline as syntheticPipeline,
  type AdmissionClaimBinding,
  type NativeJobLifecycleHooks,
  type NativePublishingApproval,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import { createAppServer } from '../server.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createDurableJobLifecycleHooks } from '../src/server/native-admission-verifier.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import {
  assertAllowedPilotHostIdentity,
  PILOT_REQUIRED_INDESIGN_HOST_IDENTITY,
  runSyntheticNativePublishingCli as syntheticCli,
} from '../tools/native-inspector/run-native-publishing-engine.ts';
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

const PAIRING_SECRET = 'cli-qual-synthetic-pairing-secret-0123456789abcdef';
const APPROVAL_KEY = 'cli-qual-synthetic-approval-hmac-key';

// These CLI suites exercise the mock ExtendScript VM and durable job lifecycle.
// Native approval issuance and durable claim verification are covered separately
// by the composition-server and approval-consumption tests.
const verifySyntheticNativeClaim: NonNullable<Parameters<typeof runNativePublishingCli>[1]>['admissionClaimVerifier'] = (binding, context) => {
  const nativeScope = binding.nativePublishScope;
  if (
    binding.state !== 'job_admitted' ||
    binding.jobId !== context.jobId ||
    binding.actorId !== context.actorId ||
    binding.operationId !== context.operationId ||
    binding.sourceDocxSha256 !== context.sourceDocxSha256 ||
    binding.documentFingerprint !== context.documentFingerprint ||
    binding.targetStoryId !== context.targetStoryId ||
    binding.expectedVersion !== context.expectedVersion ||
    binding.planVersion !== context.planVersion ||
    binding.outputScope !== context.outputScope ||
    !nativeScope ||
    nativeScope.sourceDocxSha256 !== context.sourceDocxSha256 ||
    nativeScope.composedIdmlSha256 !== context.composedIdmlSha256 ||
    nativeScope.runId !== path.basename(context.outputScope) ||
    nativeScope.pdfExportPreset !== '[High Quality Print]'
  ) throw new Error('SYNTHETIC_NATIVE_CLAIM_SCOPE_MISMATCH');
};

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

async function setupCliQualificationHarness(t: test.TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-cli-qual-')));
  const dataRoot = path.join(root, 'server-data');
  const workspaceRoot = path.join(root, 'workspace');
  const host = createMockExtendScriptHost();
  activeTestLockFilePath = path.join(root, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = APPROVAL_KEY;

  t.after(async () => {
    activeTestLockFilePath = undefined;
    host.cleanup();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });

  const now = () => Date.now();
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const ingested = await repository.ingestBuffer(project.projectId, 'cli-qual.idml', idmlBytes, true);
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

  const artifactStore = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'), { now });
  await artifactStore.load();
  await artifactStore.putSource({ projectId: project.projectId, bytes: idmlBytes });

  const approvalStorePath = path.join(dataRoot, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath, { now });
  await approvalStore.load();

  const jobStoreRoot = path.join(dataRoot, 'native-jobs-v1');
  const jobStore = new NativeJobStore(jobStoreRoot, { now });
  await jobStore.load();
  const jobLifecycleHooks = createDurableJobLifecycleHooks(jobStore);

  const claimJournalRoot = path.join(dataRoot, 'approval-claims-v1');
  const claimJournal = new ApprovalClaimJournal(claimJournalRoot, { now, approvalStorePath });
  await claimJournal.load();

  const app = await createAppServer({
    dataRoot,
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

  // Distinct real synthetic DOCX manuscript (assert different SHA-256 from IDML)
  const docxPath = path.join(root, 'manuscript.docx');
  const docxBuf = await buildSyntheticDocxBuffer('simple-article');
  await writeFile(docxPath, docxBuf);
  const docxSha256 = sha256Hex(docxBuf);
  assert.notEqual(docxSha256, file.sha256);

  const admitViaHttp = async (opId: string, idemKey: string, outputScope: string) => {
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

    const claimBinding: AdmissionClaimBinding = {
      claimId: claim.claimId,
      jobId: job.jobId,
      approvalId: job.approvalId,
      actorId: claim.actorId,
      operationId: operation.operationId,
      requestDigest: claim.requestDigest,
      bindingDigest: claim.bindingDigest,
      operationDigest: claim.operationDigest,
      resolvedTargetDigest: claim.resolvedTargetDigest,
      sourceArtifactId: claim.sourceArtifactId,
      sourceSha256: job.sourceSha256,
      sourceDocxSha256: docxSha256,
      documentFingerprint: report.documentFingerprint,
      targetStoryId: activeStory.storyId,
      expectedVersion: confirmedPlan.version,
      planVersion: confirmedPlan.version,
      outputScope,
      nativePublishScope: {
        compositionId: `synthetic-${idemKey}`,
        sourceDocxSha256: docxSha256,
        composedIdmlSha256: undefined as unknown as string,
        runId: path.basename(outputScope),
        pdfExportPreset: '[High Quality Print]',
      },
      state: 'job_admitted',
    };

    const ts = Date.now();
    const approvalScope = {
      jobId: job.jobId,
      actorId: claim.actorId,
      operationId: operation.operationId,
      operation: 'native-publish',
      sourceDocxSha256: docxSha256,
      sourceIdmlSha256: job.sourceSha256,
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
    const signingApproval: NativePublishingApproval = {
      ...approvalScope,
      signature: createHmac('sha256', APPROVAL_KEY)
        .update(canonicalizeUtf8NfcJson(approvalScope))
        .digest('hex'),
    };

    return { job, claimBinding, signingApproval, operation };
  };

  const semanticContext = buildSemanticContext(
    report,
    file.sha256,
    new Set(snapshot.archetypes.map((a) => a.archetypeId)),
  );

  // Map admitted IDML storyId onto mock VM fixture storyId (401)
  let mockFixtureStoryId = '401';
  const createMappedRunner = (onDispatch?: (stepName: string) => void) => {
    const runner: typeof host.runDispatch = async (input) => {
      onDispatch?.(input.stepName);
      const params =
        input.stepName === 'place-docx-target-story' && input.params.targetStoryId === activeStory.storyId
          ? { ...input.params, targetStoryId: mockFixtureStoryId }
          : input.params;
      const res = await host.runDispatch({ ...input, params });
      if (input.stepName === '02-create-fixture' && res.parsedResult?.ok) {
        const rcpt = res.parsedResult.receipt as { storyId?: string } | undefined;
        if (rcpt?.storyId) mockFixtureStoryId = rcpt.storyId;
      }
      return res;
    };
    return runner;
  };

  await writeFile(path.join(root, '.keep'), ''); // ensure workspace exists on check
  const { mkdir } = await import('node:fs/promises');
  await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });

  return {
    root,
    dataRoot,
    workspaceRoot,
    docxPath,
    docxSha256,
    idmlSha256: file.sha256,
    activeStory,
    confirmedPlan,
    semanticContext,
    jobStoreRoot,
    jobLifecycleHooks,
    approvalStorePath,
    claimJournalRoot,
    admitViaHttp,
    createMappedRunner,
  };
}

test('CLI qualification: positive run via --data-root transitions durable job queued -> running -> succeeded', async (t) => {
  const h = await setupCliQualificationHarness(t);
  const runId = 'cli-qual-happy-01';
  const outputScope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const { job, claimBinding, signingApproval } = await h.admitViaHttp('op-cli-happy', 'idem-cli-happy', outputScope);

  const priorApprovalKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  const priorApprovalKeyFile = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  t.after(() => {
    if (priorApprovalKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = priorApprovalKey;
    if (priorApprovalKeyFile === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = priorApprovalKeyFile;
  });
  await writeFile(path.join(h.dataRoot, 'native-approval-hmac.key'), `${APPROVAL_KEY}\n`, { mode: 0o600 });
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;

  const dispatchedSteps: string[] = [];
  const result = await runNativePublishingCli(
    [
      '--docx', h.docxPath,
      '--story', h.activeStory.storyId,
      '--run-id', runId,
      '--job-id', job.jobId,
      '--data-root', h.dataRoot,
      '--host-identity', PILOT_REQUIRED_INDESIGN_HOST_IDENTITY,
    ],
    {
      workspaceRoot: h.workspaceRoot,
      approval: signingApproval,
      admissionClaim: claimBinding,
      admissionClaimVerifier: verifySyntheticNativeClaim,
      jobLifecycleHooks: h.jobLifecycleHooks,
      semanticContext: h.semanticContext,
      runner: h.createMappedRunner((step) => {
        assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);
        dispatchedSteps.push(step);
      }),
      printStdout: false,
    },
  );

  assert.equal(result.receipt.ok, true);
  assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);
  assert.ok(result.receipt.jobDispatchReceipt);
  assert.equal(result.receipt.jobDispatchReceipt.jobId, job.jobId);
  assert.equal(result.receipt.jobDispatchReceipt.previousState, 'queued');
  assert.equal(result.receipt.jobDispatchReceipt.nextState, 'running');
  assert.match(result.receipt.jobDispatchReceipt.transitionDigest, /^[a-f0-9]{64}$/);
  assert.ok(dispatchedSteps.includes('02-create-fixture'));

  // Reload fresh NativeJobStore from disk and verify terminal state is succeeded
  const freshJobs = new NativeJobStore(h.jobStoreRoot);
  await freshJobs.load();
  const persisted = await freshJobs.get(job.jobId);
  assert.equal(persisted?.state, 'succeeded');

  // Duplicate dispatch on already-succeeded job MUST fail closed with zero host dispatches
  const replayDispatches: string[] = [];
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--story', h.activeStory.storyId,
          '--run-id', 'cli-qual-happy-replay',
          '--job-id', job.jobId,
          '--data-root', h.dataRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: signingApproval,
          admissionClaim: { ...claimBinding, outputScope: path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', 'cli-qual-happy-replay') },
          admissionClaimVerifier: verifySyntheticNativeClaim,
          jobLifecycleHooks: h.jobLifecycleHooks,
          semanticContext: h.semanticContext,
          runner: h.createMappedRunner((step) => replayDispatches.push(step)),
          printStdout: false,
        },
      ),
    /ONAY_GEREKLI|ERR_DURABLE_JOB_NOT_ADMITTED/,
  );
  assert.equal(replayDispatches.length, 0);
});

test('CLI qualification: post-dispatch failure moves job to unknown-outcome and blocks replay across restart', async (t) => {
  const h = await setupCliQualificationHarness(t);
  const runId = 'cli-qual-fail-01';
  const outputScope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const { job, claimBinding, signingApproval } = await h.admitViaHttp('op-cli-fail', 'idem-cli-fail', outputScope);

  const baseRunner = h.createMappedRunner();
  const failingRunner: typeof baseRunner = async (input) => {
    if (input.stepName === '02-create-fixture') {
      throw new Error('SIMULATED_CLI_POST_DISPATCH_ERROR');
    }
    return baseRunner(input);
  };

  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--story', h.activeStory.storyId,
          '--run-id', runId,
          '--job-id', job.jobId,
          '--claims-dir', h.claimJournalRoot,
          '--approvals-file', h.approvalStorePath,
          '--jobs-dir', h.jobStoreRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: signingApproval,
          admissionClaim: claimBinding,
          admissionClaimVerifier: verifySyntheticNativeClaim,
          jobLifecycleHooks: h.jobLifecycleHooks,
          semanticContext: h.semanticContext,
          runner: failingRunner,
          printStdout: false,
        },
      ),
    /SIMULATED_CLI_POST_DISPATCH_ERROR/,
  );

  // Verify fresh disk-backed job store reflects unknown-outcome
  const freshJobs = new NativeJobStore(h.jobStoreRoot);
  await freshJobs.load();
  assert.equal((await freshJobs.get(job.jobId))?.state, 'unknown-outcome');

  // Attempt replay via fresh CLI call -> refused fail-closed, zero host dispatches
  const replayDispatches: string[] = [];
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--story', h.activeStory.storyId,
          '--run-id', runId,
          '--job-id', job.jobId,
          '--data-root', h.dataRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: signingApproval,
          admissionClaim: claimBinding,
          admissionClaimVerifier: verifySyntheticNativeClaim,
          jobLifecycleHooks: h.jobLifecycleHooks,
          semanticContext: h.semanticContext,
          runner: h.createMappedRunner((step) => replayDispatches.push(step)),
          printStdout: false,
        },
      ),
    /ERR_DURABLE_JOB_NOT_ADMITTED|NATIVE_JOB_REPLAY_REFUSED/,
  );
  assert.equal(replayDispatches.length, 0);
});

test('CLI qualification: adversarial rejections (forged approval, missing/no-op lifecycle hooks, wrong host identity, unsafe outputScope) produce zero dispatches and zero .local dirs', async (t) => {
  const h = await setupCliQualificationHarness(t);

  // Host identity policy check: InDesign 2026 rejected when pilot requires 2027
  assert.equal(assertAllowedPilotHostIdentity('Adobe InDesign 2027'), 'Adobe InDesign 2027');
  assert.throws(
    () => assertAllowedPilotHostIdentity('Adobe InDesign 2026'),
    /ERR_PILOT_HOST_IDENTITY_UNSUPPORTED/,
  );

  const runId = 'cli-qual-adv-01';
  const outputScope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const { job, claimBinding, signingApproval } = await h.admitViaHttp('op-cli-adv', 'idem-cli-adv', outputScope);
  const dispatches: string[] = [];
  const spyRunner = h.createMappedRunner((step) => dispatches.push(step));

  // 1. Forged approval signature -> rejected, zero dispatches, zero .local dir
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--story', h.activeStory.storyId,
          '--run-id', runId,
          '--job-id', job.jobId,
          '--data-root', h.dataRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: { ...signingApproval, signature: '0'.repeat(64) },
          admissionClaim: claimBinding,
          semanticContext: h.semanticContext,
          runner: spyRunner,
          printStdout: false,
        },
      ),
    /ONAY_GEREKLI/,
  );

  // 2. Wrong host identity (Adobe InDesign 2026) -> rejected before dir creation
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--story', h.activeStory.storyId,
          '--run-id', runId,
          '--job-id', job.jobId,
          '--data-root', h.dataRoot,
          '--host-identity', 'Adobe InDesign 2026',
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: signingApproval,
          admissionClaim: claimBinding,
          semanticContext: h.semanticContext,
          runner: spyRunner,
          printStdout: false,
        },
      ),
    /ERR_PILOT_HOST_IDENTITY_UNSUPPORTED/,
  );

  // 3. Unsafe outputScope outside authorized publishing root -> rejected before dir creation
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--story', h.activeStory.storyId,
          '--run-id', runId,
          '--output-dir', path.join(h.root, 'outside-publishing-root'),
          '--job-id', job.jobId,
          '--data-root', h.dataRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: signingApproval,
          admissionClaim: claimBinding,
          semanticContext: h.semanticContext,
          runner: spyRunner,
          printStdout: false,
        },
      ),
    /PUBLISHING_DIR_OUT_OF_BOUNDS|ERR_OUTPUT_POLICY_VIOLATION/,
  );

  // 4. R07: Omitted jobLifecycleHooks in executeNativePublishingPipeline -> ERR_DURABLE_JOB_LIFECYCLE_REQUIRED, zero dispatches
  await assert.rejects(
    () =>
      executeNativePublishingPipeline({
        jobId: job.jobId,
        docxPath: h.docxPath,
        targetStoryId: h.activeStory.storyId,
        semanticContext: h.semanticContext,
        expectedVersion: h.confirmedPlan.version,
        currentPlanVersion: h.confirmedPlan.version,
        approvedOperationId: signingApproval.operationId,
        approval: signingApproval,
        admissionClaim: claimBinding,
        options: {
          workspaceRoot: h.workspaceRoot,
          runId,
          runner: spyRunner,
          admissionClaimVerifier: async () => undefined,
        },
      }),
    /ERR_DURABLE_JOB_LIFECYCLE_REQUIRED/,
  );

  assert.equal(dispatches.length, 0);
  const wsEntries = await readdir(h.workspaceRoot);
  assert.deepEqual(wsEntries, [], 'workspace must have zero .local directories after rejected pre-dispatch checks');

  // 5. R07: No-op onBeforeDispatch returning undefined -> ERR_DURABLE_JOB_LIFECYCLE_RECEIPT_INVALID, zero fixture dispatches
  const noopDispatches: string[] = [];
  const noopHooks = {
    async onBeforeDispatch() {
      return undefined as any;
    },
    async onSucceeded() {},
    async onFailed() {},
    async onUnknownOutcome() {},
  } satisfies NativeJobLifecycleHooks;

  await assert.rejects(
    () =>
      executeNativePublishingPipeline({
        jobId: job.jobId,
        docxPath: h.docxPath,
        targetStoryId: h.activeStory.storyId,
        semanticContext: h.semanticContext,
        expectedVersion: h.confirmedPlan.version,
        currentPlanVersion: h.confirmedPlan.version,
        approvedOperationId: signingApproval.operationId,
        approval: signingApproval,
        admissionClaim: claimBinding,
        options: {
          workspaceRoot: h.workspaceRoot,
          runId,
          runner: h.createMappedRunner((step) => noopDispatches.push(step)),
          admissionClaimVerifier: async () => undefined,
          jobLifecycleHooks: noopHooks,
        },
      }),
    /ERR_DURABLE_JOB_LIFECYCLE_RECEIPT_INVALID/,
  );
  assert.equal(noopDispatches.includes('02-create-fixture'), false);
});
