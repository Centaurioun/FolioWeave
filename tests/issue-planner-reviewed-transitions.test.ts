import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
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
import { ProjectRepository } from '../src/server/repository.ts';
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
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repositoryRoot = path.join(root, 'projects');
  const repository = new ProjectRepository(repositoryRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Reviewed Transitions API', publicationTitle: 'Synthetic Press' });
  const idml = await repository.ingestBuffer(project.projectId, 'layout.idml', await buildSyntheticIdmlBuffer('threaded-story'), false);
  const docx1 = await repository.ingestBuffer(project.projectId, 'art1.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const docx2 = await repository.ingestBuffer(project.projectId, 'art2.docx', await buildSyntheticDocxBuffer('complex-article'), false);
  assert.ok(idml.idmlReport && docx1.article && docx2.article);
  const app = await createAppServer({ projectRepository: repository, dataRoot: path.join(root, 'runtime') });
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    project,
    repository,
    repositoryRoot,
    article1: docx1.article,
    article2: docx2.article,
  };
}

async function apiRequest(baseUrl: string, method: 'POST' | 'PATCH' | 'GET', route: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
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

  const reopened = new ProjectRepository(repositoryRoot);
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
