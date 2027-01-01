import type { ComposeMultiArticleBlockInput } from '../../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { eligibleStories, loadLayout, sourceForPlan, storyRef } from '../../agent-layout.ts';
import { fingerprint, loadProposal } from '../../agent-proposal-store.ts';
import { compileArticleForComposition } from '../../compiled-manuscript-composition.ts';
import { requireConfirmedTarget } from '../../neon106/agent-layout-helpers.ts';
import type { ProjectRepository } from '../../repository.ts';
import { assertNoUnexplainedTemplateLeftovers } from '../../template-remainders.ts';
import { IssueError } from '../issue.ts';
import { projectNativeWordStructures } from '../native-word-structures.ts';
import { nativeRevisionBaseline } from '../revision-native-baseline.ts';
import type { NativeStageLedger } from './native-run-stages.ts';
import { NativeWordStyleReview, verifyNativeWordStyles } from './native-word-styles.ts';
import { verifiedImageFrameRefs, type LayoutRef } from './run-step-helpers.ts';
import { lookupPastStep, type PastStepReceipt, type RunSelectionData } from './run-storage.ts';

type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type Recipe = Awaited<ReturnType<typeof import('../run.ts')['savedRecipe']>>;
type LayoutReport = ReturnType<typeof loadLayout>['report'];
type VerifiedStyles = Awaited<ReturnType<typeof verifyNativeWordStyles>> & {
  revisionBaseline: Awaited<ReturnType<typeof nativeRevisionBaseline>>;
};
type LayoutRun = { root: string; plan: IssuePlan; selection: RunSelectionData };

export async function checkNativeWordLayoutSources(repo: ProjectRepository, plan: IssuePlan) {
  for (const item of plan.articles) {
    const article = repo.getArticle(item.articleId);
    if (!article) return { position: item.position, reason: 'missing-word-source' };
    try {
      const { bytes } = sourceForPlan(repo, plan.projectId, item.articleId);
      const artifact = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
      await projectNativeWordStructures(bytes, artifact, { templateTypography: true });
    } catch (error) {
      const changed = error instanceof Error && error.message === 'ARTICLE_SOURCE_CHANGED';
      return { position: item.position, reason: changed ? 'missing-or-changed-word-source' : 'word-structures-require-review' };
    }
  }
  return null;
}

function bindingRequired(): never {
  throw new IssueError('NATIVE_WORD_LAYOUT_BINDING_REQUIRED');
}

function assertAppliedStep(receipt: PastStepReceipt, plan: IssuePlan, version?: number) {
  if (receipt.state !== 'applied') bindingRequired();
  if (receipt.planId !== plan.planId || receipt.projectId !== plan.projectId) bindingRequired();
  if (version !== undefined && receipt.planVersion !== version) bindingRequired();
}

function matchesPinnedLayout(recipe: Recipe, layout: LayoutRef) {
  if (recipe.layout) {
    return recipe.layout.layoutFileId === layout.layoutFileId && recipe.layout.layoutSha256 === layout.layoutSha256;
  }
  return recipe.references?.some(ref => ref.fileId === layout.layoutFileId && ref.sourceSha256 === layout.layoutSha256);
}

async function readLayoutStep(
  run: LayoutRun,
  receipt: PastStepReceipt,
  kind: 'bind_stories' | 'plan_images',
  expectedVersion: number,
) {
  const { plan, root } = run;
  assertAppliedStep(receipt, plan, expectedVersion + 1);
  const { action } = await loadProposal(root, receipt.requestId);
  if (action.kind !== kind || action.planId !== plan.planId) bindingRequired();
  if (action.projectId !== plan.projectId || action.expectedVersion !== expectedVersion) bindingRequired();
  return { layoutFileId: action.layoutFileId, layoutSha256: action.layoutSha256 };
}

async function initialPlanVersion(root: string, selection: RunSelectionData, plan: IssuePlan, recipe: Recipe) {
  if (recipe.source.kind === 'existing') {
    if (recipe.source.planId !== plan.planId) bindingRequired();
    return recipe.source.expectedVersion;
  }
  const creation = await lookupPastStep(root, selection, 'create_issue');
  if (!creation) bindingRequired();
  // create_issue receipts identify their initial plan and carry no planVersion.
  assertAppliedStep(creation, plan);
  return 1;
}

async function verifyImageStep(run: LayoutRun, recipe: Recipe, version: number, layout: LayoutRef) {
  const receipt = await lookupPastStep(run.root, run.selection, 'plan_images');
  if (recipe.images && !receipt) bindingRequired();
  if (run.plan.version !== (receipt ? version + 1 : version)) bindingRequired();
  if (!receipt) return;
  const approved = await readLayoutStep(run, receipt, 'plan_images', version);
  if (approved.layoutFileId !== layout.layoutFileId || approved.layoutSha256 !== layout.layoutSha256) bindingRequired();
}

async function resolvePinnedNativeWordTemplate(run: LayoutRun, recipe: Recipe) {
  const { root, selection, plan } = run;
  const version = await initialPlanVersion(root, selection, plan, recipe);
  const binding = await lookupPastStep(root, selection, 'bind_stories');
  if (!binding && recipe.source.kind !== 'existing') bindingRequired();
  const layout = binding ? await readLayoutStep(run, binding, 'bind_stories', version) : recipe.layout;
  if (!layout || !matchesPinnedLayout(recipe, layout)) bindingRequired();
  await verifyImageStep(run, recipe, binding ? version + 1 : version, layout);
  return layout;
}

function confirmedStoryIds(plan: IssuePlan, report: LayoutReport) {
  const targets = eligibleStories(report);
  return plan.articles.map(article => {
    const storyId = article.targetStoryId;
    if (!storyId || article.targetIssueFileId !== report.fileId) bindingRequired();
    if (article.bindingStatus !== 'confirmed') bindingRequired();
    if (!targets.has(storyRef(report, storyId))) throw new IssueError('NATIVE_STORY_TARGET_INVALID');
    requireConfirmedTarget(report, storyId, article.articleId);
    return storyId;
  });
}

function assertTemplateBindings(repo: ProjectRepository, plan: IssuePlan, report: LayoutReport) {
  const storyIds = confirmedStoryIds(plan, report);
  if (new Set(storyIds).size !== storyIds.length) bindingRequired();
  const confirmedImageFrameRefs = verifiedImageFrameRefs(repo, plan, report);
  if (!confirmedImageFrameRefs) throw new IssueError('NATIVE_WORD_LAYOUT_IMAGE_BINDING_REQUIRED');
  assertNoUnexplainedTemplateLeftovers(report, storyIds, { confirmedImageFrameRefs });
}

function compositionIdentity(selection: RunSelectionData, plan: IssuePlan, layout: LayoutRef, styles: VerifiedStyles) {
  return 'native-word-' + fingerprint([
    'native-word-layout-v2', selection.projectId, selection.runRef, plan, layout.layoutFileId,
    layout.layoutSha256, styles.profileDigest, [...styles.articles],
    ...(styles.revisionBaseline ? ['revision-baseline-v1', [...styles.revisionBaseline]] : []),
  ]);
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
  const layout = await resolvePinnedNativeWordTemplate({ root, selection, plan }, recipe);
  const selected = { projectId: selection.projectId, planId: plan.planId, expectedVersion: plan.version, ...layout };
  const current = loadLayout(repo, selected);
  if (fingerprint(current.plan) !== fingerprint(plan)) bindingRequired();
  assertTemplateBindings(repo, plan, current.report);
  const verified = await verifyNativeWordStyles({ root, repo, selected, recipe, plan, report: current.report });
  const styles = { ...verified, revisionBaseline: await nativeRevisionBaseline(repo, plan) };
  if (repo.getIssuePlan(plan.planId)?.version !== plan.version) bindingRequired();
  const compositionId = compositionIdentity(selection, plan, layout, styles);
  return {
    inputKind: 'bound-template' as const,
    compositionId,
    jobId: compositionId,
    idmlSourceFileId: layout.layoutFileId,
    idmlSourceSha256: layout.layoutSha256,
    derivativeSha256: layout.layoutSha256,
    styles,
  };
}

function selectedRevisionBlocks(
  ledger: NativeStageLedger | undefined, styles: VerifiedStyles, articleId: string,
  blocks: readonly ComposeMultiArticleBlockInput[],
) {
  if (ledger?.stages.three_way_revision?.status === 'running') return blocks;
  return styles.revisionBaseline?.get(articleId) ?? blocks;
}

export function resolveNativeWordStyles(
  run: LayoutRun & { repo: ProjectRepository; ledger?: NativeStageLedger },
  articleId: string,
  blocks: readonly ComposeMultiArticleBlockInput[],
  verified: NonNullable<Awaited<ReturnType<typeof resolveNativeWordLayout>>>,
): ComposeMultiArticleBlockInput[] {
  const { repo, selection, plan } = run;
  const layout = { layoutFileId: verified.idmlSourceFileId, layoutSha256: verified.idmlSourceSha256 };
  if (compositionIdentity(selection, plan, layout, verified.styles) !== verified.compositionId) bindingRequired();
  const article = verified.styles.articles.get(articleId);
  if (!article || article.blocksDigest !== fingerprint(blocks)) throw new NativeWordStyleReview('source-changed');
  if (sourceForPlan(repo, plan.projectId, articleId).article.sourceSha256 !== article.sourceSha256) throw new NativeWordStyleReview('source-changed');
  const selected = selectedRevisionBlocks(run.ledger, verified.styles, articleId, blocks);
  return selected.map((block, index) => {
    const styleName = article.names[index];
    return styleName ? { ...block, styleName } : block;
  });
}
