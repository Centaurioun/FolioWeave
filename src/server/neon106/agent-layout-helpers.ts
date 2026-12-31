import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { validateStoryTarget } from '../../../packages/contracts/src/r14/edit-operations.ts';
import type { IdmlInspectionReport } from '../../../packages/contracts/src/r14/idml-inspection.ts';
import type { IssueCompositionRequest } from '../../../packages/contracts/src/r14/issue-composition.ts';
import type { StructuredArticle } from '../../../packages/contracts/src/r14/docx-content.ts';
import type { UploadedFileRecord } from '../../../packages/contracts/src/r14/project-files-and-ai.ts';
import type { VersionedIssuePlan } from '../../../packages/contracts/src/r14/issue-plan.ts';
import type { CompositionDraft, LayoutReview, LayoutSelection } from '../../../packages/contracts/src/agent-proposals.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { compileArticleForComposition, validateAndResolveCompiledArticle } from '../compiled-manuscript-composition.ts';
import { inspectIdmlBuffer } from '../../../packages/idml-core/src/index.ts';
import { composeOverflowSafeV1 } from '../overflow-composition-profile.ts';
import type { ProjectRepository } from '../repository.ts';
import { reviewWordTransfer, type WordTransfer } from '../word-template-transfer.ts';
import { characterRef, paragraphRef, sourceForPlan, storyRef, styleRef } from '../agent-layout.ts';

type Selection = z.infer<typeof LayoutSelection>;
type StoryTarget = { story: IdmlInspectionReport['stories'][number]; pages: string[] };
type CompiledArticleResult = Awaited<ReturnType<typeof compileArticleForComposition>>;
export type StyleResolver = (
  ref: string | undefined,
  kind: 'paragraph' | 'character',
) => IdmlInspectionReport['styles'][number];

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isPlanAvailableForSelection(
  plan: VersionedIssuePlan | undefined,
  repo: ProjectRepository,
  selection: Selection,
): plan is VersionedIssuePlan {
  if (!plan || plan.isSampleData) return false;
  if (plan.projectId !== selection.projectId || plan.version !== selection.expectedVersion) return false;
  if (!plan.articles.length || plan.articles.length > 100) return false;
  return repo.getProject(selection.projectId)?.isSampleData === false;
}

function isMatchingUploadedFile(
  file: UploadedFileRecord | undefined,
  projectId: string,
  kind: UploadedFileRecord['kind'],
  expectedSha256: string,
): file is UploadedFileRecord {
  if (!file || file.isSampleData) return false;
  if (file.projectId !== projectId || file.kind !== kind) return false;
  return file.status === 'parsed' && file.sha256 === expectedSha256;
}

function isMatchingIdmlReport(
  report: IdmlInspectionReport | undefined,
  selection: Selection,
): boolean {
  if (!report || report.isSampleData) return false;
  if (report.status !== 'parsed' || report.fileId !== selection.layoutFileId) return false;
  return report.sha256 === selection.layoutSha256;
}

function hasVerifiedFileBytes(bytes: Buffer | undefined, sizeBytes: number, expectedSha256: string): boolean {
  if (!bytes || bytes.length !== sizeBytes) return false;
  return sha256Hex(bytes) === expectedSha256;
}

export function isLayoutConsistentWithSelection(params: {
  file: UploadedFileRecord | undefined;
  report: IdmlInspectionReport | undefined;
  bytes: Buffer | undefined;
  selection: Selection;
}): boolean {
  const { file, report, bytes, selection } = params;
  if (!isMatchingUploadedFile(file, selection.projectId, 'idml', selection.layoutSha256)) return false;
  if (!isMatchingIdmlReport(report, selection)) return false;
  return hasVerifiedFileBytes(bytes, file.sizeBytes, selection.layoutSha256);
}

export function isDocxSourceConsistent(params: {
  file: UploadedFileRecord | undefined;
  bytes: Buffer | undefined;
  projectId: string;
  expectedSha256: string;
}): boolean {
  const { file, bytes, projectId, expectedSha256 } = params;
  if (!isMatchingUploadedFile(file, projectId, 'docx', expectedSha256)) return false;
  return hasVerifiedFileBytes(bytes, file.sizeBytes, file.sha256);
}

export function isEligibleVisibleTextFrame(
  frame: IdmlInspectionReport['textFrames'][number],
): boolean {
  if (!frame.isVisible || frame.spreadType !== 'document-spread') return false;
  if (!frame.parentStoryResolved || !frame.parentStoryId) return false;
  return frame.resolutionConfidence !== 'ambiguous';
}

export function isEligibleDocumentStory(
  story: IdmlInspectionReport['stories'][number],
  storyCount: number | undefined,
): boolean {
  if (storyCount !== 1 || !story.isActive) return false;
  if (story.storyContext !== 'document-active') return false;
  return story.editSafety === 'safe-editable' && !story.unsupportedConstructs.length;
}

export function requireConfirmedTarget(
  report: IdmlInspectionReport,
  storyId: string,
  articleId: string,
): void {
  validateStoryTarget({
    schemaVersion: '1.0.0',
    operationId: fingerprint([report.sha256, storyId, articleId]),
    operation: 'replace_story_content',
    documentFingerprint: report.documentFingerprint,
    target: { storyId },
    sourceArticleId: articleId,
    bindingState: 'confirmed',
    preconditions: [],
    preserve: [],
    requiresApproval: false,
  }, {
    fingerprint: report.documentFingerprint,
    sourceSha256: report.sha256,
    activeStoryIds: new Set(report.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)),
    unsupportedStoryIds: new Set(report.stories.filter((s) => s.editSafety !== 'safe-editable').map((s) => s.storyId)),
    knownFrameIds: new Set(report.textFrames.map((f) => f.frameId)),
    knownArchetypeIds: new Set(),
    approvedOperationIds: new Set(),
  });
}

export function createStyleResolver(report: IdmlInspectionReport): StyleResolver {
  return (ref, kind) => {
    if (!ref) throw new Error('STYLE_MAPPING_REQUIRED');
    const matches = report.styles.filter((style) => style.kind === kind && styleRef(report, style) === ref);
    if (matches.length !== 1) throw new Error('STYLE_TARGET_UNAVAILABLE');
    return matches[0];
  };
}

export function resolveEmphasisStyleIds(
  emphasisInput: Record<string, string> | undefined,
  resolveStyle: StyleResolver,
  review: LayoutReview,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(emphasisInput ?? {}).map(([key, ref]) => {
      const style = resolveStyle(ref, 'character');
      review.mappings.push((`${key} → ${style.name}`).slice(0, 320));
      return [key, style.styleId];
    }),
  );
}

function mapArticleParagraphStyles(params: {
  article: StructuredArticle;
  paragraphStyles: ReadonlyMap<string, string>;
  seenParagraphs: Set<string>;
  resolveStyle: StyleResolver;
  review: LayoutReview;
}): IssueCompositionRequest['articles'][number]['roleStyleMappings'] {
  const mappings = new Map<string, IssueCompositionRequest['articles'][number]['roleStyleMappings'][number]>();
  for (const segment of params.article.segments) {
    const ref = paragraphRef(segment);
    if (mappings.has(ref)) continue;
    const style = params.resolveStyle(params.paragraphStyles.get(ref), 'paragraph');
    mappings.set(ref, {
      role: segment.role,
      ...(segment.styleName ? { sourceStyleName: segment.styleName } : {}),
      paragraphStyleId: style.styleId,
    });
    if (!params.seenParagraphs.has(ref)) {
      params.review.mappings.push((`${segment.role} · ${segment.styleName || '—'} → ${style.name}`).slice(0, 320));
      params.seenParagraphs.add(ref);
    }
  }
  return [...mappings.values()];
}

function collectOrderedCharacterStyleNames(
  irBlocks: CompiledArticleResult['compilation']['ir']['blocks'],
): string[] {
  const names = new Set<string>();
  for (const block of irBlocks) {
    if (block.kind !== 'paragraph') continue;
    block.runs.forEach(({ formatting }) => {
      if (formatting.characterStyle) names.add(formatting.characterStyle);
    });
  }
  return [...names];
}

function resolveNamedCharacterStyle(
  name: string,
  params: {
    characterStyles: ReadonlyMap<string, string>;
    seenCharacters: Set<string>;
    resolveStyle: StyleResolver;
    review: LayoutReview;
  },
): string {
  if (Object.hasOwn(Object.prototype, name) || name === 'prototype') {
    throw new Error('UNSAFE_STYLE_KEY');
  }
  const ref = characterRef(name);
  const style = params.resolveStyle(params.characterStyles.get(ref), 'character');
  if (!params.seenCharacters.has(ref)) {
    params.review.mappings.push((`${name} → ${style.name}`).slice(0, 320));
    params.seenCharacters.add(ref);
  }
  return style.styleId;
}

function mapArticleCharacterStyles(params: {
  irBlocks: CompiledArticleResult['compilation']['ir']['blocks'];
  characterStyles: ReadonlyMap<string, string>;
  seenCharacters: Set<string>;
  resolveStyle: StyleResolver;
  review: LayoutReview;
}): Map<string, string> {
  const named = new Map<string, string>();
  for (const name of collectOrderedCharacterStyleNames(params.irBlocks)) {
    named.set(name, resolveNamedCharacterStyle(name, params));
  }
  return named;
}

function hasValidDirectProjection(
  irBlocks: CompiledArticleResult['compilation']['ir']['blocks'],
  segments: StructuredArticle['segments'],
): boolean {
  if (irBlocks.length !== segments.length) return false;
  return irBlocks.every((block, idx) => block.kind === 'paragraph' && block.text === segments[idx].text);
}

function resolveConfirmedArticleTarget(
  item: VersionedIssuePlan['articles'][number],
  report: IdmlInspectionReport,
  targets: ReadonlyMap<string, StoryTarget>,
): { target: StoryTarget; targetStoryId: string } {
  if (item.bindingStatus !== 'confirmed' || item.targetIssueFileId !== report.fileId) {
    throw new Error('CONFIRMED_BINDING_REQUIRED');
  }
  if (!item.targetStoryId) {
    throw new Error('CONFIRMED_BINDING_REQUIRED');
  }
  const target = targets.get(storyRef(report, item.targetStoryId));
  if (!target) throw new Error('UNSAFE_BINDING');
  requireConfirmedTarget(report, item.targetStoryId, item.articleId);
  return { target, targetStoryId: item.targetStoryId };
}

async function applyArticleTypographyTransfer(params: {
  article: StructuredArticle;
  bytes: Buffer;
  file: UploadedFileRecord;
  compiled: CompiledArticleResult;
  transfers: Map<string, WordTransfer> | undefined;
  spacer: IdmlInspectionReport['styles'][number] | null;
  review: LayoutReview;
}): Promise<void> {
  const { article, bytes, file, compiled, transfers, spacer, review } = params;
  if (!transfers && !hasValidDirectProjection(compiled.compilation.ir.blocks, article.segments)) {
    throw new Error('SOURCE_PROJECTION_REQUIRES_REVIEW');
  }
  if (!transfers) return;
  const decision = await reviewWordTransfer(
    article,
    bytes,
    compiled.compilation,
    compiled.lossReportDigest,
    spacer?.styleId ?? null,
  );
  transfers.set(article.articleId, decision);
  review.typography!.push({
    manuscript: file.sanitizedName.slice(0, 160),
    properties: decision.properties,
    blankCount: decision.blankPositions.length,
    spacerStyle: spacer?.name.slice(0, 160) ?? null,
    reviewDigest: decision.reviewDigest,
  });
}

function buildRequestedCompositionArticle(params: {
  article: StructuredArticle;
  file: UploadedFileRecord;
  targetStoryId: string;
  lossReportDigest: string;
  roleStyleMappings: IssueCompositionRequest['articles'][number]['roleStyleMappings'];
  emphasis: Record<string, string>;
  named: ReadonlyMap<string, string>;
}): IssueCompositionRequest['articles'][number] {
  const { article, file, targetStoryId, lossReportDigest, roleStyleMappings, emphasis, named } = params;
  return {
    articleId: article.articleId,
    docxFileId: file.fileId,
    docxSha256: file.sha256,
    targetStoryId,
    lossReportDigest,
    roleStyleMappings,
    emphasisStyleMappings: {
      ...emphasis,
      ...(named.size ? { characterStyles: Object.fromEntries(named) } : {}),
    },
    blocks: article.segments.map((s, orderIndex) => ({
      orderIndex,
      role: s.role,
      sourceBlockId: s.sourceBlockId,
      preservationStatus: s.preservationStatus,
    })),
  };
}

export async function prepareSingleArticleComposition(params: {
  repo: ProjectRepository;
  input: z.infer<typeof CompositionDraft>;
  report: IdmlInspectionReport;
  review: LayoutReview;
  item: VersionedIssuePlan['articles'][number];
  targets: ReadonlyMap<string, StoryTarget>;
  paragraphStyles: ReadonlyMap<string, string>;
  characterStyles: ReadonlyMap<string, string>;
  seenParagraphs: Set<string>;
  seenCharacters: Set<string>;
  emphasis: Record<string, string>;
  resolveStyle: StyleResolver;
  transfers: Map<string, WordTransfer> | undefined;
  spacer: IdmlInspectionReport['styles'][number] | null;
}): Promise<IssueCompositionRequest['articles'][number]> {
  const { repo, input, report, review, item, targets, transfers, spacer } = params;
  const { target, targetStoryId } = resolveConfirmedArticleTarget(item, report, targets);
  const { article, bytes, file } = sourceForPlan(repo, input.projectId, item.articleId);
  const compiled = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  if (compiled.coverage.requiresReview) throw new Error('WORD_EDITORIAL_REVIEW_REQUIRED');

  await applyArticleTypographyTransfer({ article, bytes, file, compiled, transfers, spacer, review });
  const roleStyleMappings = mapArticleParagraphStyles({
    article,
    paragraphStyles: params.paragraphStyles,
    seenParagraphs: params.seenParagraphs,
    resolveStyle: params.resolveStyle,
    review,
  });
  const named = mapArticleCharacterStyles({
    irBlocks: compiled.compilation.ir.blocks,
    characterStyles: params.characterStyles,
    seenCharacters: params.seenCharacters,
    resolveStyle: params.resolveStyle,
    review,
  });
  const requested = buildRequestedCompositionArticle({
    article,
    file,
    targetStoryId,
    lossReportDigest: compiled.lossReportDigest,
    roleStyleMappings,
    emphasis: params.emphasis,
    named,
  });
  await validateAndResolveCompiledArticle({
    article,
    sourceDocxBytes: bytes,
    requested,
    reviewedTransfer: transfers?.get(article.articleId),
  });
  review.targets.push({
    manuscript: file.sanitizedName.slice(0, 160),
    story: targetStoryId.slice(0, 160),
    projectedCharacters: article.segments.reduce((sum, segment) => sum + segment.text.length, 0),
    pageLabelCount: target.pages.length,
    pages: target.pages.slice(0, 12),
    priorCharacters: target.story.characterCount,
    sourceBlocks: article.segments.length,
  });
  return requested;
}

export async function verifyOverflowSafePreview(params: {
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  report: IdmlInspectionReport;
  request: IssueCompositionRequest;
  review: LayoutReview;
}): Promise<void> {
  const { repo, plan, report, request, review } = params;
  const { article, bytes } = sourceForPlan(repo, plan.projectId, request.articles[0].articleId);
  const sourceIdmlBytes = repo.getFileBuffer(report.fileId);
  if (!sourceIdmlBytes) throw new Error('LAYOUT_CHANGED');
  const result = await composeOverflowSafeV1({ request, sourceIdmlBytes, article, sourceDocxBytes: bytes });
  const derived = await inspectIdmlBuffer(result.buffer, { fileId: 'flow-preview', fileName: 'flow-preview.idml' });
  if (derived.status !== 'parsed' || derived.sha256 !== result.outputSha256) {
    throw new Error('CONTINUATION_BUDGET_OR_OUTPUT_INVALID');
  }
  if (derived.counts.pages > plan.targetPageBudget) {
    throw new Error('CONTINUATION_BUDGET_OR_OUTPUT_INVALID');
  }
  review.continuation = {
    sourcePages: report.counts.pages,
    outputPages: derived.counts.pages,
    frames: result.totalFramesUsed,
    budget: plan.targetPageBudget,
  };
}

export function buildImageInstructionsSummary(
  plannedImages: NonNullable<VersionedIssuePlan['plannedImages']>,
  report: IdmlInspectionReport,
  articles: IssueCompositionRequest['articles'],
): NonNullable<LayoutReview['imageInstructions']> {
  const isOutdated = (image: (typeof plannedImages)[number]) => {
    if (image.layoutFileId !== report.fileId || image.layoutSha256 !== report.sha256) return true;
    return !articles.some((a) =>
      a.articleId === image.articleId &&
      a.targetStoryId === image.storyId &&
      a.docxSha256 === image.manuscriptSha256,
    );
  };
  return {
    total: plannedImages.length,
    placementVerified: false as const,
    cropRequests: plannedImages.filter((image) => image.fit === 'cover').length,
    outdatedBindings: plannedImages.filter(isOutdated).length,
  };
}
