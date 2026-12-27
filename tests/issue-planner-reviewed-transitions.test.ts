import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  digestIssueCompositionProposal,
  ReviewedSectionTransitionSchema,
  SCHEMA_VERSION,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import {
  applyIssuePlanUpdate,
  UNASSIGNED_ARCHETYPE_ID,
  type IssuePlanValidationContext,
} from '../packages/issue-planner/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
} from '../src/server/writer-authority.ts';
import {
  IssuePlanOptimizePreviewError,
  MAX_OPTIMIZE_PREVIEW_ARTICLES,
  previewIssuePlanOptimization,
} from '../src/server/issue-plan-optimizer-preview.ts';
import { createAppServer } from '../server.ts';

const unitContext: IssuePlanValidationContext = {
  knownArticleIds: new Set(['article-a', 'article-b', 'article-c']),
  knownArchetypeIds: new Set(['arch-standard']),
  inspectedIdmlByFileId: new Map(),
};

function makeTwoSectionPlan(options: {
  status?: VersionedIssuePlan['status'];
  lockSectionA?: boolean;
  lockSectionB?: boolean;
} = {}): VersionedIssuePlan {
  const { status = 'proposed', lockSectionA = false, lockSectionB = false } = options;
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-reviewed-transition-test',
    projectId: 'project-synthetic',
    publicationId: 'publication-synthetic',
    issueTitle: 'Synthetic Reviewed Transition Issue',
    issueNumber: '12',
    version: 1,
    updatedAt: '2026-11-07T00:00:00.000Z',
    status,
    targetPageBudget: 32,
    articles: [
      {
        articleId: 'article-a',
        position: 1,
        sectionLabel: 'Dosya',
        sectionId: 'section-a',
        archetypeCandidates: ['arch-standard'],
        estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
      {
        articleId: 'article-b',
        position: 2,
        sectionLabel: 'Dosya',
        sectionId: 'section-a',
        archetypeCandidates: ['arch-standard'],
        estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
      {
        articleId: 'article-c',
        position: 3,
        sectionLabel: 'Söyleşi',
        sectionId: 'section-b',
        archetypeCandidates: ['arch-standard'],
        estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
    ],
    sectionConstraints: [
      {
        sectionId: 'section-a',
        sectionLabel: 'Dosya',
        orderIndex: 0,
        locked: lockSectionA,
        startPageParity: 'recto',
      },
      {
        sectionId: 'section-b',
        sectionLabel: 'Söyleşi',
        orderIndex: 1,
        locked: lockSectionB,
        startPageParity: 'any',
      },
    ],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: true,
  };
}

test('ReviewedSectionTransitionSchema rejects empty reason, unconfirmed flag, duplicate IDs, and unknown fields', () => {
  assert.equal(
    ReviewedSectionTransitionSchema.safeParse({
      transitionType: 'remove-section',
      affectedSectionIds: ['section-a'],
      reason: '   ',
      confirmed: true,
    }).success,
    false
  );
  assert.equal(
    ReviewedSectionTransitionSchema.safeParse({
      transitionType: 'remove-section',
      affectedSectionIds: ['section-a'],
      reason: 'Valid reason',
      confirmed: false,
    }).success,
    false
  );
  assert.equal(
    ReviewedSectionTransitionSchema.safeParse({
      transitionType: 'reassign-membership',
      affectedSectionIds: ['section-a', 'section-a'],
      reason: 'Valid reason',
      confirmed: true,
    }).success,
    false
  );
  assert.equal(
    ReviewedSectionTransitionSchema.safeParse({
      transitionType: 'reassign-membership',
      affectedSectionIds: ['section-a'],
      reason: 'Valid reason',
      confirmed: true,
      extraField: 'nope',
    }).success,
    false
  );
});

test('applyIssuePlanUpdate allows unlocked persisted membership reassignment only with exact reviewedTransition and demotes approved status', async () => {
  const existing = makeTwoSectionPlan({ status: 'approved' });
  const movedArticles = existing.articles.map((article) =>
    article.articleId === 'article-b'
      ? { ...article, sectionId: 'section-b', sectionLabel: 'Söyleşi' }
      : article
  );

  // Mismatched affectedSectionIds (missing section-b) must fail
  assert.throws(
    () =>
      applyIssuePlanUpdate(
        existing,
        1,
        {
          articles: movedArticles,
          sectionConstraints: existing.sectionConstraints,
          reviewedTransition: {
            transitionType: 'reassign-membership',
            affectedSectionIds: ['section-a'],
            reason: 'Move article-b to Söyleşi',
            confirmed: true,
          },
        },
        unitContext
      ),
    /REVIEWED_TRANSITION_AFFECTED_SECTIONS_MISMATCH/
  );

  // Wrong transitionType must fail
  assert.throws(
    () =>
      applyIssuePlanUpdate(
        existing,
        1,
        {
          articles: movedArticles,
          sectionConstraints: existing.sectionConstraints,
          reviewedTransition: {
            transitionType: 'remove-section',
            affectedSectionIds: ['section-a', 'section-b'],
            reason: 'Move article-b to Söyleşi',
            confirmed: true,
          },
        },
        unitContext
      ),
    /REVIEWED_TRANSITION_TYPE_MISMATCH/
  );

  // Trying to preserve approved status must fail
  assert.throws(
    () =>
      applyIssuePlanUpdate(
        existing,
        1,
        {
          status: 'approved',
          articles: movedArticles,
          sectionConstraints: existing.sectionConstraints,
          reviewedTransition: {
            transitionType: 'reassign-membership',
            affectedSectionIds: ['section-a', 'section-b'],
            reason: 'Move article-b to Söyleşi',
            confirmed: true,
          },
        },
        unitContext
      ),
    /APPROVAL_CANNOT_SURVIVE_CONSTRAINT_CHANGE/
  );

  // Valid reviewed transition succeeds and demotes approved -> proposed
  const result = applyIssuePlanUpdate(
    existing,
    1,
    {
      articles: movedArticles,
      sectionConstraints: existing.sectionConstraints,
      reviewedTransition: {
        transitionType: 'reassign-membership',
        affectedSectionIds: ['section-b', 'section-a'],
        reason: '  Editoryal akış değişikliği  ',
        confirmed: true,
      },
    },
    unitContext
  );

  assert.equal(result.plan.version, 2);
  assert.equal(result.plan.status, 'proposed');
  assert.equal(result.plan.nativeLayoutVerified, false);
  assert.deepEqual(result.reviewedTransition, {
    transitionType: 'reassign-membership',
    affectedSectionIds: ['section-a', 'section-b'],
    reason: 'Editoryal akış değişikliği',
    confirmed: true,
  });
  assert.equal('reviewedTransition' in result.plan, false);
  const digest = await digestIssueCompositionProposal(result.plan);
  assert.match(digest, /^[a-f0-9]{64}$/);
});

test('applyIssuePlanUpdate enforces LOCKED_SECTION_MUST_BE_UNLOCKED_BEFORE_EDIT even when reviewedTransition is supplied', () => {
  const lockedPlan = makeTwoSectionPlan({ lockSectionB: true });
  const unassignedC = lockedPlan.articles.map((article) => {
    if (article.articleId !== 'article-c') return article;
    const { sectionId: _removed, ...rest } = article;
    return { ...rest, sectionLabel: 'Genel' };
  });

  // Removing a locked section with reviewedTransition must still be rejected
  assert.throws(
    () =>
      applyIssuePlanUpdate(
        lockedPlan,
        1,
        {
          articles: unassignedC,
          sectionConstraints: [lockedPlan.sectionConstraints![0]],
          reviewedTransition: {
            transitionType: 'remove-section',
            affectedSectionIds: ['section-b'],
            reason: 'Retire Söyleşi',
            confirmed: true,
          },
        },
        unitContext
      ),
    /LOCKED_SECTION_MUST_BE_UNLOCKED_BEFORE_EDIT:section-b/
  );

  // Spurious reviewedTransition with no persisted change must be rejected
  const unlockedPlan = makeTwoSectionPlan();
  assert.throws(
    () =>
      applyIssuePlanUpdate(
        unlockedPlan,
        1,
        {
          issueTitle: 'Title only',
          reviewedTransition: {
            transitionType: 'remove-section',
            affectedSectionIds: ['section-a'],
            reason: 'Spurious',
            confirmed: true,
          },
        },
        unitContext
      ),
    /REVIEWED_TRANSITION_NO_PERSISTED_CHANGE/
  );
});

async function makeApiContext(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-reviewed-transitions-api-'));
  let lease: Awaited<ReturnType<typeof acquireProjectWriterLease>> | undefined;
  let server: Server | undefined;
  t.after(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => server!.close((error) => (error ? reject(error) : resolve())));
    }
    if (lease) await lease.release();
    await rm(root, { recursive: true, force: true });
  });
  const repositoryRoot = path.join(root, 'projects-v1');
  lease = await acquireProjectWriterLease(root, { createRoot: false, adjustRootPermissions: false });
  const repository = new ProjectRepository(repositoryRoot);
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Reviewed Transitions API', publicationTitle: 'Synthetic Press' });
  const idml = await repository.ingestBuffer(project.projectId, 'layout.idml', await buildSyntheticIdmlBuffer('threaded-story'), false);
  const docx1 = await repository.ingestBuffer(project.projectId, 'art1.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const docx2 = await repository.ingestBuffer(project.projectId, 'art2.docx', await buildSyntheticDocxBuffer('complex-article'), false);
  assert.ok(idml.idmlReport && docx1.article && docx2.article);
  const app = await createAppServer({ projectRepository: repository, dataRoot: path.join(root, 'runtime') });
  server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const localToken = String(app.locals.localApiToken);
  tokensByBaseUrl.set(baseUrl, localToken);
  t.after(() => tokensByBaseUrl.delete(baseUrl));
  return {
    baseUrl,
    project,
    repository,
    repositoryRoot,
    idml,
    article1: docx1.article,
    article2: docx2.article,
  };
}

const tokensByBaseUrl = new Map<string, string>();

async function apiRequest(baseUrl: string, method: 'POST' | 'PATCH' | 'GET', route: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': tokensByBaseUrl.get(baseUrl) ?? '' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { response, json: (await response.json()) as Record<string, any> };
}

test('POST /api/projects/:id/issue-plans/optimize-preview returns deterministic schedule and budget diagnostics without persisting', async (t) => {
  const { baseUrl, project, repository, article1, article2 } = await makeApiContext(t);
  const created = await apiRequest(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'optimize-preview-plan',
    issueTitle: 'Preview Issue',
    issueNumber: '7',
    targetPageBudget: 16,
    articles: [
      {
        articleId: article1.articleId,
        position: 1,
        sectionLabel: 'Dosya',
        sectionId: 'sec-dosya',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
      {
        articleId: article2.articleId,
        position: 2,
        sectionLabel: 'Söyleşi',
        sectionId: 'sec-soylesi',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 2, max: 4, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
    ],
    sectionConstraints: [
      { sectionId: 'sec-dosya', sectionLabel: 'Dosya', orderIndex: 0, locked: false, startPageParity: 'recto' },
      { sectionId: 'sec-soylesi', sectionLabel: 'Söyleşi', orderIndex: 1, locked: false, startPageParity: 'verso' },
    ],
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.json));
  const versionBefore = repository.getIssuePlan('optimize-preview-plan')!.version;

  const previewPayload = {
    planId: 'optimize-preview-plan',
    expectedVersion: versionBefore,
    issueTitle: 'Preview Issue (Unsaved Draft)',
    issueNumber: '7',
    targetPageBudget: 16,
    articles: created.json.plan.articles,
    sectionConstraints: created.json.plan.sectionConstraints,
  };

  const first = await apiRequest(baseUrl, 'POST', `/api/projects/${project.projectId}/issue-plans/optimize-preview`, previewPayload);
  const second = await apiRequest(baseUrl, 'POST', `/api/projects/${project.projectId}/issue-plans/optimize-preview`, previewPayload);

  assert.equal(first.response.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.dryRun, true);
  assert.equal(first.json.evidenceClassification, 'heuristic-unmeasured');
  assert.equal(first.json.nativeLayoutVerified, false);
  assert.equal(first.json.budgetReport.evidenceClassification, 'heuristic-unmeasured');
  assert.equal(first.json.budgetReport.nativeLayoutVerified, false);
  assert.equal(first.json.placements.length, 2);
  assert.equal(typeof first.json.budgetReport.totalParityPaddingPages, 'number');
  assert.deepEqual(first.json, second.json);

  // Verify read-only: plan version and title were NOT mutated
  const afterPlan = repository.getIssuePlan('optimize-preview-plan')!;
  assert.equal(afterPlan.version, versionBefore);
  assert.equal(afterPlan.issueTitle, 'Preview Issue');

  // Stale expectedVersion returns 409
  const stale = await apiRequest(baseUrl, 'POST', `/api/projects/${project.projectId}/issue-plans/optimize-preview`, {
    ...previewPayload,
    expectedVersion: versionBefore + 5,
  });
  assert.equal(stale.response.status, 409);
});

test('PATCH /api/issue-plans/:id records reviewedTransition audit history across restarts without altering plan authority digests', async (t) => {
  const { baseUrl, project, repositoryRoot, article1, article2 } = await makeApiContext(t);
  const created = await apiRequest(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'reviewed-transition-api-plan',
    issueTitle: 'Transition Issue',
    issueNumber: '8',
    targetPageBudget: 24,
    articles: [
      {
        articleId: article1.articleId,
        position: 1,
        sectionLabel: 'Dosya',
        sectionId: 'sec-a',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
      {
        articleId: article2.articleId,
        position: 2,
        sectionLabel: 'Söyleşi',
        sectionId: 'sec-b',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
    ],
    sectionConstraints: [
      { sectionId: 'sec-a', sectionLabel: 'Dosya', orderIndex: 0, locked: false, startPageParity: 'any' },
      { sectionId: 'sec-b', sectionLabel: 'Söyleşi', orderIndex: 1, locked: true, startPageParity: 'any' },
    ],
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.json));

  // Approve plan first (no section change)
  const approved = await apiRequest(baseUrl, 'PATCH', '/api/issue-plans/reviewed-transition-api-plan', {
    expectedVersion: created.json.plan.version,
    status: 'approved',
  });
  assert.equal(approved.response.status, 200);
  assert.equal(approved.json.plan.status, 'approved');

  // Attempt to remove locked sec-b with reviewedTransition -> 422 LOCKED_SECTION_MUST_BE_UNLOCKED_BEFORE_EDIT
  const mergedArticles = approved.json.plan.articles.map((item: Record<string, any>) => ({
    ...item,
    sectionId: 'sec-a',
    sectionLabel: 'Dosya',
  }));
  const lockedRemoval = await apiRequest(baseUrl, 'PATCH', '/api/issue-plans/reviewed-transition-api-plan', {
    expectedVersion: approved.json.plan.version,
    articles: mergedArticles,
    sectionConstraints: [approved.json.plan.sectionConstraints[0]],
    reviewedTransition: {
      transitionType: 'remove-section',
      affectedSectionIds: ['sec-a', 'sec-b'],
      reason: 'Merge Söyleşi into Dosya',
      confirmed: true,
    },
  });
  assert.equal(lockedRemoval.response.status, 422);
  assert.match(String(lockedRemoval.json.error), /LOCKED_SECTION_MUST_BE_UNLOCKED_BEFORE_EDIT/);

  // Unlock sec-b first
  const unlocked = await apiRequest(baseUrl, 'PATCH', '/api/issue-plans/reviewed-transition-api-plan', {
    expectedVersion: approved.json.plan.version,
    sectionConstraints: [
      approved.json.plan.sectionConstraints[0],
      { ...approved.json.plan.sectionConstraints[1], locked: false },
    ],
  });
  assert.equal(unlocked.response.status, 200);
  assert.equal(unlocked.json.plan.status, 'proposed');

  // Re-approve to verify reviewedTransition demotes approved -> proposed
  const reapproved = await apiRequest(baseUrl, 'PATCH', '/api/issue-plans/reviewed-transition-api-plan', {
    expectedVersion: unlocked.json.plan.version,
    status: 'approved',
  });
  assert.equal(reapproved.response.status, 200);
  assert.equal(reapproved.json.plan.status, 'approved');

  // Now perform reviewed section removal merging article2 into sec-a
  const removed = await apiRequest(baseUrl, 'PATCH', '/api/issue-plans/reviewed-transition-api-plan', {
    expectedVersion: reapproved.json.plan.version,
    articles: mergedArticles,
    sectionConstraints: [reapproved.json.plan.sectionConstraints[0]],
    reviewedTransition: {
      transitionType: 'remove-section',
      affectedSectionIds: ['sec-a', 'sec-b'],
      reason: 'Söyleşi bölümü dosya içine alındı',
      confirmed: true,
    },
  });
  assert.equal(removed.response.status, 200, JSON.stringify(removed.json));
  assert.equal(removed.json.plan.status, 'proposed');
  assert.equal(removed.json.plan.sectionConstraints.length, 1);
  assert.equal(removed.json.transitionRecord.transitionType, 'remove-section');
  assert.deepEqual(removed.json.transitionRecord.affectedSectionIds, ['sec-a', 'sec-b']);
  assert.equal(removed.json.transitionRecord.priorVersion, reapproved.json.plan.version);
  assert.equal(removed.json.transitionRecord.nextVersion, removed.json.plan.version);
  assert.equal(removed.json.transitionRecord.reason, 'Söyleşi bölümü dosya içine alındı');

  // Verify audit record does NOT live on VersionedIssuePlan (authority digest stays pure)
  assert.equal('transitionRecord' in removed.json.plan, false);
  assert.equal('reviewedTransition' in removed.json.plan, false);
  const digest = await digestIssueCompositionProposal(removed.json.plan);
  assert.match(digest, /^[a-f0-9]{64}$/);

  // Verify GET /api/issue-plans/:id/transitions and persistence across repository restart
  const transitionsRes = await apiRequest(baseUrl, 'GET', '/api/issue-plans/reviewed-transition-api-plan/transitions');
  assert.equal(transitionsRes.response.status, 200);
  assert.equal(transitionsRes.json.transitions.length, 1);
  assert.equal(transitionsRes.json.transitions[0].reason, 'Söyleşi bölümü dosya içine alındı');

  const reopened = new ProjectRepository(repositoryRoot, undefined, { accessMode: 'read-only' });
  await reopened.ensureInitialized();
  const persistedTransitions = reopened.listIssuePlanTransitions('reviewed-transition-api-plan');
  assert.equal(persistedTransitions.length, 1);
  assert.deepEqual(persistedTransitions[0], removed.json.transitionRecord);

  // Stale expectedVersion returns 409
  const stale = await apiRequest(baseUrl, 'PATCH', '/api/issue-plans/reviewed-transition-api-plan', {
    expectedVersion: reapproved.json.plan.version,
    issueTitle: 'Stale',
  });
  assert.equal(stale.response.status, 409);
});

function makeDraftArticleItem(
  articleId: string,
  position: number,
  overrides: Record<string, unknown> = {}
) {
  return {
    articleId,
    position,
    sectionLabel: 'Dosya',
    archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
    estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
    targetIssueFileId: null,
    targetStoryId: null,
    bindingStatus: 'unassigned' as const,
    locked: false,
    reviewRequired: true,
    ...overrides,
  };
}

test('POST /api/projects/:id/issue-plans/optimize-preview enforces request bounds, duplicates, section validation, and budget optimization', async (t) => {
  const { baseUrl, project, idml, article1, article2 } = await makeApiContext(t);
  const route = `/api/projects/${project.projectId}/issue-plans/optimize-preview`;

  // Unknown field -> 400
  const unknownField = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 16,
    articles: [makeDraftArticleItem(article1.articleId, 1)],
    unexpectedField: true,
  });
  assert.equal(unknownField.response.status, 400);
  assert.equal(unknownField.json.error, 'INVALID_OPTIMIZE_PREVIEW_REQUEST');

  // Empty articles -> 422
  const empty = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 16,
    articles: [],
  });
  assert.equal(empty.response.status, 422);
  assert.equal(empty.json.error, 'OPTIMIZE_PREVIEW_EMPTY_ARTICLES');

  // Over 250-article bound -> 422
  const overLimit = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 320,
    articles: Array.from({ length: MAX_OPTIMIZE_PREVIEW_ARTICLES + 1 }, (_, idx) =>
      makeDraftArticleItem(`art-overflow-${idx + 1}`, idx + 1)
    ),
  });
  assert.equal(overLimit.response.status, 422);
  assert.equal(overLimit.json.error, 'OPTIMIZE_PREVIEW_ARTICLE_LIMIT_EXCEEDED');

  // Duplicate articleId -> 422
  const duplicateArticle = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 16,
    articles: [
      makeDraftArticleItem(article1.articleId, 1),
      makeDraftArticleItem(article1.articleId, 2),
    ],
  });
  assert.equal(duplicateArticle.response.status, 422);
  assert.equal(duplicateArticle.json.error, 'DUPLICATE_ARTICLE_ID');

  // Duplicate sectionId -> 422
  const duplicateSection = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 16,
    articles: [makeDraftArticleItem(article1.articleId, 1, { sectionId: 'sec-dup' })],
    sectionConstraints: [
      { sectionId: 'sec-dup', sectionLabel: 'Dosya', orderIndex: 0, locked: false, startPageParity: 'any' },
      { sectionId: 'sec-dup', sectionLabel: 'Dosya 2', orderIndex: 1, locked: false, startPageParity: 'any' },
    ],
  });
  assert.equal(duplicateSection.response.status, 422);
  assert.equal(duplicateSection.json.error, 'DUPLICATE_SECTION_ID');

  // Unknown section membership (with sectionConstraints present) -> 422
  const unknownMembership = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 16,
    articles: [makeDraftArticleItem(article1.articleId, 1, { sectionId: 'sec-missing' })],
    sectionConstraints: [
      { sectionId: 'sec-real', sectionLabel: 'Dosya', orderIndex: 0, locked: false, startPageParity: 'any' },
    ],
  });
  assert.equal(unknownMembership.response.status, 422);
  assert.equal(unknownMembership.json.error, 'UNKNOWN_SECTION_MEMBERSHIP');

  // Unknown section membership (when sectionConstraints omitted) -> 422
  const danglingMembership = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 16,
    articles: [makeDraftArticleItem(article1.articleId, 1, { sectionId: 'sec-dangling' })],
  });
  assert.equal(danglingMembership.response.status, 422);
  assert.equal(danglingMembership.json.error, 'UNKNOWN_SECTION_MEMBERSHIP');

  // Empty section constraint -> 422
  const emptySection = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 16,
    articles: [makeDraftArticleItem(article1.articleId, 1, { sectionId: 'sec-used' })],
    sectionConstraints: [
      { sectionId: 'sec-used', sectionLabel: 'Dosya', orderIndex: 0, locked: false, startPageParity: 'any' },
      { sectionId: 'sec-empty', sectionLabel: 'Boş', orderIndex: 1, locked: false, startPageParity: 'any' },
    ],
  });
  assert.equal(emptySection.response.status, 422);
  assert.equal(emptySection.json.error, 'EMPTY_SECTION_CONSTRAINT');

  // Valid request with IDML reinspection, verso parity padding, and tight budget -> OVERSUBSCRIBED_PAGE_BUDGET
  const budgetRes = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 2,
    articles: [
      makeDraftArticleItem(article1.articleId, 1, {
        sectionId: 'sec-verso',
        sectionLabel: 'Dosya',
        targetIssueFileId: idml.file.fileId,
      }),
      makeDraftArticleItem(article2.articleId, 2, {
        sectionId: 'sec-any',
        sectionLabel: 'Söyleşi',
        targetIssueFileId: idml.file.fileId,
      }),
    ],
    sectionConstraints: [
      { sectionId: 'sec-verso', sectionLabel: 'Dosya', orderIndex: 0, locked: false, startPageParity: 'verso' },
      { sectionId: 'sec-any', sectionLabel: 'Söyleşi', orderIndex: 1, locked: false, startPageParity: 'any' },
    ],
  });
  assert.equal(budgetRes.response.status, 200, JSON.stringify(budgetRes.json));
  assert.equal(budgetRes.response.headers.get('cache-control'), 'no-store');
  assert.equal(budgetRes.json.dryRun, true);
  assert.equal(budgetRes.json.readOnlyPreview, true);
  assert.equal(budgetRes.json.humanApprovalRequired, true);
  assert.equal(budgetRes.json.evidenceClassification, 'heuristic-unmeasured');
  assert.equal(budgetRes.json.nativeLayoutVerified, false);
  assert.equal(budgetRes.json.budgetReport.totalParityPaddingPages, 1);
  assert.equal(budgetRes.json.placements[0].startPageMin, 2);
  assert.ok(
    budgetRes.json.budgetReport.diagnostics.some(
      (diag: { code: string }) => diag.code === 'OVERSUBSCRIBED_PAGE_BUDGET'
    ),
    `Expected OVERSUBSCRIBED_PAGE_BUDGET diagnostic, got ${JSON.stringify(budgetRes.json.budgetReport.diagnostics)}`
  );
});

test('POST /api/projects/:id/issue-plans/optimize-preview enforces project ownership, DOCX/IDML size & SHA-256, and stale IDML report checks', async (t) => {
  const { baseUrl, project, repository, idml, article1 } = await makeApiContext(t);
  const route = `/api/projects/${project.projectId}/issue-plans/optimize-preview`;

  // Create a second project with its own DOCX, IDML, and plan
  const otherProject = repository.createProject({ name: 'Foreign Project', publicationTitle: 'Foreign Press' });
  const foreignDocx = await repository.ingestBuffer(
    otherProject.projectId,
    'foreign.docx',
    await buildSyntheticDocxBuffer('plain-article'),
    false
  );
  const foreignIdml = await repository.ingestBuffer(
    otherProject.projectId,
    'foreign.idml',
    await buildSyntheticIdmlBuffer('threaded-story'),
    false
  );
  assert.ok(foreignDocx.article && foreignIdml.idmlReport);
  const foreignPlan = repository.getWorkspaceSnapshot(otherProject.projectId)!.issuePlans[0]!;

  // 1. Non-existent project -> 404 PROJECT_NOT_FOUND
  const missingProject = await apiRequest(baseUrl, 'POST', '/api/projects/no-such-project/issue-plans/optimize-preview', {
    targetPageBudget: 16,
    articles: [makeDraftArticleItem(article1.articleId, 1)],
  });
  assert.equal(missingProject.response.status, 404);
  assert.equal(missingProject.json.error, 'PROJECT_NOT_FOUND');

  // 2. Foreign planId -> 404 ISSUE_PLAN_NOT_FOUND
  const foreignPlanRes = await apiRequest(baseUrl, 'POST', route, {
    planId: foreignPlan.planId,
    targetPageBudget: 16,
    articles: [makeDraftArticleItem(article1.articleId, 1)],
  });
  assert.equal(foreignPlanRes.response.status, 404);
  assert.equal(foreignPlanRes.json.error, 'ISSUE_PLAN_NOT_FOUND');

  // 3. Foreign articleId -> 422 UNKNOWN_ARTICLE_ID
  const foreignArticleRes = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 16,
    articles: [makeDraftArticleItem(foreignDocx.article.articleId, 1)],
  });
  assert.equal(foreignArticleRes.response.status, 422);
  assert.equal(foreignArticleRes.json.error, 'UNKNOWN_ARTICLE_ID');

  // 4. Foreign IDML fileId -> 409 OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH
  const foreignIdmlRes = await apiRequest(baseUrl, 'POST', route, {
    targetPageBudget: 16,
    articles: [makeDraftArticleItem(article1.articleId, 1, { targetIssueFileId: foreignIdml.file.fileId })],
  });
  assert.equal(foreignIdmlRes.response.status, 409);
  assert.equal(foreignIdmlRes.json.error, 'OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH');

  // Direct service tests with controlled repository snapshots for tampering / stale reports
  const basePayload = {
    targetPageBudget: 16,
    articles: [makeDraftArticleItem(article1.articleId, 1, { targetIssueFileId: idml.file.fileId })],
  };

  function makeTamperedRepo(options: {
    mutateSnapshot?: (snap: NonNullable<ReturnType<ProjectRepository['getWorkspaceSnapshot']>>) => void;
    overrideBuffer?: (fileId: string, original: Buffer | undefined) => Buffer | undefined;
  }): ProjectRepository {
    return {
      getWorkspaceSnapshot(id: string) {
        const snap = repository.getWorkspaceSnapshot(id);
        if (!snap) return null;
        const cloned = structuredClone(snap);
        options.mutateSnapshot?.(cloned);
        return cloned;
      },
      getFileBuffer(fileId: string) {
        const original = repository.getFileBuffer(fileId);
        return options.overrideBuffer ? options.overrideBuffer(fileId, original) : original;
      },
    } as unknown as ProjectRepository;
  }

  // 5. DOCX file owned by another project -> 409 OPTIMIZE_PREVIEW_DOCX_SOURCE_MISMATCH
  await assert.rejects(
    () =>
      previewIssuePlanOptimization(
        makeTamperedRepo({
          mutateSnapshot: (snap) => {
            const docxFile = snap.files.find((f) => f.fileId === article1.sourceFileId)!;
            docxFile.projectId = otherProject.projectId;
          },
        }),
        project.projectId,
        basePayload
      ),
    (err: unknown) =>
      err instanceof IssuePlanOptimizePreviewError &&
      err.status === 409 &&
      err.code === 'OPTIMIZE_PREVIEW_DOCX_SOURCE_MISMATCH'
  );

  // 6. DOCX wrong byte length -> 409 OPTIMIZE_PREVIEW_DOCX_SOURCE_MISMATCH
  await assert.rejects(
    () =>
      previewIssuePlanOptimization(
        makeTamperedRepo({
          overrideBuffer: (fileId, original) =>
            fileId === article1.sourceFileId && original ? original.subarray(0, original.byteLength - 1) : original,
        }),
        project.projectId,
        basePayload
      ),
    (err: unknown) =>
      err instanceof IssuePlanOptimizePreviewError &&
      err.status === 409 &&
      err.code === 'OPTIMIZE_PREVIEW_DOCX_SOURCE_MISMATCH'
  );

  // 7. DOCX same byte length but wrong SHA-256 -> 409 OPTIMIZE_PREVIEW_DOCX_SOURCE_MISMATCH
  await assert.rejects(
    () =>
      previewIssuePlanOptimization(
        makeTamperedRepo({
          overrideBuffer: (fileId, original) => {
            if (fileId !== article1.sourceFileId || !original) return original;
            const flipped = Buffer.from(original);
            flipped[flipped.byteLength - 1] ^= 0xff;
            return flipped;
          },
        }),
        project.projectId,
        basePayload
      ),
    (err: unknown) =>
      err instanceof IssuePlanOptimizePreviewError &&
      err.status === 409 &&
      err.code === 'OPTIMIZE_PREVIEW_DOCX_SOURCE_MISMATCH'
  );

  // 8. IDML wrong byte length -> 409 OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH
  await assert.rejects(
    () =>
      previewIssuePlanOptimization(
        makeTamperedRepo({
          overrideBuffer: (fileId, original) =>
            fileId === idml.file.fileId && original ? Buffer.concat([original, Buffer.from([0x00])]) : original,
        }),
        project.projectId,
        basePayload
      ),
    (err: unknown) =>
      err instanceof IssuePlanOptimizePreviewError &&
      err.status === 409 &&
      err.code === 'OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH'
  );

  // 9. IDML same byte length but wrong SHA-256 -> 409 OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH
  await assert.rejects(
    () =>
      previewIssuePlanOptimization(
        makeTamperedRepo({
          overrideBuffer: (fileId, original) => {
            if (fileId !== idml.file.fileId || !original) return original;
            const flipped = Buffer.from(original);
            flipped[flipped.byteLength - 1] ^= 0xff;
            return flipped;
          },
        }),
        project.projectId,
        basePayload
      ),
    (err: unknown) =>
      err instanceof IssuePlanOptimizePreviewError &&
      err.status === 409 &&
      err.code === 'OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH'
  );

  // 10. Stale IDML report (report sha256 != file sha256) -> 409 OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH
  await assert.rejects(
    () =>
      previewIssuePlanOptimization(
        makeTamperedRepo({
          mutateSnapshot: (snap) => {
            snap.idmlReports[idml.file.fileId]!.sha256 = '0'.repeat(64);
          },
        }),
        project.projectId,
        basePayload
      ),
    (err: unknown) =>
      err instanceof IssuePlanOptimizePreviewError &&
      err.status === 409 &&
      err.code === 'OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH'
  );

  // 11. Stale IDML report identity (report fileId != file.fileId) -> 409 OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH
  await assert.rejects(
    () =>
      previewIssuePlanOptimization(
        makeTamperedRepo({
          mutateSnapshot: (snap) => {
            snap.idmlReports[idml.file.fileId]!.fileId = 'file-deadbeef';
          },
        }),
        project.projectId,
        basePayload
      ),
    (err: unknown) =>
      err instanceof IssuePlanOptimizePreviewError &&
      err.status === 409 &&
      err.code === 'OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH'
  );

  // 12. Corrupted IDML bytes matching tampered manifest hash are rejected during reinspection -> 422 OPTIMIZE_PREVIEW_IDML_INSPECTION_FAILED
  const invalidIdmlBytes = Buffer.from('not-a-valid-idml-zip-archive', 'utf8');
  const invalidIdmlSha = crypto.createHash('sha256').update(invalidIdmlBytes).digest('hex');
  await assert.rejects(
    () =>
      previewIssuePlanOptimization(
        makeTamperedRepo({
          mutateSnapshot: (snap) => {
            const idmlFile = snap.files.find((f) => f.fileId === idml.file.fileId)!;
            idmlFile.sizeBytes = invalidIdmlBytes.byteLength;
            idmlFile.sha256 = invalidIdmlSha;
            snap.idmlReports[idml.file.fileId]!.sha256 = invalidIdmlSha;
          },
          overrideBuffer: (fileId, original) => (fileId === idml.file.fileId ? invalidIdmlBytes : original),
        }),
        project.projectId,
        basePayload
      ),
    (err: unknown) =>
      err instanceof IssuePlanOptimizePreviewError &&
      err.status === 422 &&
      err.code === 'OPTIMIZE_PREVIEW_IDML_INSPECTION_FAILED'
  );
});

test('PATCH /api/issue-plans/:id rolls back both plan and transition audit record when maxManifestBytes is exceeded', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-audit-cap-rollback-'));
  let cleanupLease: Awaited<ReturnType<typeof acquireProjectWriterLease>> | undefined;
  let cleanupServer: Server | undefined;
  t.after(async () => {
    if (cleanupServer?.listening) {
      await new Promise<void>((resolve, reject) => cleanupServer!.close((error) => (error ? reject(error) : resolve())));
    }
    if (cleanupLease) await cleanupLease.release();
    await rm(root, { recursive: true, force: true });
  });
  const repositoryRoot = path.join(root, 'projects-v1');
  const seedLease = await acquireProjectWriterLease(root, { createRoot: false, adjustRootPermissions: false });
  cleanupLease = seedLease;

  // Seed repository with a 2-section plan under default manifest cap
  const seedRepo = new ProjectRepository(repositoryRoot);
  bindProjectRepository(seedLease, seedRepo);
  await seedRepo.ensureInitialized();
  const project = seedRepo.createProject({ name: 'Audit Cap Rollback', publicationTitle: 'Synthetic Press' });
  const docx1 = await seedRepo.ingestBuffer(project.projectId, 'cap-art1.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const docx2 = await seedRepo.ingestBuffer(project.projectId, 'cap-art2.docx', await buildSyntheticDocxBuffer('plain-article'), false);
  assert.ok(docx1.article && docx2.article);

  const seedApp = await createAppServer({ projectRepository: seedRepo, dataRoot: path.join(root, 'runtime-seed') });
  const seedServer: Server = createServer(seedApp as unknown as import('node:http').RequestListener);
  cleanupServer = seedServer;
  await new Promise<void>((resolve) => seedServer.listen(0, '127.0.0.1', resolve));
  const seedAddr = seedServer.address();
  assert.ok(seedAddr && typeof seedAddr !== 'string');
  const seedBaseUrl = `http://127.0.0.1:${seedAddr.port}`;
  tokensByBaseUrl.set(seedBaseUrl, String(seedApp.locals.localApiToken));
  try {
    const created = await apiRequest(seedBaseUrl, 'POST', '/api/issue-plans', {
      projectId: project.projectId,
      planId: 'audit-cap-plan',
      issueTitle: 'Cap Rollback Issue',
      issueNumber: '1',
      targetPageBudget: 24,
      articles: [
        makeDraftArticleItem(docx1.article.articleId, 1, { sectionId: 'sec-a', sectionLabel: 'Dosya' }),
        makeDraftArticleItem(docx2.article.articleId, 2, { sectionId: 'sec-b', sectionLabel: 'Söyleşi' }),
      ],
      sectionConstraints: [
        { sectionId: 'sec-a', sectionLabel: 'Dosya', orderIndex: 0, locked: false, startPageParity: 'any' },
        { sectionId: 'sec-b', sectionLabel: 'Söyleşi', orderIndex: 1, locked: false, startPageParity: 'any' },
      ],
    });
    assert.equal(created.response.status, 201, JSON.stringify(created.json));
  } finally {
    tokensByBaseUrl.delete(seedBaseUrl);
    await new Promise<void>((resolve, reject) => seedServer.close((error) => (error ? reject(error) : resolve())));
    await seedLease.release();
    cleanupServer = undefined;
    cleanupLease = undefined;
  }

  // Reopen with a tight maxManifestBytes just above the current manifest size
  const manifestPath = path.join(repositoryRoot, 'workspace-v1.json');
  const currentManifestBytes = (await stat(manifestPath)).size;
  const tightManifestLimit = currentManifestBytes + 128;

  const boundedLease = await acquireProjectWriterLease(root, { createRoot: false, adjustRootPermissions: false });
  cleanupLease = boundedLease;
  const boundedRepo = new ProjectRepository(repositoryRoot, undefined, { maxManifestBytes: tightManifestLimit });
  bindProjectRepository(boundedLease, boundedRepo);
  await boundedRepo.ensureInitialized();
  const planBefore = boundedRepo.getIssuePlan('audit-cap-plan')!;
  assert.equal(planBefore.version, 1);
  assert.equal(boundedRepo.listIssuePlanTransitions('audit-cap-plan').length, 0);

  const boundedApp = await createAppServer({ projectRepository: boundedRepo, dataRoot: path.join(root, 'runtime-bounded') });
  const boundedServer: Server = createServer(boundedApp as unknown as import('node:http').RequestListener);
  cleanupServer = boundedServer;
  await new Promise<void>((resolve) => boundedServer.listen(0, '127.0.0.1', resolve));
  const boundedAddr = boundedServer.address();
  assert.ok(boundedAddr && typeof boundedAddr !== 'string');
  const boundedBaseUrl = `http://127.0.0.1:${boundedAddr.port}`;
  tokensByBaseUrl.set(boundedBaseUrl, String(boundedApp.locals.localApiToken));
  t.after(() => tokensByBaseUrl.delete(boundedBaseUrl));

  // Attempt a reviewed section removal whose audit record exceeds maxManifestBytes
  const mergedArticles = planBefore.articles.map((item) => ({
    ...item,
    sectionId: 'sec-a',
    sectionLabel: 'Dosya',
  }));
  const failedTransition = await apiRequest(boundedBaseUrl, 'PATCH', '/api/issue-plans/audit-cap-plan', {
    expectedVersion: planBefore.version,
    articles: mergedArticles,
    sectionConstraints: [planBefore.sectionConstraints![0]],
    reviewedTransition: {
      transitionType: 'remove-section',
      affectedSectionIds: ['sec-a', 'sec-b'],
      reason: 'A'.repeat(512),
      confirmed: true,
    },
  });
  assert.equal(failedTransition.response.status, 422);
  assert.match(String(failedTransition.json.error), /CALISMA_ALANI_MANIFEST_LIMITI_ASILDI/);

  // Verify in-memory rollback: both plan AND transition audit list are untouched
  const planAfterFailure = boundedRepo.getIssuePlan('audit-cap-plan')!;
  assert.equal(planAfterFailure.version, planBefore.version);
  assert.equal(planAfterFailure.sectionConstraints?.length, 2);
  assert.deepEqual(boundedRepo.listIssuePlanTransitions('audit-cap-plan'), []);

  // Verify on-disk rollback across repository reopen
  const reopenedRepo = new ProjectRepository(repositoryRoot, undefined, { maxManifestBytes: tightManifestLimit, accessMode: 'read-only' });
  await reopenedRepo.ensureInitialized();
  const persistedPlan = reopenedRepo.getIssuePlan('audit-cap-plan')!;
  assert.equal(persistedPlan.version, planBefore.version);
  assert.equal(persistedPlan.sectionConstraints?.length, 2);
  assert.deepEqual(reopenedRepo.listIssuePlanTransitions('audit-cap-plan'), []);
});

test('POST /api/projects/:id/issue-plans/optimize-preview rejects with 409 SURUM_CAKISMASI when plan version advances during awaited IDML reinspection', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-preview-concurrency-'));
  let cleanupLease: Awaited<ReturnType<typeof acquireProjectWriterLease>> | undefined;
  let cleanupServer: Server | undefined;
  t.after(async () => {
    if (cleanupServer?.listening) {
      await new Promise<void>((resolve, reject) => cleanupServer!.close((error) => (error ? reject(error) : resolve())));
    }
    if (cleanupLease) await cleanupLease.release();
    await rm(root, { recursive: true, force: true });
  });
  const lease = await acquireProjectWriterLease(root, { createRoot: false, adjustRootPermissions: false });
  cleanupLease = lease;
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Preview Concurrency', publicationTitle: 'Synthetic Press' });
  const idml = await repository.ingestBuffer(project.projectId, 'layout.idml', await buildSyntheticIdmlBuffer('threaded-story'), false);
  const docx = await repository.ingestBuffer(project.projectId, 'art1.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  assert.ok(idml.idmlReport && docx.article);

  let holdInspection = true;
  let notifyInspectionStarted!: () => void;
  const inspectionStarted = new Promise<void>((resolve) => {
    notifyInspectionStarted = resolve;
  });
  let releaseInspection!: () => void;
  const inspectionGate = new Promise<void>((resolve) => {
    releaseInspection = resolve;
  });

  const app = await createAppServer({
    projectRepository: repository,
    dataRoot: path.join(root, 'runtime'),
    inspectIdmlForPreview: async (buffer, metadata) => {
      if (holdInspection) {
        notifyInspectionStarted();
        await inspectionGate;
      }
      return inspectIdmlBuffer(buffer, metadata);
    },
  });
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  cleanupServer = server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  tokensByBaseUrl.set(baseUrl, String(app.locals.localApiToken));
  t.after(() => tokensByBaseUrl.delete(baseUrl));

  // Create issue plan at version N (= 1)
  const created = await apiRequest(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'concurrency-preview-plan',
    issueTitle: 'Concurrency Issue v1',
    issueNumber: '1',
    targetPageBudget: 16,
    articles: [
      makeDraftArticleItem(docx.article.articleId, 1, {
        sectionId: 'sec-dosya',
        sectionLabel: 'Dosya',
        targetIssueFileId: idml.file.fileId,
      }),
    ],
    sectionConstraints: [
      { sectionId: 'sec-dosya', sectionLabel: 'Dosya', orderIndex: 0, locked: false, startPageParity: 'any' },
    ],
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.json));
  const versionN = created.json.plan.version as number;
  assert.equal(versionN, 1);

  // Start optimize-preview at version N; it will pause inside awaited IDML reinspection
  const previewPromise = apiRequest(
    baseUrl,
    'POST',
    `/api/projects/${project.projectId}/issue-plans/optimize-preview`,
    {
      planId: 'concurrency-preview-plan',
      expectedVersion: versionN,
      issueTitle: 'Concurrency Issue v1',
      issueNumber: '1',
      targetPageBudget: 16,
      articles: created.json.plan.articles,
      sectionConstraints: created.json.plan.sectionConstraints,
    }
  );

  // Wait deterministically until IDML reinspection is in flight (past initial version check)
  await inspectionStarted;

  // Concurrently advance plan from version N to N+1 while inspection is pending
  const updated = await apiRequest(baseUrl, 'PATCH', '/api/issue-plans/concurrency-preview-plan', {
    expectedVersion: versionN,
    issueTitle: 'Concurrency Issue v2',
  });
  assert.equal(updated.response.status, 200, JSON.stringify(updated.json));
  assert.equal(updated.json.plan.version, versionN + 1);

  // Release deferred IDML reinspection and verify the stale preview request rejects with 409
  releaseInspection();
  const stalePreview = await previewPromise;
  assert.equal(stalePreview.response.status, 409, JSON.stringify(stalePreview.json));
  assert.equal(stalePreview.json.error, 'SURUM_CAKISMASI');
  assert.match(String(stalePreview.json.message), new RegExp(`beklenen: v${versionN}.*mevcut: v${versionN + 1}`));
  assert.equal(stalePreview.json.dryRun, undefined);
  assert.equal(stalePreview.json.planVersion, undefined);
  assert.equal(stalePreview.json.placements, undefined);
  assert.equal(stalePreview.json.sections, undefined);
  assert.equal(stalePreview.json.budgetReport, undefined);
  assert.equal(stalePreview.json.candidatePlans, undefined);

  // Confirm repository plan stays at N+1 and a fresh preview at N+1 succeeds
  assert.equal(repository.getIssuePlan('concurrency-preview-plan')?.version, versionN + 1);
  holdInspection = false;
  const freshPreview = await apiRequest(
    baseUrl,
    'POST',
    `/api/projects/${project.projectId}/issue-plans/optimize-preview`,
    {
      planId: 'concurrency-preview-plan',
      expectedVersion: versionN + 1,
      issueTitle: 'Concurrency Issue v2',
      issueNumber: '1',
      targetPageBudget: 16,
      articles: updated.json.plan.articles,
      sectionConstraints: updated.json.plan.sectionConstraints,
    }
  );
  assert.equal(freshPreview.response.status, 200, JSON.stringify(freshPreview.json));
  assert.equal(freshPreview.json.dryRun, true);
  assert.equal(freshPreview.json.planVersion, versionN + 1);
});

test('POST /api/projects/:id/issue-plans/optimize-preview preserves unlocked IDML story bindings, bindingStatus, and notes across all candidatePlans', async (t) => {
  const { baseUrl, project, repository } = await makeApiContext(t);
  const idml = await repository.ingestBuffer(
    project.projectId,
    'bindings-layout.idml',
    await buildSyntheticIdmlBuffer('threaded-story'),
    false
  );
  assert.ok(idml.idmlReport);
  const activeStory = idml.idmlReport.stories.find((s) => s.isActive && s.editSafety !== 'unsupported-read-only');
  assert.ok(activeStory, 'Synthetic threaded-story IDML must have an active editable story');

  const d1 = await repository.ingestBuffer(project.projectId, 'bind-a1.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const d2 = await repository.ingestBuffer(project.projectId, 'bind-a2.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const d3 = await repository.ingestBuffer(project.projectId, 'bind-a3.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  assert.ok(d1.article && d2.article && d3.article);

  const created = await apiRequest(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'binding-preservation-plan',
    issueTitle: 'Binding Preservation Issue',
    issueNumber: '9',
    targetPageBudget: 2, // Tight budget triggers primary-balanced, compact-minimum-pages, and defer-unlocked-overflow
    articles: [
      makeDraftArticleItem(d1.article.articleId, 1, {
        sectionLabel: 'Dosya',
        locked: true,
        targetIssueFileId: idml.file.fileId,
        targetStoryId: activeStory.storyId,
        bindingStatus: 'confirmed',
        notes: 'Kilitli başyazı bağlantısı',
      }),
      makeDraftArticleItem(d2.article.articleId, 2, {
        sectionLabel: 'Dosya',
        locked: false,
        targetIssueFileId: idml.file.fileId,
        targetStoryId: activeStory.storyId,
        bindingStatus: 'inferred',
        notes: 'Kilitsiz makale bağlantısı',
      }),
      makeDraftArticleItem(d3.article.articleId, 3, {
        sectionLabel: 'Deneme',
        locked: false,
        targetIssueFileId: idml.file.fileId,
        targetStoryId: activeStory.storyId,
        bindingStatus: 'inferred',
        notes: 'Taşma adayı kilitsiz makale',
      }),
    ],
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.json));

  const preview = await apiRequest(
    baseUrl,
    'POST',
    `/api/projects/${project.projectId}/issue-plans/optimize-preview`,
    {
      planId: 'binding-preservation-plan',
      expectedVersion: created.json.plan.version,
      issueTitle: 'Binding Preservation Issue (Draft)',
      issueNumber: '9',
      targetPageBudget: 2,
      articles: created.json.plan.articles,
    }
  );
  assert.equal(preview.response.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.dryRun, true);
  assert.equal(preview.json.readOnlyPreview, true);
  assert.equal(preview.json.evidenceClassification, 'heuristic-unmeasured');
  assert.equal(preview.json.nativeLayoutVerified, false);
  assert.equal(preview.json.humanApprovalRequired, true);
  assert.equal(preview.json.planVersion, created.json.plan.version);

  const strategies = (preview.json.candidatePlans as Array<{ strategy: string }>).map((c) => c.strategy);
  assert.ok(strategies.includes('primary-balanced'), `Missing primary-balanced in ${strategies.join(', ')}`);
  assert.ok(strategies.includes('compact-minimum-pages'), `Missing compact-minimum-pages in ${strategies.join(', ')}`);
  assert.ok(strategies.includes('defer-unlocked-overflow'), `Missing defer-unlocked-overflow in ${strategies.join(', ')}`);

  for (const candidate of preview.json.candidatePlans as Array<{
    strategy: string;
    deferredArticleIds: string[];
    plan: { articles: Array<Record<string, unknown>> };
  }>) {
    const lockedItem = candidate.plan.articles.find((a) => a.articleId === d1.article!.articleId);
    assert.ok(lockedItem, `${candidate.strategy} must keep locked article`);
    assert.equal(lockedItem.targetIssueFileId, idml.file.fileId);
    assert.equal(lockedItem.targetStoryId, activeStory.storyId);
    assert.equal(lockedItem.bindingStatus, 'confirmed');
    assert.equal(lockedItem.notes, 'Kilitli başyazı bağlantısı');

    const unlockedItem = candidate.plan.articles.find((a) => a.articleId === d2.article!.articleId);
    if (!candidate.deferredArticleIds.includes(d2.article!.articleId)) {
      assert.ok(unlockedItem, `${candidate.strategy} must include non-deferred unlocked article`);
      assert.equal(unlockedItem.locked, false);
      assert.equal(unlockedItem.targetIssueFileId, idml.file.fileId);
      assert.equal(unlockedItem.targetStoryId, activeStory.storyId);
      assert.equal(unlockedItem.bindingStatus, 'inferred');
      assert.equal(unlockedItem.notes, 'Kilitsiz makale bağlantısı');
    }
  }
});

