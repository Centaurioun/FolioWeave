import { useCallback, useRef, useState } from 'react';
import type { AIArticleProposal, UploadedFileRecord } from '../../packages/contracts/src/index.ts';
import type { DesignerWorkspaceSelection } from '../components/DesignerContextSummary.tsx';
import { api, type WorkspaceSnapshot } from '../lib/api.ts';
import {
  DIRTY_PLAN_DESIGNER_BLOCKED_MESSAGE,
  evaluateNavigationRequest,
  evaluateProjectSwitch,
  type NavSectionId,
  type StatusBannerState,
} from './r27/workbenchMetadata.ts';
import {
  createEmptyWorkspaceFileSelection,
  reconcileWorkspaceFileSelection,
  resolveSafeDesignerSelection,
} from './r27/workspaceSelection.ts';
import { useProjectLoader } from './r27/useProjectLoader.ts';
import { useDesignDnaLifecycle } from './r27/useDesignDnaLifecycle.ts';
import { useWorkbenchOperations } from './r27/useWorkbenchOperations.ts';

export {
  ACTIVE_PROJECT_STORAGE_KEY,
  buildProductionSteps,
  DIRTY_PLAN_DESIGNER_BLOCKED_MESSAGE,
  DIRTY_PLAN_NAV_BLOCKED_MESSAGE,
  DIRTY_PLAN_PROJECT_SWITCH_BLOCKED_MESSAGE,
  evaluateNavigationRequest,
  evaluateProjectSwitch,
  NAV_SECTIONS,
  SYNTHETIC_FIXTURES,
  TOP_NAV_LINKS,
  type NavigationTransitionResult,
  type NavSectionId,
  type NavSectionMeta,
  type ProductionStepItem,
  type ProjectSwitchResult,
  type StatusBannerState,
  type SyntheticFixtureMeta,
  type TopNavLinkMeta,
} from './r27/workbenchMetadata.ts';

export {
  createEmptyWorkspaceFileSelection,
  reconcileWorkspaceFileSelection,
  resolveArchiveFileSelection,
  resolvePreferredProjectId,
  resolveSafeDesignerSelection,
  workspaceSnapshotForProject,
  type WorkspaceFileSelection,
} from './r27/workspaceSelection.ts';

export {
  createWorkspaceSessionController,
  type WorkspaceOperationHandle,
  type WorkspaceRefreshHandle,
  type WorkspaceSessionController,
  type WorkspaceSessionToken,
} from './r27/workspaceSessionController.ts';

export {
  resolveViewedDesignDna,
  validateNewDesignEraInput,
  type ViewedDesignDnaState,
} from './r27/useDesignDnaLifecycle.ts';

export function useFolioWeaveWorkbench(apiClient: typeof api = api) {
  const [activeNav, setActiveNav] = useState<NavSectionId>('kontrol-merkezi');
  const [hasUnsavedIssuePlanChanges, setHasUnsavedIssuePlanChanges] = useState(false);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [selectedIdmlFileId, setSelectedIdmlFileId] = useState<string>('');
  const [selectedPdfFileId, setSelectedPdfFileId] = useState<string>('');
  const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
  const [designerSelection, setDesignerSelection] = useState<DesignerWorkspaceSelection | null>(null);
  const [aiProposals, setAiProposals] = useState<Record<string, AIArticleProposal>>({});
  const [statusBanner, setStatusBanner] = useState<StatusBannerState | null>(null);

  // New project form state
  const [showNewProjectForm, setShowNewProjectForm] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newPubTitle, setNewPubTitle] = useState('');
  const [newIssn, setNewIssn] = useState('');

  const resetDesignDnaRef = useRef<() => void>(() => {});

  const resetProjectSelectionState = useCallback(() => {
    const empty = createEmptyWorkspaceFileSelection();
    setSelectedFileId(empty.selectedFileId);
    setSelectedIdmlFileId(empty.selectedIdmlFileId);
    setSelectedPdfFileId(empty.selectedPdfFileId);
    setSelectedArticleId(null);
    setDesignerSelection(null);
    resetDesignDnaRef.current();
  }, []);

  const handleResetProjectState = useCallback(() => {
    setAiProposals({});
    resetProjectSelectionState();
  }, [resetProjectSelectionState]);

  const handleFilesLoaded = useCallback((files: readonly UploadedFileRecord[]) => {
    setSelectedFileId((current) =>
      reconcileWorkspaceFileSelection(files, {
        selectedFileId: current,
        selectedIdmlFileId: '',
        selectedPdfFileId: '',
      }).selectedFileId
    );
    setSelectedIdmlFileId((current) =>
      reconcileWorkspaceFileSelection(files, {
        selectedFileId: null,
        selectedIdmlFileId: current,
        selectedPdfFileId: '',
      }).selectedIdmlFileId
    );
    setSelectedPdfFileId((current) =>
      reconcileWorkspaceFileSelection(files, {
        selectedFileId: null,
        selectedIdmlFileId: '',
        selectedPdfFileId: current,
      }).selectedPdfFileId
    );
  }, []);

  const handleArticleIdsLoaded = useCallback((articleIds: readonly string[]) => {
    setSelectedArticleId((current) =>
      current && articleIds.includes(current) ? current : (articleIds[0] ?? null)
    );
  }, []);

  const handleSnapshotReconciled = useCallback((snap: WorkspaceSnapshot | null) => {
    setDesignerSelection((current) =>
      current ? resolveSafeDesignerSelection(snap, current) : null
    );
  }, []);

  const {
    health,
    projects,
    selectedProjectId,
    activeProjectStore,
    activeSnapshot,
    projectStoreRef,
    setProjectStore,
    isBusy,
    isLoadingMoreFiles,
    isLoadingMoreArticles,
    isLoadingMoreIdmlReports,
    hydratingArticleId,
    hydratingIdmlFileId,
    loadMoreFiles,
    loadMoreArticles,
    loadMoreIdmlReports,
    sessionController,
    activateProjectSession,
    refreshOverview,
    refreshWorkspace,
  } = useProjectLoader({
    apiClient,
    activeNav,
    selectedFileId,
    selectedIdmlFileId,
    selectedArticleId,
    setStatusBanner,
    onResetProjectState: handleResetProjectState,
    onResetSelectionOnly: resetProjectSelectionState,
    onFilesLoaded: handleFilesLoaded,
    onArticleIdsLoaded: handleArticleIdsLoaded,
    onSnapshotReconciled: handleSnapshotReconciled,
  });

  const designDna = useDesignDnaLifecycle({
    apiClient,
    sessionController,
    selectedProjectId,
    activeSnapshot,
    projectStoreRef,
    setProjectStore,
    refreshOverview,
    setStatusBanner,
  });
  resetDesignDnaRef.current = designDna.resetDesignDnaState;

  const operations = useWorkbenchOperations({
    apiClient,
    sessionController,
    selectedProjectId,
    activeSnapshot,
    projectStoreRef,
    setProjectStore,
    health,
    isBusy,
    hasUnsavedIssuePlanChanges,
    refreshOverview,
    refreshWorkspace,
    resetProjectSelectionState,
    activateProjectSession,
    setStatusBanner,
    setSelectedFileId,
    setSelectedIdmlFileId,
    setSelectedPdfFileId,
    setSelectedArticleId,
    setDesignerSelection,
    setAiProposals,
    newProjName,
    newPubTitle,
    newIssn,
    setNewProjName,
    setNewPubTitle,
    setNewIssn,
    setShowNewProjectForm,
  });

  const requestNavigation = useCallback(
    (destination: NavSectionId): boolean => {
      const outcome = evaluateNavigationRequest({
        activeNav,
        destination,
        hasUnsavedIssuePlanChanges,
      });
      if (!outcome.allowed) {
        setStatusBanner({ type: 'info', text: outcome.blockedMessage });
        return false;
      }
      setStatusBanner(null);
      setActiveNav(outcome.nextNav);
      return true;
    },
    [activeNav, hasUnsavedIssuePlanChanges]
  );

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
    [activeSnapshot]
  );

  const selectIdmlFile = useCallback((fileId: string) => {
    setSelectedIdmlFileId(fileId);
    if (fileId) {
      setSelectedFileId(fileId);
    }
  }, []);

  const selectPdfFile = useCallback((fileId: string) => {
    setSelectedPdfFileId(fileId);
    if (fileId) {
      setSelectedFileId(fileId);
    }
  }, []);

  const selectProject = useCallback(
    (nextProjectId: string): boolean => {
      const outcome = evaluateProjectSwitch({
        activeNav,
        nextProjectId,
        hasUnsavedIssuePlanChanges,
      });
      if (!outcome.allowed) {
        setStatusBanner({ type: 'info', text: outcome.blockedMessage });
        return false;
      }
      if (outcome.nextProjectId !== selectedProjectId) {
        resetProjectSelectionState();
        setStatusBanner(null);
        activateProjectSession(outcome.nextProjectId);
      }
      return true;
    },
    [
      activateProjectSession,
      activeNav,
      hasUnsavedIssuePlanChanges,
      resetProjectSelectionState,
      selectedProjectId,
    ]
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
    [activeNav, hasUnsavedIssuePlanChanges, requestNavigation]
  );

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

  const session = sessionController.getCurrentSession();
  return {
    activeNav,
    hasUnsavedIssuePlanChanges,
    setHasUnsavedIssuePlanChanges,
    health,
    projects,
    selectedProjectId,
    snapshot: activeSnapshot,
    overviewCounts: activeProjectStore?.counts ?? null,
    projectRevision: activeProjectStore?.projectRevision ?? 0,
    filesPagination: activeProjectStore?.filesPage ?? null,
    articlesPagination: activeProjectStore?.articlesPage ?? null,
    idmlReportsPagination: activeProjectStore?.idmlReportsPage ?? null,
    isLoadingMoreFiles,
    isLoadingMoreArticles,
    isLoadingMoreIdmlReports,
    hydratingArticleId,
    hydratingIdmlFileId,
    loadMoreFiles,
    loadMoreArticles,
    loadMoreIdmlReports,
    refreshAfterProposal: () => refreshWorkspace(selectedProjectId, session),
    selectedFileId,
    setSelectedFileId,
    selectArchiveFile,
    selectedIdmlFileId,
    setSelectedIdmlFileId: selectIdmlFile,
    selectedPdfFileId,
    setSelectedPdfFileId: selectPdfFile,
    selectedArticleId,
    setSelectedArticleId,
    designerSelection,
    setDesignerSelection,
    aiProposals,
    isBusy,
    statusBanner,
    clearStatusBanner: () => setStatusBanner(null),
    showNewProjectForm,
    setShowNewProjectForm,
    newProjName,
    setNewProjName,
    newPubTitle,
    setNewPubTitle,
    newIssn,
    setNewIssn,
    activeIssuePlan: operations.activeIssuePlan,
    selectIssuePlan: operations.selectIssuePlan,
    requestNavigation,
    selectProject,
    openNewProjectPanel,
    handleUploadFile: operations.handleUploadFile,
    handleImportFolder: operations.handleImportFolder,
    handleLoadFixture: operations.handleLoadFixture,
    handleCreateProject: operations.handleCreateProject,
    handleSaveIssuePlan: operations.handleSaveIssuePlan,
    handlePreviewIssuePlanOptimization: operations.handlePreviewIssuePlanOptimization,
    handleComposeIssue: operations.handleComposeIssue,
    handleValidateOperation: operations.handleValidateOperation,
    openDesignerSelection,
    handleRequestAISuggestion: operations.handleRequestAISuggestion,
    runRenderJob: operations.runRenderJob,
    generateProductionOutput: operations.generateProductionOutput,
    loadJobHistory: operations.loadJobHistory,
    selectedDesignEraId: designDna.selectedDesignEraId,
    viewedDesignProfile: designDna.viewedDesignProfile,
    viewedDesignDna: designDna.viewedDesignDna,
    isViewedDesignEraSynced: designDna.isViewedDesignEraSynced,
    isLoadingDesignEra: designDna.isLoadingDesignEra,
    designEraError: designDna.designEraError,
    designDnaActionError: designDna.designDnaActionError,
    selectDesignEra: designDna.selectDesignEra,
    retryDesignEraLoad: designDna.retryDesignEraLoad,
    clearDesignDnaActionError: designDna.clearDesignDnaActionError,
    handleExtractDesignDna: designDna.handleExtractDesignDna,
    handleReviewDesignDnaRule: designDna.handleReviewDesignDnaRule,
    handleReviewDesignDnaArchetype: designDna.handleReviewDesignDnaArchetype,
    handleRecordDesignDnaOverride: designDna.handleRecordDesignDnaOverride,
  };
}
