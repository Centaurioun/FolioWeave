import type { z } from 'zod';
import { VersionedIssuePlanSchema, type IdmlInspectionReport, type VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import { ImagePlanReview, type ImagePlanDraft, type ImagePickerRequest } from '../../packages/contracts/src/agent-proposals.ts';
import { applyIssuePlanUpdate } from '../../packages/issue-planner/src/index.ts';
import { eligibleStories, loadLayout, sourceForPlan, storyRef } from './neon106/agent-layout-primitives.ts';
import { fingerprint } from './agent-proposal-store.ts';
import type { ProjectRepository } from './repository.ts';
import {
  framePreview,
  hasSupportedImageSignature,
  imagePlanState,
  imageTargets,
  isParsedProjectImageFile,
  plannedImageSource,
  sha256Hex,
} from './neon106/issue-image-plan-primitives.ts';
import {
  applyImageAssignmentChange,
  applyImageRemovalChange,
  buildSingleImageHandoff,
  isArticleLockedInPlan,
  isSavedLayoutReportValid,
} from './neon106/issue-image-plan-helpers.ts';

export { framePreview, imagePlanState, imageTargets, plannedImageSource };

type Planned = NonNullable<VersionedIssuePlan['plannedImages']>[number];
type ImageFrame = IdmlInspectionReport['imageFrames'][number];

function formatFramePageLabel(frame: { pageName?: string; pageId?: string }): string {
  const raw = frame.pageName ? frame.pageName : frame.pageId ?? '?';
  return raw.slice(0, 64);
}

function collectTouchedImageFrames(
  existingCount: number,
  byFrameSize: number,
  input: z.infer<typeof ImagePlanDraft>,
): Set<string> {
  const touched = new Set(input.remove.concat(input.assignments.map((a) => a.frameRef)));
  const expectedCount = input.remove.length + input.assignments.length;
  if (!touched.size || touched.size !== expectedCount) {
    throw new Error('INVALID_IMAGE_SELECTION');
  }
  if (byFrameSize !== existingCount) {
    throw new Error('INVALID_IMAGE_SELECTION');
  }
  return touched;
}

export function prepareImagePlan(repo: ProjectRepository, input: z.infer<typeof ImagePlanDraft>) {
  const { report, plan, review } = loadLayout(repo, input);
  if (plan.status !== 'proposed' || plan.compositionProfileRef) throw new Error('PLAN_NOT_EDITABLE');
  const existing = plan.plannedImages ?? [];
  const byFrame = new Map(existing.map((row) => [row.frameRef, row]));
  const touched = collectTouchedImageFrames(existing.length, byFrame.size, input);
  const frames = imageTargets(report);
  const stories = eligibleStories(report);
  const changes: z.infer<typeof ImagePlanReview>['changes'] = [];

  for (const ref of input.remove) {
    changes.push(applyImageRemovalChange({ ref, repo, plan, byFrame, frames }));
  }
  for (const row of input.assignments) {
    changes.push(applyImageAssignmentChange({ row, repo, plan, report, byFrame, frames, stories }));
  }

  const updated = applyIssuePlanUpdate(plan, input.expectedVersion, {}, repo.getValidationContextForProject(plan.projectId));
  const next = VersionedIssuePlanSchema.parse({ ...updated.plan, plannedImages: [...byFrame.values()] });
  const imageReview = ImagePlanReview.parse({
    issue: review.issue,
    layout: review.layout,
    changes,
    retained: existing.filter((row) => !touched.has(row.frameRef)).length,
  });
  return { plan: next, review: imageReview, digest: fingerprint([plan, next.plannedImages, imageReview]) };
}

export function imageHandoff(
  repo: ProjectRepository,
  plan: VersionedIssuePlan,
  source: IdmlInspectionReport,
  output: IdmlInspectionReport,
) {
  const before = imageTargets(source);
  const after = new Map([...imageTargets(output).values()].map((frame) => [frame.frameId, frame]));
  const seen = new Set<string>();
  return (plan.plannedImages ?? []).map((row) =>
    buildSingleImageHandoff({ row, repo, plan, source, before, after, seen }),
  );
}

function getCachedImageTargets(
  reports: Map<string, ReturnType<typeof imageTargets>>,
  fileId: string,
  report: IdmlInspectionReport,
): ReturnType<typeof imageTargets> {
  const existing = reports.get(fileId);
  if (existing) return existing;
  const targets = imageTargets(report);
  reports.set(fileId, targets);
  return targets;
}

function buildVerifiedSavedImageItem(params: {
  base: { frameRef: string; fit: Planned['fit'] };
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  report: IdmlInspectionReport;
  row: Planned;
  item: NonNullable<ReturnType<typeof imagePlanState>>;
  frame: ImageFrame;
}) {
  const { base, repo, plan, report, row, item, frame } = params;
  try {
    sourceForPlan(repo, plan.projectId, item.articleId);
  } catch {
    return { ...base, issue: 'article' as const };
  }
  try {
    const image = plannedImageSource(repo, plan.projectId, row.fileId, row.sourceSha256);
    return {
      ...base,
      issue: null,
      fileId: image.fileId,
      name: image.sanitizedName.slice(0, 160),
      position: item.position,
      page: formatFramePageLabel(frame),
      preview: framePreview(report, frame, row.storyId),
    };
  } catch {
    return { ...base, issue: 'image' as const };
  }
}

function reviewSingleSavedImage(params: {
  row: Planned;
  rows: readonly Planned[];
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  reports: Map<string, ReturnType<typeof imageTargets>>;
}) {
  const { row, rows, repo, plan, reports } = params;
  const report = repo.getIdmlReport(row.layoutFileId);
  const layout = repo.getFile(row.layoutFileId);
  const base = { frameRef: row.frameRef, fit: row.fit };
  if (!isSavedLayoutReportValid(report, layout, plan.projectId, row.layoutSha256)) {
    return { ...base, issue: 'layout' as const };
  }
  const item = imagePlanState(plan, report, row);
  if (!item || repo.getArticle(item.articleId)?.sourceSha256 !== row.manuscriptSha256) {
    return { ...base, issue: 'article' as const };
  }
  const targets = getCachedImageTargets(reports, layout!.fileId, report);
  const frame = targets.get(row.frameRef);
  if (!frame || rows.filter((r) => r.frameRef === row.frameRef).length !== 1) {
    return { ...base, issue: 'frame' as const };
  }
  return buildVerifiedSavedImageItem({ base, repo, plan, report, row, item, frame });
}

export function reviewSavedImages(repo: ProjectRepository, plan: VersionedIssuePlan, begin: number) {
  const rows = plan.plannedImages ?? [];
  const reports = new Map<string, ReturnType<typeof imageTargets>>();
  const end = begin + 6;
  const items = rows.slice(begin, end).map((row) => reviewSingleSavedImage({ row, rows, repo, plan, reports }));
  return { total: rows.length, items, next: end < rows.length ? end : null, placementVerified: false };
}

function isPickerArticleEligible(
  plan: VersionedIssuePlan,
  report: IdmlInspectionReport,
  item: VersionedIssuePlan['articles'][number],
): item is VersionedIssuePlan['articles'][number] & { targetStoryId: string } {
  if (isArticleLockedInPlan(plan, item.articleId) || item.bindingStatus !== 'confirmed') return false;
  if (item.targetIssueFileId !== report.fileId || !item.targetStoryId) return false;
  return eligibleStories(report).has(storyRef(report, item.targetStoryId));
}

function resolvePickerTargetStory(
  plan: VersionedIssuePlan,
  report: IdmlInspectionReport,
  position: number,
): string {
  if (plan.status !== 'proposed' || plan.compositionProfileRef) {
    throw new Error('IMAGE_TARGET_UNAVAILABLE');
  }
  const item = plan.articles.find((a) => a.position === position);
  if (!item || !isPickerArticleEligible(plan, report, item)) {
    throw new Error('IMAGE_TARGET_UNAVAILABLE');
  }
  return item.targetStoryId;
}

function isExactVisibleStoryTextFrame(
  frame: IdmlInspectionReport['textFrames'][number],
  story: string,
): boolean {
  if (frame.parentStoryId !== story || !frame.isVisible) return false;
  if (!frame.parentStoryResolved || frame.spreadType !== 'document-spread') return false;
  return frame.resolutionConfidence === 'exact' && Boolean(frame.pageId);
}

function collectStoryPageKeys(report: IdmlInspectionReport, story: string): Set<string> {
  return new Set(
    report.textFrames
      .filter((frame) => isExactVisibleStoryTextFrame(frame, story))
      .map((frame) => JSON.stringify([frame.spreadId, frame.pageId])),
  );
}

function buildPickerFrameItem(params: {
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  report: IdmlInspectionReport;
  story: string;
  frameRef: string;
  frame: ImageFrame;
  samePage: boolean;
}) {
  const { repo, plan, report, story, frameRef, frame, samePage } = params;
  const saved = plan.plannedImages?.find((row) => row.frameRef === frameRef);
  const file = saved && repo.getFile(saved.fileId);
  return {
    frameRef,
    page: formatFramePageLabel(frame),
    samePage,
    existingLink: Boolean(frame.linkedResourceUri),
    assigned: Boolean(saved),
    assignedPosition: plan.articles.find((a) => a.articleId === saved?.articleId)?.position ?? null,
    assignedName: file?.projectId === plan.projectId ? file.sanitizedName.slice(0, 160) : undefined,
    preview: framePreview(report, frame, story),
  };
}

export function imagePickerPage(repo: ProjectRepository, input: z.infer<typeof ImagePickerRequest>) {
  const { report, plan } = loadLayout(repo, input);
  const story = resolvePickerTargetStory(plan, report, input.position);
  const pages = collectStoryPageKeys(report, story);
  const candidates = [...imageTargets(report)]
    .map(([frameRef, frame]) => ({
      frameRef,
      frame,
      samePage: pages.has(JSON.stringify([frame.spreadId, frame.pageId])),
    }))
    .filter((row) => !input.samePageOnly || row.samePage)
    .sort((a, b) => Number(b.samePage) - Number(a.samePage));

  const end = input.offset + 6;
  const frames = candidates.slice(input.offset, end).map(({ frameRef, frame, samePage }) =>
    buildPickerFrameItem({ repo, plan, report, story, frameRef, frame, samePage }),
  );
  return { total: candidates.length, next: end < candidates.length ? end : null, frames };
}

export {
  assertUnambiguousImageSuggestions,
  evaluatePrePlacementImageQc,
  verifyPostReopenImagePlacements,
} from './production/image-placement-qc.ts';
