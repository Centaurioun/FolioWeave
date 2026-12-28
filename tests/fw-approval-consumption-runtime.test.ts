import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { types as nodeTypes } from 'node:util';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  assertNoDuplicateRawJsonKeys,
  buildAdmissionBindingDigestPayload,
  buildAdmissionRequestDigestPayload,
  buildResolvedTargetProjection,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
  SCHEMA_VERSION,
  type EditOperation,
  type IdmlInspectionReport,
  type SemanticDocumentContext,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { createAppServer, resolveApprovalStorePath } from '../server.ts';
import {
  admitApprovedNativeOperation,
  ApprovalAdmissionError,
  ApprovalClaimJournal,
  computeTargetSafetyFacts,
  sha256Utf8NfcJson,
} from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { IdempotencyConflictError, NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

const PAIRING_SECRET = 'locally-configured-pairing-secret-0123456789abcdef';

const tokensByBaseUrl = new Map<string, string>();

async function startTestServer(options: Parameters<typeof createAppServer>[0]) {
  const app = await createAppServer(options);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  tokensByBaseUrl.set(baseUrl, String(app.locals.localApiToken));
  return { server, baseUrl };
}

async function stopTestServer(server: Server) {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function postRawJson(baseUrl: string, route: string, rawJson: string, cookie?: string) {
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'X-FolioWeave-Local-Token': tokensByBaseUrl.get(baseUrl) ?? '',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: rawJson,
  });
  return { response, body: (await response.json()) as Record<string, unknown> };
}

async function postJson(baseUrl: string, route: string, body: unknown, cookie?: string) {
  return postRawJson(baseUrl, route, JSON.stringify(body), cookie);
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

async function createRuntimeHarness(t: test.TestContext, initialNowMs = Date.parse('2026-12-23T20:00:00.000Z')) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let nowMs = initialNowMs;
  const now = () => nowMs;
  const advanceTime = (deltaMs: number) => {
    nowMs += deltaMs;
  };

  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const ingested = await repository.ingestBuffer(project.projectId, 'runtime-test.idml', idmlBytes, true);
  const file = ingested.file;
  const report = repository.getIdmlReport(file.fileId)!;
  const activeStory = report.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  const orphanStory = report.stories.find((s) => s.storyContext === 'orphan')!;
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
    operationId: 'op-runtime-01',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: activeStory.storyId, frameId: activeFrame.frameId },
    sourceArticleId: article.articleId,
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
    preserve: [],
    requiresApproval: true,
  };

  const makeScopeAndDigests = (
    op: EditOperation = operation,
    plan: VersionedIssuePlan = confirmedPlan,
    artId: string = sourceArtifact.artifactId,
    idempotencyKey = 'idem-runtime-01',
  ) => {
    const effectiveOp: EditOperation = { ...op, requiresApproval: true };
    const operationDigest = sha256Utf8NfcJson(effectiveOp);
    const targetSafetyFacts = computeTargetSafetyFacts(report, plan, effectiveOp);
    const resolvedTargetDigest = sha256Utf8NfcJson(
      buildResolvedTargetProjection({
        projectId: project.projectId,
        documentId: file.fileId,
        documentFingerprint: report.documentFingerprint,
        sourceArtifactId: artId,
        sourceSha256: file.sha256,
        planId: plan.planId,
        planVersion: plan.version,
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
      planId: plan.planId,
      planVersion: plan.version,
      capabilities: ['replace-story-content'],
      sourceArtifactId: artId,
      resolvedTargetDigest,
    };
    return { effectiveOp, operationDigest, resolvedTargetDigest, scope, idempotencyKey };
  };

  const createScopedApproval = async (
    op: EditOperation = operation,
    plan: VersionedIssuePlan = confirmedPlan,
    ttlMs = 300_000,
    actorId = paired.identity.actorId,
    nativePublishScope?: {
      compositionId: string;
      sourceDocxSha256: string;
      composedIdmlSha256: string;
      runId: string;
      pdfExportPreset: string;
    },
    idempotencyKey = 'idem-runtime-01',
  ) => {
    const base = makeScopeAndDigests(op, plan, sourceArtifact.artifactId, idempotencyKey);
    const built = nativePublishScope
      ? {
          ...base,
          scope: {
            ...base.scope,
            capabilities: [...base.scope.capabilities, 'native-publish'],
            nativePublish: true,
            nativeCompositionId: nativePublishScope.compositionId,
            nativeSourceDocxSha256: nativePublishScope.sourceDocxSha256,
            nativeComposedIdmlSha256: nativePublishScope.composedIdmlSha256,
            nativeRunId: nativePublishScope.runId,
            nativePdfExportPreset: nativePublishScope.pdfExportPreset,
          },
        }
      : base;
    const approval = await approvalStore.create(built.scope, actorId, new Date(now() + ttlMs).toISOString());
    const requestPayload = buildAdmissionRequestDigestPayload({
        projectId: project.projectId,
        mode: 'mutate',
        documentId: file.fileId,
        sourceArtifactId: sourceArtifact.artifactId,
        sourceSha256: file.sha256,
        issuePlanId: plan.planId,
        issuePlanVersion: plan.version,
        operationDigest: built.operationDigest,
        resolvedTargetDigest: built.resolvedTargetDigest,
        approvalId: approval.approvalId,
      });
    const requestDigest = sha256Utf8NfcJson(nativePublishScope
      ? { admission: requestPayload, nativePublishScope }
      : requestPayload);
    const computeBindingDigest = (idemKey = idempotencyKey) =>
      sha256Utf8NfcJson(
        buildAdmissionBindingDigestPayload({
          approvalId: approval.approvalId,
          actorId,
          projectId: project.projectId,
          documentId: file.fileId,
          sourceArtifactId: sourceArtifact.artifactId,
          sourceSha256: file.sha256,
          documentFingerprint: report.documentFingerprint,
          planId: plan.planId,
          planVersion: plan.version,
          capabilities: built.scope.capabilities,
          operationDigest: built.operationDigest,
          resolvedTargetDigest: built.resolvedTargetDigest,
          idempotencyKey: idemKey,
          requestDigest,
          expiresAt: approval.expiresAt,
        }),
      );
    return { ...built, approval, requestDigest, computeBindingDigest };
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

  return {
    root,
    now,
    advanceTime,
    repository,
    project,
    file,
    report,
    activeStory,
    orphanStory,
    activeFrame,
    article,
    confirmedPlan,
    artifactStore,
    sourceArtifact,
    approvalStorePath,
    approvalStore,
    jobStoreRoot,
    jobStore,
    claimJournalRoot,
    claimJournal,
    pairing,
    paired,
    operation,
    makeScopeAndDigests,
    createScopedApproval,
    resolveCurrentState,
  };
}

// ---------------------------------------------------------------------------
// 1. Canonicalization & Acyclic Digest Parity (AC-NATIVE-01..04, FW-1.3.1)
// ---------------------------------------------------------------------------

test('canonical UTF-8 NFC JSON + SHA-256 matches C:FW-0.4.2>FW-1.3.1 vectors and rejects AC-NATIVE-01 violations', async () => {
  assert.equal(sha256Utf8NfcJson(APPROVAL_CONSUMPTION_SCHEMA_DESCRIPTOR), APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT);

  const legacyDescriptor = JSON.parse(await readFile(
    path.resolve(process.cwd(), 'docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/C-FW-0.4.2-FW-1.3.1-v1.json'),
    'utf8',
  )) as { contractVersion: string; schemaFingerprint: string };
  const vectorRaw = await readFile(
    path.resolve(process.cwd(), 'docs/orchestration/runs/FW-H0-RUN-20261223-01/FW-1.3.1/TEST-VECTORS-v1.json'),
    'utf8',
  );
  const vectors = JSON.parse(vectorRaw) as {
    vectors: Array<{
      vectorId: string;
      operation?: EditOperation;
      targetSafetyFacts?: Parameters<typeof buildResolvedTargetProjection>[0]['targetSafetyFacts'];
      envelope?: {
        approvalBinding: { approvalId: string; actorId: string; expiresAt: string; scope: ApprovalScope };
        admissionTarget: { sourceArtifactId: string };
        jobAdmission: { projectId: string; idempotencyKey: string; mode: 'mutate'; documentId: string; issuePlanId: string; issuePlanVersion: number };
      };
      expectedDigests?: Record<string, string>;
    }>;
  };
  const vPos1 = vectors.vectors.find((v) => v.vectorId === 'V-POS-01')!;
  const opDigest = sha256Utf8NfcJson(vPos1.operation!);
  assert.equal(opDigest, vPos1.expectedDigests!.operationDigest);

  const resolvedDigest = sha256Utf8NfcJson(
    buildResolvedTargetProjection({
      projectId: vPos1.envelope!.jobAdmission.projectId,
      documentId: vPos1.envelope!.jobAdmission.documentId,
      documentFingerprint: vPos1.operation!.documentFingerprint,
      sourceArtifactId: vPos1.envelope!.admissionTarget.sourceArtifactId,
      sourceSha256: vPos1.envelope!.approvalBinding.scope.sourceSha256,
      planId: vPos1.envelope!.approvalBinding.scope.planId,
      planVersion: vPos1.envelope!.approvalBinding.scope.planVersion,
      operationDigest: opDigest,
      operation: vPos1.operation!.operation,
      target: vPos1.operation!.target,
      sourceArticleId: vPos1.operation!.sourceArticleId,
      bindingState: vPos1.operation!.bindingState,
      targetSafetyFacts: vPos1.targetSafetyFacts!,
    }),
  );
  assert.equal(resolvedDigest, vPos1.expectedDigests!.resolvedTargetDigest);

  const reqDigest = sha256Utf8NfcJson(
    buildAdmissionRequestDigestPayload({
      projectId: vPos1.envelope!.jobAdmission.projectId,
      mode: vPos1.envelope!.jobAdmission.mode,
      documentId: vPos1.envelope!.jobAdmission.documentId,
      sourceArtifactId: vPos1.envelope!.admissionTarget.sourceArtifactId,
      sourceSha256: vPos1.envelope!.approvalBinding.scope.sourceSha256,
      issuePlanId: vPos1.envelope!.jobAdmission.issuePlanId,
      issuePlanVersion: vPos1.envelope!.jobAdmission.issuePlanVersion,
      operationDigest: opDigest,
      resolvedTargetDigest: resolvedDigest,
      approvalId: vPos1.envelope!.approvalBinding.approvalId,
    }),
  );
  assert.equal(reqDigest, vPos1.expectedDigests!.requestDigest);

  const bindDigest = sha256Utf8NfcJson(
    buildAdmissionBindingDigestPayload({
      contractVersion: legacyDescriptor.contractVersion,
      schemaFingerprint: legacyDescriptor.schemaFingerprint,
      approvalId: vPos1.envelope!.approvalBinding.approvalId,
      actorId: vPos1.envelope!.approvalBinding.actorId,
      projectId: vPos1.envelope!.jobAdmission.projectId,
      documentId: vPos1.envelope!.jobAdmission.documentId,
      sourceArtifactId: vPos1.envelope!.admissionTarget.sourceArtifactId,
      sourceSha256: vPos1.envelope!.approvalBinding.scope.sourceSha256,
      documentFingerprint: vPos1.operation!.documentFingerprint,
      planId: vPos1.envelope!.approvalBinding.scope.planId,
      planVersion: vPos1.envelope!.approvalBinding.scope.planVersion,
      capabilities: vPos1.envelope!.approvalBinding.scope.capabilities,
      operationDigest: opDigest,
      resolvedTargetDigest: resolvedDigest,
      idempotencyKey: vPos1.envelope!.jobAdmission.idempotencyKey,
      requestDigest: reqDigest,
      expiresAt: vPos1.envelope!.approvalBinding.expiresAt,
    }),
  );
  assert.equal(bindDigest, vPos1.expectedDigests!.bindingDigest);

  // AC-NATIVE-01 strict rejections
  assert.throws(() => canonicalizeUtf8NfcJson({ a: -0 }), /ERR_CANONICALIZATION_NEGATIVE_ZERO/);
  assert.throws(() => canonicalizeUtf8NfcJson({ a: Number.NaN }), /ERR_CANONICALIZATION_UNSUPPORTED_TYPE/);
  assert.throws(() => canonicalizeUtf8NfcJson({ a: Number.POSITIVE_INFINITY }), /ERR_CANONICALIZATION_UNSUPPORTED_TYPE/);
  assert.throws(() => canonicalizeUtf8NfcJson({ a: undefined }), /ERR_CANONICALIZATION_UNSUPPORTED_TYPE/);
  assert.throws(() => canonicalizeUtf8NfcJson({ a: 'Cafe\u0301' }), /ERR_CANONICALIZATION_NON_NFC_STRING/);
  assert.throws(() => canonicalizeUtf8NfcJson({ a: '\ud800' }), /ERR_CANONICALIZATION_UNSUPPORTED_TYPE/);
  assert.throws(() => canonicalizeUtf8NfcJson({ a: 'x\u0000y' }), /ERR_CANONICALIZATION_UNSUPPORTED_TYPE/);
  assert.throws(() => canonicalizeUtf8NfcJson(new Date()), /ERR_CANONICALIZATION_UNSUPPORTED_TYPE/);
  assert.throws(
    () => canonicalizeUtf8NfcJson(new Proxy({}, {}), { isProxy: nodeTypes.isProxy }),
    /ERR_CANONICALIZATION_UNSUPPORTED_TYPE/,
  );
  assert.throws(() => canonicalizeUtf8NfcJson(JSON.parse('{"__proto__":1}')), /ERR_CANONICALIZATION_FORBIDDEN_KEY/);
  assert.throws(() => assertNoDuplicateRawJsonKeys('{"a":1,"a":2}'), /ERR_CANONICALIZATION_DUPLICATE_RAW_KEY/);
  const sparse = [1];
  sparse.length = 3;
  assert.throws(() => canonicalizeUtf8NfcJson(sparse), /ERR_CANONICALIZATION_UNSUPPORTED_TYPE/);
  assert.ok(CanonicalizationError);
});

// ---------------------------------------------------------------------------
// 2. Runtime Negative Predicates NC01..NC10
// ---------------------------------------------------------------------------

test('runtime admission enforces NC01..NC10 fail-closed without consuming approvals on rejection', async (t) => {
  const h = await createRuntimeHarness(t);

  const admitBase = async (overrides: Partial<Parameters<typeof admitApprovedNativeOperation>[0]> = {}) => {
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    const idempotencyKey = overrides.idempotencyKey ?? `idem-${approval.approvalId}`;
    return {
      approval,
      result: await admitApprovedNativeOperation({
        claimJournal: h.claimJournal,
        approvalStore: h.approvalStore,
        jobStore: h.jobStore,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey,
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest(idempotencyKey),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
        ...overrides,
      }),
    };
  };

  // NC01: wrong/missing contractId or contractVersion
  await assert.rejects(
    admitBase({ contractId: 'C:FW-0.4.2>FW-1.1.2' }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_CONTRACT_IDENTITY_UNSUPPORTED',
  );
  await assert.rejects(
    admitBase({ contractVersion: '2.0.0' }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_CONTRACT_IDENTITY_UNSUPPORTED',
  );

  // NC02: schemaFingerprint mismatch
  await assert.rejects(
    admitBase({ schemaFingerprint: 'f'.repeat(64) }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_SCHEMA_FINGERPRINT_MISMATCH',
  );

  // NC03: extra unknown field or missing required field on EditOperation
  await assert.rejects(
    admitBase({ operation: { ...h.operation, bypassConsumption: true } }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_SCHEMA_FIELD_VIOLATION',
  );
  await assert.rejects(
    admitBase({ idempotencyKey: '   ' }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_SCHEMA_FIELD_VIOLATION',
  );

  // NC04: tampered bindingDigest, canonicalization violation (non-NFC / -0 / duplicate raw key)
  await assert.rejects(
    admitBase({ expectedBindingDigest: '0'.repeat(64) }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
  );
  await assert.rejects(
    admitBase({ operation: { ...h.operation, operationId: 'Cafe\u0301' } }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
  );
  await assert.rejects(
    admitBase({ rawBodyJson: '{"approvalId":"a","approvalId":"b"}' }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED',
  );

  // NC05: caller actorId override, unauthenticated/expired session, or actor mismatch
  await assert.rejects(
    admitBase({ callerSuppliedActorId: h.paired.identity.actorId }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
  );
  await assert.rejects(
    admitBase({ sessionIdentity: null }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
  );
  await assert.rejects(
    admitBase({ sessionIdentity: { actorId: 'different-actor', expiresAt: new Date(h.now() + 60_000).toISOString() } }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE',
  );

  // NC06: stale planVersion, sourceSha256 mismatch, or legacy approval lacking sourceArtifactId/resolvedTargetDigest
  await assert.rejects(
    admitBase({ expectedVersion: h.confirmedPlan.version + 1 }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
  );
  await assert.rejects(
    admitBase({ expectedSourceSha256: 'e'.repeat(64) }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
  );
  const legacyApproval = await h.approvalStore.create(
    {
      projectId: h.project.projectId,
      documentId: h.file.fileId,
      sourceSha256: h.file.sha256,
      documentFingerprint: h.report.documentFingerprint,
      operationDigest: sha256Utf8NfcJson(h.operation),
      planId: h.confirmedPlan.planId,
      planVersion: h.confirmedPlan.version,
      capabilities: ['replace-story-content'],
    },
    h.paired.identity.actorId,
    new Date(h.now() + 60_000).toISOString(),
  );
  await assert.rejects(
    admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: h.paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: legacyApproval.approvalId,
      idempotencyKey: 'idem-legacy-rejected',
      operation: h.operation,
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
  );

  // NC07: orphan story / unconfirmed binding
  const orphanOp: EditOperation = { ...h.operation, target: { storyId: h.orphanStory.storyId } };
  await assert.rejects(
    admitBase({ operation: orphanOp }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_TARGET_BINDING_OR_RESOLUTION_FAILED',
  );

  // NC08: expired, revoked, already-consumed approvals fail closed
  const { approval: expApproval, computeBindingDigest: expBind } = await h.createScopedApproval(h.operation, h.confirmedPlan, 1000);
  h.advanceTime(2000);
  const freshPairing = new LocalPairing(PAIRING_SECRET, { now: h.now }).pair(PAIRING_SECRET)!;
  await assert.rejects(
    admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: freshPairing.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: expApproval.approvalId,
      idempotencyKey: 'idem-expired',
      operation: h.operation,
      expectedBindingDigest: expBind( 'idem-expired'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_APPROVAL_NOT_ACTIVE',
  );

  const { approval: revApproval, computeBindingDigest: revBind } = await h.createScopedApproval();
  await h.approvalStore.revoke(revApproval.approvalId, freshPairing.identity.actorId);
  await assert.rejects(
    admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: freshPairing.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: revApproval.approvalId,
      idempotencyKey: 'idem-revoked',
      operation: h.operation,
      expectedBindingDigest: revBind('idem-revoked'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_APPROVAL_NOT_ACTIVE',
  );

  // NC09: same (projectId, idempotencyKey) with different requestDigest raises IdempotencyConflictError
  const { approval: okApproval, computeBindingDigest: okBind } = await h.createScopedApproval();
  const admitted = await admitApprovedNativeOperation({
    claimJournal: h.claimJournal,
    approvalStore: h.approvalStore,
    jobStore: h.jobStore,
    sessionIdentity: freshPairing.identity,
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
    schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    projectId: h.project.projectId,
    fileId: h.file.fileId,
    planId: h.confirmedPlan.planId,
    expectedVersion: h.confirmedPlan.version,
    approvalId: okApproval.approvalId,
    idempotencyKey: 'idem-shared',
    operation: h.operation,
    expectedBindingDigest: okBind('idem-shared'),
    resolveCurrentState: h.resolveCurrentState,
    now: h.now,
  });
  assert.equal(admitted.outcome, 'admitted');
  assert.ok(admitted.job?.jobId);

  // Replay same approvalId with new key -> ERR_APPROVAL_NOT_ACTIVE
  await assert.rejects(
    admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: freshPairing.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: okApproval.approvalId,
      idempotencyKey: 'idem-replay-diff-key',
      operation: h.operation,
      expectedBindingDigest: okBind('idem-replay-diff-key'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_APPROVAL_NOT_ACTIVE',
  );

  // Conflicting operation on same idempotencyKey -> IdempotencyConflictError
  const otherOp: EditOperation = { ...h.operation, operationId: 'op-runtime-different' };
  const { approval: secondApproval, computeBindingDigest: secondBind } = await h.createScopedApproval(otherOp);
  await assert.rejects(
    admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: freshPairing.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: secondApproval.approvalId,
      idempotencyKey: 'idem-shared',
      operation: otherOp,
      expectedBindingDigest: secondBind('idem-shared'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    }),
    (err: unknown) => err instanceof IdempotencyConflictError,
  );
  // Conflicting retry must NOT consume secondApproval
  assert.equal((await h.approvalStore.get(secondApproval.approvalId))?.consumedAt, null);

  // NC10: synthetic host claim promotion rejected
  await assert.rejects(
    admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: freshPairing.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: secondApproval.approvalId,
      idempotencyKey: 'idem-nc10',
      operation: otherOp,
      allowSyntheticHostClaimPromotion: true,
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    }),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
  );
});

// ---------------------------------------------------------------------------
// 3. Crash Windows CW-01..CW-07 (Real Disk-Backed Stores + Startup Recovery)
// ---------------------------------------------------------------------------

test('Option B runtime closes CW-01..CW-07 across real disk-backed stores and restarts', async (t) => {
  // CW-01: crash before claim_pending
  {
    const h = await createRuntimeHarness(t);
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: h.claimJournal,
        approvalStore: h.approvalStore,
        jobStore: h.jobStore,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-01',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-01'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
        fault: (p) => { if (p === 'before-claim-intent') throw new Error('CRASH_CW_01'); },
      }),
      /CRASH_CW_01/,
    );
    assert.equal((await h.approvalStore.get(approval.approvalId))?.consumedAt, null);
    assert.equal((await h.jobStore.list()).length, 0);
    const retried = await admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: h.paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: 'cw-01',
      operation: h.operation,
      expectedBindingDigest: computeBindingDigest('cw-01'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    });
    assert.equal(retried.outcome, 'admitted');
    assert.equal((await h.jobStore.list()).length, 1);
  }

  // CW-02: crash after claim_pending before approval.consume()
  {
    const h = await createRuntimeHarness(t);
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: h.claimJournal,
        approvalStore: h.approvalStore,
        jobStore: h.jobStore,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-02',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-02'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
        fault: (p) => { if (p === 'after-claim-intent-before-consume') throw new Error('CRASH_CW_02'); },
      }),
      /CRASH_CW_02/,
    );
    const restartedApprovals = new LocalApprovalStore(h.approvalStorePath, { now: h.now });
    const restartedJobs = new NativeJobStore(h.jobStoreRoot, { now: h.now });
    const restartedClaims = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: h.approvalStorePath });
    await Promise.all([restartedApprovals.load(), restartedJobs.load(), restartedClaims.load()]);
    await restartedJobs.recover();
    await restartedClaims.reconcileApprovalClaims({ approvalStore: restartedApprovals, jobStore: restartedJobs });

    assert.equal((await restartedClaims.findByIdempotency(h.project.projectId, 'cw-02'))?.state, 'rejected_before_consume');
    assert.equal((await restartedApprovals.get(approval.approvalId))?.consumedAt, null);
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: restartedClaims,
        approvalStore: restartedApprovals,
        jobStore: restartedJobs,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-02',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-02'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
      /CLAIM_REJECTED_BEFORE_CONSUME/,
    );
    const freshKey = await admitApprovedNativeOperation({
      claimJournal: restartedClaims,
      approvalStore: restartedApprovals,
      jobStore: restartedJobs,
      sessionIdentity: h.paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: 'cw-02-fresh',
      operation: h.operation,
      expectedBindingDigest: computeBindingDigest('cw-02-fresh'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    });
    assert.equal(freshKey.outcome, 'admitted');
  }

  // CW-03: crash after approval.consume() before approval_consumed journal event
  {
    const h = await createRuntimeHarness(t);
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: h.claimJournal,
        approvalStore: h.approvalStore,
        jobStore: h.jobStore,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-03',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-03'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
        fault: (p) => { if (p === 'after-consume-before-claim-consumed') throw new Error('CRASH_CW_03'); },
      }),
      /CRASH_CW_03/,
    );
    const restartedApprovals = new LocalApprovalStore(h.approvalStorePath, { now: h.now });
    const restartedJobs = new NativeJobStore(h.jobStoreRoot, { now: h.now });
    const restartedClaims = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: h.approvalStorePath });
    await Promise.all([restartedApprovals.load(), restartedJobs.load(), restartedClaims.load()]);
    await restartedClaims.reconcileApprovalClaims({ approvalStore: restartedApprovals, jobStore: restartedJobs });

    const claim = (await restartedClaims.findByIdempotency(h.project.projectId, 'cw-03'))!;
    assert.equal(claim.state, 'reconciled_aborted');
    assert.ok((await restartedApprovals.get(approval.approvalId))?.consumedAt);
    assert.equal((await restartedJobs.list()).length, 0);

    // Verify immutable bindingDigest across claim_pending -> approval_consumed -> reconciled_aborted
    const history = await restartedClaims.getClaimHistory(claim.claimId);
    assert.deepEqual(history.map((e) => e.state), ['claim_pending', 'approval_consumed', 'reconciled_aborted']);
    assert.equal(new Set(history.map((e) => e.bindingDigest)).size, 1);

    const sameKeyRetry = await admitApprovedNativeOperation({
      claimJournal: restartedClaims,
      approvalStore: restartedApprovals,
      jobStore: restartedJobs,
      sessionIdentity: h.paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: 'cw-03',
      operation: h.operation,
      expectedBindingDigest: computeBindingDigest('cw-03'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    });
    assert.equal(sameKeyRetry.outcome, 'reconciled-aborted');

    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: restartedClaims,
        approvalStore: restartedApprovals,
        jobStore: restartedJobs,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-03-new',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-03-new'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
      /APPROVAL_ALREADY_CONSUMED/,
    );
  }

  // CW-04: crash after approval_consumed before jobStore.create()
  {
    const h = await createRuntimeHarness(t);
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: h.claimJournal,
        approvalStore: h.approvalStore,
        jobStore: h.jobStore,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-04',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-04'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
        fault: (p) => { if (p === 'after-claim-consumed-before-job-create') throw new Error('CRASH_CW_04'); },
      }),
      /CRASH_CW_04/,
    );
    const restartedApprovals = new LocalApprovalStore(h.approvalStorePath, { now: h.now });
    const restartedJobs = new NativeJobStore(h.jobStoreRoot, { now: h.now });
    const restartedClaims = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: h.approvalStorePath });
    await Promise.all([restartedApprovals.load(), restartedJobs.load(), restartedClaims.load()]);
    await restartedClaims.reconcileApprovalClaims({ approvalStore: restartedApprovals, jobStore: restartedJobs });
    assert.equal((await restartedClaims.findByIdempotency(h.project.projectId, 'cw-04'))?.state, 'reconciled_aborted');

    // Conflicting digest on same idempotencyKey still raises 409 IdempotencyConflictError
    const diffOp: EditOperation = { ...h.operation, operationId: 'op-cw04-conflict' };
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: restartedClaims,
        approvalStore: restartedApprovals,
        jobStore: restartedJobs,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-04',
        operation: diffOp,
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
      (err: unknown) => err instanceof IdempotencyConflictError,
    );
  }

  // CW-05 & CW-06 & CW-07: crash after jobStore.create() before job_admitted, and crash before ACK
  {
    const h = await createRuntimeHarness(t);
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: h.claimJournal,
        approvalStore: h.approvalStore,
        jobStore: h.jobStore,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-05',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-05'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
        fault: (p) => { if (p === 'after-job-create-before-job-admitted') throw new Error('CRASH_CW_05'); },
      }),
      /CRASH_CW_05/,
    );

    const restartedApprovals = new LocalApprovalStore(h.approvalStorePath, { now: h.now });
    const restartedJobs = new NativeJobStore(h.jobStoreRoot, { now: h.now });
    const restartedClaims = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: h.approvalStorePath });
    await Promise.all([restartedApprovals.load(), restartedJobs.load(), restartedClaims.load()]);
    await restartedClaims.reconcileApprovalClaims({ approvalStore: restartedApprovals, jobStore: restartedJobs });

    const backfilled = (await restartedClaims.findByIdempotency(h.project.projectId, 'cw-05'))!;
    assert.equal(backfilled.state, 'job_admitted');
    assert.ok(backfilled.jobId);
    const jobs = await restartedJobs.list();
    assert.equal(jobs.length, 1);
    assert.equal(backfilled.jobId, jobs[0]!.jobId);

    // Retry converges idempotently onto existing job without double-consuming
    const retry = await admitApprovedNativeOperation({
      claimJournal: restartedClaims,
      approvalStore: restartedApprovals,
      jobStore: restartedJobs,
      sessionIdentity: h.paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: 'cw-05',
      operation: h.operation,
      expectedBindingDigest: computeBindingDigest('cw-05'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    });
    assert.equal(retry.outcome, 'existing-job');
    assert.equal(retry.job?.jobId, jobs[0]!.jobId);
    assert.equal((await restartedJobs.list()).length, 1);

    // CW-06: crash after job_admitted before HTTP ACK -> idempotent convergence
    const { approval: ackApproval, computeBindingDigest: ackBind } = await h.createScopedApproval();
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: restartedClaims,
        approvalStore: restartedApprovals,
        jobStore: restartedJobs,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: ackApproval.approvalId,
        idempotencyKey: 'cw-06',
        operation: h.operation,
        expectedBindingDigest: ackBind('cw-06'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
        fault: (p) => { if (p === 'after-job-admitted-before-ack') throw new Error('CRASH_CW_06'); },
      }),
      /CRASH_CW_06/,
    );
    const ackRetry = await admitApprovedNativeOperation({
      claimJournal: restartedClaims,
      approvalStore: restartedApprovals,
      jobStore: restartedJobs,
      sessionIdentity: h.paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: ackApproval.approvalId,
      idempotencyKey: 'cw-06',
      operation: h.operation,
      expectedBindingDigest: ackBind('cw-06'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    });
    assert.equal(ackRetry.outcome, 'existing-job');
    assert.equal((await restartedJobs.list()).length, 2);
  }
});

// ---------------------------------------------------------------------------
// 4. CW-08..CW-12 & INV-R7: Races, Unknown-Outcome Halt, Torn Tail, Restore Guard
// ---------------------------------------------------------------------------

test('Option B enforces CW-08..CW-12 and INV-R7 across concurrent store instances and restarts', async (t) => {
  // CW-08: Revocation racing concurrent admission across separate LocalApprovalStore instances (O_EXCL lock fencing)
  {
    const h = await createRuntimeHarness(t);
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    const racingRevoker = new LocalApprovalStore(h.approvalStorePath, { now: h.now });
    await racingRevoker.load();

    const [revokeResult, admitResult] = await Promise.allSettled([
      racingRevoker.revoke(approval.approvalId, h.paired.identity.actorId),
      admitApprovedNativeOperation({
        claimJournal: h.claimJournal,
        approvalStore: h.approvalStore,
        jobStore: h.jobStore,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-08-race',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-08-race'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
    ]);
    const wins = [revokeResult, admitResult].filter((r) => r.status === 'fulfilled').length;
    assert.equal(wins, 1, 'revoke and admit must be strictly XOR');
    const finalApproval = (await new LocalApprovalStore(h.approvalStorePath, { now: h.now }).get(approval.approvalId))!;
    assert.ok((finalApproval.revokedAt !== null) !== (finalApproval.consumedAt !== null));
  }

  // CW-09a & CW-09b: Concurrent duplicate claims & split claims across separate journal instances
  {
    const h = await createRuntimeHarness(t);
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    const journalB = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: h.approvalStorePath });
    const approvalsB = new LocalApprovalStore(h.approvalStorePath, { now: h.now });
    const jobsB = new NativeJobStore(h.jobStoreRoot, { now: h.now });
    await Promise.all([journalB.load(), approvalsB.load(), jobsB.load()]);

    const [a, b] = await Promise.all([
      admitApprovedNativeOperation({
        claimJournal: h.claimJournal,
        approvalStore: h.approvalStore,
        jobStore: h.jobStore,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-09-dup',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-09-dup'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
      admitApprovedNativeOperation({
        claimJournal: journalB,
        approvalStore: approvalsB,
        jobStore: jobsB,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-09-dup',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-09-dup'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
    ]);
    assert.equal(a.job?.jobId, b.job?.jobId);
    assert.equal((await h.jobStore.list()).length, 1);

    // Split key race on second approval
    const { approval: approval2, computeBindingDigest: bind2 } = await h.createScopedApproval();
    const settled = await Promise.allSettled([
      admitApprovedNativeOperation({
        claimJournal: h.claimJournal,
        approvalStore: h.approvalStore,
        jobStore: h.jobStore,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval2.approvalId,
        idempotencyKey: 'cw-09-split-1',
        operation: h.operation,
        expectedBindingDigest: bind2('cw-09-split-1'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
      admitApprovedNativeOperation({
        claimJournal: journalB,
        approvalStore: approvalsB,
        jobStore: jobsB,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval2.approvalId,
        idempotencyKey: 'cw-09-split-2',
        operation: h.operation,
        expectedBindingDigest: bind2('cw-09-split-2'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
    ]);
    assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal((await h.jobStore.list()).length, 2);
  }

  // CW-10 & CW-11 & NC10: Dispatched -> unknown_outcome -> reconciliation_required blocks blind retry
  {
    const h = await createRuntimeHarness(t);
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    const admitted = await admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: h.paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: 'cw-10-11',
      operation: h.operation,
      expectedBindingDigest: computeBindingDigest('cw-10-11'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    });
    await h.claimJournal.markDispatched(admitted.claim.claimId, h.jobStore);

    // Simulate crash mid-dispatch -> restart and reconcile
    const restartedApprovals = new LocalApprovalStore(h.approvalStorePath, { now: h.now });
    const restartedJobs = new NativeJobStore(h.jobStoreRoot, { now: h.now });
    const restartedClaims = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: h.approvalStorePath });
    await Promise.all([restartedApprovals.load(), restartedJobs.load(), restartedClaims.load()]);
    await restartedJobs.recover();
    await restartedClaims.reconcileApprovalClaims({ approvalStore: restartedApprovals, jobStore: restartedJobs });

    assert.equal((await restartedClaims.getClaim(admitted.claim.claimId))?.state, 'reconciliation_required');
    assert.equal((await restartedJobs.get(admitted.job!.jobId))?.state, 'reconciliation-required');

    // Blind retry fails closed (NC10)
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: restartedClaims,
        approvalStore: restartedApprovals,
        jobStore: restartedJobs,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-10-11',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('cw-10-11'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
      (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED',
    );

    // Untrusted host observation cannot promote reconciliation_required -> reconciled_completed (NC10)
    await assert.rejects(
      restartedClaims.reconcileClaimOutcome(
        admitted.claim.claimId,
        { outcome: 'completed', hostObservationTrust: 'untrusted-host-claim', authenticatedWorkerVerified: false },
        restartedJobs,
      ),
      /ERR_HOST_UNAUTHENTICATED_OR_RECONCILIATION_REQUIRED/,
    );

    // Authenticated worker verification succeeds and keeps bindingDigest invariant (AC-NATIVE-02)
    const completed = await restartedClaims.reconcileClaimOutcome(
      admitted.claim.claimId,
      { outcome: 'completed', hostObservationTrust: 'authenticated-worker-verified', authenticatedWorkerVerified: true },
      restartedJobs,
    );
    assert.equal(completed.state, 'reconciled_completed');
    const history = await restartedClaims.getClaimHistory(admitted.claim.claimId);
    assert.equal(new Set(history.map((e) => e.bindingDigest)).size, 1);
  }

  // CW-12a & CW-12b & CW-12c: Torn journal tail quarantine, corrupt chain poison, poisoned approval store
  {
    const h = await createRuntimeHarness(t);
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    await admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: h.paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: 'cw-12-tail',
      operation: h.operation,
      expectedBindingDigest: computeBindingDigest('cw-12-tail'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    });

    const journalFile = path.join(h.claimJournalRoot, 'approval-claims.journal');
    const tornTail = '{"sequence":999,"torn":';
    await appendFile(journalFile, tornTail);

    const quarantinedJournal = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: h.approvalStorePath });
    await quarantinedJournal.load();
    assert.equal(quarantinedJournal.isPoisoned(), false);
    assert.ok(quarantinedJournal.getRecoveryDiagnostics().some((d) => /unterminated|quarantined/i.test(d)));
    const sidecars = (await readdir(h.claimJournalRoot)).filter((f) => f.startsWith('claims.recovery-tail.'));
    assert.equal(sidecars.length, 1);
    assert.equal(await readFile(path.join(h.claimJournalRoot, sidecars[0]!), 'utf8'), tornTail);

    // Corrupt committed line -> poisoned fail-closed
    const lines = (await readFile(journalFile, 'utf8')).trimEnd().split('\n');
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    first.digest = '0'.repeat(64);
    lines[0] = JSON.stringify(first);
    await writeFile(journalFile, `${lines.join('\n')}\n`, { mode: 0o600 });
    const corruptJournal = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: h.approvalStorePath });
    await assert.rejects(corruptJournal.load(), /JOURNAL_CORRUPT_RECONCILIATION_REQUIRED/);
    assert.equal(corruptJournal.isPoisoned(), true);

    // CW-12c: Poisoned LocalApprovalStore refuses admission
    const poisonedApprovals = new LocalApprovalStore(path.join(h.root, 'poisoned-approvals.json'), {
      now: h.now,
      afterRenameHook: async () => { throw new Error('DIR_SYNC_FAIL'); },
    });
    const cleanScope = h.makeScopeAndDigests().scope;
    await assert.rejects(
      poisonedApprovals.create(cleanScope, h.paired.identity.actorId, new Date(h.now() + 60_000).toISOString()),
      /DIR_SYNC_FAIL/,
    );
    assert.equal(poisonedApprovals.isPoisoned(), true);
    const freshJournal = new ApprovalClaimJournal(path.join(h.root, 'fresh-claims'), { now: h.now });
    await freshJournal.load();
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: freshJournal,
        approvalStore: poisonedApprovals,
        jobStore: h.jobStore,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'cw-12c',
        operation: h.operation,
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
      /APPROVAL_STORE_UNCERTAIN_STATE/,
    );
  }

  // INV-R7: Restore-reset boundary invalidates pre-restore claims
  {
    const h = await createRuntimeHarness(t);
    const { approval, computeBindingDigest } = await h.createScopedApproval();
    await admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: h.paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: 'inv-r7-key',
      operation: h.operation,
      expectedBindingDigest: computeBindingDigest('inv-r7-key'),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    });

    const restoreMarkerPath = path.join(h.root, 'application-restore-state-v1.json');
    await writeFile(
      restoreMarkerPath,
      JSON.stringify({
        schemaVersion: 1,
        format: 'folioweave-restore-state-v1',
        authorizationResetRequired: true,
        approvalStoreId: '11111111-1111-4111-8111-111111111111',
      }),
      { mode: 0o600 },
    );
    const restoredApprovalPath = resolveApprovalStorePath(h.root, h.approvalStorePath);
    const restoredApprovals = new LocalApprovalStore(restoredApprovalPath, { now: h.now });
    const restoredJobs = new NativeJobStore(h.jobStoreRoot, { now: h.now });
    const restoredClaims = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: restoredApprovalPath });
    await Promise.all([restoredApprovals.load(), restoredJobs.load(), restoredClaims.load()]);
    await restoredClaims.reconcileApprovalClaims({ approvalStore: restoredApprovals, jobStore: restoredJobs });

    assert.equal((await restoredClaims.findByIdempotency(h.project.projectId, 'inv-r7-key'))?.state, 'reconciled_aborted');
    await assert.rejects(
      admitApprovedNativeOperation({
        claimJournal: restoredClaims,
        approvalStore: restoredApprovals,
        jobStore: restoredJobs,
        sessionIdentity: h.paired.identity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: h.project.projectId,
        fileId: h.file.fileId,
        planId: h.confirmedPlan.planId,
        expectedVersion: h.confirmedPlan.version,
        approvalId: approval.approvalId,
        idempotencyKey: 'inv-r7-key',
        operation: h.operation,
        expectedBindingDigest: computeBindingDigest('inv-r7-key'),
        resolveCurrentState: h.resolveCurrentState,
        now: h.now,
      }),
      /RESTORE_AUTHORIZATION_RESET_REQUIRED/,
    );
  }
});

// ---------------------------------------------------------------------------
// 5. HTTP Route Tests via server.ts (/api/operations/approvals + /api/operations/admit)
// ---------------------------------------------------------------------------

test('HTTP POST /api/operations/admit enforces single-use, idempotency, NC01-NC10, and nativeMutationEnabled=false', async (t) => {
  const h = await createRuntimeHarness(t);
  const { server, baseUrl } = await startTestServer({
    dataRoot: h.root,
    projectRepository: h.repository,
    approvalStore: h.approvalStore,
    artifactStore: h.artifactStore,
    jobStore: h.jobStore,
    claimJournal: h.claimJournal,
    pairingSecret: PAIRING_SECRET,
    now: h.now,
  });
  t.after(() => stopTestServer(server));

  // Unauthenticated admission fails closed (NC05)
  const unauth = await postJson(baseUrl, '/api/operations/admit', {
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
    schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    fileId: h.file.fileId,
    planId: h.confirmedPlan.planId,
    expectedVersion: h.confirmedPlan.version,
    approvalId: 'any',
    idempotencyKey: 'http-unauth',
    operation: h.operation,
  });
  assert.equal(unauth.response.status, 401);
  assert.equal(unauth.body.code, 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE');
  assert.equal(unauth.body.nativeMutationEnabled, false);

  const paired = await postJson(baseUrl, '/api/local-identity/pair', { pairingSecret: PAIRING_SECRET });
  assert.equal(paired.response.status, 200);
  const cookie = paired.response.headers.get('set-cookie')!.split(';', 1)[0]!;

  // Create approval via HTTP -> includes sourceArtifactId and resolvedTargetDigest
  const created = await postJson(
    baseUrl,
    '/api/operations/approvals',
    {
      fileId: h.file.fileId,
      operation: h.operation,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
    },
    cookie,
  );
  assert.equal(created.response.status, 201);
  assert.equal(created.body.nativeMutationEnabled, false);
  const approval = created.body.approval as {
    approvalId: string;
    actorId: string;
    expiresAt: string;
    scope: ApprovalScope;
  };
  assert.equal(approval.scope.sourceArtifactId, h.sourceArtifact.artifactId);
  assert.match(approval.scope.resolvedTargetDigest!, /^[a-f0-9]{64}$/);

  // Caller-supplied actorId override fails closed (NC05)
  const actorOverride = await postJson(
    baseUrl,
    '/api/operations/admit',
    {
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: 'http-actor-override',
      actorId: 'forged-actor',
      operation: h.operation,
    },
    cookie,
  );
  assert.equal(actorOverride.response.status, 403);
  assert.equal(actorOverride.body.code, 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE');

  // Raw duplicate JSON keys fail closed (NC04 / AC-NATIVE-01)
  const dupRaw = await postRawJson(
    baseUrl,
    '/api/operations/admit',
    JSON.stringify({
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: 'http-dup-key',
      operation: h.operation,
    }).replace('"approvalId":', '"approvalId":"x","approvalId":'),
    cookie,
  );
  assert.equal(dupRaw.response.status, 422);
  assert.equal(dupRaw.body.code, 'ERR_BINDING_DIGEST_OR_CANONICALIZATION_FAILED');

  // Extra unrecognized authority field fails closed (NC03)
  const extraField = await postJson(
    baseUrl,
    '/api/operations/admit',
    {
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: 'http-extra',
      operation: h.operation,
      bypassConsumption: true,
    },
    cookie,
  );
  assert.equal(extraField.response.status, 422);
  assert.equal(extraField.body.code, 'ERR_SCHEMA_FIELD_VIOLATION');

  // Happy path admission -> 201 queued job, approval consumed, nativeMutationEnabled: false
  const admitReq = {
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
    schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    fileId: h.file.fileId,
    planId: h.confirmedPlan.planId,
    expectedVersion: h.confirmedPlan.version,
    approvalId: approval.approvalId,
    idempotencyKey: 'http-idem-1',
    operation: h.operation,
  };
  const admitted = await postJson(baseUrl, '/api/operations/admit', admitReq, cookie);
  assert.equal(admitted.response.status, 201);
  assert.equal(admitted.body.status, 'admitted');
  assert.equal(admitted.body.nativeMutationEnabled, false);
  assert.equal(admitted.body.nativeCommandDispatches, 0);
  const jobId = String(admitted.body.jobId);
  assert.equal((admitted.body.job as { state: string }).state, 'queued');
  assert.ok((await h.approvalStore.get(approval.approvalId))?.consumedAt);

  // Idempotent HTTP retry -> 200 existing-job with same jobId
  const retry = await postJson(baseUrl, '/api/operations/admit', admitReq, cookie);
  assert.equal(retry.response.status, 200);
  assert.equal(retry.body.status, 'existing-job');
  assert.equal(retry.body.jobId, jobId);
  assert.equal(retry.body.nativeMutationEnabled, false);

  // Replay consumed approval with new idempotencyKey -> 422 ERR_APPROVAL_NOT_ACTIVE
  const replay = await postJson(
    baseUrl,
    '/api/operations/admit',
    { ...admitReq, idempotencyKey: 'http-idem-replay' },
    cookie,
  );
  assert.equal(replay.response.status, 422);
  assert.equal(replay.body.code, 'ERR_APPROVAL_NOT_ACTIVE');

  // Conflicting payload on same idempotencyKey -> 409 ERR_IDEMPOTENCY_CONFLICT
  const conflict = await postJson(
    baseUrl,
    '/api/operations/admit',
    {
      ...admitReq,
      operation: { ...h.operation, operationId: 'op-http-conflict' },
    },
    cookie,
  );
  assert.equal(conflict.response.status, 409);
  assert.equal(conflict.body.code, 'ERR_IDEMPOTENCY_CONFLICT');
});

test('AC-NATIVE-05 regression: idempotent replay by a different paired actor without bindingDigest fails closed with 403', async (t) => {
  const h = await createRuntimeHarness(t);
  const { approval } = await h.createScopedApproval();
  const idempotencyKey = 'ac-native-05-cross-actor-replay';

  // Actor A admits the operation
  const first = await admitApprovedNativeOperation({
    claimJournal: h.claimJournal,
    approvalStore: h.approvalStore,
    jobStore: h.jobStore,
    sessionIdentity: h.paired.identity,
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
    schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    projectId: h.project.projectId,
    fileId: h.file.fileId,
    planId: h.confirmedPlan.planId,
    expectedVersion: h.confirmedPlan.version,
    approvalId: approval.approvalId,
    idempotencyKey,
    operation: h.operation,
    resolveCurrentState: h.resolveCurrentState,
    now: h.now,
  });
  assert.equal(first.outcome, 'admitted');

  // Actor B (separately paired with a distinct secret, distinct actorId) replays the same idempotencyKey WITHOUT expectedBindingDigest
  const actorBSecret = `${PAIRING_SECRET}-actor-b`;
  const actorB = new LocalPairing(actorBSecret, { now: h.now }).pair(actorBSecret)!;
  assert.notEqual(actorB.identity.actorId, h.paired.identity.actorId);

  await assert.rejects(
    admitApprovedNativeOperation({
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: actorB.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey,
      operation: h.operation,
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
    }),
    (err: unknown) => {
      assert.ok(err instanceof ApprovalAdmissionError);
      assert.equal(err.httpStatus, 403);
      assert.equal(err.code, 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE');
      assert.equal(err.reason, 'APPROVAL_ACTOR_MISMATCH');
      return true;
    },
  );
});

test('R29 native publishing scope remains single-use across concurrent admission and interrupted consumption', async (t) => {
  const h = await createRuntimeHarness(t);
  const createNativeAdmission = async (runId: string) => {
    const nativePublishScope = {
      compositionId: `composition-${runId}`,
      sourceDocxSha256: 'a'.repeat(64),
      composedIdmlSha256: 'b'.repeat(64),
      runId,
      pdfExportPreset: '[High Quality Print]',
    };
    const { approval, computeBindingDigest } = await h.createScopedApproval(
      h.operation,
      h.confirmedPlan,
      300_000,
      h.paired.identity.actorId,
      nativePublishScope,
      runId,
    );
    return {
      claimJournal: h.claimJournal,
      approvalStore: h.approvalStore,
      jobStore: h.jobStore,
      sessionIdentity: h.paired.identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: h.project.projectId,
      fileId: h.file.fileId,
      planId: h.confirmedPlan.planId,
      expectedVersion: h.confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey: runId,
      operation: h.operation,
      expectedBindingDigest: computeBindingDigest(),
      resolveCurrentState: h.resolveCurrentState,
      now: h.now,
      nativePublish: true,
      nativePublishScope,
    };
  };

  const concurrent = await createNativeAdmission('r29-native-concurrent');
  const parallelApprovals = new LocalApprovalStore(h.approvalStorePath, { now: h.now });
  const parallelJobs = new NativeJobStore(h.jobStoreRoot, { now: h.now });
  const parallelClaims = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: h.approvalStorePath });
  await Promise.all([parallelApprovals.load(), parallelJobs.load(), parallelClaims.load()]);
  const concurrentResults = await Promise.all([
    admitApprovedNativeOperation(concurrent),
    admitApprovedNativeOperation({
      ...concurrent,
      approvalStore: parallelApprovals,
      jobStore: parallelJobs,
      claimJournal: parallelClaims,
    }),
  ]);
  assert.equal(concurrentResults.length, 2);
  assert.equal((await parallelJobs.list()).length, 1);
  const concurrentClaim = await parallelClaims.findByIdempotency(h.project.projectId, concurrent.idempotencyKey);
  assert.equal(concurrentClaim?.state, 'job_admitted');

  const interrupted = await createNativeAdmission('r29-native-interrupted');
  await assert.rejects(
    admitApprovedNativeOperation({
      ...interrupted,
      fault: (point) => {
        if (point === 'after-consume-before-claim-consumed') throw new Error('R29_NATIVE_CONSUME_INTERRUPTED');
      },
    }),
    /R29_NATIVE_CONSUME_INTERRUPTED/,
  );
  const restartedApprovals = new LocalApprovalStore(h.approvalStorePath, { now: h.now });
  const restartedJobs = new NativeJobStore(h.jobStoreRoot, { now: h.now });
  const restartedClaims = new ApprovalClaimJournal(h.claimJournalRoot, { now: h.now, approvalStorePath: h.approvalStorePath });
  await Promise.all([restartedApprovals.load(), restartedJobs.load(), restartedClaims.load()]);
  await restartedClaims.reconcileApprovalClaims({ approvalStore: restartedApprovals, jobStore: restartedJobs });
  const interruptedClaim = await restartedClaims.findByIdempotency(h.project.projectId, interrupted.idempotencyKey);
  assert.equal(interruptedClaim?.state, 'reconciled_aborted');
  assert.ok((await restartedApprovals.get(interrupted.approvalId))?.consumedAt);
  assert.equal((await restartedJobs.list()).length, 1);
});

test('markDispatched refuses a poisoned NativeJobStore fail-closed without clearing poisoned state', async (t) => {
  const h = await createRuntimeHarness(t);
  const { approval, computeBindingDigest } = await h.createScopedApproval();
  const admitted = await admitApprovedNativeOperation({
    claimJournal: h.claimJournal,
    approvalStore: h.approvalStore,
    jobStore: h.jobStore,
    sessionIdentity: h.paired.identity,
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
    schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    projectId: h.project.projectId,
    fileId: h.file.fileId,
    planId: h.confirmedPlan.planId,
    expectedVersion: h.confirmedPlan.version,
    approvalId: approval.approvalId,
    idempotencyKey: 'poisoned-mark-dispatched',
    operation: h.operation,
    expectedBindingDigest: computeBindingDigest('poisoned-mark-dispatched'),
    resolveCurrentState: h.resolveCurrentState,
    now: h.now,
  });

  // Poison h.jobStore via stale-head write from a separate writer
  const otherWriter = new NativeJobStore(h.jobStoreRoot, { now: h.now });
  await otherWriter.load();
  await otherWriter.create({
    projectId: h.project.projectId,
    idempotencyKey: 'other-writer-job',
    requestDigest: '1'.repeat(64),
    mode: 'inspect',
    documentId: h.file.fileId,
    sourceArtifactId: 'artifact-other',
    sourceSha256: '2'.repeat(64),
    issuePlanId: h.confirmedPlan.planId,
    issuePlanVersion: h.confirmedPlan.version,
  });
  await assert.rejects(
    h.jobStore.create({
      projectId: h.project.projectId,
      idempotencyKey: 'stale-trigger-job',
      requestDigest: '3'.repeat(64),
      mode: 'inspect',
      documentId: h.file.fileId,
      sourceArtifactId: 'artifact-stale',
      sourceSha256: '4'.repeat(64),
      issuePlanId: h.confirmedPlan.planId,
      issuePlanVersion: h.confirmedPlan.version,
    }),
    /stale writer/i,
  );
  assert.equal(h.jobStore.isPoisoned(), true);

  await assert.rejects(
    h.claimJournal.markDispatched(admitted.claim.claimId, h.jobStore),
    /JOURNAL_CORRUPT_RECONCILIATION_REQUIRED/,
  );
  assert.equal(h.jobStore.isPoisoned(), true);
  assert.equal((await h.claimJournal.getClaim(admitted.claim.claimId))?.state, 'job_admitted');
  assert.equal((await h.jobStore.get(admitted.job!.jobId))?.state, 'queued');
});

