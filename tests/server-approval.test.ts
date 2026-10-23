import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createServer, Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { EditOperation, SCHEMA_VERSION } from '../packages/contracts/src/index.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { createAppServer } from '../server.ts';
import { projectRepository } from '../src/server/repository.ts';

const pairingSecret = 'locally-configured-pairing-secret-0123456789abcdef';

async function startServer(options: Parameters<typeof createAppServer>[0]) {
  const app = await createAppServer(options);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { server, baseUrl };
}

async function stopServer(server: Server) {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function post(baseUrl: string, route: string, body: unknown, cookie?: string) {
  const response = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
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

async function prepareTestState() {
  await projectRepository.ensureInitialized();
  const project = projectRepository.listProjects()[0]!;
  const snapshot = projectRepository.getWorkspaceSnapshot(project.projectId)!;
  const file = snapshot.files.find((candidate) => candidate.kind === 'idml')!;
  const report = snapshot.idmlReports[file.fileId]!;
  const story = report.stories.find((candidate) => candidate.storyContext === 'document-active' && candidate.editSafety === 'safe-editable')!;
  const plan = snapshot.issuePlans[0]!;
  const operation: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-server-approval-test',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: story.storyId },
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
    preserve: [],
    requiresApproval: false,
  };
  return { file, report, plan, operation };
}

test('client userApproved=true without a paired and scoped approval cannot authorize a modifying operation', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-server-approval-'));
  const store = new LocalApprovalStore(path.join(directory, 'approval.json'));
  const { server, baseUrl } = await startServer({ approvalStore: store, pairingSecret: '' });
  try {
    const { file, operation, plan } = await prepareTestState();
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
    await stopServer(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('paired approval is scoped to exact source, operation and plan and remains read-only', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-server-approval-'));
  const store = new LocalApprovalStore(path.join(directory, 'approval.json'));
  const { server, baseUrl } = await startServer({ approvalStore: store, pairingSecret });
  try {
    const { file, operation, plan } = await prepareTestState();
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
    await stopServer(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('invalid semantic preconditions are rejected before approval status and do not consume a valid scoped approval', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-server-approval-'));
  const store = new LocalApprovalStore(path.join(directory, 'approval.json'));
  const { server, baseUrl } = await startServer({ approvalStore: store, pairingSecret });
  try {
    const paired = await post(baseUrl, '/api/local-identity/pair', { pairingSecret });
    const cookie = paired.response.headers.get('set-cookie')!.split(';', 1)[0]!;
    const actorId = String(paired.body.actorId);
    const { file, report, plan, operation: validOperation } = await prepareTestState();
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
    await stopServer(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('cross-origin pairing and stale plan versions are refused', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-server-approval-'));
  const store = new LocalApprovalStore(path.join(directory, 'approval.json'));
  const { server, baseUrl } = await startServer({ approvalStore: store, pairingSecret });
  try {
    const wrongOrigin = await fetch(`${baseUrl}/api/local-identity/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
      body: JSON.stringify({ pairingSecret }),
    });
    assert.equal(wrongOrigin.status, 403);

    const paired = await post(baseUrl, '/api/local-identity/pair', { pairingSecret });
    const cookie = paired.response.headers.get('set-cookie')!.split(';', 1)[0]!;
    const { file, operation, plan } = await prepareTestState();
    const stale = await post(baseUrl, '/api/operations/approvals', {
      fileId: file.fileId,
      operation,
      planId: plan.planId,
      expectedVersion: plan.version + 1,
    }, cookie);
    assert.equal(stale.response.status, 422);
    assert.match(String(stale.body.error), /STALE_ISSUE_PLAN_VERSION/);
  } finally {
    await stopServer(server);
    await rm(directory, { recursive: true, force: true });
  }
});
