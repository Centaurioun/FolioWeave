import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AlternativeIssuePlanProposal,
  IssuePlanArticleItem,
  IssueSectionConstraint,
} from '../packages/contracts/src/index.ts';
import {
  evaluateCandidateSectionCompatibility,
  evaluateCandidateStagingGate,
  serializeOptimizePreviewInputs,
  stageCandidateIntoDraftItems,
} from '../src/lib/issue-plan-candidate-staging.ts';

function makeArticleItem(overrides: Partial<IssuePlanArticleItem> & { articleId: string }): IssuePlanArticleItem {
  return {
    position: 1,
    sectionLabel: 'Dosya',
    archetypeCandidates: ['arch-feature-01'],
    estimatedPages: {
      min: 4,
      max: 6,
      source: 'heuristic-unmeasured',
      rationale: 'Sezgisel tahmin',
    },
    targetIssueFileId: null,
    targetStoryId: null,
    bindingStatus: 'unassigned',
    locked: false,
    reviewRequired: true,
    ...overrides,
  };
}

function makeCandidate(
  articles: IssuePlanArticleItem[],
  overrides: Partial<AlternativeIssuePlanProposal> = {}
): AlternativeIssuePlanProposal {
  return {
    candidateId: 'plan-1-alt-compact',
    strategy: 'compact-minimum-pages',
    label: 'Sıkıştırılmış Alt-Sınır Planı',
    explanation: 'Alt sınır yerleşimi',
    tradeoffs: ['Sezgisel alt sınır'],
    resolvedViolationCodes: [],
    deferredArticleIds: [],
    totalMinPages: 8,
    totalMaxPages: 8,
    fitsTargetBudgetAtMin: true,
    fitsTargetBudgetAtMax: true,
    plan: {
      schemaVersion: '1.0.0',
      planId: 'plan-1-alt-compact',
      projectId: 'proj-1',
      publicationId: 'pub-1',
      issueTitle: 'Sayı 12',
      issueNumber: '12',
      version: 2,
      updatedAt: '2026-10-27T00:00:00.000Z',
      status: 'proposed',
      targetPageBudget: 16,
      articles,
      createdBy: 'user-or-ai-proposal',
      nativeLayoutVerified: false,
      isSampleData: false,
    },
    placements: [],
    sections: [],
    ...overrides,
  };
}

test('serializeOptimizePreviewInputs is deterministic across key order and sensitive to draft mutations', () => {
  const itemA = makeArticleItem({ articleId: 'art-1', position: 1, sectionId: 'sec-1' });
  const itemB = makeArticleItem({ articleId: 'art-2', position: 2, sectionId: 'sec-2' });
  const constraint: IssueSectionConstraint = {
    sectionId: 'sec-1',
    sectionLabel: 'Dosya',
    orderIndex: 0,
    locked: false,
    startPageParity: 'any',
  };

  const first = serializeOptimizePreviewInputs({
    issueTitle: 'Sayı 12',
    issueNumber: '12',
    targetPageBudget: 16,
    articles: [itemA, itemB],
    sectionConstraints: [constraint],
  });

  // Same semantic data with different property insertion order
  const reorderedArticle: IssuePlanArticleItem = {
    reviewRequired: true,
    locked: false,
    bindingStatus: 'unassigned',
    targetStoryId: null,
    targetIssueFileId: null,
    estimatedPages: {
      rationale: 'Sezgisel tahmin',
      source: 'heuristic-unmeasured',
      max: 6,
      min: 4,
    },
    archetypeCandidates: ['arch-feature-01'],
    sectionLabel: 'Dosya',
    sectionId: 'sec-1',
    position: 1,
    articleId: 'art-1',
  };

  const second = serializeOptimizePreviewInputs({
    issueTitle: 'Sayı 12',
    issueNumber: '12',
    targetPageBudget: 16,
    articles: [reorderedArticle, itemB],
    sectionConstraints: [constraint],
  });

  assert.equal(first, second);

  const mutatedBudget = serializeOptimizePreviewInputs({
    issueTitle: 'Sayı 12',
    issueNumber: '12',
    targetPageBudget: 20,
    articles: [itemA, itemB],
    sectionConstraints: [constraint],
  });
  assert.notEqual(first, mutatedBudget);
});

test('stageCandidateIntoDraftItems preserves unlocked and locked IDML story bindings while excluding deferred articles', () => {
  const currentItems: IssuePlanArticleItem[] = [
    makeArticleItem({
      articleId: 'art-1',
      position: 1,
      sectionId: 'sec-1',
      targetIssueFileId: 'file-idml-1',
      targetStoryId: 'u100',
      bindingStatus: 'confirmed',
      locked: false,
    }),
    makeArticleItem({
      articleId: 'art-2',
      position: 2,
      sectionId: 'sec-1',
      targetIssueFileId: 'file-idml-1',
      targetStoryId: 'u200',
      bindingStatus: 'inferred',
      locked: true,
    }),
    makeArticleItem({
      articleId: 'art-3',
      position: 3,
      sectionId: 'sec-1',
      targetIssueFileId: 'file-idml-1',
      targetStoryId: 'u300',
      bindingStatus: 'inferred',
      locked: false,
    }),
  ];

  // Candidate omits targetIssueFileId/targetStoryId on unlocked art-1 (matching whole-issue-planner behavior)
  // and defers art-3.
  const candidate = makeCandidate(
    [
      {
        articleId: 'art-2',
        position: 1,
        sectionId: 'sec-1',
        sectionLabel: 'Dosya',
        archetypeCandidates: ['arch-feature-01'],
        estimatedPages: { min: 4, max: 4, source: 'heuristic-unmeasured' },
        targetIssueFileId: 'file-idml-1',
        targetStoryId: 'u200',
        bindingStatus: 'inferred',
        locked: true,
        reviewRequired: true,
      },
      {
        articleId: 'art-1',
        position: 2,
        sectionId: 'sec-1',
        sectionLabel: 'Dosya',
        archetypeCandidates: ['arch-feature-01'],
        estimatedPages: { min: 4, max: 4, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
    ],
    {
      strategy: 'defer-unlocked-overflow',
      deferredArticleIds: ['art-3'],
    }
  );

  const staged = stageCandidateIntoDraftItems(candidate, currentItems);
  assert.equal(staged.length, 2);
  assert.deepEqual(
    staged.map((item) => item.articleId),
    ['art-2', 'art-1']
  );
  assert.deepEqual(
    staged.map((item) => item.position),
    [1, 2]
  );

  // Unlocked art-1 preserved its existing confirmed IDML story binding
  const stagedArt1 = staged.find((item) => item.articleId === 'art-1')!;
  assert.equal(stagedArt1.targetIssueFileId, 'file-idml-1');
  assert.equal(stagedArt1.targetStoryId, 'u100');
  assert.equal(stagedArt1.bindingStatus, 'confirmed');
  assert.equal(stagedArt1.estimatedPages.max, 4);

  // Locked art-2 preserved its existing inferred IDML story binding
  const stagedArt2 = staged.find((item) => item.articleId === 'art-2')!;
  assert.equal(stagedArt2.targetIssueFileId, 'file-idml-1');
  assert.equal(stagedArt2.targetStoryId, 'u200');
  assert.equal(stagedArt2.bindingStatus, 'inferred');
});

test('evaluateCandidateSectionCompatibility detects empty persisted sections and reports preserved bindings', () => {
  const constraints: IssueSectionConstraint[] = [
    { sectionId: 'sec-1', sectionLabel: 'Dosya', orderIndex: 0, locked: false, startPageParity: 'any' },
    { sectionId: 'sec-2', sectionLabel: 'Söyleşi', orderIndex: 1, locked: false, startPageParity: 'any' },
  ];
  const currentItems: IssuePlanArticleItem[] = [
    makeArticleItem({
      articleId: 'art-1',
      position: 1,
      sectionId: 'sec-1',
      targetIssueFileId: 'file-idml-1',
      targetStoryId: 'u100',
      bindingStatus: 'confirmed',
    }),
    makeArticleItem({
      articleId: 'art-2',
      position: 2,
      sectionId: 'sec-2',
    }),
  ];

  // Candidate that drops art-2 leaves sec-2 empty
  const incompatibleCandidate = makeCandidate(
    [makeArticleItem({ articleId: 'art-1', position: 1, sectionId: 'sec-1' })],
    { deferredArticleIds: ['art-2'] }
  );
  const badReport = evaluateCandidateSectionCompatibility(
    incompatibleCandidate,
    currentItems,
    constraints,
    { status: 'proposed', articles: currentItems, sectionConstraints: constraints }
  );
  assert.equal(badReport.compatible, false);
  assert.deepEqual(badReport.emptySectionIds, ['sec-2']);
  assert.equal(badReport.preservedBindings.length, 1);
  assert.equal(badReport.preservedBindings[0].targetStoryId, 'u100');

  // Candidate keeping both sections is compatible
  const compatibleCandidate = makeCandidate([
    makeArticleItem({ articleId: 'art-1', position: 1, sectionId: 'sec-1' }),
    makeArticleItem({ articleId: 'art-2', position: 2, sectionId: 'sec-2' }),
  ]);
  const okReport = evaluateCandidateSectionCompatibility(
    compatibleCandidate,
    currentItems,
    constraints,
    { status: 'proposed', articles: currentItems, sectionConstraints: constraints }
  );
  assert.equal(okReport.compatible, true);
  assert.deepEqual(okReport.issues, []);
  assert.equal(okReport.preservedBindings.length, 1);
});

test('evaluateCandidateStagingGate enforces planVersion, externalPlanChanged, input drift, digest, compatibility, and heuristic acknowledgment', () => {
  const okCompatibility = {
    compatible: true,
    emptySectionIds: [],
    emptySectionLabels: [],
    missingLockedArticleIds: [],
    unknownSectionIds: [],
    issues: [],
    preservedBindings: [],
  };

  // All clear
  const passing = evaluateCandidateStagingGate({
    previewPlanVersion: 3,
    currentPlanVersion: 3,
    externalPlanChanged: false,
    previewInputKey: 'key-1',
    currentInputKey: 'key-1',
    previewInputDigest: 'abc123',
    expectedInputDigest: 'abc123',
    sectionCompatibility: okCompatibility,
    heuristicAcknowledged: true,
  });
  assert.equal(passing.canStage, true);
  assert.deepEqual(passing.blockingReasons, []);

  // Unchecked heuristic acknowledgment
  const unacknowledged = evaluateCandidateStagingGate({
    previewPlanVersion: 3,
    currentPlanVersion: 3,
    externalPlanChanged: false,
    previewInputKey: 'key-1',
    currentInputKey: 'key-1',
    sectionCompatibility: okCompatibility,
    heuristicAcknowledged: false,
  });
  assert.equal(unacknowledged.canStage, false);
  assert.ok(unacknowledged.blockingReasons.some((r) => r.includes('heuristic-unmeasured')));

  // Stale planVersion drift
  const staleVersion = evaluateCandidateStagingGate({
    previewPlanVersion: 2,
    currentPlanVersion: 3,
    externalPlanChanged: false,
    previewInputKey: 'key-1',
    currentInputKey: 'key-1',
    sectionCompatibility: okCompatibility,
    heuristicAcknowledged: true,
  });
  assert.equal(staleVersion.canStage, false);
  assert.equal(staleVersion.isStalePlanVersion, true);

  // External plan change
  const externalChanged = evaluateCandidateStagingGate({
    previewPlanVersion: 3,
    currentPlanVersion: 3,
    externalPlanChanged: true,
    previewInputKey: 'key-1',
    currentInputKey: 'key-1',
    sectionCompatibility: okCompatibility,
    heuristicAcknowledged: true,
  });
  assert.equal(externalChanged.canStage, false);

  // Draft input key drift
  const driftedKey = evaluateCandidateStagingGate({
    previewPlanVersion: 3,
    currentPlanVersion: 3,
    externalPlanChanged: false,
    previewInputKey: 'key-1',
    currentInputKey: 'key-2',
    sectionCompatibility: okCompatibility,
    heuristicAcknowledged: true,
  });
  assert.equal(driftedKey.canStage, false);
  assert.equal(driftedKey.hasDraftInputDrift, true);

  // Input digest drift
  const driftedDigest = evaluateCandidateStagingGate({
    previewPlanVersion: 3,
    currentPlanVersion: 3,
    externalPlanChanged: false,
    previewInputKey: 'key-1',
    currentInputKey: 'key-1',
    previewInputDigest: 'digest-a',
    expectedInputDigest: 'digest-b',
    sectionCompatibility: okCompatibility,
    heuristicAcknowledged: true,
  });
  assert.equal(driftedDigest.canStage, false);
  assert.equal(driftedDigest.hasDraftInputDrift, true);

  // Section incompatibility
  const badSection = evaluateCandidateStagingGate({
    previewPlanVersion: 3,
    currentPlanVersion: 3,
    externalPlanChanged: false,
    previewInputKey: 'key-1',
    currentInputKey: 'key-1',
    sectionCompatibility: {
      ...okCompatibility,
      compatible: false,
      emptySectionIds: ['sec-2'],
      emptySectionLabels: ['Söyleşi'],
      issues: ['"Söyleşi" bölümü üyesiz kalır.'],
    },
    heuristicAcknowledged: true,
  });
  assert.equal(badSection.canStage, false);
  assert.equal(badSection.hasSectionIncompatibility, true);
});

test('staging keeps exact draft notes by article ID, including a deliberately empty note', () => {
  const current = [
    makeArticleItem({ articleId: 'a', notes: '  Editör\nnotu  ' }),
    makeArticleItem({ articleId: 'b', position: 2, notes: '' }),
    makeArticleItem({ articleId: 'c', position: 3 }),
  ];
  const proposal = makeCandidate([...current].reverse().map((item, index) => ({
    ...item, position: index + 1, notes: 'Planlayıcı açıklaması',
  })));
  assert.deepEqual(stageCandidateIntoDraftItems(proposal, current).map((item) => item.notes),
    ['Planlayıcı açıklaması', '', '  Editör\nnotu  ']);
});

test('a deferral cannot silently renumber or unlock a pinned article', () => {
  const before = makeArticleItem({ articleId: 'a' });
  const pinned = makeArticleItem({ articleId: 'b', position: 2, locked: true });
  const after = makeArticleItem({ articleId: 'c', position: 3 });
  const current = [before, pinned, after];
  const assess = (articles: IssuePlanArticleItem[], deferredArticleIds: string[]) =>
    evaluateCandidateSectionCompatibility(
      makeCandidate(articles, { strategy: 'defer-unlocked-overflow', deferredArticleIds }),
      current, [], { status: 'proposed', articles: current }
    );
  assert.equal(assess([{ ...pinned, position: 1 }, { ...after, position: 2 }], ['a']).compatible, false);
  // The staging mapper uses array order, even if a candidate still claims the old ordinal.
  assert.equal(assess([pinned, after], ['a']).compatible, false);
  assert.equal(assess([before, { ...pinned, locked: false }], ['c']).compatible, false);
  assert.equal(assess([before, pinned], ['c']).compatible, true);
});

test('staging a nonempty persisted section with changed membership requires a separate review', () => {
  const section = { sectionId: 's', sectionLabel: 'Dosya', locked: false };
  const first = makeArticleItem({ articleId: 'a', sectionId: 's' });
  const second = makeArticleItem({ articleId: 'b', sectionId: 's', position: 2 });
  const current = [first, second];
  const proposal = makeCandidate([first], { strategy: 'defer-unlocked-overflow', deferredArticleIds: ['b'] });
  for (const locked of [false, true]) {
    const saved = { status: 'proposed' as const, articles: current, sectionConstraints: [{ ...section, locked }] };
    const report = evaluateCandidateSectionCompatibility(proposal, current, [section], saved);
    assert.equal(report.compatible, false);
    assert.match(report.issues.join(' '), locked ? /kilidini açıp kaydedin/ : /üyelik değişikliğini/);
    assert.equal(evaluateCandidateStagingGate({
      previewPlanVersion: 2, currentPlanVersion: 2, externalPlanChanged: false,
      previewInputKey: 'same', currentInputKey: 'same', heuristicAcknowledged: true,
      sectionCompatibility: report,
    }).canStage, false);
  }
  // A draft-only section can still be saved, and reordering members does not change identity.
  assert.equal(evaluateCandidateSectionCompatibility(proposal, current, [section], { status: 'proposed', articles: [] }).compatible, true);
  const reversed = makeCandidate([{ ...second, position: 1 }, { ...first, position: 2 }]);
  assert.equal(evaluateCandidateSectionCompatibility(reversed, current, [section], {
    status: 'proposed', articles: current, sectionConstraints: [section],
  }).compatible, true);
});

test('approved plans admit only candidates that preserve the saved sections and ordered membership', () => {
  const first = makeArticleItem({ articleId: 'a' });
  const second = makeArticleItem({ articleId: 'b', position: 2 });
  const saved = { articles: [first, second], status: 'approved' as const };
  const renamed = [{ ...first, sectionLabel: 'Yeni etiket' }, second];
  for (const articles of [renamed, [second, first], [first]]) {
    // A changed local draft cannot become the approval baseline.
    const report = evaluateCandidateSectionCompatibility(makeCandidate(articles), articles, [], saved);
    assert.equal(report.compatible, false);
    assert.match(report.issues.join(' '), /Plan onaylı/);
  }
  const estimates = [{ ...first, estimatedPages: { ...first.estimatedPages, max: 8 } }, second];
  assert.equal(evaluateCandidateSectionCompatibility(makeCandidate(estimates), renamed, [], saved).compatible, true);
  assert.equal(evaluateCandidateSectionCompatibility(makeCandidate(renamed), saved.articles, [], {
    ...saved, status: 'proposed',
  }).compatible, true);
});

test('approval checks the draft constraints used on save even when candidate constraints differ', () => {
  const section = { sectionId: 's', sectionLabel: 'Dosya', locked: false, maxPageBudget: 8 };
  const articles = [makeArticleItem({ articleId: 'a', sectionId: 's' })];
  const saved = { status: 'approved' as const, articles, sectionConstraints: [section] };
  const candidate = makeCandidate(articles);
  assert.equal(evaluateCandidateSectionCompatibility(candidate, articles, [section], saved).compatible, true);
  const changed = [{ ...section, maxPageBudget: 7 }];
  assert.equal(evaluateCandidateSectionCompatibility(candidate, articles, changed, saved).compatible, false);
});
