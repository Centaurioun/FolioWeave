import { sourceForPlan } from '../agent-layout.ts';
import { compileArticleForComposition } from '../compiled-manuscript-composition.ts';
import type { ProjectRepository } from '../repository.ts';
import { IssueError } from './issue.ts';
import { throwRevisionConflict, validateChangeArticles } from './neon106/retouched-layout-helpers.ts';
import { validateRevisionProjection } from './revision-structured-plan.ts';

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type Baseline = Map<string, Awaited<ReturnType<typeof validateRevisionProjection>>['before']>;

export async function compileValidatedChangePair(params: {
  repo: ProjectRepository;
  projectId: string;
  oldArticleId: string;
  revisedArticleId: string;
  change: NonNullable<IssuePlan['derivedFrom']>['changes'][number];
}) {
  const { repo, projectId, oldArticleId, revisedArticleId, change } = params;
  const original = sourceForPlan(repo, projectId, oldArticleId);
  const next = sourceForPlan(repo, projectId, revisedArticleId);
  if (original.file.sha256 !== change.originalSha256 || next.file.sha256 !== change.replacementSha256) {
    throwRevisionConflict(change.position, 0);
  }
  const before = await compileArticleForComposition({ article: original.article, sourceDocxBytes: original.bytes });
  const after = await compileArticleForComposition({ article: next.article, sourceDocxBytes: next.bytes });
  return { original, next, before, after };
}

export function revisionParent(repo: ProjectRepository, plan: IssuePlan, origin: NonNullable<IssuePlan['derivedFrom']>) {
  const base = repo.getIssuePlan(origin.planId);
  if (!base || base.isSampleData || base.projectId !== plan.projectId ||
      base.version !== origin.version || base.planId === plan.planId) throw new IssueError('REVISION_PARENT_CHANGED');
  if (base.articles.length !== plan.articles.length) throw new IssueError('REVISION_ORDER_CHANGED');
  const changed = new Set(origin.changes.map(change => change.position));
  if (!changed.size || changed.size !== origin.changes.length) throw new IssueError('AMBIGUOUS_REVISIONS');
  for (const item of plan.articles) {
    const prior = base.articles.find(candidate => candidate.position === item.position);
    if (!prior || prior.targetStoryId !== item.targetStoryId || prior.targetIssueFileId !== item.targetIssueFileId) {
      throw new IssueError('REVISION_ORDER_CHANGED');
    }
    if (!changed.has(item.position) && prior.articleId !== item.articleId) throw new IssueError('UNEXPECTED_REPLACEMENT');
  }
  return base;
}

// A revised run must be able to prove and retain its original-text INDD.
// Do not place the proposed Word text in native_compose or the first proof.
export async function nativeRevisionBaseline(repo: ProjectRepository, plan: IssuePlan) {
  const origin = plan.derivedFrom;
  if (origin?.purpose !== 'manuscript-revision') return undefined;
  const base = revisionParent(repo, plan, origin);
  const baseline: Baseline = new Map();
  for (const change of origin.changes) {
    const { oldArticle, revisedArticle } = validateChangeArticles(base, plan, change.position);
    const pair = await compileValidatedChangePair({
      repo, projectId: plan.projectId, oldArticleId: oldArticle.articleId, revisedArticleId: revisedArticle.articleId, change,
    });
    const { before } = await validateRevisionProjection(pair, change.position);
    baseline.set(revisedArticle.articleId, before);
  }
  if (repo.getIssuePlan(base.planId)?.version !== base.version) throw new IssueError('REVISION_PARENT_CHANGED');
  return baseline;
}
