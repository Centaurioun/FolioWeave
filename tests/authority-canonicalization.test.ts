import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
} from '../packages/contracts/src/approval.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import type { VersionedIssuePlan } from '../packages/contracts/src/issue-plan.ts';
import type { EditOperation } from '../packages/contracts/src/native-authority.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { signNativePublishingApproval } from '../packages/native-bridge/src/native-publishing-engine.ts';
import { createAppServer } from '../server.ts';
import {
  admitApprovedNativeOperation,
  ApprovalClaimJournal,
  sha256Utf8NfcJson,
} from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { provisionExecutionAuthority } from '../tools/native-inspector/provision-execution-authority.ts';

const PAIRING_SECRET = 'canonicalization-test-pairing-secret-0123456789abcdef';
const HMAC_KEY = 'canonicalization-test-hmac-key-0123456789abcdef';

const serverTokens = new Map<string, string>();

async function startServer(t: test.TestContext, options: Parameters<typeof createAppServer>[0]) {
  const app = await createAppServer(options);
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  serverTokens.set(baseUrl, String(app.locals.localApiToken));
  t.after(() => {
    serverTokens.delete(baseUrl);
    return new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });
  return baseUrl;
}

async function postRaw(baseUrl: string, route: string, rawJson: string, cookie?: string) {
  const localApiToken = serverTokens.get(baseUrl);
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      ...(localApiToken ? { 'X-FolioWeave-Local-Token': localApiToken } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: rawJson,
  });
  return { response, body: (await response.json()) as Record<string, unknown> };
}

async function postRawBytes(baseUrl: string, route: string, rawBytes: Buffer, cookie?: string, contentType = 'application/json') {
  const localApiToken = serverTokens.get(baseUrl);
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      Origin: baseUrl,
      ...(localApiToken ? { 'X-FolioWeave-Local-Token': localApiToken } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: new Uint8Array(rawBytes),
  });
  return { response, body: (await response.json()) as Record<string, unknown> };
}

async function pair(baseUrl: string) {
  const res = await postRaw(baseUrl, '/api/local-identity/pair', JSON.stringify({ pairingSecret: PAIRING_SECRET }));
  assert.equal(res.response.status, 200);
  const cookie = res.response.headers.get('set-cookie')!.split(';', 1)[0]!;
  return { cookie, actorId: String(res.body.actorId) };
}

function countSqliteRuns(authorityRoot: string): number {
  const db = new DatabaseSync(path.join(authorityRoot, 'execution-authority-v1.sqlite'));
  try {
    const row = db.prepare('SELECT COUNT(*) AS count FROM runs').get() as { count: number };
    return Number(row.count);
  } finally {
    db.close();
  }
}

async function createApprovalHarness(t: test.TestContext) {
  const root = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'fw-canon-http-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dataRoot = path.join(root, 'data');
  const authorityRoot = path.join(root, 'authority');
  mkdirSync(authorityRoot, { mode: 0o700 });
  provisionExecutionAuthority(['--data-root', authorityRoot, '--confirm-initialize-execution-authority']);

  const repository = await createLeasedTestProjectRepository(dataRoot);
  t.after(() => releaseLeasedTestProjectRepository(repository));
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const ingested = await repository.ingestBuffer(project.projectId, 'canon-test.idml', idmlBytes, true);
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

  const artifactStore = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'));
  await artifactStore.load();
  const sourceArtifact = await artifactStore.putSource({ projectId: project.projectId, bytes: idmlBytes });

  const approvalStorePath = path.join(dataRoot, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath);
  await approvalStore.load();

  const jobStore = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobStore.load();

  const claimJournal = new ApprovalClaimJournal(path.join(dataRoot, 'approval-claims-v1'), { approvalStorePath });
  await claimJournal.load();

  const baseUrl = await startServer(t, {
    dataRoot,
    executionAuthorityRoot: authorityRoot,
    projectRepository: repository,
    artifactStore,
    approvalStore,
    jobStore,
    claimJournal,
    pairingSecret: PAIRING_SECRET,
    approvalHmacKey: HMAC_KEY,
  });

  const { cookie, actorId } = await pair(baseUrl);

  const operation: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-kapak-öyküsü-café',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: activeStory.storyId, frameId: activeFrame.frameId },
    sourceArticleId: article.articleId,
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
    preserve: [],
    requiresApproval: false,
  };

  return {
    baseUrl,
    cookie,
    actorId,
    authorityRoot,
    repository,
    artifactStore,
    approvalStore,
    jobStore,
    claimJournal,
    project,
    file,
    report,
    plan: confirmedPlan,
    sourceArtifact,
    operation,
  };
}

test('POST /api/operations/approvals fails closed on duplicate raw JSON keys, non-NFC, -0, and forbidden keys without persisting approvals', async (t) => {
  const h = await createApprovalHarness(t);

  const basePayload = {
    fileId: h.file.fileId,
    operation: h.operation,
    planId: h.plan.planId,
    expectedVersion: h.plan.version,
    expiresInSeconds: 300,
  };

  // 1. Duplicate top-level raw JSON key
  const dupTopRaw = `{"fileId":${JSON.stringify(h.file.fileId)},"fileId":${JSON.stringify(h.file.fileId)},"operation":${JSON.stringify(h.operation)},"planId":${JSON.stringify(h.plan.planId)},"expectedVersion":${h.plan.version},"expiresInSeconds":300}`;
  const dupTop = await postRaw(h.baseUrl, '/api/operations/approvals', dupTopRaw, h.cookie);
  assert.equal(dupTop.response.status, 422);
  assert.equal(dupTop.body.error, 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY');
  assert.equal((await h.approvalStore.reload()).length, 0);

  // 2. Duplicate nested raw JSON key inside operation
  const dupNestedRaw = JSON.stringify(basePayload).replace(
    `"operationId":${JSON.stringify(h.operation.operationId)}`,
    `"operationId":"op-first","operationId":${JSON.stringify(h.operation.operationId)}`,
  );
  const dupNested = await postRaw(h.baseUrl, '/api/operations/approvals', dupNestedRaw, h.cookie);
  assert.equal(dupNested.response.status, 422);
  assert.equal(dupNested.body.error, 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY');
  assert.equal((await h.approvalStore.reload()).length, 0);

  // 3. Decomposed Unicode (NFD) string in operation
  const nfdOp = { ...h.operation, operationId: 'op-cafe\u0301' };
  const nfdRes = await postRaw(h.baseUrl, '/api/operations/approvals', JSON.stringify({ ...basePayload, operation: nfdOp }), h.cookie);
  assert.equal(nfdRes.response.status, 422);
  assert.equal(nfdRes.body.error, 'ERR_CANONICALIZATION_NON_NFC_STRING');
  assert.equal((await h.approvalStore.reload()).length, 0);

  // 4. Decomposed Unicode (NFD) string in scalar scope identifier
  const nfdPlanRes = await postRaw(
    h.baseUrl,
    '/api/operations/approvals',
    JSON.stringify({ ...basePayload, planId: 'plan-cafe\u0301' }),
    h.cookie,
  );
  assert.equal(nfdPlanRes.response.status, 422);
  assert.equal(nfdPlanRes.body.error, 'ERR_CANONICALIZATION_NON_NFC_STRING');
  assert.equal((await h.approvalStore.reload()).length, 0);

  // 5. Negative zero (-0) in payload
  const negZeroRaw = `{"fileId":${JSON.stringify(h.file.fileId)},"operation":${JSON.stringify(h.operation)},"planId":${JSON.stringify(h.plan.planId)},"expectedVersion":${h.plan.version},"expiresInSeconds":-0}`;
  const negZeroRes = await postRaw(h.baseUrl, '/api/operations/approvals', negZeroRaw, h.cookie);
  assert.equal(negZeroRes.response.status, 422);
  assert.equal(negZeroRes.body.error, 'ERR_CANONICALIZATION_NEGATIVE_ZERO');
  assert.equal((await h.approvalStore.reload()).length, 0);

  // 6. Forbidden keys (__proto__, constructor, prototype) inside operation
  for (const forbiddenKey of ['__proto__', 'constructor', 'prototype'] as const) {
    const forbiddenRaw = JSON.stringify(basePayload).replace(
      `"operationId":${JSON.stringify(h.operation.operationId)}`,
      `"operationId":${JSON.stringify(h.operation.operationId)},"${forbiddenKey}":{"polluted":true}`,
    );
    const res = await postRaw(h.baseUrl, '/api/operations/approvals', forbiddenRaw, h.cookie);
    assert.equal(res.response.status, 422, `Expected 422 for forbidden key ${forbiddenKey}`);
    assert.equal(res.body.error, 'ERR_CANONICALIZATION_FORBIDDEN_KEY');
    assert.equal((await h.approvalStore.reload()).length, 0);
  }
});

test('POST /api/operations/execution-authority/create-run fails closed on duplicate raw JSON keys, non-NFC, -0, and forbidden keys with zero SQLite rows', async (t) => {
  const h = await createApprovalHarness(t);

  const baseScopeRequest = {
    compositionId: 'comp-1',
    fileId: h.file.fileId,
    planId: h.plan.planId,
    expectedVersion: h.plan.version,
    operation: h.operation,
  };

  // 1. Duplicate raw JSON key at top level
  const dupTopRaw = `{"scopeRequest":${JSON.stringify(baseScopeRequest)},"scopeRequest":${JSON.stringify(baseScopeRequest)}}`;
  const dupTop = await postRaw(h.baseUrl, '/api/operations/execution-authority/create-run', dupTopRaw, h.cookie);
  assert.equal(dupTop.response.status, 422);
  assert.equal(dupTop.body.error, 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY');
  assert.equal(countSqliteRuns(h.authorityRoot), 0);

  // 2. Duplicate raw JSON key nested in scopeRequest
  const dupNestedRaw = JSON.stringify({ scopeRequest: baseScopeRequest }).replace(
    `"compositionId":"comp-1"`,
    `"compositionId":"comp-0","compositionId":"comp-1"`,
  );
  const dupNested = await postRaw(h.baseUrl, '/api/operations/execution-authority/create-run', dupNestedRaw, h.cookie);
  assert.equal(dupNested.response.status, 422);
  assert.equal(dupNested.body.error, 'ERR_CANONICALIZATION_DUPLICATE_RAW_KEY');
  assert.equal(countSqliteRuns(h.authorityRoot), 0);

  // 3. Decomposed Unicode (NFD) string in scopeRequest
  const nfdRes = await postRaw(
    h.baseUrl,
    '/api/operations/execution-authority/create-run',
    JSON.stringify({ scopeRequest: { ...baseScopeRequest, compositionId: 'comp-cafe\u0301' } }),
    h.cookie,
  );
  assert.equal(nfdRes.response.status, 422);
  assert.equal(nfdRes.body.error, 'ERR_CANONICALIZATION_NON_NFC_STRING');
  assert.equal(countSqliteRuns(h.authorityRoot), 0);

  // 4. Negative zero (-0) in scopeRequest
  const negZeroRaw = `{"scopeRequest":{"compositionId":"comp-1","fileId":${JSON.stringify(h.file.fileId)},"planId":${JSON.stringify(h.plan.planId)},"expectedVersion":-0,"operation":${JSON.stringify(h.operation)}}}`;
  const negZeroRes = await postRaw(h.baseUrl, '/api/operations/execution-authority/create-run', negZeroRaw, h.cookie);
  assert.equal(negZeroRes.response.status, 422);
  assert.equal(negZeroRes.body.error, 'ERR_CANONICALIZATION_NEGATIVE_ZERO');
  assert.equal(countSqliteRuns(h.authorityRoot), 0);

  // 5. Forbidden keys (__proto__, constructor, prototype) in scopeRequest
  for (const forbiddenKey of ['__proto__', 'constructor', 'prototype'] as const) {
    const forbiddenRaw = JSON.stringify({ scopeRequest: baseScopeRequest }).replace(
      `"compositionId":"comp-1"`,
      `"compositionId":"comp-1","${forbiddenKey}":{"polluted":true}`,
    );
    const res = await postRaw(h.baseUrl, '/api/operations/execution-authority/create-run', forbiddenRaw, h.cookie);
    assert.equal(res.response.status, 422, `Expected 422 for forbidden key ${forbiddenKey}`);
    assert.equal(res.body.error, 'ERR_CANONICALIZATION_FORBIDDEN_KEY');
    assert.equal(countSqliteRuns(h.authorityRoot), 0);
  }
});

test('authority.createRun directly rejects non-NFC, -0, undefined, and forbidden keys with EXECUTION_AUTHORITY_INVALID_SCOPE and writes zero SQLite rows', (t) => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fw-canon-store-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const authority = openExecutionAuthority({ dataRoot: dir, initialize: true });
  t.after(() => authority.close());

  const actorId = 'actor-canon';

  // Non-NFC (NFD) string
  assert.throws(
    () => authority.createRun({ actorId, scope: { productionRunId: 'run-nfd', label: 'cafe\u0301' } }),
    /EXECUTION_AUTHORITY_INVALID_SCOPE/,
  );
  assert.equal(countSqliteRuns(dir), 0);

  // Negative zero (-0)
  assert.throws(
    () => authority.createRun({ actorId, scope: { productionRunId: 'run-negzero', offset: -0 } }),
    /EXECUTION_AUTHORITY_INVALID_SCOPE/,
  );
  assert.equal(countSqliteRuns(dir), 0);

  // Explicit undefined field
  assert.throws(
    () => authority.createRun({ actorId, scope: { productionRunId: 'run-undef', extra: undefined } }),
    /EXECUTION_AUTHORITY_INVALID_SCOPE/,
  );
  assert.equal(countSqliteRuns(dir), 0);

  // Forbidden keys (__proto__, constructor, prototype)
  for (const key of ['__proto__', 'constructor', 'prototype'] as const) {
    const scope = JSON.parse(`{"productionRunId":"run-forb-${key}","${key}":{"x":1}}`) as Record<string, unknown>;
    assert.throws(
      () => authority.createRun({ actorId, scope }),
      /EXECUTION_AUTHORITY_INVALID_SCOPE/,
    );
    assert.equal(countSqliteRuns(dir), 0);
  }

  // Valid UTF-8 NFC scope succeeds and matches sha256Utf8NfcJson
  const validScope = { productionRunId: 'run-valid-nfc', label: 'kapak-öyküsü-café', count: 0 };
  const created = authority.createRun({ actorId, scope: validScope });
  assert.equal(created.scopeDigest, sha256Utf8NfcJson(validScope));
  assert.equal(countSqliteRuns(dir), 1);
});

test('valid UTF-8 NFC operation maintains exact digest parity across approval issuance, admission, execution-authority store, and native signing', async (t) => {
  const h = await createApprovalHarness(t);

  // 1. Issue approval via POST /api/operations/approvals
  const issued = await postRaw(
    h.baseUrl,
    '/api/operations/approvals',
    JSON.stringify({
      fileId: h.file.fileId,
      operation: h.operation,
      planId: h.plan.planId,
      expectedVersion: h.plan.version,
      expiresInSeconds: 300,
    }),
    h.cookie,
  );
  assert.equal(issued.response.status, 201);
  const approval = issued.body.approval as {
    approvalId: string;
    scope: { operationDigest: string; resolvedTargetDigest: string; documentFingerprint: string; sourceSha256: string };
  };

  const effectiveOperation: EditOperation = { ...h.operation, requiresApproval: true };
  const expectedOperationDigest = sha256Utf8NfcJson(effectiveOperation);
  assert.equal(approval.scope.operationDigest, expectedOperationDigest);

  // 2. Admit through admitApprovedNativeOperation and verify exact digest parity
  const admitted = await admitApprovedNativeOperation({
    claimJournal: h.claimJournal,
    approvalStore: h.approvalStore,
    jobStore: h.jobStore,
    sessionIdentity: { actorId: h.actorId, expiresAt: new Date(Date.now() + 300_000).toISOString() },
    contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
    contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
    schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
    projectId: h.project.projectId,
    fileId: h.file.fileId,
    planId: h.plan.planId,
    expectedVersion: h.plan.version,
    approvalId: approval.approvalId,
    idempotencyKey: 'idem-canon-parity-01',
    operation: h.operation,
    expectedOperationDigest,
    resolveCurrentState: async () => ({
      file: h.file,
      report: h.report,
      plan: h.plan,
      sourceArtifact: h.sourceArtifact,
      semanticContext: {
        fingerprint: h.report.documentFingerprint,
        sourceSha256: h.file.sha256,
        activeStoryIds: new Set(h.report.stories.filter((s) => s.isActive).map((s) => s.storyId)),
        orphanStoryIds: new Set(h.report.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)),
        masterOnlyStoryIds: new Set(h.report.stories.filter((s) => s.storyContext === 'master-spread-only').map((s) => s.storyId)),
        hiddenStoryIds: new Set(h.report.stories.filter((s) => s.storyContext === 'hidden-only').map((s) => s.storyId)),
        unsupportedStoryIds: new Set(h.report.stories.filter((s) => s.editSafety === 'unsupported-read-only').map((s) => s.storyId)),
        knownFrameIds: new Set(h.report.textFrames.filter((f) => f.spreadType === 'document-spread' && f.isVisible).map((f) => f.frameId)),
        knownArchetypeIds: new Set(),
        approvedOperationIds: new Set(),
        resolvedFieldSnapshot: new Map<string, string | number | boolean | null>([
          ['document.fingerprint', h.report.documentFingerprint],
          ['document.sha256', h.file.sha256],
          ...h.report.stories.flatMap((story): [string, string | number | boolean | null][] => [
            [`story:${story.storyId}.active`, story.isActive],
            [`story:${story.storyId}.storyContext`, story.storyContext],
            [`story:${story.storyId}.editSafety`, story.editSafety],
          ]),
          ...h.report.textFrames.map((frame): [string, string | number | boolean | null] => [
            `frame:${frame.frameId}.parentStoryId`,
            frame.parentStoryId,
          ]),
        ]),
      },
    }),
  });
  assert.equal(admitted.outcome, 'admitted');
  assert.equal(admitted.digests.operationDigest, expectedOperationDigest);
  assert.equal(admitted.digests.resolvedTargetDigest, approval.scope.resolvedTargetDigest);

  // 3. Create execution-authority run with NFC scope and verify digest parity + native signing
  const authority = openExecutionAuthority({ dataRoot: h.authorityRoot });
  t.after(() => authority.close());
  const runScope = {
    productionRunId: 'run-parity-01',
    operationId: effectiveOperation.operationId,
    operationDigest: approval.scope.operationDigest,
  };
  const run = authority.createRun({ actorId: h.actorId, scope: runScope });
  assert.equal(run.scopeDigest, sha256Utf8NfcJson(runScope));

  const signed = signNativePublishingApproval({
    jobId: admitted.job!.jobId,
    actorId: h.actorId,
    operationId: effectiveOperation.operationId,
    operation: 'native-publish',
    sourceDocxSha256: 'a'.repeat(64),
    sourceIdmlSha256: h.file.sha256,
    templateInddSha256: null,
    composedIdmlSha256: 'b'.repeat(64),
    documentFingerprint: h.report.documentFingerprint,
    targetStoryId: effectiveOperation.target.storyId!,
    expectedVersion: h.plan.version,
    planVersion: h.plan.version,
    outputScope: '/tmp/folioweave-canon-parity',
    pdfExportPreset: '[High Quality Print]',
    nativeAuthorityContract: {
      contractId: NATIVE_AUTHORITY_CONTRACT_ID,
      contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
      schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
    },
    approvedAt: new Date(Date.now()).toISOString(),
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  }, HMAC_KEY);
  assert.match(signed.signature, /^[a-f0-9]{64}$/);
});

test('POST /api/operations/approvals and /api/operations/execution-authority/create-run reject malformed UTF-8 wire bytes before JSON parse with zero persisted rows', async (t) => {
  const h = await createApprovalHarness(t);

  const malformedCases: Array<{ label: string; bytes: number[] }> = [
    { label: 'invalid lead byte 0xff', bytes: [0xff] },
    { label: 'truncated 2-byte sequence 0xc3', bytes: [0xc3] },
    { label: 'UTF-8 encoded lone surrogate 0xed 0xa0 0x80', bytes: [0xed, 0xa0, 0x80] },
    { label: 'overlong 2-byte sequence 0xc0 0xaf', bytes: [0xc0, 0xaf] },
  ];

  const approvalTemplate = JSON.stringify({
    fileId: h.file.fileId,
    operation: { ...h.operation, operationId: '__RAW_BYTE_SLOT__' },
    planId: h.plan.planId,
    expectedVersion: h.plan.version,
    expiresInSeconds: 300,
  });
  const [approvalPrefix, approvalSuffix] = approvalTemplate.split('__RAW_BYTE_SLOT__');
  assert.ok(approvalPrefix !== undefined && approvalSuffix !== undefined);

  const authorityTemplate = JSON.stringify({
    scopeRequest: {
      compositionId: '__RAW_BYTE_SLOT__',
      fileId: h.file.fileId,
      planId: h.plan.planId,
      expectedVersion: h.plan.version,
      operation: h.operation,
    },
  });
  const [authorityPrefix, authoritySuffix] = authorityTemplate.split('__RAW_BYTE_SLOT__');
  assert.ok(authorityPrefix !== undefined && authoritySuffix !== undefined);

  for (const { label, bytes } of malformedCases) {
    const rawApprovalBytes = Buffer.concat([
      Buffer.from(approvalPrefix, 'utf8'),
      Buffer.from('op-wire-', 'utf8'),
      Buffer.from(bytes),
      Buffer.from('-test', 'utf8'),
      Buffer.from(approvalSuffix, 'utf8'),
    ]);
    // Confirm the synthetic bytes would have formed syntactically valid JSON if decoded lossily with Buffer.toString('utf8')
    assert.doesNotThrow(() => JSON.parse(rawApprovalBytes.toString('utf8')), `Expected lossy UTF-8 JSON for ${label}`);

    const approvalRes = await postRawBytes(h.baseUrl, '/api/operations/approvals', rawApprovalBytes, h.cookie);
    assert.equal(approvalRes.response.status, 400, `Expected 400 for approval malformed UTF-8 (${label})`);
    assert.equal(approvalRes.body.error, 'API_REQUEST_INVALID');
    assert.equal((await h.approvalStore.reload()).length, 0);

    const rawAuthorityBytes = Buffer.concat([
      Buffer.from(authorityPrefix, 'utf8'),
      Buffer.from('comp-wire-', 'utf8'),
      Buffer.from(bytes),
      Buffer.from('-test', 'utf8'),
      Buffer.from(authoritySuffix, 'utf8'),
    ]);
    assert.doesNotThrow(() => JSON.parse(rawAuthorityBytes.toString('utf8')), `Expected lossy UTF-8 JSON for ${label}`);

    const authorityRes = await postRawBytes(h.baseUrl, '/api/operations/execution-authority/create-run', rawAuthorityBytes, h.cookie);
    assert.equal(authorityRes.response.status, 400, `Expected 400 for execution-authority malformed UTF-8 (${label})`);
    assert.equal(authorityRes.body.error, 'API_REQUEST_INVALID');
    assert.equal(countSqliteRuns(h.authorityRoot), 0);
  }

  // Non-UTF-8 charset (utf-16le) must also fail closed before JSON parse
  const utf16Approval = Buffer.from(approvalTemplate.replace('__RAW_BYTE_SLOT__', 'op-utf16'), 'utf16le');
  const utf16ApprovalRes = await postRawBytes(
    h.baseUrl,
    '/api/operations/approvals',
    utf16Approval,
    h.cookie,
    'application/json; charset=utf-16le',
  );
  assert.equal(utf16ApprovalRes.response.status, 400);
  assert.equal(utf16ApprovalRes.body.error, 'API_REQUEST_INVALID');
  assert.equal((await h.approvalStore.reload()).length, 0);

  const utf16Authority = Buffer.from(authorityTemplate.replace('__RAW_BYTE_SLOT__', 'comp-utf16'), 'utf16le');
  const utf16AuthorityRes = await postRawBytes(
    h.baseUrl,
    '/api/operations/execution-authority/create-run',
    utf16Authority,
    h.cookie,
    'application/json; charset=utf-16le',
  );
  assert.equal(utf16AuthorityRes.response.status, 400);
  assert.equal(utf16AuthorityRes.body.error, 'API_REQUEST_INVALID');
  assert.equal(countSqliteRuns(h.authorityRoot), 0);
});

test('POST /api/operations/approvals accepts valid UTF-8 bytes EF BF BD (U+FFFD) in operation.operationId through the normal synthetic route path', async (t) => {
  const h = await createApprovalHarness(t);

  const approvalTemplate = JSON.stringify({
    fileId: h.file.fileId,
    operation: { ...h.operation, operationId: '__VALID_FFFD_SLOT__' },
    planId: h.plan.planId,
    expectedVersion: h.plan.version,
    expiresInSeconds: 300,
  });
  const [approvalPrefix, approvalSuffix] = approvalTemplate.split('__VALID_FFFD_SLOT__');
  assert.ok(approvalPrefix !== undefined && approvalSuffix !== undefined);

  const validReplacementBytes = Buffer.from([0xef, 0xbf, 0xbd]);
  assert.equal(validReplacementBytes.toString('utf8'), '\uFFFD');

  const expectedOperationId = 'op-valid-fffd-\uFFFD-test';
  const rawValidApprovalBytes = Buffer.concat([
    Buffer.from(approvalPrefix, 'utf8'),
    Buffer.from('op-valid-fffd-', 'utf8'),
    validReplacementBytes,
    Buffer.from('-test', 'utf8'),
    Buffer.from(approvalSuffix, 'utf8'),
  ]);

  const res = await postRawBytes(h.baseUrl, '/api/operations/approvals', rawValidApprovalBytes, h.cookie);
  assert.notEqual(res.body.error, 'API_REQUEST_INVALID');
  assert.equal(res.response.status, 201);

  const approval = res.body.approval as {
    approvalId: string;
    scope: { operationDigest: string };
  };
  assert.equal(typeof approval.approvalId, 'string');
  assert.ok(approval.approvalId.length > 0);
  const expectedOperationDigest = sha256Utf8NfcJson({
    ...h.operation,
    operationId: expectedOperationId,
    requiresApproval: true,
  });
  assert.equal(approval.scope.operationDigest, expectedOperationDigest);

  const persisted = await h.approvalStore.reload();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]!.scope.operationDigest, expectedOperationDigest);
});
