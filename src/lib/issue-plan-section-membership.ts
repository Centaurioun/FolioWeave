import type { IssuePlanArticleItem, IssueSectionConstraint } from '../../packages/contracts/src/index.ts';

function hasSectionMembershipChanged(
  sectionId: string,
  baseArticles: readonly IssuePlanArticleItem[],
  nextArticles: readonly IssuePlanArticleItem[]
): boolean {
  const beforeMembers = baseArticles
    .filter((a) => a.sectionId === sectionId)
    .map((a) => a.articleId)
    .sort();
  const afterMembers = nextArticles
    .filter((a) => a.sectionId === sectionId)
    .map((a) => a.articleId)
    .sort();
  if (beforeMembers.length !== afterMembers.length) return true;
  return beforeMembers.some((id, index) => id !== afterMembers[index]);
}

export function collectAffectedSectionIds(
  baseConstraints: readonly IssueSectionConstraint[],
  nextSectionConstraints: readonly IssueSectionConstraint[],
  baseArticles: readonly IssuePlanArticleItem[],
  nextArticles: readonly IssuePlanArticleItem[]
): string[] {
  const nextSectionIdSet = new Set(nextSectionConstraints.map((s) => s.sectionId));
  const affected: string[] = [];
  for (const prev of baseConstraints) {
    if (
      !nextSectionIdSet.has(prev.sectionId) ||
      hasSectionMembershipChanged(prev.sectionId, baseArticles, nextArticles)
    ) {
      affected.push(prev.sectionId);
    }
  }
  return [...new Set(affected)].sort();
}
