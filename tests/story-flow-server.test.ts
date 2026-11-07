import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { digestIssueCompositionProposal, type VersionedIssuePlan } from '../packages/contracts/src/index.ts';
import { planWholeIssue } from '../packages/issue-planner/src/index.ts';
import { analyzeStoryFlows } from '../packages/story-flow/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createAppServer } from '../server.ts';

async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function makeContext(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-story-flow-api-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = new ProjectRepository(path.join(root, 'projects'));
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Synthetic Story Flow', publicationTitle: 'Synthetic Review' });
  const importedIdml = await repository.ingestBuffer(
    project.projectId,
    'threaded-story.idml',
    await buildSyntheticIdmlBuffer('threaded-story'),
    false
  );
  assert.ok(importedIdml.idmlReport);
  const importedDocx = await repository.ingestBuffer(
    project.projectId,
    'article.docx',
    await buildSyntheticDocxBuffer('plain-article'),
    false
  );
  assert.ok(importedDocx.article);
  const story = analyzeStoryFlows(importedIdml.idmlReport).find((flow) => flow.status === 'verified-structural-chain');
  assert.ok(story);
  const projectSnapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const wholeIssue = planWholeIssue({
    planId: 'story-flow-test-plan',
    projectId: project.projectId,
    publicationId: 'story-flow-test-publication',
    issueTitle: 'Synthetic issue',
    issueNumber: '1',
    targetPageBudget: 32,
    articles: [importedDocx.article],
    version: 1,
    updatedAt: '2026-11-07T00:00:00.000Z',
    knownArticleIds: new Set([importedDocx.article.articleId]),
    knownArchetypeIds: new Set(projectSnapshot.archetypes.map((archetype) => archetype.archetypeId)),
    fallbackArchetypes: projectSnapshot.archetypes,
    inspectedIdmlByFileId: new Map([[importedIdml.file.fileId, importedIdml.idmlReport]]),
  });
  const plan: VersionedIssuePlan = {
    ...wholeIssue.plan,
    articles: wholeIssue.plan.articles.map((item) => ({
      ...item,
      targetIssueFileId: importedIdml.file.fileId,
      targetStoryId: story.storyId,
      bindingStatus: 'confirmed' as const,
    })),
  };
  repository.saveIssuePlan(plan);

  const app = await createAppServer({ projectRepository: repository, dataRoot: path.join(root, 'runtime') });
  const server = await listen(app);
  t.after(async () => new Promise<void>((resolve, reject) => server.server.close((error) => error ? reject(error) : resolve())));
  return {
    ...server,
    repository,
    project,
    idml: importedIdml.file,
    report: importedIdml.idmlReport,
    docx: importedDocx.file,
    article: importedDocx.article,
    storyId: story.storyId,
    plan,
  };
}

function continuationRequest(context: Awaited<ReturnType<typeof makeContext>>) {
  return {
    planId: context.plan.planId,
    articleId: context.article.articleId,
    idmlFileId: context.idml.fileId,
    storyId: context.storyId,
    expectedPlanVersion: context.plan.version,
    expectedIdmlSha256: context.idml.sha256,
    expectedArticleSha256: context.docx.sha256,
  };
}

async function postContinuation(context: Awaited<ReturnType<typeof makeContext>>, overrides: Record<string, unknown> = {}) {
  const body = { ...continuationRequest(context), expectedPlanDigest: await digestIssueCompositionProposal(context.plan), ...overrides };
  return fetch(`${context.baseUrl}/api/projects/${encodeURIComponent(context.project.projectId)}/story-flow/continuation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: context.baseUrl },
    body: JSON.stringify(body),
  });
}

async function postAnalysis(context: Awaited<ReturnType<typeof makeContext>>, overrides: Record<string, unknown> = {}, projectId = context.project.projectId) {
  return fetch(`${context.baseUrl}/api/projects/${encodeURIComponent(projectId)}/story-flow/analysis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: context.baseUrl },
    body: JSON.stringify({ ...continuationRequest(context), planId: context.plan.planId, ...overrides }),
  });
}

test('project Story Flow endpoint returns one current structural chain without manuscript text', async (t) => {
  const context = await makeContext(t);
  const response = await postAnalysis(context);

  assert.equal(response.status, 200);
  const payload = await response.json() as { analysis: { storyId: string; status: string; nativeLayoutVerified: false }; sourceIdmlSha256: string; planDigest: string };
  assert.equal(payload.analysis.storyId, context.storyId);
  assert.equal(payload.analysis.status, 'verified-structural-chain');
  assert.equal(payload.analysis.nativeLayoutVerified, false);
  assert.equal(payload.sourceIdmlSha256, context.idml.sha256);
  assert.equal(payload.planDigest, await digestIssueCompositionProposal(context.plan));
  assert.equal(JSON.stringify(payload).includes(context.article.segments[0]?.text ?? ''), false);
});

test('Story Flow endpoints reject file and plan identifiers mixed across projects', async (t) => {
  const context = await makeContext(t);
  const otherProject = context.repository.createProject({ name: 'Other', publicationTitle: 'Other' });
  const graph = await postAnalysis(context, {}, otherProject.projectId);
  assert.equal(graph.status, 404);

  const continuation = await fetch(`${context.baseUrl}/api/projects/${encodeURIComponent(otherProject.projectId)}/story-flow/continuation`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: context.baseUrl },
    body: JSON.stringify({ ...continuationRequest(context), expectedPlanDigest: await digestIssueCompositionProposal(context.plan) }),
  });
  assert.equal(continuation.status, 404);
});

test('analysis rejects missing or mismatched Story and article selectors without returning source data', async (t) => {
  const context = await makeContext(t);
  const missingArticle = await postAnalysis(context, { articleId: 'article-from-another-project' });
  assert.equal(missingArticle.status, 404);
  assert.equal((await missingArticle.json() as { error: string }).error, 'STORY_FLOW_ARTICLE_NOT_FOUND');

  const missingStory = await postAnalysis(context, { storyId: 'story-from-another-project' });
  assert.equal(missingStory.status, 404);
  assert.equal((await missingStory.json() as { error: string }).error, 'STORY_FLOW_STORY_NOT_FOUND');
});

test('Story Flow analysis requires a same-origin local request', async (t) => {
  const context = await makeContext(t);
  const response = await fetch(`${context.baseUrl}/api/projects/${encodeURIComponent(context.project.projectId)}/story-flow/analysis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.invalid' },
    body: JSON.stringify(continuationRequest(context)),
  });

  assert.equal(response.status, 403);
  assert.equal((await response.json() as { error: string }).error, 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');
});

test('continuation endpoint recomputes a consistent schedule and returns read-only hypothetical alternatives', async (t) => {
  const context = await makeContext(t);
  const before = context.repository.getIssuePlan(context.plan.planId);
  const response = await postContinuation(context);

  assert.equal(response.status, 200);
  const payload = await response.json() as { result: { status: string; alternatives: Array<{ kind: string; nativeVerificationRequired: boolean }>; nativeLayoutVerified: false; diagnostics: unknown[] } };
  assert.equal(payload.result.status, 'proposed', JSON.stringify(payload.result.diagnostics));
  assert.equal(payload.result.nativeLayoutVerified, false);
  assert.deepEqual(payload.result.alternatives.map((item) => item.kind), [
    'preserve-existing-threading',
    'review-required-continuation-page',
  ]);
  assert.equal(payload.result.alternatives[1].nativeVerificationRequired, true);
  assert.deepEqual(context.repository.getIssuePlan(context.plan.planId), before);
  assert.deepEqual(context.repository.getWorkspaceSnapshot(context.project.projectId)?.issueCompositions, []);
});

test('continuation endpoint rejects stale plan and source preconditions', async (t) => {
  const context = await makeContext(t);
  const stalePlan = await postContinuation(context, { expectedPlanVersion: context.plan.version + 1 });
  assert.equal(stalePlan.status, 409);
  const staleDigest = await postContinuation(context, { expectedPlanDigest: 'f'.repeat(64) });
  assert.equal(staleDigest.status, 409);
  const staleSource = await postContinuation(context, { expectedIdmlSha256: 'a'.repeat(64) });
  assert.equal(staleSource.status, 409);
});

test('continuation endpoint exposes refusal diagnostics for an unconfirmed Story binding', async (t) => {
  const context = await makeContext(t);
  const current = context.repository.getIssuePlan(context.plan.planId)!;
  const unconfirmed = {
    ...current,
    version: current.version + 1,
    articles: current.articles.map((item) => ({ ...item, bindingStatus: 'inferred' as const })),
  };
  context.repository.saveIssuePlan(unconfirmed);
  const response = await postContinuation({ ...context, plan: unconfirmed }, { expectedPlanVersion: unconfirmed.version });

  assert.equal(response.status, 200);
  const payload = await response.json() as { result: { status: string; alternatives: unknown[]; diagnostics: Array<{ code: string }> } };
  assert.equal(payload.result.status, 'refused');
  assert.deepEqual(payload.result.alternatives, []);
  assert.ok(payload.result.diagnostics.some((diagnostic) => diagnostic.code === 'unconfirmed-story-binding'));
});

test('continuation endpoint refuses when recomputed schedule ranges do not match the current plan', async (t) => {
  const context = await makeContext(t);
  const current = context.repository.getIssuePlan(context.plan.planId)!;
  const inconsistent = {
    ...current,
    version: current.version + 1,
    articles: current.articles.map((item) => ({ ...item, estimatedPages: { ...item.estimatedPages, max: item.estimatedPages.max + 2 } })),
  };
  context.repository.saveIssuePlan(inconsistent);
  const response = await postContinuation({ ...context, plan: inconsistent }, { expectedPlanVersion: inconsistent.version });

  assert.equal(response.status, 200);
  const payload = await response.json() as { result: { status: string; alternatives: unknown[]; diagnostics: Array<{ code: string }> } };
  assert.equal(payload.result.status, 'refused');
  assert.deepEqual(payload.result.alternatives, []);
  assert.ok(payload.result.diagnostics.some((diagnostic) => diagnostic.code === 'whole-issue-schedule-mismatch'));
});

test('Story Flow analysis rejects stale report identity instead of serving it as current', async (t) => {
  const context = await makeContext(t);
  context.report.sha256 = 'a'.repeat(64);
  const response = await postAnalysis(context);

  assert.equal(response.status, 409);
});
