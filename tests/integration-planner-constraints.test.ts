import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSyntheticTwentyArticleCorpus, planWholeIssue, validateAndOptimizeIssueBudget } from '../packages/issue-planner/src/index.ts';
import { isVerifiedRealProvenance } from '../packages/issue-planner/src/design-dna-adapter.ts';

function base() {
  return planWholeIssue({ planId: 'integration-constraints', projectId: 'synthetic', publicationId: 'synthetic',
    issueTitle: 'Synthetic', issueNumber: '1', targetPageBudget: 100, articles: buildSyntheticTwentyArticleCorpus() });
}

test('section minimum and maximum budgets constrain the actual scheduled section range', () => {
  const result = base();
  const section = result.sections.find((item) => item.estimatedMinPages > 1)!;
  for (const limits of [{ minPageBudget: section.estimatedMaxPages + 1 }, { maxPageBudget: section.estimatedMinPages - 1 }]) {
    const report = validateAndOptimizeIssueBudget({ plan: result.plan, placements: result.placements,
      sectionConstraints: [{ sectionId: section.sectionId, sectionLabel: section.sectionLabel, sectionRole: section.sectionRole,
        locked: false, startPageParity: 'any', ...limits }] });
    assert.equal(report.valid, false);
    assert.ok(report.diagnostics.some((d) => d.severity === 'error' && d.affectedSectionIds.includes(section.sectionId)));
  }
});

test('a locked article position outside the issue cannot silently become floating', () => {
  const result = base();
  const report = validateAndOptimizeIssueBudget({ plan: result.plan, placements: result.placements,
    lockedArticles: [{ articleId: result.plan.articles[0].articleId, lockedPosition: result.plan.articles.length + 1 }] });
  assert.equal(report.valid, false);
  assert.ok(report.diagnostics.some((d) => d.code === 'LOCKED_POSITION_OUT_OF_BOUNDS'));
});

test('an approved metadata claim and arbitrary hex digest are not verified source provenance', () => {
  assert.equal(isVerifiedRealProvenance({ issueId: 'claimed-issue', sourceSha256: 'a'.repeat(64), reviewLifecycleStatus: 'approved' }, 'verified'), false);
});
