import { composeOverflowSafeV1, resolveOverflowSafeProfile } from './overflow-composition-profile.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { templateRemainders } from './template-remainders.ts';
import { reviewWordTransfer, type WordTransfer } from './word-template-transfer.ts';
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import {
  digestIssueCompositionProposal, IssueCompositionRequestSchema, validateStoryTarget,
  type IdmlInspectionReport, type StructuredArticle, type IssueCompositionRequest,
} from '../../packages/contracts/src/index.ts';
import type { LayoutSelection, BindingDraft, CompositionDraft, LayoutReview } from '../../packages/contracts/src/agent-proposals.ts';
import { applyIssuePlanUpdate } from '../../packages/issue-planner/src/index.ts';
import type { ProjectRepository } from './repository.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { compileArticleForComposition, validateAndResolveCompiledArticle } from './compiled-manuscript-composition.ts';

type Selection = z.infer<typeof LayoutSelection>;
type Segment = StructuredArticle['segments'][number];
export const paragraphRef = (segment: Segment) => fingerprint(['paragraph', segment.role, segment.styleName || null]);
export const characterRef = (name: string) => fingerprint(['character', name]);
export const storyRef = (report: IdmlInspectionReport, storyId: string) => fingerprint([report.sha256, 'story', storyId]);
export const styleRef = (report: IdmlInspectionReport, style: IdmlInspectionReport['styles'][number]) =>
  fingerprint([report.sha256, style.kind, style.styleId]);

export function loadLayout(repo: ProjectRepository, selection: Selection) {
  const { projectId, planId, layoutFileId, layoutSha256, expectedVersion } = selection;
  const plan = repo.getIssuePlan(planId);
  if (plan?.publicationTemplate && (plan.publicationTemplate.layoutFileId !== layoutFileId ||
      plan.publicationTemplate.layoutSha256 !== layoutSha256)) throw new Error('PROFILE_LAYOUT_MISMATCH');
  const file = repo.getFile(layoutFileId);
  const report = repo.getIdmlReport(layoutFileId);
  const bytes = repo.getFileBuffer(layoutFileId);
  if (!plan || plan.projectId !== projectId || plan.version !== expectedVersion || plan.isSampleData ||
      !plan.articles.length || plan.articles.length > 100 || repo.getProject(projectId)?.isSampleData !== false) {
    throw new Error('PLAN_UNAVAILABLE');
  }
  if (!file || file.projectId !== projectId || file.kind !== 'idml' || file.isSampleData || file.status !== 'parsed' ||
      !report || report.isSampleData || report.fileId !== layoutFileId || report.status !== 'parsed' ||
      report.sha256 !== layoutSha256 || file.sha256 !== layoutSha256 || !bytes || bytes.length !== file.sizeBytes ||
      createHash('sha256').update(bytes).digest('hex') !== layoutSha256) throw new Error('LAYOUT_CHANGED');
  const review: LayoutReview = {
    issue: plan.issueTitle.slice(0, 160), layout: file.sanitizedName.slice(0, 160), targets: [], mappings: [],
  };
  return { plan, report, review };
}

export function sourceForPlan(repo: ProjectRepository, projectId: string, articleId: string) {
  const article = repo.getArticle(articleId);
  if (!article || article.isSampleData) throw new Error('ARTICLE_UNAVAILABLE');
  const file = repo.getFile(article.sourceFileId);
  const bytes = repo.getFileBuffer(article.sourceFileId);
  if (!file || file.projectId !== projectId || file.kind !== 'docx' || file.isSampleData ||
      file.status !== 'parsed' || file.sha256 !== article.sourceSha256 || !bytes || bytes.length !== file.sizeBytes ||
      createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error('ARTICLE_SOURCE_CHANGED');
  return { article, file, bytes };
}

export function eligibleStories(report: IdmlInspectionReport) {
  const counts = new Map<string, number>();
  const visible = new Map<string, IdmlInspectionReport['textFrames']>();
  for (const story of report.stories) counts.set(story.storyId, (counts.get(story.storyId) ?? 0) + 1);
  for (const frame of report.textFrames) {
    if (!frame.isVisible || frame.spreadType !== 'document-spread' || !frame.parentStoryResolved ||
        !frame.parentStoryId || frame.resolutionConfidence === 'ambiguous') continue;
    const list = visible.get(frame.parentStoryId) ?? [];
    list.push(frame);
    visible.set(frame.parentStoryId, list);
  }
  const targets = new Map<string, { story: IdmlInspectionReport['stories'][number]; pages: string[] }>();
  for (const story of report.stories) {
    if (counts.get(story.storyId) !== 1 || !story.isActive || story.storyContext !== 'document-active' ||
        story.editSafety !== 'safe-editable' || story.unsupportedConstructs.length) continue;
    const ids = new Set(story.referencedByFrameIds);
    const frames = visible.get(story.storyId)?.filter(frame => ids.has(frame.frameId));
    if (!frames?.length) continue;
    const pages = [...new Set(frames.map(frame => (frame.pageName || frame.pageId || '?').slice(0, 64)))];
    targets.set(storyRef(report, story.storyId), { story, pages });
  }
  return targets;
}

function requireConfirmedTarget(report: IdmlInspectionReport, storyId: string, articleId: string) {
  // Validate the binding on the editor-confirmed plan. This is not a host dispatch.
  validateStoryTarget({
    schemaVersion: '1.0.0', operationId: fingerprint([report.sha256, storyId, articleId]),
    operation: 'replace_story_content', documentFingerprint: report.documentFingerprint,
    target: { storyId }, sourceArticleId: articleId, bindingState: 'confirmed',
    preconditions: [], preserve: [], requiresApproval: false,
  }, {
    fingerprint: report.documentFingerprint, sourceSha256: report.sha256,
    activeStoryIds: new Set(report.stories.filter(s => s.isActive).map(s => s.storyId)),
    orphanStoryIds: new Set(report.stories.filter(s => s.storyContext === 'orphan').map(s => s.storyId)),
    unsupportedStoryIds: new Set(report.stories.filter(s => s.editSafety !== 'safe-editable').map(s => s.storyId)),
    knownFrameIds: new Set(report.textFrames.map(f => f.frameId)),
    knownArchetypeIds: new Set(), approvedOperationIds: new Set(),
  });
}

export function prepareBindings(repo: ProjectRepository, input: z.infer<typeof BindingDraft>, editorConfirmed = false) {
  const { plan, report, review } = loadLayout(repo, input);
  if (plan.status !== 'proposed' || plan.compositionProfileRef) throw new Error('PLAN_NOT_EDITABLE');
  const targets = eligibleStories(report);
  const assignments = new Map(input.assignments.map(row => [row.fileId, row]));
  if (assignments.size !== input.assignments.length) throw new Error('DUPLICATE_SOURCE');
  const used = new Set<string>();
  const articles = plan.articles.map(item => {
    const { file, article } = sourceForPlan(repo, input.projectId, item.articleId);
    const assignment = assignments.get(file.fileId);
    if (!assignment) {
      if (item.targetIssueFileId === input.layoutFileId && item.targetStoryId) {
        if (used.has(item.targetStoryId)) throw new Error('DUPLICATE_STORY');
        used.add(item.targetStoryId);
      }
      return item;
    }
    if (item.locked || item.bindingStatus === 'confirmed' ||
        plan.sectionConstraints?.some(s => s.sectionId === item.sectionId && s.locked)) throw new Error('LOCKED_BINDING');
    assignments.delete(file.fileId);
    const target = targets.get(assignment.storyRef);
    if (!target || assignment.sourceSha256 !== file.sha256 || used.has(target.story.storyId)) throw new Error('UNSAFE_BINDING');
    used.add(target.story.storyId);
    review.targets.push({ manuscript: file.sanitizedName.slice(0, 160), story: target.story.storyId.slice(0, 160),
      projectedCharacters: article.segments.reduce((sum, segment) => sum + segment.text.length, 0),
      pageLabelCount: target.pages.length, pages: target.pages.slice(0, 12), priorCharacters: target.story.characterCount, sourceBlocks: article.segments.length });
    if (editorConfirmed) requireConfirmedTarget(report, target.story.storyId, article.articleId);
    return { ...item, targetIssueFileId: input.layoutFileId, targetStoryId: target.story.storyId,
      bindingStatus: editorConfirmed ? 'confirmed' as const : 'inferred' as const, reviewRequired: true };
  });
  if (assignments.size) throw new Error('MANUSCRIPT_NOT_IN_PLAN');
  const next = applyIssuePlanUpdate(plan, input.expectedVersion, { articles }, repo.getValidationContextForProject(input.projectId));
  return { review, plan: next.plan };
}

export async function prepareComposition(
  repo: ProjectRepository, input: z.infer<typeof CompositionDraft>, requestKey: string,
) {
  const { plan, report, review } = loadLayout(repo, input);
  if (!['proposed', 'approved'].includes(plan.status)) throw new Error('PLAN_NOT_ELIGIBLE');
  if (plan.compositionProfileRef) {
    resolveOverflowSafeProfile(plan.compositionProfileRef);
    if (plan.articles.length !== 1 || input.templateTypography || plan.articles[0].locked ||
        plan.sectionConstraints?.length) throw new Error('CONTINUATION_NOT_ELIGIBLE');
  }
  const targets = eligibleStories(report);
  const paragraphStyles = new Map(input.styles.map(m => [m.sourceRef, m.paragraphRef]));
  const characterStyles = new Map(input.characterStyles?.map(m => [m.sourceRef, m.characterRef] as const));
  if (paragraphStyles.size !== input.styles.length || characterStyles.size !== (input.characterStyles?.length ?? 0)) {
    throw new Error('DUPLICATE_STYLE_MAPPING');
  }
  const seenParagraphs = new Set<string>(), seenCharacters = new Set<string>();
  function resolve(ref: string | undefined, kind: 'paragraph' | 'character') {
    if (!ref) throw new Error('STYLE_MAPPING_REQUIRED');
    const matches = report.styles.filter(style => style.kind === kind && styleRef(report, style) === ref);
    if (matches.length !== 1) throw new Error('STYLE_TARGET_UNAVAILABLE');
    return matches[0];
  }
  const emphasis = Object.fromEntries(Object.entries(input.emphasis ?? {}).map(([key, ref]) => {
    const style = resolve(ref, 'character');
    review.mappings.push((key + ' → ' + style.name).slice(0, 320));
    return [key, style.styleId];
  }));
  const transfers = input.templateTypography ? new Map<string, WordTransfer>() : undefined;
  const spacer = input.templateTypography?.spacerParagraphRef
    ? resolve(input.templateTypography.spacerParagraphRef, 'paragraph') : null;
  if (transfers) review.typography = [];
  const articles: IssueCompositionRequest['articles'] = [];
  for (const item of [...plan.articles].sort((a,b) => a.position - b.position)) {
    if (item.bindingStatus !== 'confirmed' || item.targetIssueFileId !== report.fileId || !item.targetStoryId) {
      throw new Error('CONFIRMED_BINDING_REQUIRED');
    }
    const target = targets.get(storyRef(report, item.targetStoryId));
    if (!target) throw new Error('UNSAFE_BINDING');
    requireConfirmedTarget(report, item.targetStoryId, item.articleId);
    const { article, bytes, file } = sourceForPlan(repo, input.projectId, item.articleId);
    const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
    if (compiled.coverage.requiresReview) throw new Error('WORD_EDITORIAL_REVIEW_REQUIRED');
    const ir = compiled.compilation.ir;
    if (transfers) {
      const decision = await reviewWordTransfer(article, bytes, compiled.compilation, compiled.lossReportDigest,
        spacer?.styleId ?? null);
      transfers.set(article.articleId, decision);
      review.typography!.push({
        manuscript: file.sanitizedName.slice(0, 160), properties: decision.properties,
        blankCount: decision.blankPositions.length, spacerStyle: spacer?.name.slice(0, 160) ?? null,
        reviewDigest: decision.reviewDigest,
      });
    } else if (ir.blocks.length !== article.segments.length || ir.blocks.some((b, i) =>
      b.kind !== 'paragraph' || b.text !== article.segments[i].text)) throw new Error('SOURCE_PROJECTION_REQUIRES_REVIEW');
    const mappings = new Map<string, IssueCompositionRequest['articles'][number]['roleStyleMappings'][number]>();
    for (const segment of article.segments) {
      const ref = paragraphRef(segment);
      if (mappings.has(ref)) continue;
      const style = resolve(paragraphStyles.get(ref), 'paragraph');
      mappings.set(ref, {
        role: segment.role, ...(segment.styleName ? { sourceStyleName: segment.styleName } : {}),
        paragraphStyleId: style.styleId,
      });
      if (!seenParagraphs.has(ref)) {
        review.mappings.push((segment.role + ' · ' + (segment.styleName || '—') + ' → ' + style.name).slice(0, 320));
        seenParagraphs.add(ref);
      }
    }
    const named = new Map<string, string>();
    for (const block of ir.blocks) {
      if (block.kind !== 'paragraph') continue;
      for (const run of block.runs) {
        const name = run.formatting.characterStyle;
        if (!name || named.has(name)) continue;
        if (Object.hasOwn(Object.prototype, name) || name === 'prototype') throw new Error('UNSAFE_STYLE_KEY');
        const ref = characterRef(name);
        const style = resolve(characterStyles.get(ref), 'character');
        named.set(name, style.styleId);
        if (!seenCharacters.has(ref)) {
          review.mappings.push((name + ' → ' + style.name).slice(0, 320));
          seenCharacters.add(ref);
        }
      }
    }
    const requested = {
      articleId: article.articleId, docxFileId: file.fileId, docxSha256: file.sha256,
      targetStoryId: item.targetStoryId, lossReportDigest: compiled.lossReportDigest,
      roleStyleMappings: [...mappings.values()],
      emphasisStyleMappings: { ...emphasis, ...(named.size ? { characterStyles: Object.fromEntries(named) } : {}) },
      blocks: article.segments.map((s, orderIndex) => ({
        orderIndex, role: s.role, sourceBlockId: s.sourceBlockId, preservationStatus: s.preservationStatus,
      })),
    };
    await validateAndResolveCompiledArticle({ article, sourceDocxBytes: bytes, requested,
      reviewedTransfer: transfers?.get(article.articleId) });
    articles.push(requested);
    review.targets.push({ manuscript: file.sanitizedName.slice(0, 160), story: item.targetStoryId.slice(0, 160),
      projectedCharacters: article.segments.reduce((sum, segment) => sum + segment.text.length, 0),
      pageLabelCount: target.pages.length, pages: target.pages.slice(0, 12), priorCharacters: target.story.characterCount, sourceBlocks: article.segments.length });
  }
  if (seenParagraphs.size !== paragraphStyles.size || seenCharacters.size !== characterStyles.size) {
    throw new Error('UNUSED_STYLE_MAPPING');
  }
  const request = IssueCompositionRequestSchema.parse({
    schemaVersion: '1.0.0', projectId: plan.projectId, planId: plan.planId, planVersion: plan.version,
    idmlSourceFileId: report.fileId, idmlSourceSha256: report.sha256, mode: articles.length === 1 ? 'single' : 'issue',
    articles, ...(plan.compositionProfileRef
      ? { producer: 'overflow-safe-v1', profileRef: plan.compositionProfileRef }
      : { producer: 'existing-story-v1' }), idempotencyKey: transfers
      ? 'typography-' + fingerprint([requestKey, [...transfers.values()].map(t => t.reviewDigest)])
      : 'editor-' + requestKey,
  });
  if (request.producer === 'overflow-safe-v1') {
    const { article, bytes } = sourceForPlan(repo, plan.projectId, articles[0].articleId);
    const sourceIdmlBytes = repo.getFileBuffer(report.fileId);
    if (!sourceIdmlBytes) throw new Error('LAYOUT_CHANGED');
    const result = await composeOverflowSafeV1({ request, sourceIdmlBytes, article, sourceDocxBytes: bytes });
    const derived = await inspectIdmlBuffer(result.buffer, { fileId: 'flow-preview', fileName: 'flow-preview.idml' });
    if (derived.status !== 'parsed' || derived.sha256 !== result.outputSha256 ||
        derived.counts.pages > plan.targetPageBudget) throw new Error('CONTINUATION_BUDGET_OR_OUTPUT_INVALID');
    review.continuation = { sourcePages: report.counts.pages, outputPages: derived.counts.pages,
      frames: result.totalFramesUsed, budget: plan.targetPageBudget };
  }
  if (plan.plannedImages?.length) {
    review.imageInstructions = {
      total: plan.plannedImages.length, placementVerified: false,
      cropRequests: plan.plannedImages.filter(image => image.fit === 'cover').length,
      outdatedBindings: plan.plannedImages.filter(image => image.layoutFileId !== report.fileId ||
        image.layoutSha256 !== report.sha256 || !articles.some(a => a.articleId === image.articleId &&
          a.targetStoryId === image.storyId && a.docxSha256 === image.manuscriptSha256)).length,
    };
  }
  const remaining = templateRemainders(report, articles.map(a => a.targetStoryId));
  review.remainders = { ...remaining.summary, examples: remaining.rows.filter(row => row.visibleFrames && row.characters)
    .slice(0, 8).map(row => ({ pages: row.untrustedPages, characters: row.characters })) };
  const digest = await digestIssueCompositionProposal(request);
  if (repo.getIssuePlan(plan.planId)?.version !== plan.version) throw new Error('PLAN_CHANGED');
  return { request: { ...request, proposalDigest: digest }, digest, review, transfers };
}
