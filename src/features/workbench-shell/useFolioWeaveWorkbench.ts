import { useRef } from 'react';
import { api } from '../../lib/api.ts';
import { useDesignDnaState } from './useDesignDnaState.ts';
import { useIssuePlanActions } from './useIssuePlanActions.ts';
import { useRenderExportActions } from './useRenderExportActions.ts';
import {
  useWorkbenchSession,
  type WorkbenchSessionResetHooks,
} from './useWorkbenchSession.ts';

export * from './workbench-helpers.ts';

export function useFolioWeaveWorkbench(apiClient: typeof api = api) {
  const resetHooksRef = useRef<WorkbenchSessionResetHooks>({});
  const session = useWorkbenchSession(apiClient, resetHooksRef);
  const activeIssuePlan = session.activeSnapshot?.issuePlans[0] ?? null;

  const designDna = useDesignDnaState({
    apiClient,
    selectedProjectId: session.selectedProjectId,
    activeSnapshot: session.activeSnapshot,
    sessionController: session.sessionController,
    refreshWorkspace: session.refreshWorkspace,
    setStatusBanner: session.setStatusBanner,
  });

  const renderExport = useRenderExportActions({
    apiClient,
    health: session.health,
    selectedProjectId: session.selectedProjectId,
    activeIssuePlan,
    sessionController: session.sessionController,
    setStatusBanner: session.setStatusBanner,
  });

  resetHooksRef.current.resetDesignDnaState = designDna.resetDesignDnaState;
  resetHooksRef.current.clearAiProposals = renderExport.clearAiProposals;

  const issuePlanActions = useIssuePlanActions({
    apiClient,
    activeNav: session.activeNav,
    hasUnsavedIssuePlanChanges: session.hasUnsavedIssuePlanChanges,
    selectedProjectId: session.selectedProjectId,
    activeSnapshot: session.activeSnapshot,
    activeIssuePlan,
    sessionController: session.sessionController,
    refreshWorkspace: session.refreshWorkspace,
    setStatusBanner: session.setStatusBanner,
    setDesignerSelection: session.setDesignerSelection,
    setSelectedArticleId: session.setSelectedArticleId,
    setSelectedFileId: session.setSelectedFileId,
    setSelectedIdmlFileId: session.setSelectedIdmlFileId,
    requestNavigation: session.requestNavigation,
  });

  return {
    activeNav: session.activeNav,
    hasUnsavedIssuePlanChanges: session.hasUnsavedIssuePlanChanges,
    setHasUnsavedIssuePlanChanges: session.setHasUnsavedIssuePlanChanges,
    health: session.health,
    projects: session.projects,
    selectedProjectId: session.selectedProjectId,
    snapshot: session.activeSnapshot,
    selectedFileId: session.selectedFileId,
    setSelectedFileId: session.setSelectedFileId,
    selectArchiveFile: session.selectArchiveFile,
    selectedIdmlFileId: session.selectedIdmlFileId,
    setSelectedIdmlFileId: session.selectIdmlFile,
    selectedPdfFileId: session.selectedPdfFileId,
    setSelectedPdfFileId: session.selectPdfFile,
    selectedArticleId: session.selectedArticleId,
    setSelectedArticleId: session.setSelectedArticleId,
    designerSelection: session.designerSelection,
    setDesignerSelection: session.setDesignerSelection,
    aiProposals: renderExport.aiProposals,
    isBusy: session.isBusy,
    statusBanner: session.statusBanner,
    clearStatusBanner: () => session.setStatusBanner(null),
    showNewProjectForm: session.showNewProjectForm,
    setShowNewProjectForm: session.setShowNewProjectForm,
    newProjName: session.newProjName,
    setNewProjName: session.setNewProjName,
    newPubTitle: session.newPubTitle,
    setNewPubTitle: session.setNewPubTitle,
    newIssn: session.newIssn,
    setNewIssn: session.setNewIssn,
    activeIssuePlan,
    requestNavigation: session.requestNavigation,
    selectProject: session.selectProject,
    openNewProjectPanel: session.openNewProjectPanel,
    handleUploadFile: session.handleUploadFile,
    handleLoadFixture: session.handleLoadFixture,
    handleCreateProject: session.handleCreateProject,
    handleSaveIssuePlan: issuePlanActions.handleSaveIssuePlan,
    handlePreviewIssuePlanOptimization: issuePlanActions.handlePreviewIssuePlanOptimization,
    handleComposeIssue: issuePlanActions.handleComposeIssue,
    handleValidateOperation: issuePlanActions.handleValidateOperation,
    openDesignerSelection: issuePlanActions.openDesignerSelection,
    handleRequestAISuggestion: renderExport.handleRequestAISuggestion,
    runRenderJob: renderExport.runRenderJob,
    generateProductionOutput: renderExport.generateProductionOutput,
    loadJobHistory: renderExport.loadJobHistory,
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
