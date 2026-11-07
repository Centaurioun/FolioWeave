import assert from 'node:assert/strict';
import test from 'node:test';
import { digestIssueCompositionProposal, SCHEMA_VERSION, type VersionedIssuePlan } from '../packages/contracts/src/index.ts';
import { applyIssuePlanUpdate, type IssuePlanValidationContext } from '../packages/issue-planner/src/index.ts';

const context: IssuePlanValidationContext = {
  knownArticleIds: new Set(['article-a', 'article-b']),
  knownArchetypeIds: new Set(['arch-standard']),
  inspectedIdmlByFileId: new Map(),
};

function makePlan(status: VersionedIssuePlan['status'] = 'proposed'): VersionedIssuePlan {
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-update-test',
    projectId: 'project-synthetic',
    publicationId: 'publication-synthetic',
    issueTitle: 'Synthetic issue',
    issueNumber: '1',
    version: 1,
    updatedAt: '2026-11-07T00:00:00.000Z',
    status,
    targetPageBudget: 32,
    articles: ['article-a', 'article-b'].map((articleId, index) => ({
      articleId,
      position: index + 1,
      sectionLabel: 'Features',
      sectionId: 'section-a',
      archetypeCandidates: ['arch-standard'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
      bindingStatus: 'unassigned',
      locked: false,
      reviewRequired: true,
    })),
    sectionConstraints: [{
      sectionId: 'section-a',
      sectionLabel: 'Features',
      orderIndex: 0,
      locked: true,
      lockedStartPage: 1,
      startPageParity: 'recto',
      minPageBudget: 2,
      maxPageBudget: 4,
    }],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: true,
  };
}

test('partial issue-plan updates preserve omitted section constraints and reject stale versions', () => {
  const existing = makePlan();
  const result = applyIssuePlanUpdate(existing, 1, { issueTitle: 'Revised title' }, context);
  assert.deepEqual(result.plan.sectionConstraints, existing.sectionConstraints);
  assert.equal(result.plan.version, 2);
  assert.throws(() => applyIssuePlanUpdate(existing, 0, {}, context), /VERSION_CONFLICT/);
});

test('legacy plan updates do not materialize undefined section fields that break canonical digests', async () => {
  const legacy = makePlan();
  delete legacy.sectionConstraints;
  legacy.articles = legacy.articles.map((article) => {
    const { sectionId: _sectionId, ...withoutSectionId } = article;
    return withoutSectionId;
  });
  const result = applyIssuePlanUpdate(legacy, 1, { issueTitle: 'Legacy update' }, context);
  assert.equal(Object.hasOwn(result.plan, 'sectionConstraints'), false);
  await assert.doesNotReject(() => digestIssueCompositionProposal(result.plan));
});

test('safe section rename keeps the stable ID and invalidates prior plan authority', () => {
  const renamed = {
    sectionId: 'section-a',
    sectionLabel: 'Long Reads',
    orderIndex: 0,
    locked: true,
    lockedStartPage: 1,
    startPageParity: 'recto' as const,
    minPageBudget: 2,
    maxPageBudget: 4,
  };
  for (const status of ['approved', 'processing', 'structurally-validated', 'native-verified'] as const) {
    const existing = makePlan(status);
    const renamedArticles = existing.articles.map((article) => ({ ...article, sectionLabel: 'Long Reads' }));
    const result = applyIssuePlanUpdate(existing, 1, { articles: renamedArticles, sectionConstraints: [renamed] }, context);
    assert.equal(result.plan.status, 'proposed');
    assert.equal(result.plan.articles[0].sectionId, 'section-a');
    assert.equal(result.plan.sectionConstraints?.[0].sectionLabel, 'Long Reads');
    assert.equal(result.plan.nativeLayoutVerified, false);
  }

  const existing = makePlan('approved');
  const renamedArticles = existing.articles.map((article) => ({ ...article, sectionLabel: 'Long Reads' }));
  assert.throws(
    () => applyIssuePlanUpdate(existing, 1, { status: 'approved', articles: renamedArticles, sectionConstraints: [renamed] }, context),
    /APPROVAL_CANNOT_SURVIVE_CONSTRAINT_CHANGE/
  );
});

test('section membership cannot move or disappear through an ordinary plan patch', () => {
  const existing = makePlan();
  const moved = existing.articles.map((article, index) => ({
    ...article,
    sectionId: index === 0 ? 'section-b' : 'section-a',
    sectionLabel: index === 0 ? 'Reviews' : article.sectionLabel,
  }));
  assert.throws(
    () => applyIssuePlanUpdate(existing, 1, {
      articles: moved,
      sectionConstraints: [
        ...existing.sectionConstraints!,
        { sectionId: 'section-b', sectionLabel: 'Reviews', orderIndex: 1 },
      ],
    }, context),
    /SECTION_MEMBERSHIP_TRANSITION_REQUIRES_REVIEW/
  );
  assert.throws(
    () => applyIssuePlanUpdate(existing, 1, { sectionConstraints: [] }, context),
    /SECTION_IDENTITY_REMOVAL_REQUIRES_REVIEW/
  );
});

test('ordinary PATCH cannot combine unlocking a locked section with constraint changes', () => {
  const existing = makePlan();
  const original = existing.sectionConstraints![0]!;
  assert.throws(
    () => applyIssuePlanUpdate(existing, 1, { sectionConstraints: [{ ...original, locked: false, orderIndex: 1, startPageParity: 'any', lockedStartPage: 3, minPageBudget: 1, maxPageBudget: 8 }] }, context),
    /LOCKED_SECTION_UNLOCK_AND_CONSTRAINT_CHANGE_REQUIRES_REVIEW/
  );
  const explicitUnlock = applyIssuePlanUpdate(existing, 1, { sectionConstraints: [{ ...original, locked: false }] }, context);
  assert.equal(explicitUnlock.plan.sectionConstraints?.[0]?.locked, false, 'an explicit unlock-only request remains available as a separate step');
});

test('removing optional numeric constraints changes the canonical plan and invalidates approval', async () => {
  const existing = makePlan('approved');
  const section = {
    ...existing.sectionConstraints![0],
    locked: false,
    lockedStartPage: 17,
    fixedPageCount: 4,
    minPageBudget: 2,
    maxPageBudget: 6,
  };
  existing.sectionConstraints = [section];
  const beforeDigest = await digestIssueCompositionProposal(existing);
  const { lockedStartPage: _lockedStartPage, fixedPageCount: _fixedPageCount, minPageBudget: _minPageBudget, maxPageBudget: _maxPageBudget, ...withoutNumericConstraints } = section;
  assert.notEqual(await digestIssueCompositionProposal({ ...existing, sectionConstraints: [withoutNumericConstraints] }), beforeDigest);
  const result = applyIssuePlanUpdate(existing, 1, { sectionConstraints: [withoutNumericConstraints] }, context);

  assert.equal(result.plan.status, 'proposed');
  assert.equal(result.plan.version, 2);
  assert.equal(result.plan.nativeLayoutVerified, false);
  assert.equal(result.plan.sectionConstraints?.[0]?.sectionId, section.sectionId);
  assert.deepEqual(result.plan.articles.map((article) => article.sectionId), existing.articles.map((article) => article.sectionId));
  for (const field of ['lockedStartPage', 'fixedPageCount', 'minPageBudget', 'maxPageBudget'] as const) {
    assert.equal(Object.hasOwn(result.plan.sectionConstraints![0]!, field), false, `${field} must be absent`);
    assert.equal(result.plan.sectionConstraints![0]![field], undefined);
  }
  assert.equal(result.plan.sectionConstraints?.[0]?.startPageParity, section.startPageParity);
  assert.equal(result.plan.sectionConstraints?.[0]?.orderIndex, section.orderIndex);
  assert.notEqual(await digestIssueCompositionProposal(result.plan), beforeDigest);
  assert.throws(() => applyIssuePlanUpdate(result.plan, 1, {}, context), /VERSION_CONFLICT/);
});
