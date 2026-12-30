import { imageFitEstimator } from './image-fit-review.ts';
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { VersionedIssuePlanSchema, type IdmlInspectionReport, type VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import { ImagePlanReview, type ImagePlanDraft, type ImagePickerRequest } from '../../packages/contracts/src/agent-proposals.ts';
import { applyIssuePlanUpdate } from '../../packages/issue-planner/src/index.ts';
import { eligibleStories, loadLayout, sourceForPlan, storyRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import type { ProjectRepository } from './repository.ts';

type Planned = NonNullable<VersionedIssuePlan['plannedImages']>[number];

export function imageTargets(report: IdmlInspectionReport) {
  const counts = new Map<string, number>();
  for (const frame of report.imageFrames) counts.set(frame.frameId, (counts.get(frame.frameId) ?? 0) + 1);
  const targets = new Map<string, IdmlInspectionReport['imageFrames'][number]>();
  report.imageFrames.forEach((frame, index) => {
    const bounds = frame.worldBounds;
    if (counts.get(frame.frameId) !== 1 || !frame.isVisible || frame.spreadType !== 'document-spread' ||
        frame.resolutionConfidence !== 'exact' || !frame.pageId || !bounds ||
        !(bounds.bottom > bounds.top && bounds.right > bounds.left)) return;
    targets.set(fingerprint([report.sha256, 'image-frame', index, frame.frameId]), frame);
  });
  return targets;
}

export function plannedImageSource(repo: ProjectRepository, projectId: string, fileId: string, sourceSha256: string) {
  const file = repo.getFile(fileId);
  if (!file || file.projectId !== projectId || file.kind !== 'image' || file.isSampleData ||
      file.status !== 'parsed' || file.sha256 !== sourceSha256) throw new Error('IMAGE_UNAVAILABLE');
  const bytes = repo.getFileBuffer(fileId);
  if (!bytes || bytes.length !== file.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== sourceSha256) {
    throw new Error('IMAGE_CHANGED');
  }
  const png = file.mimeType === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = file.mimeType === 'image/jpeg' && bytes.length >= 5 && bytes.readUIntBE(0, 3) === 0xffd8ff &&
    bytes.readUInt16BE(bytes.length - 2) === 0xffd9;
  if (!png && !jpeg) throw new Error('IMAGE_SIGNATURE_UNAVAILABLE');
  return file;
}

export function imagePlanState(plan: VersionedIssuePlan, report: IdmlInspectionReport, item: Planned) {
  const article = plan.articles.find(a => a.articleId === item.articleId);
  return article && article.bindingStatus === 'confirmed' && article.targetStoryId === item.storyId &&
    article.targetIssueFileId === report.fileId && item.layoutFileId === report.fileId &&
    item.layoutSha256 === report.sha256 ? article : undefined;
}

export function framePreview(report: IdmlInspectionReport, frame: IdmlInspectionReport['imageFrames'][number], storyId: string) {
  const page = report.spreads.find(s => s.spreadId === frame.spreadId && s.spreadType === 'document-spread')
    ?.pages.find(p => p.pageId === frame.pageId)?.worldBounds;
  if (!page || !frame.worldBounds) return undefined;
  const width = page.right - page.left, height = page.bottom - page.top;
  if (!(width > 0 && height > 0 && Number.isFinite(width / height))) return undefined;
  function rectangle(bounds: typeof page) {
    if (!bounds || !page || !(bounds.right > bounds.left && bounds.bottom > bounds.top)) return [];
    const box = { left: (bounds.left - page.left) / width, top: (bounds.top - page.top) / height,
      width: (bounds.right - bounds.left) / width, height: (bounds.bottom - bounds.top) / height };
    return Object.values(box).every(v => Number.isFinite(v) && Math.abs(v) < 10) ? [box] : [];
  }
  const target = rectangle(frame.worldBounds)[0];
  if (!target) return undefined;
  return {
    framePoints: { width: target.width * width, height: target.height * height },
    evidence: 'approximate-structural-idml' as const, pageRatio: width / height, target,
    story: report.textFrames.filter(f => f.spreadId === frame.spreadId && f.pageId === frame.pageId &&
      f.parentStoryId === storyId && f.parentStoryResolved && f.isVisible && f.resolutionConfidence === 'exact')
      .slice(0, 16).flatMap(f => rectangle(f.worldBounds)),
    nearby: report.imageFrames.filter(f => f.spreadId === frame.spreadId && f.pageId === frame.pageId &&
      f.frameId !== frame.frameId && f.isVisible && f.resolutionConfidence === 'exact')
      .slice(0, 16).flatMap(f => rectangle(f.worldBounds)),
  };
}

export function prepareImagePlan(repo: ProjectRepository, input: z.infer<typeof ImagePlanDraft>) {
  const { report, plan, review } = loadLayout(repo, input);
  if (plan.status !== 'proposed' || plan.compositionProfileRef) throw new Error('PLAN_NOT_EDITABLE');
  const existing = plan.plannedImages ?? [];
  const byFrame = new Map(existing.map(row => [row.frameRef, row]));
  const touched = new Set(input.remove.concat(input.assignments.map(a => a.frameRef)));
  if (!touched.size || touched.size !== input.remove.length + input.assignments.length || byFrame.size !== existing.length) {
    throw new Error('INVALID_IMAGE_SELECTION');
  }
  const frames = imageTargets(report);
  const stories = eligibleStories(report);
  const changes: z.infer<typeof ImagePlanReview>['changes'] = [];
  function requireUnlocked(id: string) {
    const article = plan.articles.find(a => a.articleId === id);
    if (article && (article.locked || plan.sectionConstraints?.some(s => s.sectionId === article.sectionId && s.locked))) {
      throw new Error('IMAGE_PLAN_LOCKED');
    }
  }
  for (const ref of input.remove) {
    const previous = byFrame.get(ref);
    if (!previous) throw new Error('UNKNOWN_IMAGE_ASSIGNMENT');
    requireUnlocked(previous.articleId);
    const frame = frames.get(ref);
    const file = repo.getFile(previous.fileId);
    const article = repo.getArticle(previous.articleId);
    const source = article && repo.getFile(article.sourceFileId);
    changes.push({ operation: 'remove', frameRef: ref, page: (frame?.pageName || frame?.pageId || '?').slice(0, 64),
      manuscript: source?.projectId === plan.projectId ? source.sanitizedName.slice(0, 160) : '—',
      fileName: file?.projectId === plan.projectId ? file.sanitizedName.slice(0, 160) : '—',
      fit: previous.fit, hasExistingLink: Boolean(frame?.linkedResourceUri), sameStoryPage: false });
    byFrame.delete(ref);
  }
  for (const row of input.assignments) {
    const item = plan.articles.find(a => a.position === row.position);
    const frame = frames.get(row.frameRef);
    if (!item || !frame || item.bindingStatus !== 'confirmed' || item.targetIssueFileId !== report.fileId ||
        !item.targetStoryId || !stories.has(storyRef(report, item.targetStoryId))) throw new Error('IMAGE_TARGET_UNAVAILABLE');
    requireUnlocked(item.articleId);
    const previous = byFrame.get(row.frameRef);
    if (previous) requireUnlocked(previous.articleId);
    const oldFile = previous && repo.getFile(previous.fileId);
    const { file: manuscript } = sourceForPlan(repo, plan.projectId, item.articleId);
    const file = plannedImageSource(repo, plan.projectId, row.fileId, row.sourceSha256);
    const next: Planned = { articleId: item.articleId, manuscriptSha256: manuscript.sha256,
      layoutFileId: report.fileId, layoutSha256: report.sha256, storyId: item.targetStoryId,
      frameRef: row.frameRef, fileId: file.fileId, sourceSha256: file.sha256, fit: row.fit, placement: 'planned-only' };
    if (previous && fingerprint(previous) === fingerprint(next)) throw new Error('UNCHANGED_IMAGE_ASSIGNMENT');
    byFrame.set(row.frameRef, next);
    changes.push({ preview: framePreview(report, frame, item.targetStoryId), operation: previous ? 'replace' : 'add', frameRef: row.frameRef,
      page: (frame.pageName || frame.pageId || '?').slice(0, 64), manuscript: manuscript.sanitizedName.slice(0, 160),
      fileName: file.sanitizedName.slice(0, 160), fileId: file.fileId, fit: row.fit,
      previousName: oldFile?.projectId === plan.projectId ? oldFile.sanitizedName.slice(0, 160) : undefined,
      hasExistingLink: Boolean(frame.linkedResourceUri), sameStoryPage: report.textFrames.some(f =>
        f.parentStoryId === item.targetStoryId && f.isVisible && f.parentStoryResolved && f.resolutionConfidence === 'exact' &&
        f.spreadType === 'document-spread' && f.pageId === frame.pageId && f.spreadId === frame.spreadId) });
  }
  const updated = applyIssuePlanUpdate(plan, input.expectedVersion, {}, repo.getValidationContextForProject(plan.projectId));
  const next = VersionedIssuePlanSchema.parse({ ...updated.plan, plannedImages: [...byFrame.values()] });
  const imageReview = ImagePlanReview.parse({ issue: review.issue, layout: review.layout, changes,
    retained: existing.filter(row => !touched.has(row.frameRef)).length });
  return { plan: next, review: imageReview, digest: fingerprint([plan, next.plannedImages, imageReview]) };
}

export function imageHandoff(repo: ProjectRepository, plan: VersionedIssuePlan,
  source: IdmlInspectionReport, output: IdmlInspectionReport) {
  const before = imageTargets(source);
  const after = new Map([...imageTargets(output).values()].map(frame => [frame.frameId, frame]));
  const seen = new Set<string>();
  return (plan.plannedImages ?? []).map(row => {
    const item = imagePlanState(plan, source, row);
    const frame = before.get(row.frameRef);
    const actual = frame && after.get(frame.frameId);
    const conflict = seen.has(row.frameRef);
    seen.add(row.frameRef);
    const issue = !item || repo.getArticle(item.articleId)?.sourceSha256 !== row.manuscriptSha256
      ? 'review-article-binding' : conflict || !actual || !frame || frame.pageId !== actual.pageId ||
        frame.spreadId !== actual.spreadId || fingerprint(frame.worldBounds) !== fingerprint(actual.worldBounds)
        ? 'review-frame' : null;
    if (issue || !actual || !item) return { frameRef: row.frameRef, status: issue ?? 'review-frame' };
    try {
      const file = plannedImageSource(repo, plan.projectId, row.fileId, row.sourceSha256);
      return {
        status: 'manual-placement-required', position: item.position, frameRef: row.frameRef,
        imageName: file.sanitizedName.slice(0, 160), imageSha256: file.sha256,
        page: (actual.pageName || actual.pageId || '?').slice(0, 64), frameId: actual.frameId.slice(0, 160),
        fitEstimate: imageFitEstimator(repo.getFileBuffer(file.fileId)!)(actual, row.fit),
        bounds: actual.worldBounds, fit: row.fit, outputHasLink: Boolean(actual.linkedResourceUri),
        linkIdentityVerified: false, cropReviewRequired: row.fit === 'cover',
      };
    } catch { return { frameRef: row.frameRef, status: 'review-image-source' }; }
  });
}

export function reviewSavedImages(repo: ProjectRepository, plan: VersionedIssuePlan, begin: number) {
  const rows = plan.plannedImages ?? [];
  const reports = new Map<string, ReturnType<typeof imageTargets>>();
  const end = begin + 6;
  const items = rows.slice(begin, end).map(row => {
    const report = repo.getIdmlReport(row.layoutFileId);
    const layout = repo.getFile(row.layoutFileId);
    const base = { frameRef: row.frameRef, fit: row.fit };
    if (!report || !layout || layout.projectId !== plan.projectId || layout.sha256 !== row.layoutSha256 ||
        report.fileId !== layout.fileId || report.sha256 !== layout.sha256 || report.status !== 'parsed' ||
        report.isSampleData || layout.isSampleData) return { ...base, issue: 'layout' as const };
    const item = imagePlanState(plan, report, row);
    if (!item || repo.getArticle(item.articleId)?.sourceSha256 !== row.manuscriptSha256) {
      return { ...base, issue: 'article' as const };
    }
    let targets = reports.get(layout.fileId);
    if (!targets) {
      targets = imageTargets(report);
      reports.set(layout.fileId, targets);
    }
    const frame = targets.get(row.frameRef);
    if (!frame || rows.filter(r => r.frameRef === row.frameRef).length !== 1) return { ...base, issue: 'frame' as const };
    try { sourceForPlan(repo, plan.projectId, item.articleId); }
    catch { return { ...base, issue: 'article' as const }; }
    try {
      const image = plannedImageSource(repo, plan.projectId, row.fileId, row.sourceSha256);
      return { ...base, issue: null, fileId: image.fileId, name: image.sanitizedName.slice(0, 160),
        position: item.position, page: (frame.pageName || frame.pageId || '?').slice(0, 64),
        preview: framePreview(report, frame, row.storyId) };
    } catch { return { ...base, issue: 'image' as const }; }
  });
  return { total: rows.length, items, next: end < rows.length ? end : null, placementVerified: false };
}

export function imagePickerPage(repo: ProjectRepository, input: z.infer<typeof ImagePickerRequest>) {
  const { report, plan } = loadLayout(repo, input);
  const item = plan.articles.find(a => a.position === input.position);
  if (plan.status !== 'proposed' || plan.compositionProfileRef || !item || item.locked ||
      plan.sectionConstraints?.some(s => s.sectionId === item.sectionId && s.locked) ||
      item.bindingStatus !== 'confirmed' || item.targetIssueFileId !== report.fileId ||
      !item.targetStoryId || !eligibleStories(report).has(storyRef(report, item.targetStoryId))) {
    throw new Error('IMAGE_TARGET_UNAVAILABLE');
  }
  const story = item.targetStoryId;
  const pages = new Set(report.textFrames.filter(frame =>
    frame.parentStoryId === story && frame.isVisible && frame.parentStoryResolved &&
    frame.spreadType === 'document-spread' && frame.resolutionConfidence === 'exact' && frame.pageId)
    .map(frame => JSON.stringify([frame.spreadId, frame.pageId])));
  const candidates = [...imageTargets(report)].map(([frameRef, frame]) => ({
    frameRef, frame, samePage: pages.has(JSON.stringify([frame.spreadId, frame.pageId])),
  })).filter(row => !input.samePageOnly || row.samePage)
    .sort((a, b) => Number(b.samePage) - Number(a.samePage));
  const end = input.offset + 6;
  const frames = candidates.slice(input.offset, end).map(({ frameRef, frame, samePage }) => {
    const saved = plan.plannedImages?.find(row => row.frameRef === frameRef);
    const file = saved && repo.getFile(saved.fileId);
    return {
      frameRef, page: (frame.pageName || frame.pageId || '?').slice(0, 64), samePage,
      existingLink: Boolean(frame.linkedResourceUri), assigned: Boolean(saved),
      assignedPosition: plan.articles.find(a => a.articleId === saved?.articleId)?.position ?? null,
      assignedName: file?.projectId === plan.projectId ? file.sanitizedName.slice(0, 160) : undefined,
      preview: framePreview(report, frame, story),
    };
  });
  return { total: candidates.length, next: end < candidates.length ? end : null, frames };
}
