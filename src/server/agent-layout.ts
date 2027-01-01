import { resolveOverflowSafeProfile } from './overflow-composition-profile.ts';
import { templateRemainders } from './template-remainders.ts';
import { articlePlaceholder } from './template-targets.ts';
import { isContentsPlaceholder } from './production/native-contents-target.ts';
import { requireCurrentProfile } from './production/profile-identity.ts';
import type { WordTransfer } from './word-template-transfer.ts';
import type { z } from 'zod';
import {
  digestIssueCompositionProposal,
  IssueCompositionRequestSchema,
  type IdmlInspectionReport,
  type IssueCompositionRequest,
  type StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { LayoutSelection, BindingDraft, CompositionDraft, LayoutReview } from '../../packages/contracts/src/agent-proposals.ts';
import { applyIssuePlanUpdate } from '../../packages/issue-planner/src/index.ts';
import type { ProjectRepository } from './repository.ts';
import { fingerprint } from './agent-proposal-store.ts';
import {
  buildImageInstructionsSummary,
  createStyleResolver,
  isDocxSourceConsistent,
  isEligibleDocumentStory,
  isEligibleVisibleTextFrame,
  isLayoutConsistentWithSelection,
  isPlanAvailableForSelection,
  prepareSingleArticleComposition,
  requireConfirmedTarget,
  resolveEmphasisStyleIds,
  verifyOverflowSafePreview,
} from './neon106/agent-layout-helpers.ts';

type Selection = z.infer<typeof LayoutSelection>;
type Segment = StructuredArticle['segments'][number];

export const paragraphRef = (segment: Segment) => fingerprint(['paragraph', segment.role, segment.styleName || null]);
export const characterRef = (name: string) => fingerprint(['character', name]);
export const storyRef = (report: IdmlInspectionReport, storyId: string) => fingerprint([report.sha256, 'story', storyId]);
export const styleRef = (report: IdmlInspectionReport, style: IdmlInspectionReport['styles'][number]) =>
  fingerprint([report.sha256, style.kind, style.styleId]);

function hasTemplateMismatch(
  plan: ReturnType<ProjectRepository['getIssuePlan']>,
  layoutFileId: string,
  layoutSha256: string,
): boolean {
  const tpl = plan?.publicationTemplate;
  if (!tpl) return false;
  return tpl.layoutFileId !== layoutFileId || tpl.layoutSha256 !== layoutSha256;
}

export function loadLayout(repo: ProjectRepository, selection: Selection) {
  const { planId, layoutFileId, layoutSha256 } = selection;
  const plan = repo.getIssuePlan(planId);
  if (plan) requireCurrentProfile(repo, plan);
  if (hasTemplateMismatch(plan, layoutFileId, layoutSha256)) {
    throw new Error('PROFILE_LAYOUT_MISMATCH');
  }

  const file = repo.getFile(layoutFileId);
  const report = repo.getIdmlReport(layoutFileId);
  const bytes = repo.getFileBuffer(layoutFileId);
  if (!isPlanAvailableForSelection(plan, repo, selection)) {
    throw new Error('PLAN_UNAVAILABLE');
  }
  if (!isLayoutConsistentWithSelection({ file, report, bytes, selection })) {
    throw new Error('LAYOUT_CHANGED');
  }
  const review: LayoutReview = {
    issue: plan.issueTitle.slice(0, 160),
    layout: file!.sanitizedName.slice(0, 160),
    targets: [],
    mappings: [],
  };
  return { plan, report: report!, review };
}

export function sourceForPlan(repo: ProjectRepository, projectId: string, articleId: string) {
  const article = repo.getArticle(articleId);
  if (!article || article.isSampleData) throw new Error('ARTICLE_UNAVAILABLE');
  const file = repo.getFile(article.sourceFileId);
  const bytes = repo.getFileBuffer(article.sourceFileId);
  if (!isDocxSourceConsistent({ file, bytes, projectId, expectedSha256: article.sourceSha256 })) {
    throw new Error('ARTICLE_SOURCE_CHANGED');
  }
  return { article, file: file!, bytes: bytes! };
}

function indexVisibleStoryFrames(
  textFrames: IdmlInspectionReport['textFrames'],
): Map<string, IdmlInspectionReport['textFrames']> {
  const visible = new Map<string, IdmlInspectionReport['textFrames']>();
  for (const frame of textFrames) {
    if (!isEligibleVisibleTextFrame(frame)) continue;
    const list = visible.get(frame.parentStoryId!) ?? [];
    list.push(frame);
    visible.set(frame.parentStoryId!, list);
  }
  return visible;
}

function resolveEligibleStoryPages(
  story: IdmlInspectionReport['stories'][number],
  visible: ReadonlyMap<string, IdmlInspectionReport['textFrames']>,
): string[] | undefined {
  const ids = new Set(story.referencedByFrameIds);
  const frames = visible.get(story.storyId)?.filter((frame) => ids.has(frame.frameId));
  if (!frames?.length) return undefined;
  return [...new Set(frames.map((frame) => (frame.pageName ? frame.pageName : frame.pageId ?? '?').slice(0, 64)))];
}

export function eligibleStories(report: IdmlInspectionReport) {
  const counts = new Map<string, number>();
  for (const story of report.stories) {
    counts.set(story.storyId, (counts.get(story.storyId) ?? 0) + 1);
  }
  const visible = indexVisibleStoryFrames(report.textFrames);
  const targets = new Map<string, { story: IdmlInspectionReport['stories'][number]; pages: string[] }>();
  for (const story of report.stories) {
    if (!isEligibleDocumentStory(story, counts.get(story.storyId))) continue;
    if (isContentsPlaceholder(story)) continue;
    const pages = resolveEligibleStoryPages(story, visible);
    if (!pages) continue;
    targets.set(storyRef(report, story.storyId), { story, pages });
  }
  return targets;
}

function isArticleBindingLocked(
  item: { locked?: boolean; bindingStatus: string; sectionId?: string },
  sectionConstraints?: readonly { sectionId: string; locked?: boolean }[],
): boolean {
  if (item.locked || item.bindingStatus === 'confirmed') return true;
  return Boolean(sectionConstraints?.some((s) => s.sectionId === item.sectionId && s.locked));
}

function recordExistingStoryUsage(
  item: ReturnType<typeof loadLayout>['plan']['articles'][number],
  layoutFileId: string,
  used: Set<string>,
): void {
  if (item.targetIssueFileId !== layoutFileId || !item.targetStoryId) return;
  if (used.has(item.targetStoryId)) throw new Error('DUPLICATE_STORY');
  used.add(item.targetStoryId);
}

function appendBoundTargetReview(params: {
  review: LayoutReview;
  file: ReturnType<typeof sourceForPlan>['file'];
  article: StructuredArticle;
  target: { story: IdmlInspectionReport['stories'][number]; pages: string[] };
}): void {
  const { review, file, article, target } = params;
  review.targets.push({
    manuscript: file.sanitizedName.slice(0, 160),
    story: target.story.storyId.slice(0, 160),
    projectedCharacters: article.segments.reduce((sum, segment) => sum + segment.text.length, 0),
    pageLabelCount: target.pages.length,
    pages: target.pages.slice(0, 12),
    priorCharacters: target.story.characterCount,
    sourceBlocks: article.segments.length,
  });
}

function applySingleArticleBinding(params: {
  repo: ProjectRepository;
  input: z.infer<typeof BindingDraft>;
  plan: ReturnType<typeof loadLayout>['plan'];
  report: IdmlInspectionReport;
  review: LayoutReview;
  targets: ReturnType<typeof eligibleStories>;
  assignments: Map<string, z.infer<typeof BindingDraft>['assignments'][number]>;
  used: Set<string>;
  editorConfirmed: boolean;
  item: ReturnType<typeof loadLayout>['plan']['articles'][number];
}) {
  const { repo, input, plan, report, review, targets, assignments, used, editorConfirmed, item } = params;
  const { file, article } = sourceForPlan(repo, input.projectId, item.articleId);
  const assignment = assignments.get(file.fileId);
  if (!assignment) {
    recordExistingStoryUsage(item, input.layoutFileId, used);
    return item;
  }
  if (isArticleBindingLocked(item, plan.sectionConstraints)) throw new Error('LOCKED_BINDING');
  assignments.delete(file.fileId);
  const target = targets.get(assignment.storyRef);
  if (!target || assignment.sourceSha256 !== file.sha256) throw new Error('UNSAFE_BINDING');
  const position = articlePlaceholder(target.story);
  if (position !== null && (position !== item.position ||
      report.stories.filter(story => articlePlaceholder(story) === position).length !== 1)) {
    throw new Error('UNSAFE_BINDING');
  }
  if (used.has(target.story.storyId)) throw new Error('UNSAFE_BINDING');
  used.add(target.story.storyId);
  appendBoundTargetReview({ review, file, article, target });
  if (editorConfirmed) requireConfirmedTarget(report, target.story.storyId, article.articleId);
  return {
    ...item,
    targetIssueFileId: input.layoutFileId,
    targetStoryId: target.story.storyId,
    bindingStatus: editorConfirmed ? ('confirmed' as const) : ('inferred' as const),
    reviewRequired: true,
  };
}

export function prepareBindings(repo: ProjectRepository, input: z.infer<typeof BindingDraft>, editorConfirmed = false) {
  const { plan, report, review } = loadLayout(repo, input);
  if (plan.status !== 'proposed' || plan.compositionProfileRef) throw new Error('PLAN_NOT_EDITABLE');
  const targets = eligibleStories(report);
  const assignments = new Map(input.assignments.map((row) => [row.fileId, row]));
  if (assignments.size !== input.assignments.length) throw new Error('DUPLICATE_SOURCE');
  const used = new Set<string>();
  const articles = plan.articles.map((item) =>
    applySingleArticleBinding({ repo, input, plan, report, review, targets, assignments, used, editorConfirmed, item }),
  );
  if (assignments.size) throw new Error('MANUSCRIPT_NOT_IN_PLAN');
  const next = applyIssuePlanUpdate(plan, input.expectedVersion, { articles }, repo.getValidationContextForProject(input.projectId));
  return { review, plan: next.plan };
}

function assertPlanEligibleForComposition(
  plan: ReturnType<typeof loadLayout>['plan'],
  input: z.infer<typeof CompositionDraft>,
): void {
  if (!['proposed', 'approved'].includes(plan.status)) throw new Error('PLAN_NOT_ELIGIBLE');
  if (!plan.compositionProfileRef) return;
  resolveOverflowSafeProfile(plan.compositionProfileRef);
  const ineligible =
    plan.articles.length !== 1 ||
    Boolean(input.templateTypography) ||
    Boolean(plan.articles[0].locked) ||
    Boolean(plan.sectionConstraints?.length);
  if (ineligible) throw new Error('CONTINUATION_NOT_ELIGIBLE');
}

function buildStyleMappingLookup(input: z.infer<typeof CompositionDraft>) {
  const paragraphStyles = new Map(input.styles.map((m) => [m.sourceRef, m.paragraphRef]));
  const characterStyles = new Map(input.characterStyles?.map((m) => [m.sourceRef, m.characterRef] as const));
  if (paragraphStyles.size !== input.styles.length || characterStyles.size !== (input.characterStyles?.length ?? 0)) {
    throw new Error('DUPLICATE_STYLE_MAPPING');
  }
  return { paragraphStyles, characterStyles };
}

function buildCompositionRequest(params: {
  plan: ReturnType<typeof loadLayout>['plan'];
  report: IdmlInspectionReport;
  articles: IssueCompositionRequest['articles'];
  transfers: Map<string, WordTransfer> | undefined;
  requestKey: string;
}): IssueCompositionRequest {
  const { plan, report, articles, transfers, requestKey } = params;
  return IssueCompositionRequestSchema.parse({
    schemaVersion: '1.0.0',
    projectId: plan.projectId,
    planId: plan.planId,
    planVersion: plan.version,
    idmlSourceFileId: report.fileId,
    idmlSourceSha256: report.sha256,
    mode: articles.length === 1 ? 'single' : 'issue',
    articles,
    ...(plan.compositionProfileRef
      ? { producer: 'overflow-safe-v1', profileRef: plan.compositionProfileRef }
      : { producer: 'existing-story-v1' }),
    idempotencyKey: transfers
      ? `typography-${fingerprint([requestKey, [...transfers.values()].map((t) => t.reviewDigest)])}`
      : `editor-${requestKey}`,
  });
}

function buildRemaindersReview(
  report: IdmlInspectionReport,
  articles: IssueCompositionRequest['articles'],
) {
  const remaining = templateRemainders(report, articles.map((a) => a.targetStoryId));
  return {
    ...remaining.summary,
    examples: remaining.rows
      .filter((row) => row.visibleFrames && row.characters)
      .slice(0, 8)
      .map((row) => ({ pages: row.untrustedPages, characters: row.characters })),
  };
}

function initTypographyContext(
  templateTypography: z.infer<typeof CompositionDraft>['templateTypography'],
  resolveStyle: ReturnType<typeof createStyleResolver>,
  review: LayoutReview,
) {
  if (!templateTypography) return { transfers: undefined, spacer: null };
  review.typography = [];
  const spacer = templateTypography.spacerParagraphRef
    ? resolveStyle(templateTypography.spacerParagraphRef, 'paragraph')
    : null;
  return { transfers: new Map<string, WordTransfer>(), spacer };
}

export async function prepareComposition(
  repo: ProjectRepository,
  input: z.infer<typeof CompositionDraft>,
  requestKey: string,
) {
  const { plan, report, review } = loadLayout(repo, input);
  assertPlanEligibleForComposition(plan, input);

  const targets = eligibleStories(report);
  const { paragraphStyles, characterStyles } = buildStyleMappingLookup(input);
  const seenParagraphs = new Set<string>();
  const seenCharacters = new Set<string>();
  const resolveStyle = createStyleResolver(report);
  const emphasis = resolveEmphasisStyleIds(input.emphasis, resolveStyle, review);
  const { transfers, spacer } = initTypographyContext(input.templateTypography, resolveStyle, review);

  const articles: IssueCompositionRequest['articles'] = [];
  for (const item of [...plan.articles].sort((a, b) => a.position - b.position)) {
    articles.push(await prepareSingleArticleComposition({
      repo, input, report, review, item, targets,
      paragraphStyles, characterStyles, seenParagraphs, seenCharacters,
      emphasis, resolveStyle, transfers, spacer,
    }));
  }
  if (seenParagraphs.size !== paragraphStyles.size || seenCharacters.size !== characterStyles.size) {
    throw new Error('UNUSED_STYLE_MAPPING');
  }

  const request = buildCompositionRequest({ plan, report, articles, transfers, requestKey });
  if (request.producer === 'overflow-safe-v1') {
    await verifyOverflowSafePreview({ repo, plan, report, request, review });
  }
  if (plan.plannedImages?.length) {
    review.imageInstructions = buildImageInstructionsSummary(plan.plannedImages, report, articles);
  }
  review.remainders = buildRemaindersReview(report, articles);
  const digest = await digestIssueCompositionProposal(request);
  if (repo.getIssuePlan(plan.planId)?.version !== plan.version) throw new Error('PLAN_CHANGED');
  return { request: { ...request, proposalDigest: digest }, digest, review, transfers };
}
