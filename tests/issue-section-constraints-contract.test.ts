import assert from 'node:assert/strict';
import test from 'node:test';
import { digestIssueCompositionProposal, SCHEMA_VERSION, VersionedIssuePlanSchema } from '../packages/contracts/src/index.ts';

function makePlan(sectionConstraints?: unknown, sectionIds: Array<string | undefined> = ['section-features', 'section-features']) {
  const articles = sectionIds.map((sectionId, index) => ({
    articleId: `article-${index + 1}`,
    position: index + 1,
    sectionLabel: 'Features',
    ...(sectionId ? { sectionId } : {}),
    archetypeCandidates: ['arch-standard'],
    estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
    locked: false,
    reviewRequired: true,
  }));
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-section-contract',
    projectId: 'project-synthetic',
    publicationId: 'publication-synthetic',
    issueTitle: 'Synthetic Issue',
    issueNumber: '1',
    version: 1,
    updatedAt: '2026-11-07T00:00:00.000Z',
    status: 'proposed' as const,
    targetPageBudget: 32,
    articles,
    ...(sectionConstraints === undefined ? {} : { sectionConstraints }),
    createdBy: 'user-authored' as const,
    nativeLayoutVerified: false as const,
    isSampleData: true,
  };
}

test('legacy issue plans remain readable without invented section identity or constraints', () => {
  const legacy = VersionedIssuePlanSchema.parse(makePlan(undefined, [undefined, undefined]));
  assert.equal('sectionConstraints' in legacy, false);
  assert.equal('sectionId' in legacy.articles[0], false);
});

test('versioned issue plans preserve stable section IDs and all existing section constraint fields', () => {
  const constraint = {
    sectionId: 'section-features',
    sectionLabel: 'Features',
    sectionRole: 'focus',
    orderIndex: 2,
    locked: true,
    lockedStartPage: 3,
    startPageParity: 'recto',
    fixedPageCount: 4,
    minPageBudget: 3,
    maxPageBudget: 5,
  };
  const parsed = VersionedIssuePlanSchema.parse(makePlan([constraint]));
  assert.equal(parsed.articles[0].sectionId, 'section-features');
  assert.deepEqual(parsed.sectionConstraints, [constraint]);
});

test('versioned issue plans reject duplicate IDs and article references that do not match a constrained section', () => {
  const section = { sectionId: 'section-features', sectionLabel: 'Features', orderIndex: 0 };
  const duplicateIds = VersionedIssuePlanSchema.safeParse(makePlan([section, { ...section }]));
  assert.equal(duplicateIds.success, false);

  const unknownReference = VersionedIssuePlanSchema.safeParse(
    makePlan([section], ['missing-section', 'section-features'])
  );
  assert.equal(unknownReference.success, false);

  const labelMismatch = VersionedIssuePlanSchema.safeParse({
    ...makePlan([section]),
    articles: makePlan([section]).articles.map((item, index) =>
      index === 0 ? { ...item, sectionLabel: 'Reviews' } : item
    ),
  });
  assert.equal(labelMismatch.success, false);

  const unresolvedLegacy = VersionedIssuePlanSchema.safeParse(
    makePlan([section], [undefined, 'section-features'])
  );
  assert.equal(unresolvedLegacy.success, false);
});

test('duplicate display labels remain distinct when stable IDs and memberships differ', () => {
  const value = makePlan([
    { sectionId: 'section-one', sectionLabel: 'Features', orderIndex: 0 },
    { sectionId: 'section-two', sectionLabel: 'Features', orderIndex: 1 },
  ]);
  value.articles[0].sectionId = 'section-one';
  value.articles[1].sectionId = 'section-two';
  const parsed = VersionedIssuePlanSchema.parse(value);
  assert.equal(parsed.articles[0].sectionId, 'section-one');
  assert.equal(parsed.articles[1].sectionId, 'section-two');
});

test('section constraint changes alter the canonical full-plan digest', async () => {
  const plan = VersionedIssuePlanSchema.parse(makePlan([
    { sectionId: 'section-features', sectionLabel: 'Features', minPageBudget: 2 },
  ]));
  const changed = {
    ...plan,
    version: 2,
    sectionConstraints: [{ ...plan.sectionConstraints![0], startPageParity: 'recto' as const }],
  };
  assert.notEqual(
    await digestIssueCompositionProposal(plan),
    await digestIssueCompositionProposal(changed)
  );
});

test('section constraints reject contradictory starts and page budgets', () => {
  const base = { sectionId: 'section-features', sectionLabel: 'Features', locked: true };
  const parityConflict = VersionedIssuePlanSchema.safeParse(
    makePlan([{ ...base, lockedStartPage: 2, startPageParity: 'recto' }])
  );
  assert.equal(parityConflict.success, false);

  const budgetConflict = VersionedIssuePlanSchema.safeParse(
    makePlan([{ ...base, fixedPageCount: 6, minPageBudget: 2, maxPageBudget: 5 }])
  );
  assert.equal(budgetConflict.success, false);

  const rangeConflict = VersionedIssuePlanSchema.safeParse(
    makePlan([{ ...base, minPageBudget: 6, maxPageBudget: 5 }])
  );
  assert.equal(rangeConflict.success, false);

  const issueBudgetConflict = VersionedIssuePlanSchema.safeParse(
    makePlan([{ ...base, lockedStartPage: 33, minPageBudget: 2 }])
  );
  assert.equal(issueBudgetConflict.success, false);

  const aggregateBudgetConflict = VersionedIssuePlanSchema.safeParse(
    makePlan([
      { sectionId: 'section-one', sectionLabel: 'Features', orderIndex: 0, minPageBudget: 20 },
      { sectionId: 'section-two', sectionLabel: 'Features', orderIndex: 1, minPageBudget: 20 },
    ], ['section-one', 'section-two'])
  );
  assert.equal(aggregateBudgetConflict.success, false);
  if (aggregateBudgetConflict.success) assert.fail('expected aggregate section minimums to exceed issue budget');
  assert.ok(aggregateBudgetConflict.error.issues.some((issue) => issue.message === 'SECTION_MINIMUMS_EXCEED_ISSUE_BUDGET'));

  const orderConflict = VersionedIssuePlanSchema.safeParse(
    makePlan([
      { ...base, orderIndex: 0, lockedStartPage: 3 },
      { sectionId: 'section-two', sectionLabel: 'Features', orderIndex: 1, lockedStartPage: 2 },
    ], ['section-features', 'section-two'])
  );
  assert.equal(orderConflict.success, false);
  if (orderConflict.success) assert.fail('expected section starts to follow section order');
  assert.ok(orderConflict.error.issues.some((issue) => issue.message === 'SECTION_ORDER_START_CONFLICT'));
});

test('VersionedIssuePlanSchema rejects status native-verified when nativeLayoutVerified is false', () => {
  const withoutConstraints = VersionedIssuePlanSchema.safeParse({
    ...makePlan(undefined, [undefined, undefined]),
    status: 'native-verified',
    nativeLayoutVerified: false,
  });
  assert.equal(withoutConstraints.success, false);
  if (withoutConstraints.success) assert.fail('expected native-verified plan without constraints to fail');
  assert.ok(
    withoutConstraints.error.issues.some(
      (issue) => issue.message === 'NATIVE_VERIFIED_REQUIRES_NATIVE_LAYOUT_VERIFIED' && issue.path.join('.') === 'status'
    )
  );

  const withConstraints = VersionedIssuePlanSchema.safeParse({
    ...makePlan([{ sectionId: 'section-features', sectionLabel: 'Features', orderIndex: 0 }]),
    status: 'native-verified',
    nativeLayoutVerified: false,
  });
  assert.equal(withConstraints.success, false);
  if (withConstraints.success) assert.fail('expected native-verified plan with constraints to fail');
  assert.ok(
    withConstraints.error.issues.some(
      (issue) => issue.message === 'NATIVE_VERIFIED_REQUIRES_NATIVE_LAYOUT_VERIFIED' && issue.path.join('.') === 'status'
    )
  );

  for (const status of ['proposed', 'approved', 'structurally-validated'] as const) {
    const valid = VersionedIssuePlanSchema.safeParse({
      ...makePlan(undefined, [undefined, undefined]),
      status,
      nativeLayoutVerified: false,
    });
    assert.equal(valid.success, true, `expected status ${status} to remain valid`);
  }
});

