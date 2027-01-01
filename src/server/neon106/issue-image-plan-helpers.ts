import {validPrintSignature} from '../print-images.ts';
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { IdmlInspectionReport, UploadedFileRecord, VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import type { ImagePlanDraft, ImagePlanReview } from '../../../packages/contracts/src/agent-proposals.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { sourceForPlan, storyRef } from '../agent-layout.ts';
import { imageFitEstimator } from '../image-fit-review.ts';
import { framePreview, imagePlanState, plannedImageSource } from '../issue-image-plan.ts';
import type { ProjectRepository } from '../repository.ts';

type Planned = NonNullable<VersionedIssuePlan['plannedImages']>[number];
type ImageFrame = IdmlInspectionReport['imageFrames'][number];
type Bounds = NonNullable<ImageFrame['worldBounds']>;
type PlanArticle = VersionedIssuePlan['articles'][number];

const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');

function formatFramePageLabel(frame: { pageName?: string; pageId?: string } | undefined): string {
  const raw = frame?.pageName ? frame.pageName : frame?.pageId ?? '?';
  return raw.slice(0, 64);
}

function hasPositiveFrameBounds(bounds: ImageFrame['worldBounds']): boolean {
  if (!bounds) return false;
  return bounds.bottom > bounds.top && bounds.right > bounds.left;
}

export function isEligibleImageFrame(frame: ImageFrame, frameCount: number | undefined): boolean {
  if (frameCount !== 1 || !frame.isVisible) return false;
  if (frame.spreadType !== 'document-spread' || frame.resolutionConfidence !== 'exact') return false;
  return Boolean(frame.pageId) && hasPositiveFrameBounds(frame.worldBounds);
}

export function isParsedProjectImageFile(
  file: UploadedFileRecord | undefined,
  projectId: string,
  sourceSha256: string,
): file is UploadedFileRecord {
  if (!file || file.isSampleData) return false;
  if (file.projectId !== projectId || file.kind !== 'image') return false;
  return file.status === 'parsed' && file.sha256 === sourceSha256;
}

function isJpegSignature(bytes: Buffer): boolean {
  if (bytes.length < 5) return false;
  return bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.readUInt16BE(bytes.length - 2) === 0xffd9;
}

export function hasSupportedImageSignature(mimeType: string | undefined, bytes: Buffer): boolean {
  if (mimeType === 'image/png') {
    return bytes.subarray(0, 8).equals(PNG_MAGIC);
  }
  if (mimeType === 'image/jpeg') {
    return isJpegSignature(bytes);
  }
  return validPrintSignature(mimeType,bytes);
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function normalizeBoundsToPage(bounds: Bounds | null | undefined, page: Bounds, width: number, height: number) {
  if (!bounds) return [];
  if (!(bounds.right > bounds.left && bounds.bottom > bounds.top)) return [];
  const box = {
    left: (bounds.left - page.left) / width,
    top: (bounds.top - page.top) / height,
    width: (bounds.right - bounds.left) / width,
    height: (bounds.bottom - bounds.top) / height,
  };
  return Object.values(box).every((v) => Number.isFinite(v) && Math.abs(v) < 10) ? [box] : [];
}

export function isArticleLockedInPlan(plan: VersionedIssuePlan, articleId: string): boolean {
  const article = plan.articles.find((a) => a.articleId === articleId);
  if (!article) return false;
  if (article.locked) return true;
  return Boolean(plan.sectionConstraints?.some((s) => s.sectionId === article.sectionId && s.locked));
}

export function requireUnlockedArticle(plan: VersionedIssuePlan, articleId: string): void {
  if (isArticleLockedInPlan(plan, articleId)) {
    throw new Error('IMAGE_PLAN_LOCKED');
  }
}

export function applyImageRemovalChange(params: {
  ref: string;
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  byFrame: Map<string, Planned>;
  frames: ReadonlyMap<string, ImageFrame>;
}): z.infer<typeof ImagePlanReview>['changes'][number] {
  const { ref, repo, plan, byFrame, frames } = params;
  const previous = byFrame.get(ref);
  if (!previous) throw new Error('UNKNOWN_IMAGE_ASSIGNMENT');
  requireUnlockedArticle(plan, previous.articleId);
  const frame = frames.get(ref);
  const file = repo.getFile(previous.fileId);
  const article = repo.getArticle(previous.articleId);
  const source = article && repo.getFile(article.sourceFileId);
  byFrame.delete(ref);
  return {
    operation: 'remove',
    frameRef: ref,
    page: formatFramePageLabel(frame),
    manuscript: source?.projectId === plan.projectId ? source.sanitizedName.slice(0, 160) : '—',
    fileName: file?.projectId === plan.projectId ? file.sanitizedName.slice(0, 160) : '—',
    fit: previous.fit,
    hasExistingLink: Boolean(frame?.linkedResourceUri),
    sameStoryPage: false,
  };
}

function isExactStoryFrameOnPage(
  textFrame: IdmlInspectionReport['textFrames'][number],
  storyId: string,
  frame: ImageFrame,
): boolean {
  if (textFrame.parentStoryId !== storyId || !textFrame.isVisible) return false;
  if (!textFrame.parentStoryResolved || textFrame.resolutionConfidence !== 'exact') return false;
  if (textFrame.spreadType !== 'document-spread') return false;
  return textFrame.pageId === frame.pageId && textFrame.spreadId === frame.spreadId;
}

function resolveAssignmentTarget(params: {
  row: z.infer<typeof ImagePlanDraft>['assignments'][number];
  plan: VersionedIssuePlan;
  report: IdmlInspectionReport;
  frames: ReadonlyMap<string, ImageFrame>;
  stories: ReadonlyMap<string, unknown>;
}): { item: PlanArticle; frame: ImageFrame; targetStoryId: string } {
  const { row, plan, report, frames, stories } = params;
  const item = plan.articles.find((a) => a.position === row.position);
  const frame = frames.get(row.frameRef);
  if (!item || !frame) throw new Error('IMAGE_TARGET_UNAVAILABLE');
  if (item.bindingStatus !== 'confirmed' || item.targetIssueFileId !== report.fileId) {
    throw new Error('IMAGE_TARGET_UNAVAILABLE');
  }
  const targetStoryId = item.targetStoryId;
  if (!targetStoryId || !stories.has(storyRef(report, targetStoryId))) {
    throw new Error('IMAGE_TARGET_UNAVAILABLE');
  }
  return { item, frame, targetStoryId };
}

function buildPlannedAssignment(params: {
  articleId: string;
  manuscriptSha256: string;
  report: IdmlInspectionReport;
  targetStoryId: string;
  frameRef: string;
  file: UploadedFileRecord;
  fit: Planned['fit'];
}): Planned {
  const { articleId, manuscriptSha256, report, targetStoryId, frameRef, file, fit } = params;
  return {
    articleId,
    manuscriptSha256,
    layoutFileId: report.fileId,
    layoutSha256: report.sha256,
    storyId: targetStoryId,
    frameRef,
    fileId: file.fileId,
    sourceSha256: file.sha256,
    fit,
    placement: 'planned-only',
  };
}

export function applyImageAssignmentChange(params: {
  row: z.infer<typeof ImagePlanDraft>['assignments'][number];
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  report: IdmlInspectionReport;
  byFrame: Map<string, Planned>;
  frames: ReadonlyMap<string, ImageFrame>;
  stories: ReadonlyMap<string, unknown>;
}): z.infer<typeof ImagePlanReview>['changes'][number] {
  const { row, repo, plan, report, byFrame, frames, stories } = params;
  const { item, frame, targetStoryId } = resolveAssignmentTarget({ row, plan, report, frames, stories });
  requireUnlockedArticle(plan, item.articleId);
  const previous = byFrame.get(row.frameRef);
  if (previous) requireUnlockedArticle(plan, previous.articleId);
  const oldFile = previous && repo.getFile(previous.fileId);
  const { file: manuscript } = sourceForPlan(repo, plan.projectId, item.articleId);
  const file = plannedImageSource(repo, plan.projectId, row.fileId, row.sourceSha256);
  const next = buildPlannedAssignment({
    articleId: item.articleId,
    manuscriptSha256: manuscript.sha256,
    report,
    targetStoryId,
    frameRef: row.frameRef,
    file,
    fit: row.fit,
  });
  if (previous?.sourceSha256 === row.sourceSha256 && previous.editorial && !row.editorial) {
    throw new Error('IMAGE_EDITORIAL_BINDING_REQUIRED');
  }
  if (row.editorial) next.editorial = row.editorial;
  if (previous && fingerprint(previous) === fingerprint(next)) throw new Error('UNCHANGED_IMAGE_ASSIGNMENT');
  byFrame.set(row.frameRef, next);

  return {
    preview: framePreview(report, frame, targetStoryId),
    operation: previous ? 'replace' : 'add',
    frameRef: row.frameRef,
    page: formatFramePageLabel(frame),
    manuscript: manuscript.sanitizedName.slice(0, 160),
    fileName: file.sanitizedName.slice(0, 160),
    fileId: file.fileId,
    fit: row.fit,
    previousName: oldFile?.projectId === plan.projectId ? oldFile.sanitizedName.slice(0, 160) : undefined,
    hasExistingLink: Boolean(frame.linkedResourceUri),
    sameStoryPage: report.textFrames.some((f) => isExactStoryFrameOnPage(f, targetStoryId, frame)),
  };
}

function hasMatchingFramePlacement(before: ImageFrame | undefined, after: ImageFrame | undefined): boolean {
  if (!before || !after) return false;
  if (before.pageId !== after.pageId || before.spreadId !== after.spreadId) return false;
  return fingerprint(before.worldBounds) === fingerprint(after.worldBounds);
}

function buildManualPlacementHandoff(params: {
  row: Planned;
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  item: NonNullable<ReturnType<typeof imagePlanState>>;
  actual: ImageFrame;
}) {
  const { row, repo, plan, item, actual } = params;
  try {
    const file = plannedImageSource(repo, plan.projectId, row.fileId, row.sourceSha256);
    return {
      status: 'manual-placement-required',
      position: item.position,
      frameRef: row.frameRef,
      imageName: file.sanitizedName.slice(0, 160),
      imageSha256: file.sha256,
      page: formatFramePageLabel(actual),
      frameId: actual.frameId.slice(0, 160),
      fitEstimate: imageFitEstimator(repo.getFileBuffer(file.fileId)!)(actual, row.fit),
      bounds: actual.worldBounds,
      fit: row.fit,
      outputHasLink: Boolean(actual.linkedResourceUri),
      linkIdentityVerified: false,
      cropReviewRequired: row.fit === 'cover',
    };
  } catch {
    return { frameRef: row.frameRef, status: 'review-image-source' };
  }
}

export function buildSingleImageHandoff(params: {
  row: Planned;
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  source: IdmlInspectionReport;
  before: ReadonlyMap<string, ImageFrame>;
  after: ReadonlyMap<string, ImageFrame>;
  seen: Set<string>;
}) {
  const { row, repo, plan, source, before, after, seen } = params;
  const item = imagePlanState(plan, source, row);
  const frame = before.get(row.frameRef);
  const actual = frame && after.get(frame.frameId);
  const conflict = seen.has(row.frameRef);
  seen.add(row.frameRef);

  if (!item || repo.getArticle(item.articleId)?.sourceSha256 !== row.manuscriptSha256) {
    return { frameRef: row.frameRef, status: 'review-article-binding' };
  }
  if (conflict || !actual) {
    return { frameRef: row.frameRef, status: 'review-frame' };
  }
  if (!hasMatchingFramePlacement(frame, actual)) {
    return { frameRef: row.frameRef, status: 'review-frame' };
  }
  return buildManualPlacementHandoff({ row, repo, plan, item, actual });
}

function isActiveLayoutFile(
  layout: UploadedFileRecord | undefined,
  projectId: string,
  layoutSha256: string,
): layout is UploadedFileRecord {
  if (!layout || layout.isSampleData) return false;
  return layout.projectId === projectId && layout.sha256 === layoutSha256;
}

export function isSavedLayoutReportValid(
  report: IdmlInspectionReport | undefined,
  layout: UploadedFileRecord | undefined,
  projectId: string,
  layoutSha256: string,
): report is IdmlInspectionReport {
  if (!report || report.isSampleData) return false;
  if (!isActiveLayoutFile(layout, projectId, layoutSha256)) return false;
  if (report.status !== 'parsed') return false;
  return report.fileId === layout.fileId && report.sha256 === layout.sha256;
}
