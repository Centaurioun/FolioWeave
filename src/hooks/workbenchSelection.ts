import type {
  IssueCompositionRequest,
  ProjectRecord,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from '../lib/api.ts';
import type { DesignerWorkspaceSelection } from '../components/DesignerContextSummary.tsx';
import { ACTIVE_PROJECT_STORAGE_KEY } from './workbenchNavigation.ts';

export interface WorkspaceFileSelection {
  selectedFileId: string | null;
  selectedIdmlFileId: string;
  selectedPdfFileId: string;
}

export function createEmptyWorkspaceFileSelection(): WorkspaceFileSelection {
  return {
    selectedFileId: null,
    selectedIdmlFileId: '',
    selectedPdfFileId: '',
  };
}

export function reconcileWorkspaceFileSelection(
  files: readonly UploadedFileRecord[],
  current: WorkspaceFileSelection
): WorkspaceFileSelection {
  const archiveFiles = files.filter(
    (file) => file.kind === 'idml' || file.kind === 'pdf' || file.kind === 'unsupported'
  );
  const idmlFiles = files.filter((file) => file.kind === 'idml');
  const pdfFiles = files.filter((file) => file.kind === 'pdf');

  const selectedFileId =
    current.selectedFileId && archiveFiles.some((file) => file.fileId === current.selectedFileId)
      ? current.selectedFileId
      : (archiveFiles[0]?.fileId ?? null);
  const selectedIdmlFileId =
    current.selectedIdmlFileId && idmlFiles.some((file) => file.fileId === current.selectedIdmlFileId)
      ? current.selectedIdmlFileId
      : (idmlFiles[0]?.fileId ?? '');
  const selectedPdfFileId =
    current.selectedPdfFileId && pdfFiles.some((file) => file.fileId === current.selectedPdfFileId)
      ? current.selectedPdfFileId
      : (pdfFiles[0]?.fileId ?? '');

  return {
    selectedFileId,
    selectedIdmlFileId,
    selectedPdfFileId,
  };
}

export function resolveArchiveFileSelection(
  files: readonly UploadedFileRecord[],
  fileId: string,
  current: WorkspaceFileSelection
): WorkspaceFileSelection {
  const target = files.find((file) => file.fileId === fileId);
  return {
    selectedFileId: fileId,
    selectedIdmlFileId: target?.kind === 'idml' ? target.fileId : current.selectedIdmlFileId,
    selectedPdfFileId: target?.kind === 'pdf' ? target.fileId : current.selectedPdfFileId,
  };
}

export function resolvePreferredProjectId(
  projects: readonly ProjectRecord[],
  currentProjectId: string,
  storedPreferredId: string | null
): string {
  if (projects.some((project) => project.projectId === currentProjectId)) {
    return currentProjectId;
  }
  if (storedPreferredId && projects.some((project) => project.projectId === storedPreferredId)) {
    return storedPreferredId;
  }
  return projects[0]?.projectId ?? '';
}

export function resolveSafeDesignerSelection(
  snapshot: WorkspaceSnapshot | null,
  target: DesignerWorkspaceSelection
): DesignerWorkspaceSelection | null {
  if (!snapshot) return null;
  const file = snapshot.files.find(
    (candidate) => candidate.fileId === target.fileId && candidate.kind === 'idml'
  );
  const report = snapshot.idmlReports[target.fileId];
  if (!file || !report) return null;

  const frame = target.frameId
    ? [...report.textFrames, ...report.imageFrames].find(
        (candidate) => candidate.frameId === target.frameId
      )
    : undefined;
  const spread = target.spreadId
    ? report.spreads.find((candidate) => candidate.spreadId === target.spreadId)
    : undefined;

  if (
    target.frameId &&
    (!frame || !report.spreads.some((candidate) => candidate.spreadId === frame.spreadId))
  ) {
    return null;
  }
  if (target.spreadId && !spread && !frame) return null;

  const story = target.storyId
    ? report.stories.find((candidate) => candidate.storyId === target.storyId)
    : undefined;
  const article = target.articleId
    ? snapshot.articles.find((candidate) => candidate.articleId === target.articleId)
    : undefined;

  const targetStoryMatches =
    !frame || ('parentStoryId' in frame && frame.parentStoryId === story?.storyId);
  const safeStoryId =
    targetStoryMatches &&
    story?.isActive &&
    story.storyContext === 'document-active' &&
    story.editSafety === 'safe-editable'
      ? story.storyId
      : undefined;
  const matchingSpreadId = frame?.spreadId ?? spread?.spreadId;

  return {
    fileId: file.fileId,
    ...(matchingSpreadId ? { spreadId: matchingSpreadId } : {}),
    ...(frame ? { frameId: frame.frameId } : {}),
    ...(safeStoryId ? { storyId: safeStoryId } : {}),
    ...(article ? { articleId: article.articleId } : {}),
  };
}

export function readStoredProjectId(): string {
  try {
    return window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function workspaceSnapshotForProject(
  snapshot: WorkspaceSnapshot | null,
  projectId: string
): WorkspaceSnapshot | null {
  return snapshot?.project.projectId === projectId ? snapshot : null;
}

export function assertIssueCompositionPreconditions(
  activeSnapshot: WorkspaceSnapshot | null,
  activeIssuePlan: VersionedIssuePlan | null,
  targetProjectId: string,
  input: IssueCompositionRequest
): void {
  if (!activeSnapshot || activeSnapshot.project.isSampleData) {
    throw new Error('Gerçek bir yayın projesi seçilmelidir; örnek proje salt okunurdur.');
  }
  const layout = activeSnapshot.files.find(
    (file) => file.fileId === input.idmlSourceFileId && file.kind === 'idml'
  );
  if (
    !activeIssuePlan ||
    activeIssuePlan.projectId !== targetProjectId ||
    activeIssuePlan.planId !== input.planId ||
    activeIssuePlan.version !== input.planVersion ||
    input.projectId !== targetProjectId ||
    !layout ||
    layout.sha256 !== input.idmlSourceSha256
  ) {
    throw new Error('Proje, kaynak IDML veya sayı planı onaylanan tekliften sonra değişti.');
  }
  for (const item of input.articles) {
    const article = activeSnapshot.articles.find((candidate) => candidate.articleId === item.articleId);
    const docx = activeSnapshot.files.find(
      (file) => file.fileId === item.docxFileId && file.kind === 'docx'
    );
    if (
      !article ||
      !docx ||
      article.sourceFileId !== item.docxFileId ||
      article.sourceSha256 !== item.docxSha256 ||
      docx.sha256 !== item.docxSha256
    ) {
      throw new Error(`Makale ${item.articleId} kaynağı onaylanan tekliften sonra değişti.`);
    }
  }
}
