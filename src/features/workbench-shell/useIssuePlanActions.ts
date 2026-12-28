import type {
  EditOperation,
  IssueCompositionRequest,
  IssuePlanArticleItem,
  ReviewedSectionTransition,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type {
  api,
  IssuePlanOptimizePreviewPayload,
  WorkspaceSnapshot,
} from '../../lib/api.ts';
import type { DesignerWorkspaceSelection } from '../../components/DesignerContextSummary.tsx';
import {
  DIRTY_PLAN_DESIGNER_BLOCKED_MESSAGE,
  resolveSafeDesignerSelection,
  type NavSectionId,
  type StatusBannerState,
  type WorkspaceSessionController,
  type WorkspaceSessionToken,
} from './workbench-helpers.ts';

export interface UseIssuePlanActionsParams {
  apiClient: typeof api;
  activeNav: NavSectionId;
  hasUnsavedIssuePlanChanges: boolean;
  selectedProjectId: string;
  activeSnapshot: WorkspaceSnapshot | null;
  activeIssuePlan: VersionedIssuePlan | null;
  sessionController: WorkspaceSessionController;
  refreshWorkspace: (projectId: string, boundSession?: WorkspaceSessionToken) => Promise<boolean>;
  setStatusBanner: (banner: StatusBannerState | null) => void;
  setDesignerSelection: (selection: DesignerWorkspaceSelection | null) => void;
  setSelectedArticleId: (articleId: string | null) => void;
  setSelectedFileId: (fileId: string | null) => void;
  setSelectedIdmlFileId: (fileId: string) => void;
  requestNavigation: (destination: NavSectionId) => boolean;
}

export function useIssuePlanActions({
  apiClient,
  activeNav,
  hasUnsavedIssuePlanChanges,
  selectedProjectId,
  activeSnapshot,
  activeIssuePlan,
  sessionController,
  refreshWorkspace,
  setStatusBanner,
  setDesignerSelection,
  setSelectedArticleId,
  setSelectedFileId,
  setSelectedIdmlFileId,
  requestNavigation,
}: UseIssuePlanActionsParams) {
  const handleSaveIssuePlan = async (
    planId: string,
    payload: {
      expectedVersion: number;
      issueTitle: string;
      issueNumber: string;
      targetPageBudget: number;
      status: VersionedIssuePlan['status'];
      articles: IssuePlanArticleItem[];
      sectionConstraints?: VersionedIssuePlan['sectionConstraints'];
      reviewedTransition?: ReviewedSectionTransition;
    }
  ) => {
    const op = sessionController.beginOperation({ trackBusy: false });
    try {
      const res = await apiClient.updateIssuePlan(planId, payload);
      if (op.isCurrent()) {
        setStatusBanner(null);
        await refreshWorkspace(op.session.projectId, op.session);
      }
      return { warnings: res.warnings, plan: res.plan, transitionRecord: res.transitionRecord };
    } finally {
      op.finish();
    }
  };

  const handlePreviewIssuePlanOptimization = (payload: IssuePlanOptimizePreviewPayload) =>
    apiClient.previewIssuePlanOptimization(selectedProjectId, payload);

  const handleComposeIssue = async (input: IssueCompositionRequest) => {
    const op = sessionController.beginOperation({ trackBusy: false });
    try {
      const targetProjectId = op.session.projectId;
      if (!activeSnapshot || activeSnapshot.project.isSampleData) {
        throw new Error('Gerçek bir yayın projesi seçilmelidir; örnek proje salt okunurdur.');
      }
      const plan = activeIssuePlan;
      const layout = activeSnapshot.files.find(
        (file) => file.fileId === input.idmlSourceFileId && file.kind === 'idml'
      );
      if (
        !plan ||
        plan.projectId !== targetProjectId ||
        plan.planId !== input.planId ||
        plan.version !== input.planVersion ||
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
      const result = await apiClient.composeIdml(input);
      if (op.isCurrent()) {
        await refreshWorkspace(targetProjectId, op.session);
      }
      return result;
    } finally {
      op.finish();
    }
  };

  const handleValidateOperation = async (payload: {
    fileId: string;
    operation: EditOperation;
  }) => {
    return apiClient.validateEditOperation(payload);
  };

  const openDesignerSelection = (target: DesignerWorkspaceSelection) => {
    if (activeNav === 'sayi-planlayici' && hasUnsavedIssuePlanChanges) {
      setStatusBanner({
        type: 'info',
        text: DIRTY_PLAN_DESIGNER_BLOCKED_MESSAGE,
      });
      return;
    }
    const resolved = resolveSafeDesignerSelection(activeSnapshot, target);
    if (!resolved) return;

    setDesignerSelection(resolved);
    if (resolved.articleId) setSelectedArticleId(resolved.articleId);
    setSelectedFileId(resolved.fileId);
    setSelectedIdmlFileId(resolved.fileId);
    requestNavigation('mizanpaj-calisma-alani');
  };

  return {
    handleSaveIssuePlan,
    handlePreviewIssuePlanOptimization,
    handleComposeIssue,
    handleValidateOperation,
    openDesignerSelection,
  };
}
