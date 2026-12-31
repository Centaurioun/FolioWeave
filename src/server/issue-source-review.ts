import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import type { ProjectRepository } from './repository.ts';

// A review of existing assignments only. Execution must still run validateStoryTarget.
export function reviewIssueSources(repository: ProjectRepository, plan: VersionedIssuePlan) {
  const assigned = new Map<string, number>();
  const sections = new Map(plan.sectionConstraints?.map(s => [s.sectionId, s] as const));
  const key = (file: string, story: string) => JSON.stringify([file, story]);
  for (const item of plan.articles) {
    if (item.targetIssueFileId && item.targetStoryId) {
      const id = key(item.targetIssueFileId, item.targetStoryId);
      assigned.set(id, (assigned.get(id) ?? 0) + 1);
    }
  }
  const rows = plan.articles.map(item => {
    const findings: string[] = [];
    const article = repository.getArticle(item.articleId);
    const source = article && repository.getFile(article.sourceFileId);
    const sourceMatches = source?.projectId === plan.projectId && source.kind === 'docx' &&
      source.sha256 === article?.sourceSha256 && (source.status === 'parsed' || source.status === 'partially-parsed');
    if (!sourceMatches) findings.push('missing_or_changed_manuscript');
    else if (source.status === 'partially-parsed') findings.push('partial_import');
    if (item.reviewRequired) findings.push('editor_review');
    if (item.bindingStatus !== 'confirmed') findings.push('unconfirmed_binding');
    const layoutId = item.targetIssueFileId;
    const storyId = item.targetStoryId;
    if (!layoutId || !storyId) findings.push('missing_assignment');
    else {
      if ((assigned.get(key(layoutId, storyId)) ?? 0) > 1) findings.push('duplicate_story_assignment');
      const layout = repository.getFile(layoutId);
      const report = repository.getIdmlReport(layoutId);
      if (!layout || layout.projectId !== plan.projectId || layout.kind !== 'idml' ||
          layout.status !== 'parsed' || !report || report.fileId !== layoutId || report.sha256 !== layout.sha256) {
        findings.push('layout_unavailable');
      } else {
        const targets = report.stories.filter(story => story.storyId === storyId);
        const story = targets[0];
        if (targets.length !== 1) findings.push('missing_or_ambiguous_story');
        else if (!story.isActive || !story.referencedByFrameIds.length || story.storyContext !== 'document-active') {
          findings.push('inactive_story');
        } else if (story.editSafety !== 'safe-editable') findings.push('story_requires_review');
      }
    }
    const section = item.sectionId ? sections.get(item.sectionId) : undefined;
    if (item.sectionId && !section) findings.push('missing_section');
    return {
      position: item.position, fileId: sourceMatches ? source.fileId : null,
      locked: item.locked, sectionLocked: section?.locked ?? false, binding: item.bindingStatus,
      estimatedPages: { min: item.estimatedPages.min, max: item.estimatedPages.max }, findings,
    };
  });
  return rows.sort((a, b) => a.position - b.position);
}
