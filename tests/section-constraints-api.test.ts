import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { digestIssueCompositionProposal } from '../packages/contracts/src/index.ts';
import { UNASSIGNED_ARCHETYPE_ID } from '../packages/issue-planner/src/index.ts';
import { canonicalTransitionDigest } from '../packages/issue-planner/src/section-transitions.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createAppServer } from '../server.ts';

async function makeContext(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-section-constraints-api-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(path.join(root, 'projects'));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic Sections', publicationTitle: 'Synthetic Review' });
  const idml = await repository.ingestBuffer(project.projectId, 'synthetic-layout.idml', await buildSyntheticIdmlBuffer('threaded-story'), false);
  const docx = await repository.ingestBuffer(project.projectId, 'synthetic-article.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  assert.ok(idml.idmlReport && docx.article);
  const app = await createAppServer({ projectRepository: repository, dataRoot: path.join(root, 'runtime') });
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return { baseUrl: `http://127.0.0.1:${address.port}`, project, repository, repositoryRoot: path.join(root, 'projects'), idml, article: docx.article };
}

async function request(baseUrl: string, method: 'POST' | 'PATCH' | 'GET', route: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { response, json: await response.json() as Record<string, any> };
}

test('issue-plan API persists explicit section constraints through create, partial update, GET, and export', async (t) => {
  const { baseUrl, project, idml, article, repositoryRoot } = await makeContext(t);
  const sectionConstraints = [{ sectionId: 'section-a', sectionLabel: 'Dosya', sectionRole: 'dossier', orderIndex: 0, locked: false, startPageParity: 'any' as const, lockedStartPage: 17, fixedPageCount: 4, minPageBudget: 2, maxPageBudget: 6 }];
  const story = idml.idmlReport!.stories.find((candidate) => candidate.isActive)!;
  const articleItem = {
    articleId: article!.articleId,
    position: 1,
    sectionLabel: 'Dosya',
    sectionId: 'section-a',
    archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
    estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
    targetIssueFileId: idml.file.fileId,
    targetStoryId: story.storyId,
    bindingStatus: 'unassigned',
    locked: false,
    reviewRequired: true,
  };
  const created = await request(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'section-plan-api',
    issueTitle: 'Synthetic issue',
    issueNumber: '1',
    targetPageBudget: 32,
    articles: [articleItem],
    sectionConstraints,
  });

  assert.equal(created.response.status, 201, JSON.stringify(created.json));
  assert.deepEqual(created.json.plan.sectionConstraints, sectionConstraints);

  const partial = await request(baseUrl, 'PATCH', '/api/issue-plans/section-plan-api', {
    expectedVersion: created.json.plan.version,
    issueTitle: 'Renamed issue',
  });
  assert.equal(partial.response.status, 200);
  assert.deepEqual(partial.json.plan.sectionConstraints, sectionConstraints);

  const read = await request(baseUrl, 'GET', '/api/issue-plans/section-plan-api');
  assert.equal(read.response.status, 200);
  assert.deepEqual(read.json.plan.sectionConstraints, sectionConstraints);

  const exported = await request(baseUrl, 'GET', '/api/issue-plans/section-plan-api/export');
  assert.equal(exported.response.status, 200);
  assert.deepEqual(exported.json.issuePlan.sectionConstraints, sectionConstraints);

  const beforeRemoval = await digestIssueCompositionProposal(read.json.plan);
  const previousVersion = read.json.plan.version as number;
  const removed = await request(baseUrl, 'PATCH', '/api/issue-plans/section-plan-api', {
    expectedVersion: previousVersion,
    sectionConstraints: [{ sectionId: 'section-a', sectionLabel: 'Dosya', sectionRole: 'dossier', orderIndex: 0, locked: false, startPageParity: 'any' }],
  });
  assert.equal(removed.response.status, 200, JSON.stringify(removed.json));
  assert.equal(removed.json.plan.version, previousVersion + 1);
  assert.notEqual(await digestIssueCompositionProposal(removed.json.plan), beforeRemoval);
  assert.deepEqual(removed.json.plan.articles[0], read.json.plan.articles[0]);

  const afterRemoval = await request(baseUrl, 'GET', '/api/issue-plans/section-plan-api');
  assert.equal(afterRemoval.response.status, 200);
  for (const field of ['lockedStartPage', 'fixedPageCount', 'minPageBudget', 'maxPageBudget']) {
    assert.equal(Object.hasOwn(afterRemoval.json.plan.sectionConstraints[0], field), false, `${field} must be absent in GET`);
    assert.equal(Object.hasOwn(removed.json.plan.sectionConstraints[0], field), false, `${field} must be absent in PATCH response`);
  }
  const exportAfterRemoval = await request(baseUrl, 'GET', '/api/issue-plans/section-plan-api/export');
  assert.equal(exportAfterRemoval.response.status, 200);
  assert.equal(Object.hasOwn(exportAfterRemoval.json.issuePlan.sectionConstraints[0], 'lockedStartPage'), false);
  assert.equal(Object.hasOwn(exportAfterRemoval.json.issuePlan.sectionConstraints[0], 'fixedPageCount'), false);
  assert.equal(Object.hasOwn(exportAfterRemoval.json.issuePlan.sectionConstraints[0], 'minPageBudget'), false);
  assert.equal(Object.hasOwn(exportAfterRemoval.json.issuePlan.sectionConstraints[0], 'maxPageBudget'), false);
  const reopened = new ProjectRepository(repositoryRoot);
  await reopened.ensureInitialized();
  for (const field of ['lockedStartPage', 'fixedPageCount', 'minPageBudget', 'maxPageBudget']) {
    assert.equal(Object.hasOwn(reopened.getIssuePlan('section-plan-api')!.sectionConstraints![0]!, field), false, `${field} must remain absent after repository restart`);
  }
  const stale = await request(baseUrl, 'PATCH', '/api/issue-plans/section-plan-api', { expectedVersion: previousVersion, issueTitle: 'Stale attempt' });
  assert.equal(stale.response.status, 409);
});

test('issue-plan API rejects unknown fields instead of silently dropping editorial data', async (t) => {
  const { baseUrl, project } = await makeContext(t);
  const created = await request(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'strict-plan-api',
    targetPageBudget: 32,
    articles: [],
    unsupportedEditorialField: 'must not disappear',
  });
  assert.equal(created.response.status, 400);

  const valid = await request(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'strict-plan-api',
    targetPageBudget: 32,
    articles: [],
    sectionConstraints: [],
  });
  assert.equal(valid.response.status, 201, JSON.stringify(valid.json));

  const patch = await request(baseUrl, 'PATCH', '/api/issue-plans/strict-plan-api', {
    expectedVersion: valid.json.plan.version,
    sectionConstraints: [],
    unsupportedEditorialField: true,
  });
  assert.equal(patch.response.status, 400);

  const malformed = await request(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'invalid-section-budget-api',
    targetPageBudget: 32,
    articles: [],
    sectionConstraints: [{ sectionId: 'bad-budget', sectionLabel: 'Dosya', maxPageBudget: 0 }],
  });
  assert.equal(malformed.response.status, 400);
});

test('issue-plan PATCH rejects stale expectedVersion without changing the saved plan', async (t) => {
  const { baseUrl, project, repository } = await makeContext(t);
  const created = await request(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'scope-plan-api',
    targetPageBudget: 32,
    articles: [],
    sectionConstraints: [],
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.json));

  const plan = repository.getIssuePlan('scope-plan-api')!;
  const version = plan.version;
  const stale = await request(baseUrl, 'PATCH', '/api/issue-plans/scope-plan-api', {
    expectedVersion: version + 1,
    sectionConstraints: [],
  });
  assert.equal(stale.response.status, 409);
  assert.equal(repository.getIssuePlan('scope-plan-api')!.version, version);
});

test('issue-plan POST rejects article identities belonging to another project', async (t) => {
  const { baseUrl, project, repository } = await makeContext(t);
  const otherProject = repository.createProject({ name: 'Other Synthetic Project', publicationTitle: 'Other Press' });
  const foreignArticle = await repository.ingestBuffer(otherProject.projectId, 'foreign.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  assert.ok(foreignArticle.article);
  const response = await request(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'cross-project-article-plan',
    targetPageBudget: 32,
    articles: [{
      articleId: foreignArticle.article!.articleId,
      position: 1,
      sectionLabel: 'Dosya',
      sectionId: 'foreign-section',
      archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
      bindingStatus: 'unassigned',
      locked: false,
      reviewRequired: true,
    }],
    sectionConstraints: [{ sectionId: 'foreign-section', sectionLabel: 'Dosya', orderIndex: 0 }],
  });
  assert.equal(response.response.status, 422);
  assert.match(String(response.json.error), /BILINMEYEN_MAKALE_REFERANSI/);
});

test('reviewed transition preview is read-only, commit is version-bound, evidence survives restart, and replay is rejected', async (t) => {
  const { baseUrl, project, repository, repositoryRoot } = await makeContext(t);
  const second = await repository.ingestBuffer(project.projectId, 'second-article.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  assert.ok(second.article);
  const sections = [
    { sectionId: 'transition-a', sectionLabel: 'A', orderIndex: 0, locked: false, startPageParity: 'any' as const },
    { sectionId: 'transition-b', sectionLabel: 'B', orderIndex: 1, locked: false, startPageParity: 'any' as const },
  ];
  const makeItem = (articleId: string, sectionId: string, sectionLabel: string, position: number) => ({
    articleId, position, sectionId, sectionLabel, archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
    estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const }, bindingStatus: 'unassigned' as const, locked: false, reviewRequired: true,
  });
  const created = await request(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId, planId: 'reviewed-transition-plan', targetPageBudget: 32,
    articles: [makeItem(second.article.articleId, 'transition-a', 'A', 1), makeItem('art-not-found', 'transition-b', 'B', 2)], sectionConstraints: sections,
  });
  assert.equal(created.response.status, 422, 'unknown article identity must be rejected before exercising transition routes');
  const firstContextArticleId = repository.getWorkspaceSnapshot(project.projectId)!.articles[0]!.articleId;
  const secondContextArticleId = second.article.articleId;
  const planPayload = { projectId: project.projectId, planId: 'reviewed-transition-plan', targetPageBudget: 32, articles: [makeItem(firstContextArticleId, 'transition-a', 'A', 1), makeItem(secondContextArticleId, 'transition-b', 'B', 2)], sectionConstraints: sections };
  const planCreate = await request(baseUrl, 'POST', '/api/issue-plans', planPayload);
  assert.equal(planCreate.response.status, 201, JSON.stringify(planCreate.json));
  let initial = repository.getIssuePlan('reviewed-transition-plan')!;
  const operation = { type: 'move-article', articleId: firstContextArticleId, sourceSectionId: 'transition-a', destinationSectionId: 'transition-b', retireEmptySource: true, unlockSectionIds: [] };
  let previewPayload = { expectedVersion: initial.version, expectedDigest: canonicalTransitionDigest(initial), operation };
  let preview = await request(baseUrl, 'POST', `/api/projects/${project.projectId}/issue-plans/reviewed-transition-plan/section-transitions/preview`, previewPayload);
  assert.equal(preview.response.status, 200, JSON.stringify(preview.json));
  assert.equal(repository.getIssuePlan(initial.planId)!.version, 1, 'preview must not mutate the stored plan');
  assert.deepEqual(preview.json.retiredSectionIds, ['transition-a']);
  const concurrentEdit = await request(baseUrl, 'PATCH', '/api/issue-plans/reviewed-transition-plan', { expectedVersion: initial.version, issueTitle: 'Changed after preview' });
  assert.equal(concurrentEdit.response.status, 200);
  const staleApply = await request(baseUrl, 'POST', `/api/projects/${project.projectId}/issue-plans/reviewed-transition-plan/section-transitions/apply`, { ...previewPayload, transitionId: 'stale-transition', reviewedPreviewDigest: preview.json.previewDigest, explicitEditorialConfirmation: true });
  assert.equal(staleApply.response.status, 409);
  assert.equal(repository.getIssuePlan(initial.planId)!.sectionTransitionHistory, undefined, 'stale apply must not append evidence');
  initial = repository.getIssuePlan('reviewed-transition-plan')!;
  previewPayload = { expectedVersion: initial.version, expectedDigest: canonicalTransitionDigest(initial), operation };
  preview = await request(baseUrl, 'POST', `/api/projects/${project.projectId}/issue-plans/reviewed-transition-plan/section-transitions/preview`, previewPayload);
  assert.equal(preview.response.status, 200);
  const transitionId = 'transition-confirmation-once';
  const applied = await request(baseUrl, 'POST', `/api/projects/${project.projectId}/issue-plans/reviewed-transition-plan/section-transitions/apply`, { ...previewPayload, transitionId, reviewedPreviewDigest: preview.json.previewDigest, explicitEditorialConfirmation: true });
  assert.equal(applied.response.status, 200, JSON.stringify(applied.json));
  assert.equal(applied.json.plan.version, initial.version + 1);
  assert.equal(applied.json.plan.status, 'proposed');
  assert.equal(applied.json.plan.nativeLayoutVerified, false);
  assert.deepEqual(applied.json.plan.sectionTransitionHistory[0].retiredSectionIds, ['transition-a']);
  const replay = await request(baseUrl, 'POST', `/api/projects/${project.projectId}/issue-plans/reviewed-transition-plan/section-transitions/apply`, { ...previewPayload, transitionId, reviewedPreviewDigest: preview.json.previewDigest, explicitEditorialConfirmation: true });
  assert.equal(replay.response.status, 409);
  const reused = await request(baseUrl, 'POST', '/api/issue-plans', { projectId: project.projectId, planId: 'reused-retired-id', targetPageBudget: 32, articles: [makeItem(firstContextArticleId, 'transition-a', 'A', 1)], sectionConstraints: [{ ...sections[0] }] });
  assert.equal(reused.response.status, 422);
  assert.match(String(reused.json.error), /RETIRED_SECTION_ID_REUSE_REJECTED/);
  const reopened = new ProjectRepository(repositoryRoot);
  await reopened.ensureInitialized();
  assert.deepEqual(reopened.getIssuePlan('reviewed-transition-plan')!.sectionTransitionHistory, applied.json.plan.sectionTransitionHistory);
  assert.equal(reopened.getIssuePlan('reviewed-transition-plan')!.sectionConstraints!.some((section) => section.sectionId === 'transition-a'), false);
});
