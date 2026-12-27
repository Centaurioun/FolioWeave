import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AlternativeIssuePlanProposal,
  IssuePlanArticleItem,
  IssueSectionConstraint,
} from '../packages/contracts/src/index.ts';
import {
  computeOptimizationDraftFingerprint,
  resolveSelectedCandidate,
  stageCandidatePlanArticles,
} from '../src/lib/issue-plan-staging.ts';

function makeDraftItem(overrides: Partial<IssuePlanArticleItem> = {}): IssuePlanArticleItem {
  return {
    articleId: 'art-1',
    position: 1,
    sectionLabel: 'Dosya',
    sectionId: 'sec-dosya',
    archetypeCandidates: ['arch-feature'],
    estimatedPages: {
      min: 4,
      max: 6,
      source: 'heuristic-unmeasured',
      rationale: 'Draft estimate',
    },
    targetIssueFileId: 'idml-file-1',
    targetStoryId: 'u101',
    bindingStatus: 'inferred',
    locked: false,
    reviewRequired: true,
    notes: 'Editör notu: açılış görseli tam sayfa',
    ...overrides,
  };
}

test('stageCandidatePlanArticles preserves unlocked IDML story bindings, bindingStatus, notes, and sectionId', () => {
  const currentItems: IssuePlanArticleItem[] = [
    makeDraftItem({
      articleId: 'art-1',
      position: 1,
      targetIssueFileId: 'idml-file-1',
      targetStoryId: 'u101',
      bindingStatus: 'inferred',
      notes: 'Editör notu: açılış görseli tam sayfa',
      sectionId: 'sec-dosya',
      locked: false,
    }),
    makeDraftItem({
      articleId: 'art-2',
      position: 2,
      sectionLabel: 'Söyleşi',
      sectionId: 'sec-soylesi',
      targetIssueFileId: 'idml-file-1',
      targetStoryId: 'u202',
      bindingStatus: 'confirmed',
      notes: 'Kilitli söyleşi',
      locked: true,
    }),
  ];

  // Optimizer output omits unlocked targetIssueFileId/targetStoryId and overwrites bindingStatus/notes
  const candidateArticles: IssuePlanArticleItem[] = [
    {
      articleId: 'art-2',
      position: 1,
      sectionLabel: 'Söyleşi',
      sectionId: 'sec-soylesi',
      archetypeCandidates: ['arch-interview'],
      estimatedPages: {
        min: 3,
        max: 3,
        source: 'heuristic-unmeasured',
        rationale: 'Compact estimate',
      },
      targetIssueFileId: 'idml-file-1',
      targetStoryId: 'u202',
      bindingStatus: 'confirmed',
      locked: true,
      reviewRequired: true,
      notes: 'Planner generated note',
    },
    {
      articleId: 'art-1',
      position: 2,
      sectionLabel: 'Dosya',
      archetypeCandidates: ['arch-feature-compact'],
      estimatedPages: {
        min: 4,
        max: 4,
        source: 'heuristic-unmeasured',
        rationale: '[Sıkıştırılmış alt-sınır adayı: max=4 s.]',
      },
      bindingStatus: 'unassigned',
      locked: false,
      reviewRequired: true,
      notes: 'Planner generated note',
    },
  ];

  const staged = stageCandidatePlanArticles(candidateArticles, currentItems);

  assert.equal(staged.length, 2);

  // First item (art-2, locked)
  assert.equal(staged[0].articleId, 'art-2');
  assert.equal(staged[0].position, 1);
  assert.equal(staged[0].targetIssueFileId, 'idml-file-1');
  assert.equal(staged[0].targetStoryId, 'u202');
  assert.equal(staged[0].bindingStatus, 'confirmed');
  assert.equal(staged[0].notes, 'Kilitli söyleşi');
  assert.equal(staged[0].sectionId, 'sec-soylesi');
  assert.deepEqual(staged[0].estimatedPages, candidateArticles[0].estimatedPages);

  // Second item (art-1, unlocked) must preserve IDML story bindings, bindingStatus, notes, and sectionId
  assert.equal(staged[1].articleId, 'art-1');
  assert.equal(staged[1].position, 2);
  assert.equal(staged[1].targetIssueFileId, 'idml-file-1');
  assert.equal(staged[1].targetStoryId, 'u101');
  assert.equal(staged[1].bindingStatus, 'inferred');
  assert.equal(staged[1].notes, 'Editör notu: açılış görseli tam sayfa');
  assert.equal(staged[1].sectionId, 'sec-dosya');
  assert.deepEqual(staged[1].archetypeCandidates, ['arch-feature-compact']);
  assert.equal(staged[1].estimatedPages.min, 4);
  assert.equal(staged[1].estimatedPages.max, 4);

  // Ensure defensive cloning (mutating staged does not mutate candidate input)
  staged[1].estimatedPages.max = 99;
  staged[1].archetypeCandidates.push('mutated');
  assert.equal(candidateArticles[1].estimatedPages.max, 4);
  assert.deepEqual(candidateArticles[1].archetypeCandidates, ['arch-feature-compact']);
});

test('stageCandidatePlanArticles drops deferred articles cleanly and renumbers positions 1..N', () => {
  const currentItems: IssuePlanArticleItem[] = [
    makeDraftItem({ articleId: 'art-keep', position: 1, targetIssueFileId: 'f1', targetStoryId: 's1' }),
    makeDraftItem({ articleId: 'art-defer', position: 2, targetIssueFileId: 'f1', targetStoryId: 's2' }),
    makeDraftItem({ articleId: 'art-keep-2', position: 3, targetIssueFileId: null, targetStoryId: null, bindingStatus: 'unassigned', notes: undefined }),
  ];

  const deferCandidateArticles: IssuePlanArticleItem[] = [
    {
      articleId: 'art-keep',
      position: 1,
      sectionLabel: 'Dosya',
      sectionId: 'sec-dosya',
      archetypeCandidates: ['arch-feature'],
      estimatedPages: { min: 4, max: 6, source: 'heuristic-unmeasured' },
      bindingStatus: 'unassigned',
      locked: false,
      reviewRequired: true,
    },
    {
      articleId: 'art-keep-2',
      position: 3,
      sectionLabel: 'Dosya',
      sectionId: 'sec-dosya',
      archetypeCandidates: ['arch-essay'],
      estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
      bindingStatus: 'unassigned',
      locked: false,
      reviewRequired: true,
      notes: 'Optimizer note for article without draft notes',
    },
  ];

  const staged = stageCandidatePlanArticles(deferCandidateArticles, currentItems);

  assert.deepEqual(staged.map((item) => item.articleId), ['art-keep', 'art-keep-2']);
  assert.deepEqual(staged.map((item) => item.position), [1, 2]);
  assert.equal(staged[0].targetIssueFileId, 'f1');
  assert.equal(staged[0].targetStoryId, 's1');
  assert.equal(staged[1].targetIssueFileId, null);
  assert.equal(staged[1].targetStoryId, null);
  assert.equal(staged[1].notes, 'Optimizer note for article without draft notes');
});

test('stageCandidatePlanArticles omits sectionId when neither candidate nor draft defines it', () => {
  const currentItems: IssuePlanArticleItem[] = [
    makeDraftItem({ articleId: 'art-no-sec', sectionId: undefined }),
  ];
  const candidateArticles: IssuePlanArticleItem[] = [
    {
      articleId: 'art-no-sec',
      position: 1,
      sectionLabel: 'Deneme',
      archetypeCandidates: ['arch-essay'],
      estimatedPages: { min: 2, max: 2, source: 'heuristic-unmeasured' },
      bindingStatus: 'unassigned',
      locked: false,
      reviewRequired: true,
    },
  ];

  const staged = stageCandidatePlanArticles(candidateArticles, currentItems);
  assert.equal('sectionId' in staged[0], false);
});

test('resolveSelectedCandidate defaults to first candidate, selects by candidateId, and returns null when empty', () => {
  const c1 = { candidateId: 'plan-1-primary', strategy: 'primary-balanced' } as AlternativeIssuePlanProposal;
  const c2 = { candidateId: 'plan-1-alt-compact', strategy: 'compact-minimum-pages' } as AlternativeIssuePlanProposal;

  assert.equal(resolveSelectedCandidate({ candidatePlans: [c1, c2] }, null), c1);
  assert.equal(resolveSelectedCandidate({ candidatePlans: [c1, c2] }, 'plan-1-alt-compact'), c2);
  assert.equal(resolveSelectedCandidate({ candidatePlans: [c1, c2] }, 'non-existent'), c1);
  assert.equal(resolveSelectedCandidate({ candidatePlans: [] }, null), null);
  assert.equal(resolveSelectedCandidate({ candidatePlans: [] }, 'plan-1-primary'), null);
});

test('computeOptimizationDraftFingerprint changes when items, targetPageBudget, or sectionConstraints change', () => {
  const baseItems: IssuePlanArticleItem[] = [makeDraftItem()];
  const baseConstraints: IssueSectionConstraint[] = [
    {
      sectionId: 'sec-dosya',
      sectionLabel: 'Dosya',
      orderIndex: 0,
      locked: false,
      startPageParity: 'any',
    },
  ];

  const fpBase = computeOptimizationDraftFingerprint({
    items: baseItems,
    targetPageBudget: 64,
    sectionConstraints: baseConstraints,
  });
  const fpSame = computeOptimizationDraftFingerprint({
    items: [makeDraftItem()],
    targetPageBudget: 64,
    sectionConstraints: [{ ...baseConstraints[0] }],
  });
  assert.equal(fpBase, fpSame);

  const fpBudgetChanged = computeOptimizationDraftFingerprint({
    items: baseItems,
    targetPageBudget: 48,
    sectionConstraints: baseConstraints,
  });
  assert.notEqual(fpBase, fpBudgetChanged);

  const fpItemsChanged = computeOptimizationDraftFingerprint({
    items: [makeDraftItem({ locked: true })],
    targetPageBudget: 64,
    sectionConstraints: baseConstraints,
  });
  assert.notEqual(fpBase, fpItemsChanged);

  const fpConstraintsChanged = computeOptimizationDraftFingerprint({
    items: baseItems,
    targetPageBudget: 64,
    sectionConstraints: [{ ...baseConstraints[0], startPageParity: 'recto' }],
  });
  assert.notEqual(fpBase, fpConstraintsChanged);
});
