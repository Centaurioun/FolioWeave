import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createServer, Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import type { EditOperation } from '../packages/contracts/src/native-authority.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { createAppServer } from '../server.ts';
import type { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const pairingSecret = 'locally-configured-pairing-secret-0123456789abcdef';

const tokensByBaseUrl = new Map<string, string>();

async function startServer(options: Parameters<typeof createAppServer>[0]) {
  const app = await createAppServer(options);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  tokensByBaseUrl.set(baseUrl, String(app.locals.localApiToken));
  return { server, baseUrl };
}

async function stopServer(server: Server) {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function startLeasedApprovalServer(
  directory: string,
  options: { approvalStore: LocalApprovalStore; pairingSecret: string },
) {
  const repository = await createLeasedTestProjectRepository(directory);
  try {
    const { server, baseUrl } = await startServer({
      ...options,
      dataRoot: directory,
      projectRepository: repository,
    });
    return { repository, server, baseUrl };
  } catch (error) {
    await releaseLeasedTestProjectRepository(repository);
    throw error;
  }
}

async function stopLeasedApprovalServer(server: Server, repository: ProjectRepository, directory: string) {
  try {
    await stopServer(server);
  } finally {
    try {
      await releaseLeasedTestProjectRepository(repository);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

async function post(baseUrl: string, route: string, body: unknown, cookie?: string) {
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'X-FolioWeave-Local-Token': tokensByBaseUrl.get(baseUrl) ?? '',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() as Record<string, unknown> };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function saveNextPlan(repository: ProjectRepository, plan: NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>) {
  const next = { ...plan, version: repository.getIssuePlan(plan.planId)!.version + 1 };
  repository.saveIssuePlan(next);
  return next;
}

async function prepareTestState(repository: ProjectRepository) {
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const file = snapshot.files.find((candidate) => candidate.kind === 'idml')!;
  const report = snapshot.idmlReports[file.fileId]!;
  const plan = snapshot.issuePlans[0]!;
  const planArticle = plan.articles.find((candidate) =>
    candidate.targetIssueFileId === file.fileId &&
    candidate.targetStoryId &&
    report.stories.some((story) => story.storyId === candidate.targetStoryId && story.isActive && story.editSafety === 'safe-editable')
  )!;
  const story = report.stories.find((candidate) => candidate.storyId === planArticle.targetStoryId)!;
  const confirmedPlan = saveNextPlan(repository, {
    ...plan,
    articles: plan.articles.map((article) => article.articleId === planArticle.articleId
      ? { ...article, bindingStatus: 'confirmed' as const }
      : article),
  });
  const operation: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-server-approval-test',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: story.storyId },
    sourceArticleId: planArticle.articleId,
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
    preserve: [],
    requiresApproval: false,
  };
  return { file, report, plan: confirmedPlan, operation };
}

test('client userApproved=true without a paired and scoped approval cannot authorize a modifying operation', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-server-approval-'));
  const store = new LocalApprovalStore(path.join(directory, 'approval.json'));
  const { repository, server, baseUrl } = await startLeasedApprovalServer(directory, { approvalStore: store, pairingSecret: '' });
  try {
    const { file, operation, plan } = await prepareTestState(repository);
    const { response, body } = await post(baseUrl, '/api/operations/validate', {
      fileId: file.fileId,
      operation,
      planId: plan.planId,
      expectedVersion: plan.version,
      userApproved: true,
    });
    assert.equal(response.status, 422);
    assert.equal(body.valid, false);
    assert.equal(body.authorizationStatus, 'approval-required');
    assert.equal(body.nativeMutationEnabled, false);
    assert.match(String(body.error), /ONAY_GEREKLI/);
  } finally {
    await stopLeasedApprovalServer(server, repository, directory);
  }
});

test('paired approval is scoped to exact source, operation and plan and remains read-only', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-server-approval-'));
  const store = new LocalApprovalStore(path.join(directory, 'approval.json'));
  const { repository, server, baseUrl } = await startLeasedApprovalServer(directory, { approvalStore: store, pairingSecret });
  try {
    const { file, operation, plan } = await prepareTestState(repository);
    const unauthenticated = await post(baseUrl, '/api/operations/approvals', {
      fileId: file.fileId,
      operation,
      planId: plan.planId,
      expectedVersion: plan.version,
    });
    assert.equal(unauthenticated.response.status, 401);

    const paired = await post(baseUrl, '/api/local-identity/pair', { pairingSecret });
    assert.equal(paired.response.status, 200);
    assert.equal(paired.body.paired, true);
    assert.equal(JSON.stringify(paired.body).includes(pairingSecret), false);
    const setCookie = paired.response.headers.get('set-cookie');
    assert.ok(setCookie?.includes('HttpOnly'));
    assert.ok(setCookie?.includes('SameSite=Strict'));
    const cookie = setCookie!.split(';', 1)[0]!;

    const created = await post(baseUrl, '/api/operations/approvals', {
      fileId: file.fileId,
      operation,
      planId: plan.planId,
      expectedVersion: plan.version,
      expiresInSeconds: 300,
    }, cookie);
    assert.equal(created.response.status, 201);
    assert.equal(created.body.nativeMutationEnabled, false);
    const approval = created.body.approval as { approvalId: string; scope: { sourceSha256: string; operationDigest: string; planVersion: number } };
    assert.equal(approval.scope.sourceSha256, file.sha256);
    assert.equal(approval.scope.planVersion, plan.version);
    assert.match(approval.scope.operationDigest, /^[a-f0-9]{64}$/);

    const validated = await post(baseUrl, '/api/operations/validate', {
      fileId: file.fileId,
      operation,
      planId: plan.planId,
      expectedVersion: plan.version,
      approvalId: approval.approvalId,
      userApproved: false,
    }, cookie);
    assert.equal(validated.response.status, 200);
    assert.equal(validated.body.valid, true);
    assert.equal(validated.body.authorizationStatus, 'recorded-approval-verified');
    assert.equal(validated.body.nativeMutationEnabled, false);
    assert.equal(validated.body.preservationStatus, 'not-required');
    const persistedApproval = await store.get(approval.approvalId);
    assert.ok(persistedApproval);

    const replay = await post(baseUrl, '/api/operations/validate', {
      fileId: file.fileId,
      operation,
      planId: plan.planId,
      expectedVersion: plan.version,
      approvalId: approval.approvalId,
    }, cookie);
    assert.equal(replay.response.status, 200);
    assert.equal(replay.body.authorizationStatus, 'recorded-approval-verified');
    assert.equal((await store.get(approval.approvalId))?.consumedAt, null);

    const changedOperation = { ...operation, target: { storyId: 'different-story' } };
    const altered = await post(baseUrl, '/api/operations/validate', {
      fileId: file.fileId,
      operation: changedOperation,
      planId: plan.planId,
      expectedVersion: plan.version,
      approvalId: approval.approvalId,
    }, cookie);
    assert.equal(altered.response.status, 422);
    assert.equal(altered.body.nativeMutationEnabled, false);
    assert.match(String(altered.body.error), /AKTIF_OLMAYAN_OYKU/);
    assert.equal(await store.verify(approval.approvalId, persistedApproval.scope, String(paired.body.actorId)), true);

    const secondApproval = await post(baseUrl, '/api/operations/approvals', {
      fileId: file.fileId,
      operation,
      planId: plan.planId,
      expectedVersion: plan.version,
    }, cookie);
    assert.equal(secondApproval.response.status, 201);
    const secondApprovalId = (secondApproval.body.approval as { approvalId: string }).approvalId;
    const revoked = await post(baseUrl, `/api/operations/approvals/${secondApprovalId}/revoke`, {}, cookie);
    assert.equal(revoked.response.status, 200);
    const replayAfterRevocation = await post(baseUrl, '/api/operations/validate', {
      fileId: file.fileId,
      operation,
      planId: plan.planId,
      expectedVersion: plan.version,
      approvalId: secondApprovalId,
    }, cookie);
    assert.equal(replayAfterRevocation.response.status, 422);
    assert.equal(replayAfterRevocation.body.nativeMutationEnabled, false);
  } finally {
    await stopLeasedApprovalServer(server, repository, directory);
  }
});

test('invalid semantic preconditions are rejected before approval status and do not consume a valid scoped approval', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-server-approval-'));
  const store = new LocalApprovalStore(path.join(directory, 'approval.json'));
  const { repository, server, baseUrl } = await startLeasedApprovalServer(directory, { approvalStore: store, pairingSecret });
  try {
    const paired = await post(baseUrl, '/api/local-identity/pair', { pairingSecret });
    const cookie = paired.response.headers.get('set-cookie')!.split(';', 1)[0]!;
    const actorId = String(paired.body.actorId);
    const { file, report, plan, operation: validOperation } = await prepareTestState(repository);
    const invalidOperation: EditOperation = {
      ...validOperation,
      operationId: 'op-invalid-precondition',
      preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: '0'.repeat(64) }],
    };
    const approvalOperation = { ...invalidOperation, requiresApproval: true };
    const approval = await store.create({
      projectId: file.projectId,
      documentId: file.fileId,
      sourceSha256: file.sha256,
      documentFingerprint: report.documentFingerprint,
      operationDigest: crypto.createHash('sha256').update(canonicalJson(approvalOperation)).digest('hex'),
      planId: plan.planId,
      planVersion: plan.version,
      capabilities: ['replace-story-content'],
    }, actorId, new Date(Date.now() + 300_000).toISOString());
    assert.equal(await store.verify(approval.approvalId, approval.scope, actorId), true);

    const response = await post(baseUrl, '/api/operations/validate', {
      fileId: file.fileId,
      operation: invalidOperation,
      planId: plan.planId,
      expectedVersion: plan.version,
      approvalId: approval.approvalId,
    }, cookie);
    assert.equal(response.response.status, 422);
    assert.match(String(response.body.error), /ES_ON_KOSUL_HASH_UYUSMAZ/);
    assert.equal(response.body.authorizationStatus, 'denied');
    assert.equal(response.body.nativeMutationEnabled, false);
    assert.equal(await store.verify(approval.approvalId, approval.scope, actorId), true);
    assert.equal((await store.get(approval.approvalId))?.consumedAt, null);
  } finally {
    await stopLeasedApprovalServer(server, repository, directory);
  }
});

test('cross-origin pairing and stale plan versions are refused', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-server-approval-'));
  const store = new LocalApprovalStore(path.join(directory, 'approval.json'));
  const { repository, server, baseUrl } = await startLeasedApprovalServer(directory, { approvalStore: store, pairingSecret });
  try {
    const wrongOrigin = await fetch(`${baseUrl}/api/local-identity/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ pairingSecret }),
    });
    assert.equal(wrongOrigin.status, 403);

    const paired = await post(baseUrl, '/api/local-identity/pair', { pairingSecret });
    const cookie = paired.response.headers.get('set-cookie')!.split(';', 1)[0]!;
    const { file, operation, plan } = await prepareTestState(repository);
    const stale = await post(baseUrl, '/api/operations/approvals', {
      fileId: file.fileId,
      operation,
      planId: plan.planId,
      expectedVersion: plan.version + 1,
    }, cookie);
    assert.equal(stale.response.status, 422);
    assert.match(String(stale.body.error), /STALE_ISSUE_PLAN_VERSION/);
  } finally {
    await stopLeasedApprovalServer(server, repository, directory);
  }
});

test('client-confirmed Story bindings must match the current versioned issue plan', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-server-approval-'));
  const store = new LocalApprovalStore(path.join(directory, 'approval.json'));
  const { repository, server, baseUrl } = await startLeasedApprovalServer(directory, { approvalStore: store, pairingSecret });
  let originalPlan: Awaited<ReturnType<typeof prepareTestState>>['plan'] | undefined;
  try {
    const paired = await post(baseUrl, '/api/local-identity/pair', { pairingSecret });
    const cookie = paired.response.headers.get('set-cookie')!.split(';', 1)[0]!;
    const { file, report, plan } = await prepareTestState(repository);
    originalPlan = plan;
    const planArticle = plan.articles.find((candidate) =>
      candidate.targetIssueFileId === file.fileId &&
      candidate.targetStoryId &&
      report.stories.some((story) => story.storyId === candidate.targetStoryId && story.isActive)
    )!;
    const operation: EditOperation = {
      schemaVersion: SCHEMA_VERSION,
      operationId: 'op-forged-plan-binding',
      documentFingerprint: report.documentFingerprint,
      operation: 'replace_story_content',
      target: { storyId: planArticle.targetStoryId! },
      sourceArticleId: planArticle.articleId,
      bindingState: 'confirmed',
      preconditions: [],
      preserve: [],
      requiresApproval: false,
    };
    const operations: EditOperation[] = [
      operation,
      {
        ...operation,
        operation: 'assign_article_to_layout',
        target: { ...operation.target, archetypeId: 'sample-essay-two-col' },
      },
    ];

    const cases = [
      {
        label: 'inferred',
        article: { ...planArticle, bindingStatus: 'inferred' as const },
        expectedError: /ISSUE_PLAN_BINDING_UNCONFIRMED/,
      },
      {
        label: 'unassigned',
        article: { ...planArticle, bindingStatus: 'unassigned' as const },
        expectedError: /ISSUE_PLAN_BINDING_UNCONFIRMED/,
      },
      {
        label: 'different Story',
        article: { ...planArticle, bindingStatus: 'confirmed' as const, targetStoryId: 'story-other' },
        expectedError: /ISSUE_PLAN_BINDING_MISMATCH/,
      },
      {
        label: 'different document',
        article: { ...planArticle, bindingStatus: 'confirmed' as const, targetIssueFileId: 'file-other' },
        expectedError: /ISSUE_PLAN_BINDING_MISMATCH/,
      },
    ];

    for (const candidateOperation of operations) {
      for (const testCase of cases) {
        const candidatePlan = saveNextPlan(repository, {
          ...plan,
          articles: plan.articles.map((article) => article.articleId === planArticle.articleId ? testCase.article : article),
        });
        const response = await post(baseUrl, '/api/operations/approvals', {
          fileId: file.fileId,
          operation: candidateOperation,
          planId: plan.planId,
          expectedVersion: candidatePlan.version,
        }, cookie);
        assert.equal(response.response.status, 422, `${candidateOperation.operation}: ${testCase.label} binding should be refused`);
        assert.match(String(response.body.error), testCase.expectedError);
        assert.equal(response.body.nativeMutationEnabled, false);

        const validation = await post(baseUrl, '/api/operations/validate', {
          fileId: file.fileId,
          operation: candidateOperation,
          planId: plan.planId,
          expectedVersion: candidatePlan.version,
          approvalId: 'approval-not-reached',
        }, cookie);
        assert.equal(validation.response.status, 422, `${candidateOperation.operation}: ${testCase.label} binding should fail validation`);
        assert.match(String(validation.body.error), testCase.expectedError);
        assert.equal(validation.body.nativeMutationEnabled, false);
      }
    }
  } finally {
    if (originalPlan) saveNextPlan(repository, originalPlan);
    await stopLeasedApprovalServer(server, repository, directory);
  }
});
