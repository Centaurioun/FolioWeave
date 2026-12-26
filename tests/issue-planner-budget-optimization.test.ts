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

test('computePlacementSchedule reports section.endPageMin >= last.endPageMin with interior parity padding and locked page gaps', () => {
  const baseArticles = buildTwentyArticleCorpus().slice(0, 3);
  const seeded = planWholeIssue({
    planId: 'section-end-page-min-seed',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    issueTitle: 'Issue',
    issueNumber: '1',
    targetPageBudget: 80,
    articles: baseArticles,
  });
  const basePlacements = seeded.placements.map((placement, idx) => ({
    ...placement,
    position: idx + 1,
    sectionId: 'sec-features',
    sectionLabel: 'Dosya',
    sectionRole: 'focus' as const,
    estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
  }));

  // Interior parity padding: article 1 occupies page 1 (min=1), article 2 requires recto (odd -> page 3, padding=1),
  // and article 3 has a locked start page at page 8 (locked gap).
  const schedule = computePlacementSchedule(
    basePlacements,
    [
      {
        sectionId: 'sec-features',
        sectionLabel: 'Dosya',
        sectionRole: 'focus',
        orderIndex: 0,
        locked: false,
        startPageParity: 'any',
      },
    ],
    [
      {
        articleId: basePlacements[1]!.articleId,
        startPageParity: 'recto',
      },
      {
        articleId: basePlacements[2]!.articleId,
        lockedStartPage: 8,
      },
    ]
  );

  const section = schedule.sections.find((s) => s.sectionId === 'sec-features');
  assert.ok(section);
  const second = schedule.scheduledPlacements[1]!;
  const last = schedule.scheduledPlacements[schedule.scheduledPlacements.length - 1]!;
  assert.equal(second.parityPaddingBeforeMin, 1);
  assert.equal(second.startPageMin, 3);
  assert.equal(last.startPageMin, 8);
  assert.equal(last.endPageMin, 8);
  assert.ok(
    section.endPageMin >= last.endPageMin,
    `Expected section.endPageMin (${section.endPageMin}) >= last.endPageMin (${last.endPageMin})`
  );
  assert.equal(section.endPageMin, 8);

  // Also test interior parity padding alone (without lockedStartPage gap)
  const parityOnlySchedule = computePlacementSchedule(
    basePlacements.slice(0, 2),
    [
      {
        sectionId: 'sec-features',
        sectionLabel: 'Dosya',
        sectionRole: 'focus',
        orderIndex: 0,
        locked: false,
        startPageParity: 'any',
      },
    ],
    [
      {
        articleId: basePlacements[1]!.articleId,
        startPageParity: 'recto',
      },
    ]
  );
  const paritySection = parityOnlySchedule.sections[0]!;
  const parityLast = parityOnlySchedule.scheduledPlacements[1]!;
  assert.equal(parityLast.parityPaddingBeforeMin, 1);
  assert.equal(parityLast.endPageMin, 3);
  assert.ok(
    paritySection.endPageMin >= parityLast.endPageMin,
    `Expected paritySection.endPageMin (${paritySection.endPageMin}) >= parityLast.endPageMin (${parityLast.endPageMin})`
  );
  assert.equal(paritySection.endPageMin, 3);
});
