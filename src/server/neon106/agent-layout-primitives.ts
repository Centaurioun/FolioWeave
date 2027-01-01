import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type {
  IdmlInspectionReport,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type { LayoutReview, LayoutSelection } from '../../../packages/contracts/src/agent-proposals.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { isContentsPlaceholder } from '../production/native-contents-target.ts';
import { requireCurrentProfile } from '../production/profile-identity.ts';
import type { ProjectRepository } from '../repository.ts';

type Selection = z.infer<typeof LayoutSelection>;
type Segment = StructuredArticle['segments'][number];

export const paragraphRef = (segment: Segment) => fingerprint(['paragraph', segment.role, segment.styleName || null]);
export const characterRef = (name: string) => fingerprint(['character', name]);
export const storyRef = (report: IdmlInspectionReport, storyId: string) => fingerprint([report.sha256, 'story', storyId]);
export const styleRef = (report: IdmlInspectionReport, style: IdmlInspectionReport['styles'][number]) =>
  fingerprint([report.sha256, style.kind, style.styleId]);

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
