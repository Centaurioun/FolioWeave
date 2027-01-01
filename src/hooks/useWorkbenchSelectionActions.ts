import { useCallback, type Dispatch, type SetStateAction } from 'react';
import type { DesignerWorkspaceSelection } from '../components/DesignerContextSummary.tsx';
import type { WorkspaceSnapshot } from '../lib/api.ts';
import {
  DIRTY_PLAN_DESIGNER_BLOCKED_MESSAGE,
  type NavSectionId,
  type StatusBannerState,
} from './r27/workbenchMetadata.ts';
import { resolveSafeDesignerSelection } from './r27/workspaceSelection.ts';

interface UseWorkbenchSelectionActionsParams {
  activeNav: NavSectionId;
  activeSnapshot: WorkspaceSnapshot | null;
  hasUnsavedIssuePlanChanges: boolean;
  requestNavigation: (destination: NavSectionId) => boolean;
  setStatusBanner: Dispatch<SetStateAction<StatusBannerState | null>>;
  setSelectedFileId: Dispatch<SetStateAction<string | null>>;
  setSelectedIdmlFileId: Dispatch<SetStateAction<string>>;
  setSelectedPdfFileId: Dispatch<SetStateAction<string>>;
  setSelectedArticleId: Dispatch<SetStateAction<string | null>>;
  setDesignerSelection: Dispatch<SetStateAction<DesignerWorkspaceSelection | null>>;
  setShowNewProjectForm: Dispatch<SetStateAction<boolean>>;
}

export function useWorkbenchSelectionActions({
  activeNav,
  activeSnapshot,
  hasUnsavedIssuePlanChanges,
  requestNavigation,
  setStatusBanner,
  setSelectedFileId,
  setSelectedIdmlFileId,
  setSelectedPdfFileId,
  setSelectedArticleId,
  setDesignerSelection,
  setShowNewProjectForm,
}: UseWorkbenchSelectionActionsParams) {
  const selectArchiveFile = useCallback(
    (fileId: string) => {
      const files = activeSnapshot?.files ?? [];
      const target = files.find((file) => file.fileId === fileId);
      setSelectedFileId(fileId);
      if (target?.kind === 'idml') {
        setSelectedIdmlFileId(target.fileId);
      } else if (target?.kind === 'pdf') {
        setSelectedPdfFileId(target.fileId);
      }
    },
    [activeSnapshot, setSelectedFileId, setSelectedIdmlFileId, setSelectedPdfFileId]
  );

  const selectIdmlFile = useCallback(
    (fileId: string) => {
      setSelectedIdmlFileId(fileId);
      if (fileId) {
        setSelectedFileId(fileId);
      }
    },
    [setSelectedFileId, setSelectedIdmlFileId]
  );

  const selectPdfFile = useCallback(
    (fileId: string) => {
      setSelectedPdfFileId(fileId);
      if (fileId) {
        setSelectedFileId(fileId);
      }
    },
    [setSelectedFileId, setSelectedPdfFileId]
  );

  const openNewProjectPanel = useCallback(
    (mode: 'toggle' | 'open') => {
      if (activeNav === 'sayi-planlayici' && hasUnsavedIssuePlanChanges) {
        requestNavigation('kontrol-merkezi');
        return;
      }
      requestNavigation('kontrol-merkezi');
      if (mode === 'toggle') {
        setShowNewProjectForm((v) => !v);
      } else {
        setShowNewProjectForm(true);
      }
    },
    [activeNav, hasUnsavedIssuePlanChanges, requestNavigation, setShowNewProjectForm]
  );

  const openDesignerSelection = useCallback(
    (target: DesignerWorkspaceSelection) => {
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
    },
    [
      activeNav,
      activeSnapshot,
      hasUnsavedIssuePlanChanges,
      requestNavigation,
      setDesignerSelection,
      setSelectedArticleId,
      setSelectedFileId,
      setSelectedIdmlFileId,
      setStatusBanner,
    ]
  );

  return {
    selectArchiveFile,
    selectIdmlFile,
    selectPdfFile,
    openNewProjectPanel,
    openDesignerSelection,
  };
}
