import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSyntheticDocxBuffer, getSampleArchetypes } from '../packages/fixtures/src/index.ts';
import { buildMinimizedAIPayload } from '../packages/ai-provider/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { createLocalBackup, restoreLocalBackup } from '../src/server/local-backup.ts';
import { createAppServer } from '../server.ts';
import type { PersistedAIProposalAuditRecord } from '../packages/contracts/src/index.ts';

async function startTestServer(app: Awaited<ReturnType<typeof createAppServer>>) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    headers: {
      Origin: base,
      'Content-Type': 'application/json',
      'X-FolioWeave-Local-Token': String(app.locals.localApiToken),
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('AI disclosure is Turkish and payload preview matches minimized outbound payload without prose or identifiers', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-preview-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snap = repository.getWorkspaceSnapshot(project.projectId)!;
  const article = snap.articles[0]!;

  const app = await createAppServer({ projectRepository: repository, dataRoot: path.join(root, 'runtime') });
  const srv = await startTestServer(app);
  t.after(srv.close);

  const disclosureRes = await fetch(`${srv.base}/api/ai/disclosure`, { headers: srv.headers });
  assert.equal(disclosureRes.status, 200);
  const disclosure = await disclosureRes.json() as { purpose: string; scope: string; retention: string; disclosureVersion: string };
  assert.equal(disclosure.disclosureVersion, 'gemini-minimized-v1');
  assert.match(disclosure.purpose, /mizanpaj arketipi/i);
  assert.match(disclosure.scope, /Kaynak metin/i);
  assert.match(disclosure.retention, /Google Gemini API/i);

  const previewRes = await fetch(
    `${srv.base}/api/ai/payload-preview?projectId=${encodeURIComponent(project.projectId)}&articleId=${encodeURIComponent(article.articleId)}`,
    { headers: srv.headers },
  );
  assert.equal(previewRes.status, 200);
  const previewBody = await previewRes.json() as {
    projectId: string;
    articleId: string;
    sourceDigest: string;
    minimizedPayload: ReturnType<typeof buildMinimizedAIPayload>;
  };

  assert.deepEqual(previewBody.minimizedPayload, buildMinimizedAIPayload(article, snap.archetypes));
  const serializedPayload = JSON.stringify(previewBody.minimizedPayload);
  assert.ok(!serializedPayload.includes(article.title), 'minimized payload must not contain article title');
  assert.ok(!serializedPayload.includes(article.sourceSha256), 'minimized payload must not contain source SHA-256');
  assert.ok(article.segments.every((seg) => !serializedPayload.includes(seg.text)), 'minimized payload must not contain manuscript prose');
});

test('AI suggest-article maps known provider errors to typed non-502 outcomes and keeps 502 fallback for unknown errors', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-errors-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const article = repository.getWorkspaceSnapshot(project.projectId)!.articles[0]!;

  const cases: Array<{ thrown: string; expectedStatus: number; expectedCode: string; expectedOutcome?: string }> = [
    { thrown: 'YAPAY_ZEKA_ANAHTARI_YOK: missing key', expectedStatus: 503, expectedCode: 'YAPAY_ZEKA_ANAHTARI_YOK' },
    { thrown: 'ARKETIP_LISTESI_BOS: empty', expectedStatus: 422, expectedCode: 'ARKETIP_LISTESI_BOS' },
    { thrown: 'AI_NO_MATCH', expectedStatus: 422, expectedCode: 'AI_NO_MATCH', expectedOutcome: 'no-match' },
    { thrown: 'YAPAY_ZEKA_BOS_YANIT: empty json', expectedStatus: 422, expectedCode: 'YAPAY_ZEKA_BOS_YANIT' },
    { thrown: 'sensitive-upstream-stack-trace', expectedStatus: 502, expectedCode: 'AI_PROVIDER_REQUEST_FAILED' },
  ];

  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i]!;
    const app = await createAppServer({
      projectRepository: repository,
      dataRoot: path.join(root, `runtime-${i}`),
      aiSuggestionProvider: async () => {
        throw new Error(tc.thrown);
      },
    });
    const srv = await startTestServer(app);
    t.after(srv.close);

    const consentRes = await fetch(`${srv.base}/api/ai/consent`, {
      method: 'POST',
      headers: srv.headers,
      body: JSON.stringify({
        projectId: project.projectId,
        articleId: article.articleId,
        confirmed: true,
        disclosureVersion: 'gemini-minimized-v1',
      }),
    });
    assert.equal(consentRes.status, 201);
    const { grant } = await consentRes.json() as { grant: string };

    const suggestRes = await fetch(`${srv.base}/api/ai/suggest-article`, {
      method: 'POST',
      headers: srv.headers,
      body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, grant }),
    });
    assert.equal(suggestRes.status, tc.expectedStatus, `expected HTTP ${tc.expectedStatus} for ${tc.thrown}`);
    const body = await suggestRes.json() as { error: string; outcome?: string };
    assert.equal(body.error, tc.expectedCode);
    if (tc.expectedOutcome) assert.equal(body.outcome, tc.expectedOutcome);
  }
});

test('AI proposal audit records persist across restart, omit prose/tokens, enforce stale checks, and survive backup/restore', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folio-ai-persist-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const projectsRoot = path.join(root, 'projects-v1');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();

  const project = repository.createProject({ name: 'Audit Test Dergi', publicationTitle: 'Audit Test Dergi' });
  const imported = await repository.ingestBuffer(
    project.projectId,
    'audit_test_article.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false,
  );
  assert.ok(imported.article);
  const article = imported.article;
  const archetypeId = getSampleArchetypes()[0]!.archetypeId;

  const app = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime'),
    aiSuggestionProvider: async (art) => ({
      schemaVersion: '1.0.0',
      articleId: art.articleId,
      suggestedEditorialType: 'essay',
      recommendedArchetypeIds: [archetypeId],
      rationale: 'Uzun form deneme yapısı iki sütunlu mizanpajla uyumlu.',
      confidence: 0.87,
      unknowns: ['margin_plate en-boy oranı doğrulanmalı'],
      reviewRequired: true,
    }),
  });
  const srv = await startTestServer(app);
  t.after(srv.close);

  // 1. Issue consent & generate proposal #1 (will be accepted)
  const consent1Res = await fetch(`${srv.base}/api/ai/consent`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: article.articleId,
      confirmed: true,
      disclosureVersion: 'gemini-minimized-v1',
    }),
  });
  const { grant: rawGrantToken1 } = await consent1Res.json() as { grant: string };
  const suggest1Res = await fetch(`${srv.base}/api/ai/suggest-article`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, grant: rawGrantToken1 }),
  });
  assert.equal(suggest1Res.status, 200);
  const { record: pendingRecord1 } = await suggest1Res.json() as { record: PersistedAIProposalAuditRecord };
  assert.equal(pendingRecord1.decisionStatus, 'pending');
  assert.equal(pendingRecord1.sourceDigest, article.sourceSha256);
  assert.notEqual(pendingRecord1.consentGrantId, rawGrantToken1, 'raw consent token must never be stored as consentGrantId');

  // Record initial issue plan version to ensure Accept does NOT auto-mutate saved VersionedIssuePlan
  const planBefore = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const acceptRes = await fetch(`${srv.base}/api/ai/proposals/${encodeURIComponent(pendingRecord1.proposalId)}/decision`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({
      projectId: project.projectId,
      decision: 'accepted',
      appliedArchetypeId: archetypeId,
    }),
  });
  assert.equal(acceptRes.status, 200);
  const { record: acceptedRecord } = await acceptRes.json() as { record: PersistedAIProposalAuditRecord };
  assert.equal(acceptedRecord.decisionStatus, 'accepted');
  assert.equal(acceptedRecord.appliedArchetypeId, archetypeId);
  assert.ok(acceptedRecord.decidedAt);

  const planAfter = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  assert.equal(planAfter.version, planBefore.version, 'Accepting an AI proposal must not auto-mutate saved VersionedIssuePlan');
  assert.deepEqual(planAfter.articles, planBefore.articles);

  // 2. Generate proposal #2 (will be dismissed)
  const consent2Res = await fetch(`${srv.base}/api/ai/consent`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({
      projectId: project.projectId,
      articleId: article.articleId,
      confirmed: true,
      disclosureVersion: 'gemini-minimized-v1',
    }),
  });
  const { grant: rawGrantToken2 } = await consent2Res.json() as { grant: string };
  const suggest2Res = await fetch(`${srv.base}/api/ai/suggest-article`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectId: project.projectId, articleId: article.articleId, grant: rawGrantToken2 }),
  });
  const { record: pendingRecord2 } = await suggest2Res.json() as { record: PersistedAIProposalAuditRecord };
  const dismissRes = await fetch(`${srv.base}/api/ai/proposals/${encodeURIComponent(pendingRecord2.proposalId)}/decision`, {
    method: 'POST',
    headers: srv.headers,
    body: JSON.stringify({ projectId: project.projectId, decision: 'dismissed' }),
  });
  assert.equal(dismissRes.status, 200);

  // 3. Inspect persisted workspace-v1.json directly: zero manuscript prose, zero raw consent tokens
  const manifestPath = path.join(projectsRoot, 'workspace-v1.json');
  const rawManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    aiProposalAuditLog: Array<[string, PersistedAIProposalAuditRecord]>;
  };
  const auditSectionText = JSON.stringify(rawManifest.aiProposalAuditLog);
  assert.ok(!auditSectionText.includes(rawGrantToken1), 'raw consent grant token #1 must never appear in workspace-v1.json');
  assert.ok(!auditSectionText.includes(rawGrantToken2), 'raw consent grant token #2 must never appear in workspace-v1.json');
  assert.ok(article.segments.every((seg) => !auditSectionText.includes(seg.text)), 'manuscript prose must never appear in AI audit log');

  // 4. Release active writer lease before cold local backup & restore
  await releaseLeasedTestProjectRepository(repository);
  const backupDir = path.join(root, 'backup-out');
  const restoreDir = path.join(root, 'restored-projects-v1');
  await createLocalBackup(projectsRoot, backupDir);
  await restoreLocalBackup(backupDir, restoreDir);
  const restoredRepo = new ProjectRepository(restoreDir, undefined, { accessMode: 'read-only' });
  await restoredRepo.ensureInitialized();
  const restoredLog = restoredRepo.getWorkspaceSnapshot(project.projectId)!.aiProposalAuditLog;
  assert.equal(restoredLog.length, 2);

  // 5. Reload repository from disk (simulating server restart)
  const reloaded = await createLeasedTestProjectRepository(root);
  await reloaded.ensureInitialized();
  const reloadedLog = reloaded.getWorkspaceSnapshot(project.projectId)!.aiProposalAuditLog;
  assert.equal(reloadedLog.length, 2);
  assert.ok(reloadedLog.some((r) => r.proposalId === pendingRecord1.proposalId && r.decisionStatus === 'accepted' && r.appliedArchetypeId === archetypeId));
  assert.ok(reloadedLog.some((r) => r.proposalId === pendingRecord2.proposalId && r.decisionStatus === 'dismissed' && r.appliedArchetypeId === null));

  // 6. Stale proposal rejection when sourceDigest mismatches article.sourceSha256
  const staleRecord = reloaded.recordAIProposal({
    projectId: project.projectId,
    articleId: article.articleId,
    sourceDigest: 'f'.repeat(64), // stale digest differing from article.sourceSha256
    consentGrantId: 'grant-stale-test',
    proposal: pendingRecord1.proposal,
  });
  assert.throws(
    () =>
      reloaded.recordAIProposalDecision({
        projectId: project.projectId,
        proposalId: staleRecord.proposalId,
        decision: 'accepted',
        appliedArchetypeId: archetypeId,
      }),
    /AI_PROPOSAL_STALE/,
  );

  // 7. Backward compatibility: legacy manifest without aiProposalAuditLog loads cleanly with []
  await releaseLeasedTestProjectRepository(reloaded);
  const legacyDir = path.join(root, 'legacy-projects-v1');
  await restoreLocalBackup(backupDir, legacyDir);
  const legacyManifestPath = path.join(legacyDir, 'workspace-v1.json');
  const legacyJson = JSON.parse(await readFile(legacyManifestPath, 'utf8')) as Record<string, unknown>;
  delete legacyJson.aiProposalAuditLog;
  await writeFile(legacyManifestPath, JSON.stringify(legacyJson), { mode: 0o600 });
  const legacyRepo = new ProjectRepository(legacyDir, undefined, { accessMode: 'read-only' });
  await legacyRepo.ensureInitialized();
  assert.deepEqual(legacyRepo.getWorkspaceSnapshot(project.projectId)!.aiProposalAuditLog, []);
});
