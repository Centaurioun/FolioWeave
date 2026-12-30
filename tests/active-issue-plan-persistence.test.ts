import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ProjectRecordSchema,
  ProjectWorkspaceSnapshotSchema,
  SCHEMA_VERSION,
  type IssuePlanArticleItem,
  type IssuePlanTransitionAuditRecord,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { UNASSIGNED_ARCHETYPE_ID } from '../packages/issue-planner/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { parseAndValidatePersistedWorkspace } from '../src/server/project-store-contract.ts';
import { previewIssuePlanOptimization } from '../src/server/issue-plan-optimizer-preview.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';
import { createAppServer } from '../server.ts';
import {
  DIRTY_PLAN_ISSUE_SWITCH_BLOCKED_MESSAGE,
  evaluateIssuePlanSwitch,
  resolveActiveIssuePlan,
  resolveActiveIssuePlanTransitions,
} from '../src/hooks/useFolioWeaveWorkbench.ts';
import { IssuePlannerView } from '../src/components/IssuePlannerView.tsx';

type ApiJsonFn = (
  method: 'GET' | 'POST' | 'PATCH',
  route: string,
  body?: unknown,
) => Promise<{ status: number; json: Record<string, any> }>;

function createApiJsonClient(baseUrl: string, token: string): ApiJsonFn {
  return async (method, route, body) => {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        Origin: baseUrl,
        'X-FolioWeave-Local-Token': token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, json: (await response.json()) as Record<string, any> };
  };
}

async function listenOnLoopback(t: test.TestContext, app: Awaited<ReturnType<typeof createAppServer>>) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const token = String(app.locals.localApiToken);
  return { baseUrl, token, apiJson: createApiJsonClient(baseUrl, token) };
}

async function openTestRepository(
  t: test.TestContext,
  dataRoot: string,
  accessMode: 'read-write' | 'read-only',
) {
  if (accessMode === 'read-only') {
    const seedRepo = await createLeasedTestProjectRepository(dataRoot);
    await seedRepo.ensureInitialized();
    const seededProject = seedRepo.createProject({ name: 'RO Seed', publicationTitle: 'RO Journal' });
    await releaseLeasedTestProjectRepository(seedRepo);
    const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'), undefined, { accessMode: 'read-only' });
    await repository.ensureInitialized();
    return { repository, seededProject };
  }
  const repository = await createLeasedTestProjectRepository(dataRoot);
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repository);
  });
  await repository.ensureInitialized();
  return { repository, seededProject: null };
}

async function startTestApp(
  t: test.TestContext,
  options: { accessMode?: 'read-write' | 'read-only' } = {},
) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-active-plan-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const dataRoot = path.join(root, 'runtime');
  const accessMode = options.accessMode ?? 'read-write';
  const { repository, seededProject } = await openTestRepository(t, dataRoot, accessMode);
  const app = await createAppServer({ projectRepository: repository, dataRoot, readOnly: accessMode === 'read-only' });
  const { baseUrl, token, apiJson } = await listenOnLoopback(t, app);
  return { baseUrl, token, apiJson, repository, dataRoot, seededProject };
}

function buildLegacyProject() {
  return {
    projectId: 'proj-legacy-01',
    name: 'Legacy Dergi',
    publicationTitle: 'Legacy Yayın',
    createdAt: '2026-01-01T00:00:00.000Z',
    isSampleData: false,
  };
}

function buildIssuePlanFixture(overrides: Partial<VersionedIssuePlan> = {}): VersionedIssuePlan {
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-legacy-01',
    projectId: 'proj-legacy-01',
    publicationId: 'pub-legacy-01',
    issueTitle: 'Legacy Issue 1',
    issueNumber: '1',
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'proposed',
    targetPageBudget: 48,
    articles: [],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
    ...overrides,
  };
}

function buildEmptyDesignProfile() {
  return {
    schemaVersion: SCHEMA_VERSION,
    profileId: 'profile-legacy-01',
    version: '0.0.0-empty',
    publicationName: 'Legacy Yayın',
    issueLineageCount: 0,
    pageDimensionsMm: null,
    globalTokens: {
      fontFamilies: [],
      primaryBodySizePt: null,
      primaryLeadingPt: null,
      swatches: [],
      columnGrid: 'Henüz ölçülmedi',
    },
    rules: [],
    archetypes: [],
    isSampleData: false,
  };
}

function buildLegacyManifest() {
  const legacyProject = buildLegacyProject();
  const legacyPlan = buildIssuePlanFixture();
  return {
    legacyProject,
    legacyPlan,
    designProfile: buildEmptyDesignProfile(),
    manifest: {
      schemaVersion: 1,
      projects: [legacyProject],
      files: [],
      idmlReports: [],
      articles: [],
      issuePlans: [[legacyPlan.planId, legacyPlan]],
      designProfiles: [['proj-legacy-01', buildEmptyDesignProfile()]],
    },
  };
}

function buildDraftArticleItem(
  articleId: string,
  sectionLabel: string,
  sectionId?: string,
): IssuePlanArticleItem {
  return {
    articleId,
    position: 1,
    sectionLabel,
    ...(sectionId ? { sectionId } : {}),
    archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
    estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
    bindingStatus: 'unassigned',
    locked: false,
    reviewRequired: true,
  };
}

function buildSampleTransitionRecord(planId: string): IssuePlanTransitionAuditRecord {
  return {
    transitionId: 'tr-test-001',
    planId,
    projectId: 'proj-1',
    priorVersion: 1,
    nextVersion: 2,
    transitionType: 'remove-section',
    affectedSectionIds: ['sec-dosya'],
    reason: 'Editoryal birleştirme',
    recordedAt: '2026-01-02T10:00:00.000Z',
  };
}

test('ProjectRecordSchema and ProjectWorkspaceSnapshotSchema stay backward compatible with legacy manifests', () => {
  const { legacyProject, legacyPlan, designProfile, manifest } = buildLegacyManifest();
  assert.equal(ProjectRecordSchema.safeParse(legacyProject).success, true);

  const activeProject = { ...legacyProject, activeIssuePlanId: 'plan-legacy-02' };
  assert.equal(ProjectRecordSchema.parse(activeProject).activeIssuePlanId, 'plan-legacy-02');

  const validatedLegacy = parseAndValidatePersistedWorkspace(JSON.stringify(manifest));
  assert.equal(validatedLegacy.projectsById.get('proj-legacy-01')?.activeIssuePlanId, undefined);

  const corruptedManifest = {
    ...manifest,
    projects: [{ ...legacyProject, activeIssuePlanId: 'plan-missing-99' }],
  };
  assert.throws(
    () => parseAndValidatePersistedWorkspace(JSON.stringify(corruptedManifest)),
    /Persisted active issue plan reference is invalid/,
  );

  const snapshotBase = {
    project: activeProject,
    files: [],
    idmlReports: {},
    articles: [],
    issuePlans: [legacyPlan],
    issueCompositions: [],
    designProfile,
    archetypes: [],
  };
  assert.equal(ProjectWorkspaceSnapshotSchema.safeParse(snapshotBase).success, true);
  assert.equal(
    ProjectWorkspaceSnapshotSchema.safeParse({
      ...snapshotBase,
      issuePlanTransitionsByPlanId: { 'plan-legacy-01': [] },
    }).success,
    true,
  );
});

test('PATCH /api/projects/:id/active-issue-plan and POST /api/issue-plans activate persist across restarts', async (t) => {
  const { apiJson, repository, dataRoot } = await startTestApp(t);
  const projectA = repository.createProject({ name: 'Dergi A', publicationTitle: 'Yayın A' });
  const initialPlanAId = projectA.activeIssuePlanId!;
  assert.ok(initialPlanAId.startsWith(`plan-${projectA.projectId}`));

  const createdInactive = await apiJson('POST', '/api/issue-plans', {
    projectId: projectA.projectId,
    planId: 'plan-a-issue-02',
    issueTitle: 'Yayın A — Sayı 2',
    issueNumber: '2',
    targetPageBudget: 64,
    activate: false,
  });
  assert.equal(createdInactive.status, 201);
  assert.equal(repository.getWorkspaceSnapshot(projectA.projectId)?.project.activeIssuePlanId, initialPlanAId);

  const activated = await apiJson(
    'PATCH',
    `/api/projects/${encodeURIComponent(projectA.projectId)}/active-issue-plan`,
    { planId: 'plan-a-issue-02' },
  );
  assert.equal(activated.status, 200);
  assert.equal(activated.json.project.activeIssuePlanId, 'plan-a-issue-02');
  assert.equal(activated.json.plan.planId, 'plan-a-issue-02');

  const createdActive = await apiJson('POST', '/api/issue-plans', {
    projectId: projectA.projectId,
    planId: 'plan-a-issue-03',
    issueTitle: 'Yayın A — Sayı 3',
    issueNumber: '3',
    targetPageBudget: 80,
    activate: true,
  });
  assert.equal(createdActive.status, 201);
  assert.equal(createdActive.json.project.activeIssuePlanId, 'plan-a-issue-03');

  const restarted = new ProjectRepository(path.join(dataRoot, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await restarted.ensureInitialized();
  assert.equal(restarted.getWorkspaceSnapshot(projectA.projectId)?.project.activeIssuePlanId, 'plan-a-issue-03');
});

test('active issue plan endpoints reject unknown, cross-project, and sample project mutations', async (t) => {
  const { apiJson, repository } = await startTestApp(t);
  const projectA = repository.createProject({ name: 'Dergi A', publicationTitle: 'Yayın A' });
  const projectB = repository.createProject({ name: 'Dergi B', publicationTitle: 'Yayın B' });
  const projectARoute = `/api/projects/${encodeURIComponent(projectA.projectId)}/active-issue-plan`;

  const missingPlan = await apiJson('PATCH', projectARoute, { planId: 'plan-does-not-exist' });
  assert.equal(missingPlan.status, 404);

  const crossProject = await apiJson('PATCH', projectARoute, { planId: projectB.activeIssuePlanId! });
  assert.equal(crossProject.status, 409);

  const sampleProject = repository.listProjects().find((p) => p.isSampleData);
  assert.ok(sampleProject, 'sample project should exist');
  const samplePatch = await apiJson(
    'PATCH',
    `/api/projects/${encodeURIComponent(sampleProject.projectId)}/active-issue-plan`,
    { planId: repository.getWorkspaceSnapshot(sampleProject.projectId)!.issuePlans[0]!.planId },
  );
  assert.equal(samplePatch.status, 409);

  const sampleCreate = await apiJson('POST', '/api/issue-plans', {
    projectId: sampleProject.projectId,
    issueTitle: 'Sample Rejected',
    issueNumber: '99',
    activate: true,
  });
  assert.equal(sampleCreate.status, 409);
});

test('PATCH /api/projects/:id/active-issue-plan is refused in read-only writer-authority mode', async (t) => {
  const { apiJson, seededProject } = await startTestApp(t, { accessMode: 'read-only' });
  assert.ok(seededProject);
  const res = await apiJson(
    'PATCH',
    `/api/projects/${encodeURIComponent(seededProject.projectId)}/active-issue-plan`,
    { planId: seededProject.activeIssuePlanId! },
  );
  assert.equal(res.status, 403);
});

test('GET /api/projects/:id/workspace bundles issuePlanTransitionsByPlanId matching repository.listIssuePlanTransitions', async (t) => {
  const { apiJson, repository } = await startTestApp(t);
  const project = repository.createProject({ name: 'Geçiş Dergisi', publicationTitle: 'Geçiş Yayını' });
  const idml = await repository.ingestBuffer(project.projectId, 'layout.idml', await buildSyntheticIdmlBuffer('threaded-story'), false);
  const docx = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  assert.ok(idml.idmlReport && docx.article);

  const plan2Res = await apiJson('POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'plan-transitions-02',
    issueTitle: 'Geçiş Yayını — Sayı 2',
    issueNumber: '2',
    targetPageBudget: 32,
    activate: true,
    articles: [buildDraftArticleItem(docx.article.articleId, 'Dosya', 'sec-dosya')],
    sectionConstraints: [{ sectionId: 'sec-dosya', sectionLabel: 'Dosya', orderIndex: 0, locked: false, startPageParity: 'any' }],
  });
  assert.equal(plan2Res.status, 201);

  const patchRes = await apiJson('PATCH', '/api/issue-plans/plan-transitions-02', {
    expectedVersion: 1,
    articles: [buildDraftArticleItem(docx.article.articleId, 'Genel')],
    sectionConstraints: [],
    reviewedTransition: {
      transitionType: 'remove-section',
      affectedSectionIds: ['sec-dosya'],
      reason: 'Dosya bölümü ikinci sayıda genel akışa birleştirildi.',
      confirmed: true,
    },
  });
  assert.equal(patchRes.status, 200);
  assert.ok(patchRes.json.transitionRecord?.transitionId);

  const routes = [
    `/api/projects/${encodeURIComponent(project.projectId)}`,
    `/api/projects/${encodeURIComponent(project.projectId)}/workspace`,
  ];
  for (const route of routes) {
    const ws = await apiJson('GET', route);
    assert.equal(ws.status, 200);
    assert.equal(ws.json.project.activeIssuePlanId, 'plan-transitions-02');
    const bundled = ws.json.issuePlanTransitionsByPlanId as Record<string, IssuePlanTransitionAuditRecord[]>;
    assert.ok(bundled);
    for (const plan of ws.json.issuePlans as VersionedIssuePlan[]) {
      assert.deepEqual(bundled[plan.planId], repository.listIssuePlanTransitions(plan.planId));
    }
    assert.equal(bundled['plan-transitions-02']?.length, 1);
    assert.equal(bundled[project.activeIssuePlanId!]?.length, 0);
  }
});

test('previewIssuePlanOptimization prefers project.activeIssuePlanId when planId is omitted', async (t) => {
  const { repository } = await startTestApp(t);
  const project = repository.createProject({ name: 'Optimizer Dergi', publicationTitle: 'Optimizer Yayın' });
  const docx = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  assert.ok(docx.article);

  const issue2 = buildIssuePlanFixture({
    planId: 'plan-opt-issue-02',
    projectId: project.projectId,
    publicationId: `pub-${project.projectId}`,
    issueTitle: 'Optimizer — Sayı 2',
    issueNumber: '2',
    updatedAt: new Date().toISOString(),
    targetPageBudget: 24,
    articles: [buildDraftArticleItem(docx.article.articleId, 'Dosya')],
  });
  repository.saveIssuePlan(issue2);
  repository.saveIssuePlan({ ...issue2, version: 2, issueTitle: 'Optimizer — Sayı 2 (v2)' });
  repository.setActiveIssuePlan(project.projectId, issue2.planId);

  const previewWithoutPlanId = await previewIssuePlanOptimization(repository, project.projectId, {
    targetPageBudget: 24,
    articles: issue2.articles,
  });
  assert.equal(previewWithoutPlanId.planVersion, 2);
  assert.equal(previewWithoutPlanId.budgetReport.targetPageBudget, 24);

  await assert.rejects(
    () =>
      previewIssuePlanOptimization(repository, project.projectId, {
        expectedVersion: 1,
        targetPageBudget: 24,
        articles: issue2.articles,
      }),
    /SURUM_CAKISMASI/,
  );
});

test('workbench helpers resolve activeIssuePlan and guard dirty issue switches', () => {
  const plan1 = buildIssuePlanFixture({ planId: 'plan-1', projectId: 'proj-1', publicationId: 'pub-1', issueTitle: 'Sayı 1' });
  const plan2 = { ...plan1, planId: 'plan-2', issueTitle: 'Sayı 2', issueNumber: '2', version: 2 };
  const transition = buildSampleTransitionRecord('plan-2');

  const snapWithActive = {
    project: { ...buildLegacyProject(), projectId: 'proj-1', activeIssuePlanId: 'plan-2' },
    issuePlans: [plan1, plan2],
    issuePlanTransitionsByPlanId: { 'plan-1': [], 'plan-2': [transition] },
  };
  assert.equal(resolveActiveIssuePlan(snapWithActive)?.planId, 'plan-2');
  assert.deepEqual(resolveActiveIssuePlanTransitions(snapWithActive, plan2), [transition]);

  const snapLegacy = { ...snapWithActive, project: { ...snapWithActive.project, activeIssuePlanId: undefined } };
  assert.equal(resolveActiveIssuePlan(snapLegacy)?.planId, 'plan-1');

  const blocked = evaluateIssuePlanSwitch({ nextPlanId: 'plan-1', hasUnsavedIssuePlanChanges: true });
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) assert.equal(blocked.blockedMessage, DIRTY_PLAN_ISSUE_SWITCH_BLOCKED_MESSAGE);

  const allowed = evaluateIssuePlanSwitch({ nextPlanId: 'plan-1', hasUnsavedIssuePlanChanges: false });
  assert.deepEqual(allowed, { allowed: true, nextPlanId: 'plan-1' });
});

test('IssuePlannerView renders bundled transition history table and new plan button', () => {
  const plan1 = buildIssuePlanFixture({ planId: 'plan-1', projectId: 'proj-1', publicationId: 'pub-1', issueTitle: 'Sayı 1' });
  const plan2 = { ...plan1, planId: 'plan-2', issueTitle: 'Sayı 2', issueNumber: '2', version: 2 };
  const transition = buildSampleTransitionRecord('plan-2');

  const html = renderToStaticMarkup(
    React.createElement(IssuePlannerView, {
      plan: plan2,
      issuePlans: [plan1, plan2],
      transitions: [transition],
      isSampleProject: false,
      publicationTitle: 'Test Yayın',
      articles: [],
      archetypes: [],
      idmlReports: {},
      onCreateIssuePlan: async () => plan2,
      onSavePlan: async () => ({ warnings: [], plan: plan2 }),
      isBusy: false,
    }),
  );
  assert.ok(html.includes('Yeni Sayı Planı'));
  assert.ok(html.includes('İncelemeli Bölüm Geçişi Denetim Geçmişi'));
  assert.ok(html.includes('tr-test-001'));
  assert.ok(html.includes('Editoryal birleştirme'));
  assert.ok(html.includes('v1 → v2'));
});
