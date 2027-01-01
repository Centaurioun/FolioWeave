import { z } from 'zod';
import { BindingDraft, ImagePlanDraft, LayoutSelection } from '../../../packages/contracts/src/agent-proposals.ts';
import { eligibleStories, loadLayout, prepareBindings, sourceForPlan, storyRef } from '../agent-layout.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { imagePlanState, plannedImageSource, prepareImagePlan } from '../issue-image-plan.ts';
import type { ProjectRepository } from '../repository.ts';
import { IssueError } from './issue.ts';

type LayoutSelectionData = z.infer<typeof LayoutSelection>;
type LoadedLayout = ReturnType<typeof loadLayout>;
type IssuePlan = LoadedLayout['plan'];
type LayoutReport = LoadedLayout['report'];
type PlanArticle = IssuePlan['articles'][number];
type RevisionChange = NonNullable<IssuePlan['derivedFrom']>['changes'][number];
type BindingAssignment = z.infer<typeof BindingDraft>['assignments'][number];
type ImageAssignment = z.infer<typeof ImagePlanDraft>['assignments'][number];

function isValidPriorParent(prior: IssuePlan | undefined, plan: IssuePlan, originVersion: number): prior is IssuePlan {
  if (!prior || prior.isSampleData) return false;
  if (prior.projectId !== plan.projectId || prior.planId === plan.planId) return false;
  return prior.version === originVersion && prior.articles.length === plan.articles.length;
}

function resolveRevisionParent(
  repo: ProjectRepository,
  plan: IssuePlan,
): { prior: IssuePlan; changes: Map<number, RevisionChange> } {
  const origin = plan.derivedFrom;
  const isRevisedDraft = origin?.purpose === 'manuscript-revision' && origin.changes.length > 0 && plan.status === 'proposed';
  if (!isRevisedDraft) throw new IssueError('REVISED_DRAFT_REQUIRED');
  const prior = repo.getIssuePlan(origin.planId);
  if (!isValidPriorParent(prior, plan, origin.version)) {
    throw new IssueError('REVISION_PARENT_CHANGED');
  }
  const changes = new Map(origin.changes.map((change) => [change.position, change]));
  if (changes.size !== origin.changes.length) throw new IssueError('AMBIGUOUS_REVISIONS');
  return { prior, changes };
}

function isSectionLocked(plan: IssuePlan, sectionId: string | undefined): boolean {
  return Boolean(plan.sectionConstraints?.some((s) => s.sectionId === sectionId && s.locked));
}

function isPreviousBindingConfirmed(previous: PlanArticle, layoutFileId: string): boolean {
  if (!previous.targetStoryId || previous.bindingStatus !== 'confirmed') return false;
  return previous.targetIssueFileId === layoutFileId;
}

function isArticleLockedOrRestricted(plan: IssuePlan, previous: PlanArticle, article: PlanArticle): boolean {
  if (article.locked || previous.locked) return true;
  return isSectionLocked(plan, article.sectionId);
}

function assertStoryBindingReusable(ctx: {
  plan: IssuePlan;
  report: LayoutReport;
  targets: ReturnType<typeof eligibleStories>;
  layoutFileId: string;
  previous: PlanArticle;
  article: PlanArticle;
}): string {
  const { plan, report, targets, layoutFileId, previous, article } = ctx;
  if (!isPreviousBindingConfirmed(previous, layoutFileId)) {
    throw new IssueError('MANUAL_STORY_REVIEW_REQUIRED');
  }
  const story = previous.targetStoryId!;
  const ref = storyRef(report, story);
  if (article.targetStoryId !== story || article.targetIssueFileId !== layoutFileId) {
    throw new IssueError('MANUAL_STORY_REVIEW_REQUIRED');
  }
  if (!targets.has(ref) || isArticleLockedOrRestricted(plan, previous, article)) {
    throw new IssueError('MANUAL_STORY_REVIEW_REQUIRED');
  }
  return ref;
}

type ImageReuse = {
  repo: ProjectRepository;
  plan: IssuePlan;
  prior: IssuePlan;
  report: LayoutReport;
  previous: PlanArticle;
  article: PlanArticle;
  originalSha256: string;
  revisedSha256: string;
  images: ImageAssignment[];
};

type PreviousImage = NonNullable<IssuePlan['plannedImages']>[number];

function alreadyRebound(ctx: ImageReuse, image: PreviousImage) {
  const { repo, plan, prior, report, article, originalSha256, revisedSha256 } = ctx;
  const retained = plan.plannedImages?.find(item => item.frameRef === image.frameRef);
  if (!retained || !imagePlanState(prior, report, image) || image.manuscriptSha256 !== originalSha256) {
    throw new IssueError('MANUAL_IMAGE_REVIEW_REQUIRED');
  }
  const revised = retained.articleId === article.articleId && retained.manuscriptSha256 === revisedSha256;
  const expected = revised ? { ...image, articleId: article.articleId, manuscriptSha256: revisedSha256 } : image;
  if (fingerprint(retained) !== fingerprint(expected)) throw new IssueError('IMAGE_CHOICE_CHANGED');
  plannedImageSource(repo, plan.projectId, retained.fileId, retained.sourceSha256);
  return revised;
}

function collectArticleImageReuse(ctx: ImageReuse): number {
  const { prior, previous, article, images } = ctx;
  const priorImages = prior.plannedImages?.filter(i => i.articleId === previous.articleId) ?? [];
  let pendingImages = 0;
  for (const image of priorImages) {
    if (alreadyRebound(ctx, image)) continue;
    images.push({
      position: article.position,
      frameRef: image.frameRef,
      fileId: image.fileId,
      sourceSha256: image.sourceSha256,
      fit: image.fit,
      ...(image.editorial && { editorial: image.editorial }),
    });
    pendingImages++;
  }
  return pendingImages;
}

function buildReuseProposal(
  repo: ProjectRepository,
  selection: LayoutSelectionData,
  bindings: BindingAssignment[],
  images: ImageAssignment[],
) {
  if (bindings.length) {
    const draft = BindingDraft.parse({ ...selection, assignments: bindings });
    prepareBindings(repo, draft);
    return { kind: 'bind_stories' as const, ...draft };
  }
  if (images.length) {
    if (images.length > 40) throw new IssueError('MANUAL_IMAGE_BATCH_REQUIRED');
    const draft = ImagePlanDraft.parse({ ...selection, assignments: images, remove: [] });
    const { digest, review } = prepareImagePlan(repo, draft);
    if (review.changes.some((c) => !c.sameStoryPage)) throw new IssueError('REVIEW_REVISED_IMAGE_PAGES');
    return { kind: 'plan_images' as const, ...draft, digest };
  }
  return null;
}

// Recover only choices that the editor confirmed on the exact original plan.
// A revised manuscript never inherits approval, native measurements or an output.
export function revisionReuse(repo: ProjectRepository, selection: LayoutSelectionData) {
  const { plan, report } = loadLayout(repo, selection);
  const { prior, changes } = resolveRevisionParent(repo, plan);
  const targets = eligibleStories(report);
  const bindings: BindingAssignment[] = [];
  const images: ImageAssignment[] = [];
  const rows = [];

  for (const article of plan.articles) {
    const { position } = article;
    const previous = prior.articles.find((r) => r.position === position);
    if (!previous) throw new IssueError('REVISION_ORDER_CHANGED');
    const change = changes.get(position);
    if (!change) {
      if (article.articleId !== previous.articleId) throw new IssueError('UNEXPECTED_REPLACEMENT');
      continue;
    }
    changes.delete(position);
    const source = sourceForPlan(repo, plan.projectId, article.articleId);
    const original = sourceForPlan(repo, plan.projectId, previous.articleId);
    if (change.originalSha256 !== original.file.sha256 || change.replacementSha256 !== source.file.sha256) {
      throw new IssueError('REVISION_SOURCE_CHANGED');
    }
    const ref = assertStoryBindingReusable({
      plan,
      report,
      targets,
      layoutFileId: selection.layoutFileId,
      previous,
      article,
    });
    if (article.bindingStatus === 'inferred') {
      bindings.push({ fileId: source.file.fileId, sourceSha256: source.file.sha256, storyRef: ref });
    } else if (article.bindingStatus !== 'confirmed') {
      throw new IssueError('MANUAL_STORY_REVIEW_REQUIRED');
    }
    const pendingImages = collectArticleImageReuse({
      repo,
      plan,
      prior,
      report,
      previous,
      article,
      originalSha256: original.file.sha256,
      revisedSha256: source.file.sha256,
      images,
    });
    rows.push({
      position,
      storyRef: ref,
      originalSha256: original.file.sha256,
      revisedSha256: source.file.sha256,
      needsStoryConfirmation: article.bindingStatus === 'inferred',
      pendingImages,
    });
  }
  if (changes.size) throw new IssueError('REVISION_POSITION_MISSING');
  return { rows, proposal: buildReuseProposal(repo, selection, bindings, images) };
}
