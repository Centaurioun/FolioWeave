import assert from 'node:assert/strict';
import test from 'node:test';
import type { VersionedIssuePlan } from '../packages/contracts/src/index.ts';
import { assertDnaV3PlacementConstraintsSupported } from '../src/server/issue-composition-service.ts';

const minimalPlan = (overrides: Partial<Pick<VersionedIssuePlan, 'articles' | 'sectionConstraints'>> = {}) => ({
  articles: [
    { articleId: 'article-a', locked: false, sectionId: undefined },
    { articleId: 'article-b', locked: false, sectionId: undefined },
  ],
  ...overrides,
}) as VersionedIssuePlan;

test('DNA v3 refuses selected locked article placements and constrained sections', () => {
  const lockedPlan = minimalPlan({
    articles: [
      { articleId: 'article-a', locked: true, sectionId: undefined },
      { articleId: 'article-b', locked: false, sectionId: undefined },
    ] as VersionedIssuePlan['articles'],
  });
  assert.throws(
    () => assertDnaV3PlacementConstraintsSupported(lockedPlan, ['article-a', 'article-b']),
    /OVERFLOW_PROFILE_LOCKED_ARTICLE_UNSUPPORTED/
  );
  assert.doesNotThrow(() => assertDnaV3PlacementConstraintsSupported(lockedPlan, ['article-b']));

  const sectionPlan = minimalPlan({
    articles: [
      { articleId: 'article-a', locked: false, sectionId: 'section-a' },
      { articleId: 'article-b', locked: false, sectionId: undefined },
    ] as VersionedIssuePlan['articles'],
    sectionConstraints: [{ sectionId: 'section-a', sectionLabel: 'News' }] as VersionedIssuePlan['sectionConstraints'],
  });
  assert.throws(
    () => assertDnaV3PlacementConstraintsSupported(sectionPlan, ['article-a']),
    /OVERFLOW_PROFILE_SECTION_CONSTRAINT_UNSUPPORTED/
  );
  assert.doesNotThrow(() => assertDnaV3PlacementConstraintsSupported(sectionPlan, ['article-b']));
  assert.doesNotThrow(() => assertDnaV3PlacementConstraintsSupported(minimalPlan(), ['article-a', 'article-b']));
});
