import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BudgetValidationAndOptimizationReportSchema,
} from '../packages/contracts/src/index.ts';
import {
  buildSyntheticTwentyArticleCorpus as buildTwentyArticleCorpus,
  computePlacementSchedule,
  computeParityPadding,
  planWholeIssue,
  validateAndOptimizeIssueBudget,
} from '../packages/issue-planner/src/index.ts';

test('#34 Page Budget & Parity: computeParityPadding calculates recto (odd) and verso (even) padding accurately', () => {
  assert.equal(computeParityPadding(1, 'recto'), 0);
  assert.equal(computeParityPadding(2, 'recto'), 1);
  assert.equal(computeParityPadding(1, 'verso'), 1);
  assert.equal(computeParityPadding(2, 'verso'), 0);
  assert.equal(computeParityPadding(5, 'any'), 0);
});

test('#34 Page Budget Optimization: detects oversubscribed page budget and generates deterministic alternative plans with explanations', () => {
  const articles = buildTwentyArticleCorpus();
  // 20 articles require at least ~36-40 minimum pages; set tight budget of 28 pages to trigger oversubscription
  const result = planWholeIssue({
    planId: 'issue-88-tight-budget',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 28,
    articles,
    lockedArticles: [
      {
        articleId: 'art-03-focus-1',
        lockedPosition: 3,
        fixedPageCount: 2,
      },
    ],
  });

  BudgetValidationAndOptimizationReportSchema.parse(result.budgetReport);
  assert.equal(result.budgetReport.valid, false);
  assert.equal(result.budgetReport.feasible, false);
  assert.ok(result.budgetReport.totalMinPages > 28);
  assert.ok(result.budgetReport.remainingMinBudgetPages < 0);
  assert.equal(result.budgetReport.evidenceClassification, 'heuristic-unmeasured');
  assert.equal(result.budgetReport.nativeLayoutVerified, false);

  const oversubDiag = result.budgetReport.diagnostics.find(
    (d) => d.code === 'OVERSUBSCRIBED_PAGE_BUDGET'
  );
  assert.ok(oversubDiag, 'Must emit OVERSUBSCRIBED_PAGE_BUDGET diagnostic');
  assert.equal(oversubDiag.severity, 'error');

  // Verify alternative plans include 'defer-unlocked-overflow' that fits within 28 pages while keeping locked articles
  const deferProposal = result.budgetReport.alternativePlans.find(
    (p) => p.strategy === 'defer-unlocked-overflow'
  );
  assert.ok(deferProposal, 'Must generate defer-unlocked-overflow alternative plan');
  assert.equal(deferProposal.fitsTargetBudgetAtMin, true);
  assert.ok(deferProposal.totalMinPages <= 28);
  assert.ok(deferProposal.deferredArticleIds.length > 0);
  assert.ok(
    !deferProposal.deferredArticleIds.includes('art-03-focus-1'),
    'Locked article art-03-focus-1 must NOT be deferred'
  );
  assert.ok(
    deferProposal.resolvedViolationCodes.includes('OVERSUBSCRIBED_PAGE_BUDGET'),
    'Defer proposal must report resolving OVERSUBSCRIBED_PAGE_BUDGET'
  );
  assert.ok(deferProposal.explanation.length > 20);
});

test('#34 Page Budget Optimization: compact-minimum-pages alternative resolves heuristic upper-bound risk when min fits but max exceeds budget', () => {
  const articles = buildTwentyArticleCorpus();
  const base = planWholeIssue({
    planId: 'issue-88-probe',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 100,
    articles,
  });

  // Pick a targetPageBudget right between totalMinPages and totalMaxPages
  const midBudget = base.budgetReport.totalMinPages + 2;
  assert.ok(midBudget < base.budgetReport.totalMaxPages);

  const midResult = planWholeIssue({
    planId: 'issue-88-mid-budget',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: midBudget,
    articles,
  });

  assert.equal(midResult.budgetReport.valid, true, 'Min fits budget, so plan is valid with warning');
  assert.equal(midResult.budgetReport.feasible, true);
  assert.ok(
    midResult.budgetReport.diagnostics.some((d) => d.code === 'HEURISTIC_MAX_EXCEEDS_BUDGET')
  );

  const compactAlt = midResult.budgetReport.alternativePlans.find(
    (p) => p.strategy === 'compact-minimum-pages'
  );
  assert.ok(compactAlt);
  assert.equal(compactAlt.fitsTargetBudgetAtMin, true);
  assert.equal(compactAlt.fitsTargetBudgetAtMax, true);
  assert.ok(compactAlt.resolvedViolationCodes.includes('HEURISTIC_MAX_EXCEEDS_BUDGET'));
});

test('#34 Constraint Validation: detects fixed-page section capacity overflow (FIXED_SECTION_EXCEEDS_CAPACITY) and preceding overflow into lockedStartPage', () => {
  const articles = buildTwentyArticleCorpus();

  const report = validateAndOptimizeIssueBudget({
    plan: planWholeIssue({
      planId: 'issue-88-fixed-sec',
      projectId: 'proj-1',
      publicationId: 'pub-1',
      issueTitle: 'Karabatak 88',
      issueNumber: '88',
      targetPageBudget: 80,
      articles,
    }).plan,
    placements: planWholeIssue({
      planId: 'issue-88-fixed-sec',
      projectId: 'proj-1',
      publicationId: 'pub-1',
      issueTitle: 'Karabatak 88',
      issueNumber: '88',
      targetPageBudget: 80,
      articles,
    }).placements,
    sectionConstraints: [
      {
        sectionId: 'sec-focus',
        sectionLabel: 'Dosya',
        sectionRole: 'focus',
        locked: true,
        fixedPageCount: 2, // 3 focus articles require >= 6 pages!
        startPageParity: 'any',
      },
      {
        sectionId: 'sec-essay',
        sectionLabel: 'Deneme',
        sectionRole: 'essay',
        locked: true,
        lockedStartPage: 3, // Preceding sections already go past page 3!
        startPageParity: 'any',
      },
    ],
  });

  assert.equal(report.valid, false);
  assert.ok(
    report.diagnostics.some((d) => d.code === 'FIXED_SECTION_EXCEEDS_CAPACITY'),
    'Must detect FIXED_SECTION_EXCEEDS_CAPACITY when section articles exceed fixedPageCount'
  );
  assert.ok(
    report.diagnostics.some((d) => d.code === 'LOCKED_START_PAGE_PRECEDING_OVERFLOW'),
    'Must detect LOCKED_START_PAGE_PRECEDING_OVERFLOW when preceding sections overflow past lockedStartPage'
  );
});

test('budget scheduling does not resolve persisted constraints by a duplicate display label', () => {
  const article = buildTwentyArticleCorpus()[5]!;
  const placement = planWholeIssue({
    planId: 'legacy-section-placement',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    issueTitle: 'Issue',
    issueNumber: '1',
    targetPageBudget: 80,
    articles: [article],
  }).placements[0]!;

  assert.throws(() => computePlacementSchedule([placement], [{
    sectionId: 'different-stable-id',
    sectionLabel: placement.sectionLabel,
    sectionRole: placement.sectionRole,
    locked: true,
    lockedStartPage: 5,
  }], [], true), /UNKNOWN_SECTION_MEMBERSHIP/);
});

test('candidatePlans (primary-balanced, compact-minimum-pages, defer-unlocked-overflow) preserve unlocked targetIssueFileId, targetStoryId, bindingStatus, and notes', () => {
  const articles = buildTwentyArticleCorpus();
  const lockedArticleId = 'art-03-focus-1';
  const unlockedBoundArticleId = 'art-04-focus-2';
  const unlockedConfirmedArticleId = 'art-05-focus-3';

  const existingBindingsByArticleId = new Map([
    [
      lockedArticleId,
      {
        targetIssueFileId: 'idml-file-1',
        targetStoryId: 'u-locked-story',
        bindingStatus: 'confirmed' as const,
        notes: 'Kilitli dosya notu',
      },
    ],
    [
      unlockedBoundArticleId,
      {
        targetIssueFileId: 'idml-file-1',
        targetStoryId: 'u-unlocked-story-a',
        bindingStatus: 'inferred' as const,
        notes: 'Kilitsiz editör notu A',
      },
    ],
    [
      unlockedConfirmedArticleId,
      {
        targetIssueFileId: 'idml-file-2',
        targetStoryId: 'u-unlocked-story-b',
        bindingStatus: 'confirmed' as const,
        notes: 'Kilitsiz onaylı not B',
      },
    ],
  ]);

  const input = {
    planId: 'issue-88-bindings',
    projectId: 'proj-karabatak-88',
    publicationId: 'pub-karabatak',
    issueTitle: 'Karabatak Sayı 88',
    issueNumber: '88',
    targetPageBudget: 28, // Tight budget triggers primary-balanced, compact-minimum-pages, AND defer-unlocked-overflow
    articles,
    lockedArticles: [
      {
        articleId: lockedArticleId,
        lockedPosition: 3,
        fixedPageCount: 2,
        targetIssueFileId: 'idml-file-1',
        targetStoryId: 'u-locked-story',
      },
    ],
    existingBindingsByArticleId,
  };
  const result = planWholeIssue(input);
  for (const replacement of [{ targetStoryId: 'other-story' }, { targetIssueFileId: 'other-file' }]) {
    assert.throws(() => planWholeIssue({
      ...input,
      lockedArticles: input.lockedArticles.map(lock => ({ ...lock, ...replacement })),
    }), /CONFIRMED_ARTICLE_TARGET_CHANGED/);
  }

  const primary = result.candidatePlans.find((c) => c.strategy === 'primary-balanced');
  const compact = result.candidatePlans.find((c) => c.strategy === 'compact-minimum-pages');
  const defer = result.candidatePlans.find((c) => c.strategy === 'defer-unlocked-overflow');
  assert.ok(primary, 'primary-balanced candidate must exist');
  assert.ok(compact, 'compact-minimum-pages candidate must exist');
  assert.ok(defer, 'defer-unlocked-overflow candidate must exist');

  for (const candidate of [primary, compact, defer]) {
    const lockedItem = candidate.plan.articles.find((a) => a.articleId === lockedArticleId);
    assert.ok(lockedItem, `${candidate.strategy} must include locked article`);
    assert.equal(lockedItem.targetIssueFileId, 'idml-file-1');
    assert.equal(lockedItem.targetStoryId, 'u-locked-story');
    assert.equal(lockedItem.bindingStatus, 'confirmed');
    assert.equal(lockedItem.notes, 'Kilitli dosya notu');

    const unlockedA = candidate.plan.articles.find((a) => a.articleId === unlockedBoundArticleId);
    assert.ok(unlockedA, `${candidate.strategy} must include kept unlocked article ${unlockedBoundArticleId}`);
    assert.equal(unlockedA.locked, false);
    assert.equal(unlockedA.targetIssueFileId, 'idml-file-1');
    assert.equal(unlockedA.targetStoryId, 'u-unlocked-story-a');
    assert.equal(unlockedA.bindingStatus, 'inferred');
    assert.equal(unlockedA.notes, 'Kilitsiz editör notu A');

    const unlockedB = candidate.plan.articles.find((a) => a.articleId === unlockedConfirmedArticleId);
    if (!candidate.deferredArticleIds.includes(unlockedConfirmedArticleId)) {
      assert.ok(unlockedB, `${candidate.strategy} must include non-deferred unlocked article ${unlockedConfirmedArticleId}`);
      assert.equal(unlockedB.locked, false);
      assert.equal(unlockedB.targetIssueFileId, 'idml-file-2');
      assert.equal(unlockedB.targetStoryId, 'u-unlocked-story-b');
      assert.equal(unlockedB.bindingStatus, 'confirmed');
      assert.equal(unlockedB.notes, 'Kilitsiz onaylı not B');
    }
  }
});

test('computePlacementSchedule reports section.endPageMin >= last.endPageMin across interior parity padding and locked start-page gaps', () => {
  const articles = buildTwentyArticleCorpus().slice(0, 2);
  const basePlacements = planWholeIssue({
    planId: 'folio-math-probe',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    issueTitle: 'Folio Math Issue',
    issueNumber: '1',
    targetPageBudget: 40,
    articles,
  }).placements;

  const sameSectionPlacements = basePlacements.map((p, idx) => ({
    ...p,
    position: idx + 1,
    sectionId: 'sec-shared',
    sectionLabel: 'Dosya',
    sectionRole: 'focus' as const,
    estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
  }));

  // Interior recto parity padding on the second article (page 1 -> cursor 2 -> padded to page 3)
  const paritySchedule = computePlacementSchedule(
    sameSectionPlacements,
    [{ sectionId: 'sec-shared', sectionLabel: 'Dosya', sectionRole: 'focus', locked: false, startPageParity: 'any' }],
    [{ articleId: sameSectionPlacements[1]!.articleId, startPageParity: 'recto' }]
  );
  const paritySection = paritySchedule.sections[0]!;
  const parityLast = paritySchedule.scheduledPlacements[paritySchedule.scheduledPlacements.length - 1]!;
  assert.equal(parityLast.startPageMin, 3);
  assert.equal(parityLast.endPageMin, 3);
  assert.ok(
    paritySection.endPageMin >= parityLast.endPageMin,
    `expected section.endPageMin (${paritySection.endPageMin}) >= last.endPageMin (${parityLast.endPageMin})`
  );
  assert.equal(paritySection.endPageMin, 3);

  // Interior lockedStartPage gap on the second article (page 1 -> locked to page 6)
  const lockedGapSchedule = computePlacementSchedule(
    sameSectionPlacements,
    [{ sectionId: 'sec-shared', sectionLabel: 'Dosya', sectionRole: 'focus', locked: false, startPageParity: 'any' }],
    [{ articleId: sameSectionPlacements[1]!.articleId, lockedStartPage: 6 }]
  );
  const lockedSection = lockedGapSchedule.sections[0]!;
  const lockedLast = lockedGapSchedule.scheduledPlacements[lockedGapSchedule.scheduledPlacements.length - 1]!;
  assert.equal(lockedLast.startPageMin, 6);
  assert.equal(lockedLast.endPageMin, 6);
  assert.ok(
    lockedSection.endPageMin >= lockedLast.endPageMin,
    `expected section.endPageMin (${lockedSection.endPageMin}) >= last.endPageMin (${lockedLast.endPageMin})`
  );
  assert.equal(lockedSection.endPageMin, 6);
});
