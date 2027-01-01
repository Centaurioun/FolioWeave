import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { UNASSIGNED_ARCHETYPE_ID } from '../packages/issue-planner/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
} from '../src/server/writer-authority.ts';
import { createAppServer } from '../server.ts';
import { IssuePlannerView } from '../src/components/IssuePlannerView.tsx';

async function makeContext(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-optimize-preview-api-'));
  let lease: Awaited<ReturnType<typeof acquireProjectWriterLease>> | undefined;
  let server: Server | undefined;
  t.after(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) =>
        server!.close((error) => (error ? reject(error) : resolve()))
      );
    }
    if (lease) await lease.release();
    await rm(root, { recursive: true, force: true });
  });
  lease = await acquireProjectWriterLease(root, { createRoot: false, adjustRootPermissions: false });
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  const project = repository.createProject({
    name: 'Synthetic Optimizer Preview',
    publicationTitle: 'Synthetic Press',
  });
  const idml = await repository.ingestBuffer(
    project.projectId,
    'synthetic-layout.idml',
    await buildSyntheticIdmlBuffer('threaded-story'),
    false
  );
  const docx1 = await repository.ingestBuffer(
    project.projectId,
    'synthetic-article-1.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false
  );
  const docx2 = await repository.ingestBuffer(
    project.projectId,
    'synthetic-article-2.docx',
    await buildSyntheticDocxBuffer('plain-article'),
    false
  );
  assert.ok(idml.idmlReport && docx1.article && docx2.article);
  const app = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime'),
  });
  server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    localApiToken: String(app.locals.localApiToken),
    project,
    repository,
    idml,
    article1: docx1.article,
    article2: docx2.article,
  };
}

async function request(
  baseUrl: string,
  localApiToken: string,
  method: 'POST' | 'PATCH' | 'GET',
  route: string,
  body?: unknown
) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-FolioWeave-Local-Token': localApiToken,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { response, json: (await response.json()) as Record<string, any> };
}

test('POST /api/projects/:id/issue-plans/optimize-preview returns deterministic schedules, parity padding, and diagnostics without mutating the saved plan', async (t) => {
  const { baseUrl, localApiToken, project, repository, article1, article2 } = await makeContext(t);

  const savedPlan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const initialVersion = savedPlan.version;
  const initialSnapshotJson = JSON.stringify(savedPlan);

  const previewPayload = {
    planId: savedPlan.planId,
    expectedVersion: initialVersion,
    issueTitle: 'Önizleme Taslağı',
    issueNumber: '42',
    targetPageBudget: 2,
    articles: [
      {
        articleId: article1.articleId,
        position: 1,
        sectionLabel: 'Dosya',
        sectionId: 'sec-verso-1',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
        targetIssueFileId: null,
        targetStoryId: null,
        bindingStatus: 'unassigned' as const,
        locked: false,
        reviewRequired: true,
      },
      {
        articleId: article2.articleId,
        position: 2,
        sectionLabel: 'Deneme',
        sectionId: 'sec-essay-2',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
        targetIssueFileId: null,
        targetStoryId: null,
        bindingStatus: 'unassigned' as const,
        locked: false,
        reviewRequired: true,
      },
    ],
    sectionConstraints: [
      {
        sectionId: 'sec-verso-1',
        sectionLabel: 'Dosya',
        orderIndex: 0,
        locked: false,
        startPageParity: 'verso' as const,
      },
      {
        sectionId: 'sec-essay-2',
        sectionLabel: 'Deneme',
        orderIndex: 1,
        locked: false,
        startPageParity: 'any' as const,
      },
    ],
  };

  const first = await request(
    baseUrl,
    localApiToken,
    'POST',
    `/api/projects/${project.projectId}/issue-plans/optimize-preview`,
    previewPayload
  );
  assert.equal(first.response.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.readOnlyPreview, true);
  assert.equal(first.json.evidenceClassification, 'heuristic-unmeasured');
  assert.equal(first.json.nativeLayoutVerified, false);
  assert.equal(first.json.humanApprovalRequired, true);
  assert.equal(first.json.planVersion, initialVersion);
  assert.equal(first.json.placements.length, 2);
  assert.equal(first.json.budgetReport.evidenceClassification, 'heuristic-unmeasured');
  assert.equal(first.json.budgetReport.nativeLayoutVerified, false);
  assert.equal(first.json.budgetReport.totalParityPaddingPages, 1);
  assert.equal(first.json.placements[0].parityPaddingBeforeMin, 1);
  assert.equal(first.json.placements[0].startPageMin, 2);
  assert.ok(
    first.json.budgetReport.diagnostics.some(
      (diag: { code: string }) => diag.code === 'OVERSUBSCRIBED_PAGE_BUDGET'
    ),
    `Expected OVERSUBSCRIBED_PAGE_BUDGET diagnostic, got ${JSON.stringify(first.json.budgetReport.diagnostics)}`
  );

  // Second call must be byte-for-byte deterministic
  const second = await request(
    baseUrl,
    localApiToken,
    'POST',
    `/api/projects/${project.projectId}/issue-plans/optimize-preview`,
    previewPayload
  );
  assert.equal(second.response.status, 200);
  assert.deepEqual(second.json, first.json);

  // Stored plan and version must remain completely untouched
  const afterPlan = repository.getIssuePlan(savedPlan.planId)!;
  assert.equal(afterPlan.version, initialVersion);
  assert.equal(JSON.stringify(afterPlan), initialSnapshotJson);
});

test('POST /api/projects/:id/issue-plans/optimize-preview enforces 250-article bound, strict schema, and project article ownership', async (t) => {
  const { baseUrl, localApiToken, project, repository, article1 } = await makeContext(t);

  // Unknown field -> 400
  const unknownField = await request(
    baseUrl,
    localApiToken,
    'POST',
    `/api/projects/${project.projectId}/issue-plans/optimize-preview`,
    {
      targetPageBudget: 32,
      articles: [],
      unexpectedField: true,
    }
  );
  assert.equal(unknownField.response.status, 400);
  assert.equal(unknownField.json.error, 'INVALID_OPTIMIZE_PREVIEW_REQUEST');

  // Empty articles -> 422
  const empty = await request(
    baseUrl,
    localApiToken,
    'POST',
    `/api/projects/${project.projectId}/issue-plans/optimize-preview`,
    {
      targetPageBudget: 32,
      articles: [],
    }
  );
  assert.equal(empty.response.status, 422);
  assert.equal(empty.json.error, 'OPTIMIZE_PREVIEW_EMPTY_ARTICLES');

  // > 250 articles -> 422
  const tooMany = await request(
    baseUrl,
    localApiToken,
    'POST',
    `/api/projects/${project.projectId}/issue-plans/optimize-preview`,
    {
      targetPageBudget: 320,
      articles: Array.from({ length: 251 }, (_, idx) => ({
        articleId: `art-overflow-${idx + 1}`,
        position: idx + 1,
        sectionLabel: 'Genel',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      })),
    }
  );
  assert.equal(tooMany.response.status, 422);
  assert.equal(tooMany.json.error, 'OPTIMIZE_PREVIEW_ARTICLE_LIMIT_EXCEEDED');

  // Foreign article -> 422
  const otherProject = repository.createProject({
    name: 'Foreign Project',
    publicationTitle: 'Foreign Press',
  });
  const foreignDocx = await repository.ingestBuffer(
    otherProject.projectId,
    'foreign.docx',
    await buildSyntheticDocxBuffer('plain-article'),
    false
  );
  assert.ok(foreignDocx.article);
  const foreign = await request(
    baseUrl,
    localApiToken,
    'POST',
    `/api/projects/${project.projectId}/issue-plans/optimize-preview`,
    {
      targetPageBudget: 32,
      articles: [
        {
          articleId: foreignDocx.article.articleId,
          position: 1,
          sectionLabel: 'Genel',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
          bindingStatus: 'unassigned',
          locked: false,
          reviewRequired: true,
        },
      ],
    }
  );
  assert.equal(foreign.response.status, 422);
  assert.equal(foreign.json.error, 'UNKNOWN_ARTICLE_ID');

  // Non-existent project -> 404
  const missingProject = await request(
    baseUrl,
    localApiToken,
    'POST',
    '/api/projects/non-existent-project/issue-plans/optimize-preview',
    {
      targetPageBudget: 32,
      articles: [
        {
          articleId: article1.articleId,
          position: 1,
          sectionLabel: 'Genel',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
          bindingStatus: 'unassigned',
          locked: false,
          reviewRequired: true,
        },
      ],
    }
  );
  assert.equal(missingProject.response.status, 404);
});

test('PATCH /api/issue-plans/:id still rejects persisted section removals and membership changes', async (t) => {
  const { baseUrl, localApiToken, project, article1 } = await makeContext(t);
  const created = await request(baseUrl, localApiToken, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'persisted-lock-check',
    issueTitle: 'Locked sections test',
    issueNumber: '1',
    targetPageBudget: 32,
    articles: [
      {
        articleId: article1.articleId,
        position: 1,
        sectionLabel: 'Dosya',
        sectionId: 'sec-persisted-1',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
    ],
    sectionConstraints: [
      {
        sectionId: 'sec-persisted-1',
        sectionLabel: 'Dosya',
        orderIndex: 0,
        locked: false,
        startPageParity: 'any',
      },
    ],
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.json));

  const removeSection = await request(baseUrl, localApiToken, 'PATCH', '/api/issue-plans/persisted-lock-check', {
    expectedVersion: created.json.plan.version,
    articles: [
      {
        ...created.json.plan.articles[0],
        sectionId: undefined,
      },
    ],
    sectionConstraints: [],
  });
  assert.equal(removeSection.response.status, 422);
  assert.match(String(removeSection.json.error), /SECTION_IDENTITY_REMOVAL_REQUIRES_REVIEW/);

  const changeMembership = await request(baseUrl, localApiToken, 'PATCH', '/api/issue-plans/persisted-lock-check', {
    expectedVersion: created.json.plan.version,
    articles: [
      {
        ...created.json.plan.articles[0],
        sectionId: 'sec-new-2',
        sectionLabel: 'Yeni',
      },
    ],
    sectionConstraints: [
      ...created.json.plan.sectionConstraints,
      {
        sectionId: 'sec-new-2',
        sectionLabel: 'Yeni',
        orderIndex: 1,
        locked: false,
        startPageParity: 'any',
      },
    ],
  });
  assert.equal(changeMembership.response.status, 422);
  assert.match(String(changeMembership.json.error), /SECTION_MEMBERSHIP_TRANSITION_REQUIRES_REVIEW/);
});

test('IssuePlannerView hides draft remove button for persisted sections and keeps persisted article sectionId select disabled', () => {
  const plan = {
    schemaVersion: '1.0.0',
    planId: 'plan-persisted-ui',
    projectId: 'proj-ui',
    publicationId: 'pub-ui',
    issueTitle: 'Persisted UI Plan',
    issueNumber: '1',
    version: 2,
    updatedAt: '2026-10-25T00:00:00Z',
    status: 'proposed',
    targetPageBudget: 16,
    sectionConstraints: [
      {
        sectionId: 'sec-persisted-1',
        sectionLabel: 'Dosya',
        orderIndex: 0,
        locked: false,
        startPageParity: 'any',
      },
    ],
    articles: [
      {
        articleId: 'article-1',
        position: 1,
        sectionLabel: 'Dosya',
        sectionId: 'sec-persisted-1',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
        targetIssueFileId: null,
        targetStoryId: null,
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: false,
      },
    ],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
  } as never;

  const html = renderToStaticMarkup(
    React.createElement(IssuePlannerView, {
      plan,
      articles: [],
      archetypes: [],
      idmlReports: {},
      onSavePlan: async () => ({ warnings: [] }),
      onPreviewOptimization: async () => {
        throw new Error('not called');
      },
      isBusy: false,
    })
  );

  assert.doesNotMatch(html, /Taslak kısıtı kaldır/);
  assert.doesNotMatch(html, /Taslağı bırak/);
  assert.match(html, /Bütçe ve Yerleşim Önizle/);
  assert.match(html, /<select[^>]*disabled=""[^>]*aria-label="Bölüm kimliği sıra 1"/);
});
