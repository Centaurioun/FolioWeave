import { createHash } from 'node:crypto';
import type { IdmlInspectionReport, UploadedFileRecord, VersionedIssuePlan } from '../../../packages/contracts/src/index.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { validPrintSignature } from '../print-images.ts';
import type { ProjectRepository } from '../repository.ts';

type Planned = NonNullable<VersionedIssuePlan['plannedImages']>[number];
type ImageFrame = IdmlInspectionReport['imageFrames'][number];
type Bounds = NonNullable<ImageFrame['worldBounds']>;
type PreviewPageBox = { page: Bounds; width: number; height: number };

const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');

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
  return validPrintSignature(mimeType, bytes);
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

export function imageTargets(report: IdmlInspectionReport) {
  const counts = new Map<string, number>();
  for (const frame of report.imageFrames) {
    counts.set(frame.frameId, (counts.get(frame.frameId) ?? 0) + 1);
  }
  const targets = new Map<string, ImageFrame>();
  report.imageFrames.forEach((frame, index) => {
    if (!isEligibleImageFrame(frame, counts.get(frame.frameId))) return;
    targets.set(fingerprint([report.sha256, 'image-frame', index, frame.frameId]), frame);
  });
  return targets;
}

function hasMatchingImageBytes(
  bytes: Buffer | undefined,
  sizeBytes: number,
  sourceSha256: string,
): bytes is Buffer {
  if (!bytes || bytes.length !== sizeBytes) return false;
  return sha256Hex(bytes) === sourceSha256;
}

export function plannedImageSource(repo: ProjectRepository, projectId: string, fileId: string, sourceSha256: string) {
  const file = repo.getFile(fileId);
  if (!isParsedProjectImageFile(file, projectId, sourceSha256)) {
    throw new Error('IMAGE_UNAVAILABLE');
  }
  const bytes = repo.getFileBuffer(fileId);
  if (!hasMatchingImageBytes(bytes, file.sizeBytes, sourceSha256)) {
    throw new Error('IMAGE_CHANGED');
  }
  if (!hasSupportedImageSignature(file.mimeType, bytes)) {
    throw new Error('IMAGE_SIGNATURE_UNAVAILABLE');
  }
  return file;
}

export function imagePlanState(plan: VersionedIssuePlan, report: IdmlInspectionReport, item: Planned) {
  const article = plan.articles.find((a) => a.articleId === item.articleId);
  if (!article || article.bindingStatus !== 'confirmed') return undefined;
  const matchesTarget = article.targetStoryId === item.storyId && article.targetIssueFileId === report.fileId;
  const matchesLayout = item.layoutFileId === report.fileId && item.layoutSha256 === report.sha256;
  return matchesTarget && matchesLayout ? article : undefined;
}

function resolvePreviewPageBox(report: IdmlInspectionReport, frame: ImageFrame): PreviewPageBox | undefined {
  const spread = report.spreads.find((s) => s.spreadId === frame.spreadId && s.spreadType === 'document-spread');
  const page = spread?.pages.find((p) => p.pageId === frame.pageId)?.worldBounds;
  if (!page || !frame.worldBounds) return undefined;
  const width = page.right - page.left;
  const height = page.bottom - page.top;
  if (!(width > 0) || !(height > 0)) return undefined;
  if (!Number.isFinite(width / height)) return undefined;
  return { page, width, height };
}

function isExactFrameOnSamePage(
  candidate: { spreadId: string; pageId?: string; isVisible: boolean; resolutionConfidence: string },
  frame: ImageFrame,
): boolean {
  if (candidate.spreadId !== frame.spreadId || candidate.pageId !== frame.pageId) return false;
  return candidate.isVisible && candidate.resolutionConfidence === 'exact';
}

function isStoryFrameOnPreviewPage(
  candidate: IdmlInspectionReport['textFrames'][number],
  frame: ImageFrame,
  storyId: string,
): boolean {
  if (candidate.parentStoryId !== storyId || !candidate.parentStoryResolved) return false;
  return isExactFrameOnSamePage(candidate, frame);
}

function collectPreviewStoryBoxes(
  report: IdmlInspectionReport,
  frame: ImageFrame,
  storyId: string,
  box: PreviewPageBox,
) {
  return report.textFrames
    .filter((f) => isStoryFrameOnPreviewPage(f, frame, storyId))
    .slice(0, 16)
    .flatMap((f) => normalizeBoundsToPage(f.worldBounds ?? undefined, box.page, box.width, box.height));
}

function collectPreviewNearbyBoxes(report: IdmlInspectionReport, frame: ImageFrame, box: PreviewPageBox) {
  return report.imageFrames
    .filter((f) => f.frameId !== frame.frameId && isExactFrameOnSamePage(f, frame))
    .slice(0, 16)
    .flatMap((f) => normalizeBoundsToPage(f.worldBounds ?? undefined, box.page, box.width, box.height));
}

export function framePreview(report: IdmlInspectionReport, frame: ImageFrame, storyId: string) {
  const box = resolvePreviewPageBox(report, frame);
  if (!box) return undefined;
  const target = normalizeBoundsToPage(frame.worldBounds, box.page, box.width, box.height)[0];
  if (!target) return undefined;
  return {
    framePoints: { width: target.width * box.width, height: target.height * box.height },
    evidence: 'approximate-structural-idml' as const,
    pageRatio: box.width / box.height,
    target,
    story: collectPreviewStoryBoxes(report, frame, storyId, box),
    nearby: collectPreviewNearbyBoxes(report, frame, box),
  };
}
