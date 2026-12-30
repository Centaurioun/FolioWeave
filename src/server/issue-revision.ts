import { RevisionDraft, RevisionReview } from '../../packages/contracts/src/agent-proposals.ts';
import { VersionedIssuePlanSchema } from '../../packages/contracts/src/index.ts';
import { estimateHeuristicPageRange, validateIssuePlanProposal } from '../../packages/issue-planner/src/index.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { compareManuscripts } from './manuscript-revisions.ts';
import type { ProjectRepository } from './repository.ts';
import type { z } from 'zod';

export async function prepareRevision(repo: ProjectRepository, input: z.infer<typeof RevisionDraft>) {
  const { projectId, planId, expectedVersion, replacements } = input;
  const base = repo.getIssuePlan(planId);
  if (!base || base.version !== expectedVersion || base.projectId !== projectId || base.isSampleData ||
      base.status === 'processing' || base.compositionProfileRef || base.articles.length > 100 ||
      repo.getProject(projectId)?.isSampleData !== false) throw new Error('REVISION_BASE_UNAVAILABLE');
  const pending = new Map(replacements.map(row => [row.position, row]));
  if (pending.size !== replacements.length) throw new Error('REPEATED_POSITION');
  const hashes = new Set<string>();
  for (const item of base.articles) {
    const source = repo.getArticle(item.articleId);
    if (!source || source.isSampleData) throw new Error('REVISION_BASE_UNAVAILABLE');
    hashes.add(source.sourceSha256);
  }
  const articles = structuredClone(base.articles);
  const changes = [];
  const comparisons = [];
  for (const item of articles) {
    const entry = pending.get(item.position);
    if (!entry) continue;
    pending.delete(item.position);
    if (item.locked || base.sectionConstraints?.some(s => s.sectionId === item.sectionId && s.locked)) {
      throw new Error('REVISION_LOCKED');
    }
    const old = repo.getArticle(item.articleId);
    const original = old && repo.getFile(old.sourceFileId);
    const revised = repo.getFile(entry.fileId);
    const article = repo.getArticleByFileId(entry.fileId);
    if (!old || !original || !article || !revised || original.isSampleData || revised.isSampleData ||
        article.isSampleData || article.sourceFileId !== entry.fileId || revised.status !== 'parsed' ||
        original.sha256 !== entry.originalSha256 || revised.sha256 !== entry.sourceSha256 ||
        hashes.has(entry.sourceSha256) || !article.segments.length) throw new Error('REVISION_SOURCE_UNAVAILABLE');
    hashes.add(entry.sourceSha256);
    const diff = await compareManuscripts(repo, projectId,
      { fileId: original.fileId, sourceSha256: entry.originalSha256 }, entry);
    comparisons.push(fingerprint(diff));
    const { summary } = diff;
    const estimate = estimateHeuristicPageRange(article);
    const previousTarget = Boolean(item.targetStoryId && item.targetIssueFileId);
    changes.push({
      position: item.position, original: original.sanitizedName.slice(0, 160), revised: revised.sanitizedName.slice(0, 160),
      originalBlocks: summary.originalBlocks, revisedBlocks: summary.revisedBlocks,
      ranges: diff.changes.length, formatting: diff.changes.filter(d => d.kind === 'formatting').length,
      notesChanged: summary.noteRecordsDiffer, addedMedia: summary.media.added, removedMedia: summary.media.removed,
      inspectObjects: summary.needsObjectReview || summary.media.unresolved, previousTarget,
      previousMin: item.estimatedPages.min, previousMax: item.estimatedPages.max,
      nextMin: estimate.min, nextMax: estimate.max, disposition: summary.revisedDisposition,
    });
    item.articleId = article.articleId;
    item.estimatedPages = estimate;
    item.reviewRequired = true;
    item.bindingStatus = previousTarget ? 'inferred' : 'unassigned';
    if (!previousTarget) {
      item.targetStoryId = null;
      item.targetIssueFileId = null;
    }
  }
  if (pending.size) throw new Error('POSITION_UNAVAILABLE');
  const identity = fingerprint([base, articles, comparisons]);
  const id = 'revision-' + identity.slice(0, 32);
  if (repo.getIssuePlan(id)) throw new Error('REVISION_ALREADY_EXISTS');
  const draftTitle = base.issueTitle.slice(0, 128) + ' · Revizyon ' + identity.slice(0, 8);
  const plan = VersionedIssuePlanSchema.parse({
    ...base, derivedFrom: { planId: base.planId, version: base.version, purpose: 'manuscript-revision',
      changes: replacements.map(r => ({ position: r.position, originalSha256: r.originalSha256, replacementSha256: r.sourceSha256 })) },
    planId: id, version: 1, issueTitle: draftTitle, updatedAt: new Date().toISOString(),
    status: 'proposed', createdBy: 'user-or-ai-proposal', nativeLayoutVerified: false, articles,
  });
  const { warnings } = validateIssuePlanProposal(plan, repo.getValidationContextForProject(projectId));
  const review = RevisionReview.parse({
    affectedImages: (base.plannedImages ?? []).filter(image => !articles.some(item => item.articleId === image.articleId)).length,
    issue: base.issueTitle.slice(0, 160), draftTitle, changes, unchanged: articles.length - changes.length,
    minPages: articles.reduce((n, a) => n + a.estimatedPages.min, 0),
    maxPages: articles.reduce((n, a) => n + a.estimatedPages.max, 0),
    targetPages: plan.targetPageBudget, warningCount: warnings.length,
  });
  if (fingerprint(repo.getIssuePlan(planId) ?? null) !== fingerprint(base)) throw new Error('REVISION_BASE_UNAVAILABLE');
  return { plan, review, digest: fingerprint([identity, review, warnings]) };
}
