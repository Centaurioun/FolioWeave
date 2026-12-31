import { createHash } from 'node:crypto';
import { compileArticleForComposition } from '../../compiled-manuscript-composition.ts';
import { projectNativeWordStructures } from '../native-word-structures.ts';
import { fingerprint, loadProposal } from '../../agent-proposal-store.ts';
import type { ProjectRepository } from '../../repository.ts';
import { assertNoUnexplainedTemplateLeftovers } from '../../template-remainders.ts';
import { IssueError } from '../issue.ts';
import { lookupPastStep, type RunSelectionData } from './run-storage.ts';

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;

export async function checkNativeWordLayoutSources(repo: ProjectRepository, plan: IssuePlan) {
  for (const item of plan.articles) {
    const article = repo.getArticle(item.articleId);
    if (!article) return { position: item.position, reason: 'missing-word-source' };
    const file = repo.getFile(article.sourceFileId);
    const bytes = repo.getFileBuffer(article.sourceFileId);
    if (file?.projectId !== plan.projectId || file.sha256 !== article.sourceSha256 || !bytes) {
      return { position: item.position, reason: 'missing-or-changed-word-source' };
    }
    try {
      const artifact = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
      await projectNativeWordStructures(bytes, artifact);
    } catch {
      return { position: item.position, reason: 'word-structures-require-review' };
    }
  }
  return null;
}

async function resolvePinnedNativeWordTemplate(
  root: string,
  selection: RunSelectionData,
  plan: IssuePlan,
  recipe: Awaited<ReturnType<typeof import('../run.ts')['savedRecipe']>>,
) {
  const binding = await lookupPastStep(root, selection, 'bind_stories');
  const images = await lookupPastStep(root, selection, 'plan_images');
  if (images && (images.state !== 'applied' || images.planId !== plan.planId || images.projectId !== plan.projectId)) {
    throw new IssueError('NATIVE_WORD_LAYOUT_BINDING_REQUIRED');
  }
  if (!binding && recipe.source.kind === 'existing' && recipe.source.planId === plan.planId && recipe.layout &&
      (images?.planVersion ?? recipe.source.expectedVersion) === plan.version) {
    return recipe.layout;
  }
  if (!binding || binding.state !== 'applied' || binding.planId !== plan.planId || binding.projectId !== plan.projectId ||
      (images ?? binding).planVersion !== plan.version) throw new IssueError('NATIVE_WORD_LAYOUT_BINDING_REQUIRED');

  const { action } = await loadProposal(root, binding.requestId);
  if (action.kind !== 'bind_stories' || action.planId !== plan.planId || action.projectId !== plan.projectId) {
    throw new IssueError('NATIVE_WORD_LAYOUT_BINDING_REQUIRED');
  }
  return action;
}

function readPinnedTemplate(repo: ProjectRepository, plan: IssuePlan, layout: { layoutFileId: string; layoutSha256: string }) {
  const report = repo.getIdmlReport(layout.layoutFileId);
  const file = repo.getFile(layout.layoutFileId);
  const bytes = repo.getFileBuffer(layout.layoutFileId);
  if (!report || report.status !== 'parsed' || report.sha256 !== layout.layoutSha256 ||
      file?.projectId !== plan.projectId || file.sha256 !== layout.layoutSha256 || !bytes ||
      createHash('sha256').update(bytes).digest('hex') !== layout.layoutSha256) {
    throw new IssueError('NATIVE_WORD_LAYOUT_SOURCE_CHANGED');
  }
  return { report, file };
}

function assertTemplateBindings(plan: IssuePlan, fileId: string, report: NonNullable<ReturnType<ProjectRepository['getIdmlReport']>>) {
  const storyIds = plan.articles.map(article => {
    if (article.targetIssueFileId !== fileId || article.bindingStatus !== 'confirmed' || !article.targetStoryId) {
      throw new IssueError('NATIVE_WORD_LAYOUT_BINDING_REQUIRED');
    }
    return article.targetStoryId;
  });
  if (new Set(storyIds).size !== storyIds.length) throw new IssueError('NATIVE_WORD_LAYOUT_BINDING_REQUIRED');
  assertNoUnexplainedTemplateLeftovers(report, storyIds, {
    confirmedImageFrameRefs: plan.plannedImages?.map(image => image.frameRef),
  });

}

export async function resolveNativeWordLayout(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
  plan: IssuePlan,
) {
  const { savedRecipe } = await import('../run.ts');
  const recipe = await savedRecipe(root, selection);
  if (!recipe.nativeWordStructures) return null;
  if (recipe.overrides || recipe.styleProfile || recipe.styleHistory || plan.derivedFrom?.purpose === 'manuscript-revision') {
    throw new IssueError('NATIVE_WORD_LAYOUT_STYLE_REVIEW_REQUIRED');
  }

  const layout = await resolvePinnedNativeWordTemplate(root, selection, plan, recipe);
  const { report, file } = readPinnedTemplate(repo, plan, layout);
  assertTemplateBindings(plan, file.fileId, report);

  const identity = fingerprint(['native-word-layout-v1', selection, plan, layout.layoutSha256]);
  return {
    inputKind: 'bound-template' as const,
    compositionId: 'native-word-' + identity,
    jobId: 'native-word-' + identity,
    idmlSourceFileId: file.fileId,
    idmlSourceSha256: file.sha256,
    derivativeSha256: file.sha256,
  };
}
