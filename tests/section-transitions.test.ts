import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test, { before } from 'node:test';
import { SCHEMA_VERSION, type VersionedIssuePlan } from '../packages/contracts/src/index.ts';
import { canonicalTransitionDigest, deriveSectionTransition, type IssuePlanValidationContext } from '../packages/issue-planner/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import { buildSyntheticDocxBuffer, getSampleArchetypes } from '../packages/fixtures/src/index.ts';

const articleIds = ['article-a1', 'article-a2', 'article-b1', 'article-c1'];
let context: IssuePlanValidationContext & { articles?: Awaited<ReturnType<typeof parseDocxBuffer>>[]; fallbackArchetypes?: ReturnType<typeof getSampleArchetypes> };
before(async () => {
  const buffer = await buildSyntheticDocxBuffer('plain-article');
  const articles = await Promise.all(articleIds.map((articleId) => parseDocxBuffer(buffer, { articleId, sourceFileId: `file-${articleId}`, fileName: `${articleId}.docx`, isSampleData: true })));
  const fallbackArchetypes = getSampleArchetypes();
  context = { articles, fallbackArchetypes, knownArticleIds: new Set(articleIds), knownArchetypeIds: new Set(['arch-standard', ...fallbackArchetypes.map((entry) => entry.archetypeId)]), inspectedIdmlByFileId: new Map() };
});
function plan(status: VersionedIssuePlan['status'] = 'proposed'): VersionedIssuePlan {
  const sectionConstraints = [
    { sectionId: 'section-a', sectionLabel: 'A', orderIndex: 0, locked: false, startPageParity: 'any' as const },
    { sectionId: 'section-b', sectionLabel: 'B', orderIndex: 1, locked: false, startPageParity: 'any' as const },
    { sectionId: 'section-c', sectionLabel: 'C', orderIndex: 2, locked: false, startPageParity: 'any' as const },
  ];
  return {
    schemaVersion: SCHEMA_VERSION, planId: 'plan-transition-test', projectId: 'project-transition-test', publicationId: 'publication-test',
    issueTitle: 'Synthetic issue', issueNumber: '1', version: 1, updatedAt: '2026-11-07T00:00:00.000Z', status,
    targetPageBudget: 32, createdBy: 'user-authored', nativeLayoutVerified: false, isSampleData: false, sectionConstraints,
    articles: articleIds.map((articleId, index) => ({ articleId, position: index + 1, sectionId: index < 2 ? 'section-a' : index === 2 ? 'section-b' : 'section-c', sectionLabel: index < 2 ? 'A' : index === 2 ? 'B' : 'C', archetypeCandidates: ['arch-standard'], estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const }, bindingStatus: 'unassigned' as const, locked: false, reviewRequired: true })),
  };
}

test('move preserves article/source identity and leaves ordinary data unchanged', () => {
  const current = plan();
  const before = current.articles[0];
  const result = deriveSectionTransition(current, { type: 'move-article', articleId: before.articleId, sourceSectionId: 'section-a', destinationSectionId: 'section-b', unlockSectionIds: [] }, context);
  const moved = result.plan.articles.find((item) => item.articleId === before.articleId)!;
  assert.equal(moved.sectionId, 'section-b');
  assert.equal(moved.articleId, before.articleId);
  assert.equal(result.plan.version, 2);
  assert.equal(result.plan.status, 'proposed');
});

test('split requires a complete disjoint membership partition and preserves selected source identity', () => {
  const current = plan();
  const result = deriveSectionTransition(current, { type: 'split-section', sourceSectionId: 'section-a', survivingArticleIds: ['article-a1'], newArticleIds: ['article-a2'], survivingConstraint: current.sectionConstraints![0]!, newSection: { sectionId: 'section-a-new', sectionLabel: 'A2', orderIndex: 3, locked: false, startPageParity: 'any' }, constraintDistributionReviewed: true, unlockSectionIds: [] }, context);
  assert.equal(result.plan.articles.find((item) => item.articleId === 'article-a1')?.sectionId, 'section-a');
  assert.equal(result.plan.articles.find((item) => item.articleId === 'article-a2')?.sectionId, 'section-a-new');
  assert.deepEqual(result.createdSectionIds, ['section-a-new']);
  assert.throws(() => deriveSectionTransition(current, { type: 'split-section', sourceSectionId: 'section-a', survivingArticleIds: ['article-a1'], newArticleIds: ['article-a1'], survivingConstraint: current.sectionConstraints![0]!, newSection: { sectionId: 'section-a-new', sectionLabel: 'A2', orderIndex: 3, locked: false, startPageParity: 'any' }, constraintDistributionReviewed: true, unlockSectionIds: [] }, context), /SPLIT_ALLOCATION_MUST_PARTITION_ALL_MEMBERS/);
});

test('merge and retirement retain articles while recording retired section IDs', () => {
  const current = plan();
  const merged = deriveSectionTransition(current, { type: 'merge-sections', sectionIds: ['section-a', 'section-b'], survivingSectionId: 'section-a', resultConstraint: { ...current.sectionConstraints![0]!, sectionLabel: 'Merged' }, constraintResolutionReviewed: true, unlockSectionIds: [] }, context);
  assert.deepEqual(merged.retiredSectionIds, ['section-b']);
  assert.equal(merged.plan.articles.length, articleIds.length);
  const retired = deriveSectionTransition(current, { type: 'retire-section', sectionId: 'section-a', reassignments: [{ articleId: 'article-a1', destinationSectionId: 'section-b' }, { articleId: 'article-a2', destinationSectionId: 'section-b' }], unlockSectionIds: [] }, context);
  assert.deepEqual(retired.retiredSectionIds, ['section-a']);
  assert.equal(retired.plan.articles.length, articleIds.length);
});

test('locked membership changes require an explicit unlock and preview digest is stable', () => {
  const locked = plan(); locked.sectionConstraints![0]!.locked = true;
  const operation = { type: 'move-article' as const, articleId: 'article-a1', sourceSectionId: 'section-a', destinationSectionId: 'section-b', unlockSectionIds: [] };
  assert.throws(() => deriveSectionTransition(locked, operation, context), /EXPLICIT_UNLOCK/);
  const authorized = deriveSectionTransition(locked, { ...operation, unlockSectionIds: ['section-a'] }, context);
  assert.equal(authorized.plan.sectionConstraints?.find((section) => section.sectionId === 'section-a')?.locked, false);
  assert.equal(canonicalTransitionDigest({ b: 2, a: 1 }), canonicalTransitionDigest({ a: 1, b: 2 }));
  assert.equal(canonicalTransitionDigest('abc'), crypto.createHash('sha256').update(JSON.stringify('abc')).digest('hex'));
});

test('all material status states return to proposed and legacy plans are refused', () => {
  for (const status of ['approved', 'processing', 'structurally-validated', 'native-verified', 'failed'] as const) {
    const current = plan(status);
    const next = deriveSectionTransition(current, { type: 'move-article', articleId: 'article-a1', sourceSectionId: 'section-a', destinationSectionId: 'section-b', unlockSectionIds: [] }, context);
    assert.equal(next.plan.status, 'proposed', status);
  }
  const legacy = plan(); delete legacy.sectionConstraints;
  assert.throws(() => deriveSectionTransition(legacy, { type: 'move-article', articleId: 'article-a1', sourceSectionId: 'section-a', destinationSectionId: 'section-b', unlockSectionIds: [] }, context), /LEGACY_SECTION_IDENTITIES/);
});
