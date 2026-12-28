import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { digestIssueCompositionProposal, WholeIssueScheduleSnapshotSchema, type VersionedIssuePlan } from '../packages/contracts/src/index.ts';
import { applyIssuePlanUpdate, estimateHeuristicPageRange, planWholeIssue } from '../packages/issue-planner/src/index.ts';
import { analyzeStoryFlows } from '../packages/story-flow/src/index.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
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
  const repository = await createLeasedTestProjectRepository(root);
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
    localToken: String(app.locals.localApiToken),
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
    headers: { 'Content-Type': 'application/json', Origin: context.baseUrl, 'X-FolioWeave-Local-Token': context.localToken },
    body: JSON.stringify(body),
  });
}

async function postAnalysis(context: Awaited<ReturnType<typeof makeContext>>, overrides: Record<string, unknown> = {}, projectId = context.project.projectId) {
  return fetch(`${context.baseUrl}/api/projects/${encodeURIComponent(projectId)}/story-flow/analysis`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: context.baseUrl, 'X-FolioWeave-Local-Token': context.localToken },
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
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: context.baseUrl, 'X-FolioWeave-Local-Token': context.localToken },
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

test('removing an optional section constraint invalidates a prior Story Flow continuation digest', async (t) => {
  const context = await makeContext(t);
  const current = context.repository.getIssuePlan(context.plan.planId)!;
  const sectionId = 'section-continuation-digest';
  const constraint = {
    sectionId,
    sectionLabel: 'Features',
    orderIndex: 0,
    locked: false,
    startPageParity: 'any' as const,
    lockedStartPage: 17,
    fixedPageCount: 4,
    minPageBudget: 2,
    maxPageBudget: 6,
  };
  const { plan: withConstraint } = applyIssuePlanUpdate(current, current.version, {
    articles: current.articles.map((item) => ({ ...item, sectionId, sectionLabel: 'Features' })),
    sectionConstraints: [constraint],
  }, context.repository.getValidationContextForProject(context.project.projectId));
  context.repository.saveIssuePlan(withConstraint);
  const { lockedStartPage: _lockedStartPage, ...withoutLockedStart } = constraint;
  const { fixedPageCount: _fixedPageCount, minPageBudget: _minPageBudget, maxPageBudget: _maxPageBudget, ...withoutNumericConstraints } = withoutLockedStart;
  const { plan: removedConstraint } = applyIssuePlanUpdate(withConstraint, withConstraint.version, {
    sectionConstraints: [withoutNumericConstraints],
  }, context.repository.getValidationContextForProject(context.project.projectId));
  context.repository.saveIssuePlan(removedConstraint);

  const response = await postContinuation({ ...context, plan: withConstraint }, {
    expectedPlanVersion: removedConstraint.version,
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: 'STORY_FLOW_PLAN_DIGEST_STALE' });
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

test('continuation uses persisted stable section constraints and refuses an infeasible saved budget', async (t) => {
  const context = await makeContext(t);
  const current = context.repository.getIssuePlan(context.plan.planId)!;
  const sectionId = 'persisted-section-identity';
  const constrained = {
    ...current,
    version: current.version + 1,
    sectionConstraints: [{
      sectionId,
      sectionLabel: 'Düzenlenmiş Editorya',
      sectionRole: 'essay' as const,
      orderIndex: 0,
      maxPageBudget: 1,
    }],
    articles: current.articles.map((item) => ({
      ...item,
      sectionId,
      sectionLabel: 'Düzenlenmiş Editorya',
    })),
  };
  context.repository.saveIssuePlan(constrained);
  const response = await postContinuation({ ...context, plan: constrained }, { expectedPlanVersion: constrained.version });

  assert.equal(response.status, 200);
  const payload = await response.json() as { result: { status: string; alternatives: unknown[]; diagnostics: Array<{ code: string }> } };
  assert.equal(payload.result.status, 'refused');
  assert.deepEqual(payload.result.alternatives, []);
  assert.ok(payload.result.diagnostics.some((diagnostic) => diagnostic.code === 'optimizer-infeasible'));
});

test('continuation preserves a persisted section ID and safe rename in the recomputed schedule', async (t) => {
  const context = await makeContext(t);
  const current = context.repository.getIssuePlan(context.plan.planId)!;
  const sectionId = 'stable-editorial-section';
  const renamed = {
    ...current,
    version: current.version + 1,
    sectionConstraints: [{
      sectionId,
      sectionLabel: 'Yeni Editorya Adı',
      sectionRole: 'poetry' as const,
      orderIndex: 0,
      maxPageBudget: 20,
    }],
    articles: current.articles.map((item) => ({ ...item, sectionId, sectionLabel: 'Yeni Editorya Adı' })),
  };
  context.repository.saveIssuePlan(renamed);
  const response = await postContinuation({ ...context, plan: renamed }, { expectedPlanVersion: renamed.version });

  assert.equal(response.status, 200, await response.clone().text());
  const payload = await response.json() as { result: { status: string; diagnostics: Array<{ code: string }> } };
  assert.equal(payload.result.status, 'proposed', JSON.stringify(payload.result.diagnostics));
});

test('Story Flow keeps unrelated articles unconstrained beside persisted section memberships', async (t) => {
  const context = await makeContext(t);
  const imported = await context.repository.ingestBuffer(
    context.project.projectId,
    'unconstrained-article.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false,
  );
  assert.ok(imported.article);
  const snapshot = context.repository.getWorkspaceSnapshot(context.project.projectId)!;
  const sectionId = 'one-explicitly-constrained-section';
  const sectionConstraints = [{
    sectionId,
    sectionLabel: 'Constrained feature',
    sectionRole: 'poetry' as const,
    orderIndex: 0,
    maxPageBudget: 20,
  }];
  const scheduled = planWholeIssue({
    planId: context.plan.planId,
    projectId: context.project.projectId,
    publicationId: context.plan.publicationId,
    issueTitle: context.plan.issueTitle,
    issueNumber: context.plan.issueNumber,
    targetPageBudget: context.plan.targetPageBudget,
    articles: [context.article, imported.article],
    sectionIdByArticleId: new Map([[context.article.articleId, sectionId]]),
    sectionConstraints,
    knownArticleIds: new Set(snapshot.articles.map((article) => article.articleId)),
    knownArchetypeIds: new Set(snapshot.archetypes.map((archetype) => archetype.archetypeId)),
    fallbackArchetypes: snapshot.archetypes,
  });
  const plan = {
    ...scheduled.plan,
    version: context.plan.version + 1,
    updatedAt: new Date().toISOString(),
    articles: scheduled.plan.articles.map((item) => item.articleId === context.article.articleId
      ? { ...item, targetIssueFileId: context.idml.fileId, targetStoryId: context.storyId, bindingStatus: 'confirmed' as const }
      : item),
  };
  context.repository.saveIssuePlan(plan);
  const response = await postContinuation({ ...context, plan }, { expectedPlanVersion: plan.version });

  assert.equal(response.status, 200, await response.clone().text());
  const payload = await response.json() as { result: { status: string; diagnostics: Array<{ code: string }> } };
  assert.equal(payload.result.status, 'proposed', JSON.stringify(payload.result.diagnostics));
});

test('Story Flow analysis rejects stale report identity instead of serving it as current', async (t) => {
  const context = await makeContext(t);
  context.report.sha256 = 'a'.repeat(64);
  const response = await postAnalysis(context);

  assert.equal(response.status, 409);
});

test('UI-edited plan saves a digest-bound WholeIssueScheduleSnapshot and succeeds in Story Flow continuation', async (t) => {
  const context = await makeContext(t);
  const secondDocx = await context.repository.ingestBuffer(
    context.project.projectId,
    'second-article.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false,
  );
  assert.ok(secondDocx.article);
  const snapshot = context.repository.getWorkspaceSnapshot(context.project.projectId)!;
  const pickedArchetype = snapshot.archetypes[0];
  assert.ok(pickedArchetype);

  // Simulate IssuePlannerView authoring: unlocked manual order (second article first),
  // single-element archetypeCandidates, custom Turkish sectionLabels, estimateHeuristicPageRange,
  // and no persisted sectionConstraints.
  const patchResponse = await fetch(`${context.baseUrl}/api/issue-plans/${encodeURIComponent(context.plan.planId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: context.baseUrl, 'X-FolioWeave-Local-Token': context.localToken },
    body: JSON.stringify({
      expectedVersion: context.plan.version,
      issueTitle: 'Düzenlenmiş Sayı Planı',
      issueNumber: '2',
      targetPageBudget: 32,
      articles: [
        {
          articleId: secondDocx.article.articleId,
          position: 1,
          sectionLabel: 'Özel Dosya — İnceleme',
          archetypeCandidates: [pickedArchetype.archetypeId],
          estimatedPages: estimateHeuristicPageRange(secondDocx.article, pickedArchetype),
          targetIssueFileId: null,
          targetStoryId: null,
          bindingStatus: 'unassigned',
          locked: false,
          reviewRequired: true,
        },
        {
          articleId: context.article.articleId,
          position: 2,
          sectionLabel: 'Deneme & İnceleme',
          archetypeCandidates: [pickedArchetype.archetypeId],
          estimatedPages: estimateHeuristicPageRange(context.article, pickedArchetype),
          targetIssueFileId: context.idml.fileId,
          targetStoryId: context.storyId,
          bindingStatus: 'confirmed',
          locked: false,
          reviewRequired: false,
        },
      ],
    }),
  });
  assert.equal(patchResponse.status, 200, await patchResponse.clone().text());
  const patched = (await patchResponse.json() as { plan: VersionedIssuePlan }).plan;

  const persistedSnapshot = context.repository.getIssuePlanScheduleSnapshot(patched.planId);
  assert.ok(persistedSnapshot, 'Saving an edited plan must persist a WholeIssueScheduleSnapshot');
  WholeIssueScheduleSnapshotSchema.parse(persistedSnapshot);
  assert.equal(persistedSnapshot.planId, patched.planId);
  assert.equal(persistedSnapshot.planVersion, patched.version);
  assert.equal(persistedSnapshot.planDigest, await digestIssueCompositionProposal(patched));
  assert.equal(persistedSnapshot.articleSourceSha256ByArticleId[context.article.articleId], context.docx.sha256);
  assert.equal(persistedSnapshot.articleSourceSha256ByArticleId[secondDocx.article.articleId], secondDocx.file.sha256);
  assert.equal(persistedSnapshot.idmlSourceSha256ByFileId[context.idml.fileId], context.idml.sha256);
  assert.deepEqual(
    persistedSnapshot.placements.map((placement) => placement.articleId),
    [secondDocx.article.articleId, context.article.articleId],
  );

  const continuationResponse = await postContinuation({ ...context, plan: patched }, { expectedPlanVersion: patched.version });
  assert.equal(continuationResponse.status, 200, await continuationResponse.clone().text());
  const payload = await continuationResponse.json() as {
    result: { status: string; alternatives: Array<{ kind: string; budgetImpact: { pageDelta: number } }>; diagnostics: unknown[] };
  };
  assert.equal(payload.result.status, 'proposed', JSON.stringify(payload.result.diagnostics));
  assert.deepEqual(payload.result.alternatives.map((item) => item.kind), [
    'preserve-existing-threading',
    'review-required-continuation-page',
  ]);
  assert.equal(payload.result.alternatives[1].budgetImpact.pageDelta, 1);
});

test('Story Flow continuation rejects stale snapshot digest and corrupted snapshot placements, and falls back read-only for legacy plans', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-story-flow-snapshot-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repo1 = await createLeasedTestProjectRepository(root);
  await repo1.ensureInitialized();
  const project = repo1.createProject({ name: 'Snapshot Integrity', publicationTitle: 'Integrity Review' });
  const importedIdml = await repo1.ingestBuffer(project.projectId, 'threaded-story.idml', await buildSyntheticIdmlBuffer('threaded-story'), false);
  const importedDocx = await repo1.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  assert.ok(importedIdml.idmlReport && importedDocx.article);
  const story = analyzeStoryFlows(importedIdml.idmlReport).find((flow) => flow.status === 'verified-structural-chain');
  assert.ok(story);
  const snap1 = repo1.getWorkspaceSnapshot(project.projectId)!;
  const pickedArch = snap1.archetypes[0];
  assert.ok(pickedArch);
  const plan: VersionedIssuePlan = {
    ...snap1.issuePlans[0],
    version: snap1.issuePlans[0].version + 1,
    updatedAt: new Date().toISOString(),
    targetPageBudget: 32,
    articles: [
      {
        articleId: importedDocx.article.articleId,
        position: 1,
        sectionLabel: 'Deneme & İnceleme',
        archetypeCandidates: [pickedArch.archetypeId],
        estimatedPages: estimateHeuristicPageRange(importedDocx.article, pickedArch),
        targetIssueFileId: importedIdml.file.fileId,
        targetStoryId: story.storyId,
        bindingStatus: 'confirmed',
        locked: false,
        reviewRequired: false,
      },
    ],
  };
  repo1.saveIssuePlan(plan);
  await releaseLeasedTestProjectRepository(repo1);

  const manifestPath = path.join(root, 'projects-v1', 'workspace-v1.json');
  const originalManifestRaw = await readFile(manifestPath, 'utf8');

  async function runContinuationAgainstManifest(mutateManifest: (manifest: Record<string, unknown>) => void) {
    const mutated = JSON.parse(originalManifestRaw) as Record<string, unknown>;
    mutateManifest(mutated);
    await writeFile(manifestPath, JSON.stringify(mutated), { encoding: 'utf8', mode: 0o600 });
    const repo = await createLeasedTestProjectRepository(root);
    await repo.ensureInitialized();
    const app = await createAppServer({ projectRepository: repo, dataRoot: path.join(root, `runtime-${crypto.randomUUID().slice(0, 8)}`) });
    const server = await listen(app);
    try {
      const response = await fetch(`${server.baseUrl}/api/projects/${encodeURIComponent(project.projectId)}/story-flow/continuation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: server.baseUrl,
          'X-FolioWeave-Local-Token': String(app.locals.localApiToken),
        },
        body: JSON.stringify({
          planId: plan.planId,
          articleId: importedDocx.article!.articleId,
          idmlFileId: importedIdml.file.fileId,
          storyId: story!.storyId,
          expectedPlanVersion: plan.version,
          expectedPlanDigest: await digestIssueCompositionProposal(plan),
          expectedIdmlSha256: importedIdml.file.sha256,
          expectedArticleSha256: importedDocx.file.sha256,
        }),
      });
      const payload = await response.json() as { result: { status: string; diagnostics: Array<{ code: string }> } };
      const persistedAfter = repo.getIssuePlanScheduleSnapshot(plan.planId);
      return { status: response.status, payload, persistedAfter };
    } finally {
      await new Promise<void>((resolve, reject) => server.server.close((err) => err ? reject(err) : resolve()));
      await releaseLeasedTestProjectRepository(repo);
    }
  }

  // 1. Stale planDigest in persisted snapshot -> refused with whole-issue-schedule-mismatch
  const staleDigestRun = await runContinuationAgainstManifest((manifest) => {
    const snapshots = manifest.issuePlanScheduleSnapshots as Array<[string, Record<string, unknown>]>;
    snapshots[0][1].planDigest = 'f'.repeat(64);
  });
  assert.equal(staleDigestRun.status, 200);
  assert.equal(staleDigestRun.payload.result.status, 'refused');
  assert.ok(staleDigestRun.payload.result.diagnostics.some((d) => d.code === 'whole-issue-schedule-mismatch'));

  // 2. Corrupted placement range in persisted snapshot (with matching digest) -> refused by scheduleConsistencyIssues
  const corruptedPlacementRun = await runContinuationAgainstManifest((manifest) => {
    const snapshots = manifest.issuePlanScheduleSnapshots as Array<[string, { placements: Array<{ endPageMax: number }> }]>;
    snapshots[0][1].placements[0].endPageMax += 1;
  });
  assert.equal(corruptedPlacementRun.status, 200);
  assert.equal(corruptedPlacementRun.payload.result.status, 'refused');
  assert.ok(corruptedPlacementRun.payload.result.diagnostics.some((d) => d.code === 'whole-issue-schedule-mismatch'));

  // 3. Legacy workspace without issuePlanScheduleSnapshots -> loads cleanly & falls back read-only without mutating storage
  const legacyRun = await runContinuationAgainstManifest((manifest) => {
    delete manifest.issuePlanScheduleSnapshots;
  });
  assert.equal(legacyRun.status, 200);
  assert.equal(legacyRun.payload.result.status, 'proposed', JSON.stringify(legacyRun.payload.result.diagnostics));
  assert.equal(legacyRun.persistedAfter, undefined, 'Legacy fallback must not mutate persisted storage');
});
