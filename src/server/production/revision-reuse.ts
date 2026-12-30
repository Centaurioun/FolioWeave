import { z } from 'zod';
import { BindingDraft, ImagePlanDraft, LayoutSelection } from '../../../packages/contracts/src/agent-proposals.ts';
import { eligibleStories, loadLayout, prepareBindings, sourceForPlan, storyRef } from '../agent-layout.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { imagePlanState, plannedImageSource, prepareImagePlan } from '../issue-image-plan.ts';
import type { ProjectRepository } from '../repository.ts';
import { IssueError } from './issue.ts';

// Recover only choices that the editor confirmed on the exact original plan.
// A revised manuscript never inherits approval, native measurements or an output.
export function revisionReuse(repo:ProjectRepository,selection:z.infer<typeof LayoutSelection>) {
  const {plan,report}=loadLayout(repo,selection);
  const origin=plan.derivedFrom;
  if (origin?.purpose!=='manuscript-revision' || !origin.changes.length || plan.status!=='proposed')
    throw new IssueError('REVISED_DRAFT_REQUIRED');
  const prior=repo.getIssuePlan(origin.planId);
  if (!prior || prior.isSampleData || prior.projectId!==plan.projectId || prior.version!==origin.version ||
      prior.articles.length!==plan.articles.length || prior.planId===plan.planId)
    throw new IssueError('REVISION_PARENT_CHANGED');
  const targets=eligibleStories(report);
  const changes=new Map(origin.changes.map(change=>[change.position,change]));
  if (changes.size!==origin.changes.length) throw new IssueError('AMBIGUOUS_REVISIONS');
  const bindings:z.infer<typeof BindingDraft>['assignments']=[];
  const images:z.infer<typeof ImagePlanDraft>['assignments']=[];
  const rows=[];
  for (const article of plan.articles) {
    const {position}=article;
    const previous=prior.articles.find(r=>r.position===position);
    if (!previous) throw new IssueError('REVISION_ORDER_CHANGED');
    const change=changes.get(position);
    if (!change) {
      if (article.articleId!==previous.articleId) throw new IssueError('UNEXPECTED_REPLACEMENT');
      continue;
    }
    changes.delete(position);
    const source=sourceForPlan(repo,plan.projectId,article.articleId);
    const original=sourceForPlan(repo,plan.projectId,previous.articleId);
    if (change.originalSha256!==original.file.sha256 || change.replacementSha256!==source.file.sha256)
      throw new IssueError('REVISION_SOURCE_CHANGED');
    const story=previous.targetStoryId;
    if (!story || previous.bindingStatus!=='confirmed' || previous.targetIssueFileId!==selection.layoutFileId ||
        article.targetStoryId!==story || article.targetIssueFileId!==selection.layoutFileId ||
        !targets.has(storyRef(report,story)) || article.locked || previous.locked ||
        plan.sectionConstraints?.some(s=>s.sectionId===article.sectionId && s.locked))
      throw new IssueError('MANUAL_STORY_REVIEW_REQUIRED');
    const ref=storyRef(report,story);
    if (article.bindingStatus==='inferred') bindings.push({fileId:source.file.fileId,sourceSha256:source.file.sha256,storyRef:ref});
    else if (article.bindingStatus!=='confirmed') throw new IssueError('MANUAL_STORY_REVIEW_REQUIRED');
    const priorImages=prior.plannedImages?.filter(i=>i.articleId===previous.articleId)??[];
    let pendingImages=0;
    for (const image of priorImages) {
      const retained=plan.plannedImages?.find(i=>i.frameRef===image.frameRef);
      if (!retained || !imagePlanState(prior,report,image) || image.manuscriptSha256!==original.file.sha256)
        throw new IssueError('MANUAL_IMAGE_REVIEW_REQUIRED');
      if (retained.articleId===article.articleId && retained.manuscriptSha256===source.file.sha256) continue;
      if (fingerprint(image)!==fingerprint(retained)) throw new IssueError('IMAGE_CHOICE_CHANGED');
      plannedImageSource(repo,plan.projectId,image.fileId,image.sourceSha256);
      images.push({position,frameRef:image.frameRef,fileId:image.fileId,sourceSha256:image.sourceSha256,fit:image.fit});
      pendingImages++;
    }
    rows.push({position,storyRef:ref,originalSha256:original.file.sha256,revisedSha256:source.file.sha256,
      needsStoryConfirmation:article.bindingStatus==='inferred',pendingImages});
  }
  if (changes.size) throw new IssueError('REVISION_POSITION_MISSING');
  if (bindings.length) {
    const draft=BindingDraft.parse({...selection,assignments:bindings});
    prepareBindings(repo,draft);
    return {rows,proposal:{kind:'bind_stories' as const,...draft}};
  }
  if (images.length) {
    if (images.length>40) throw new IssueError('MANUAL_IMAGE_BATCH_REQUIRED');
    const draft=ImagePlanDraft.parse({...selection,assignments:images,remove:[]});
    const {digest,review}=prepareImagePlan(repo,draft);
    if (review.changes.some(c=>!c.sameStoryPage)) throw new IssueError('REVIEW_REVISED_IMAGE_PAGES');
    return {rows,proposal:{kind:'plan_images' as const,...draft,digest}};
  }
  return {rows,proposal:null};
}
