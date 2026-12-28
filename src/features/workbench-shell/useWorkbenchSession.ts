import { useCallback, useEffect, useRef, useState, type FormEvent, type MutableRefObject } from 'react';
import type {
  ProjectRecord,
  UploadedFileRecord,
} from '../../../packages/contracts/src/index.ts';
import type {
  api,
  HealthResponse,
  WorkspaceSnapshot,
} from '../../lib/api.ts';
import type { DesignerWorkspaceSelection } from '../../components/DesignerContextSummary.tsx';
import {
  ACTIVE_PROJECT_STORAGE_KEY,
  createEmptyWorkspaceFileSelection,
  createWorkspaceSessionController,
  evaluateNavigationRequest,
  evaluateProjectSwitch,
  readStoredProjectId,
  reconcileWorkspaceFileSelection,
  resolvePreferredProjectId,
  resolveSafeDesignerSelection,
  workspaceSnapshotForProject,
  type NavSectionId,
  type StatusBannerState,
  type WorkspaceOperationHandle,
  type WorkspaceSessionController,
  type WorkspaceSessionToken,
} from './workbench-helpers.ts';

export interface WorkbenchSessionResetHooks {
  resetDesignDnaState?: () => void;
  clearAiProposals?: () => void;
}

export function useWorkbenchSession(
  apiClient: typeof api,
  resetHooksRef: MutableRefObject<WorkbenchSessionResetHooks>
) {
  const [activeNav, setActiveNav] = useState<NavSectionId>('kontrol-merkezi');
  const [hasUnsavedIssuePlanChanges, setHasUnsavedIssuePlanChanges] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(readStoredProjectId);
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const activeSnapshot = workspaceSnapshotForProject(snapshot, selectedProjectId);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [selectedIdmlFileId, setSelectedIdmlFileId] = useState<string>('');
  const [selectedPdfFileId, setSelectedPdfFileId] = useState<string>('');
  const [selectedArticleId, setSelectedArticleId] = useState<string | null>(null);
  const [designerSelection, setDesignerSelection] = useState<DesignerWorkspaceSelection | null>(null);

  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [statusBanner, setStatusBanner] = useState<StatusBannerState | null>(null);
  const sessionControllerRef = useRef<WorkspaceSessionController | null>(null);
  const snapshotRequestRef = useRef<AbortController | null>(null);
  if (sessionControllerRef.current === null) {
    sessionControllerRef.current = createWorkspaceSessionController(selectedProjectId, setIsBusy);
  }
  const sessionController = sessionControllerRef.current;

  const [showNewProjectForm, setShowNewProjectForm] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newPubTitle, setNewPubTitle] = useState('');
  const [newIssn, setNewIssn] = useState('');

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

  const resetProjectSelectionState = useCallback(() => {
    const empty = createEmptyWorkspaceFileSelection();
    setSelectedFileId(empty.selectedFileId);
    setSelectedIdmlFileId(empty.selectedIdmlFileId);
    setSelectedPdfFileId(empty.selectedPdfFileId);
    setSelectedArticleId(null);
    setDesignerSelection(null);
    resetHooksRef.current.resetDesignDnaState?.();
  }, [resetHooksRef]);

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

  const activateProjectSession = useCallback(
    (nextProjectId: string) => {
      snapshotRequestRef.current?.abort();
      snapshotRequestRef.current = null;
      sessionController.activateProject(nextProjectId);
      setSnapshot(null);
      resetHooksRef.current.clearAiProposals?.();
      resetProjectSelectionState();
      setSelectedProjectId(nextProjectId);
    },
    [resetHooksRef, resetProjectSelectionState, sessionController]
  );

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

  const refreshWorkspace = useCallback(
    async (projectId: string, boundSession?: WorkspaceSessionToken): Promise<boolean> => {
      const refresh = sessionController.beginSnapshotRefresh(projectId, {
        trackBusy: Boolean(projectId),
        boundSession,
      });
      if (!refresh) return false;

      snapshotRequestRef.current?.abort();
      const requestController = new AbortController();
      snapshotRequestRef.current = requestController;

      if (!projectId) {
        try {
          const [healthData, projList] = await Promise.all([
            apiClient.getHealth(requestController.signal),
            apiClient.listProjects(requestController.signal),
          ]);
          if (!refresh.isCurrent()) return false;
          setHealth(healthData);
          setProjects(projList.projects);
          setSnapshot(null);
          resetProjectSelectionState();
          let preferred: string | null = null;
          try {
            preferred = window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
          } catch {
            preferred = null;
          }
          const resolvedProjectId = resolvePreferredProjectId(
            projList.projects,
            sessionController.getCurrentSession().projectId,
            preferred
          );
          if (resolvedProjectId !== sessionController.getCurrentSession().projectId) {
            activateProjectSession(resolvedProjectId);
          }
          return true;
        } catch (err) {
          if (!refresh.isCurrent() || requestController.signal.aborted) return false;
          setStatusBanner({ type: 'error', text: (err as Error).message });
          return false;
        } finally {
          if (snapshotRequestRef.current === requestController) snapshotRequestRef.current = null;
          refresh.finish();
        }
      }

      try {
        const [healthData, projList] = await Promise.all([
          apiClient.getHealth(requestController.signal),
          apiClient.listProjects(requestController.signal),
        ]);
        if (!refresh.isCurrent()) return false;
        setHealth(healthData);
        setProjects(projList.projects);
        if (!projList.projects.some((project) => project.projectId === projectId)) {
          setSnapshot(null);
          resetProjectSelectionState();
          activateProjectSession(projList.projects[0]?.projectId ?? '');
          return false;
        }
        const snap = await apiClient.getProjectSnapshot(projectId, requestController.signal);
        if (!refresh.isCurrent()) return false;
        setSnapshot(snap);
        setSelectedFileId((current) =>
          reconcileWorkspaceFileSelection(snap.files, {
            selectedFileId: current,
            selectedIdmlFileId: '',
            selectedPdfFileId: '',
          }).selectedFileId
        );
        setSelectedIdmlFileId((current) =>
          reconcileWorkspaceFileSelection(snap.files, {
            selectedFileId: null,
            selectedIdmlFileId: current,
            selectedPdfFileId: '',
          }).selectedIdmlFileId
        );
        setSelectedPdfFileId((current) =>
          reconcileWorkspaceFileSelection(snap.files, {
            selectedFileId: null,
            selectedIdmlFileId: '',
            selectedPdfFileId: current,
          }).selectedPdfFileId
        );
        setSelectedArticleId((current) =>
          current && snap.articles.some((article) => article.articleId === current)
            ? current
            : (snap.articles[0]?.articleId ?? null)
        );
        setDesignerSelection((current) =>
          current ? resolveSafeDesignerSelection(snap, current) : null
        );
        return true;
      } catch (err) {
        if (!refresh.isCurrent() || requestController.signal.aborted) return false;
        setStatusBanner({
          type: 'error',
          text: (err as Error).message,
        });
        return false;
      } finally {
        if (snapshotRequestRef.current === requestController) snapshotRequestRef.current = null;
        refresh.finish();
      }
    },
    [activateProjectSession, apiClient, resetProjectSelectionState, sessionController]
  );

  useEffect(() => {
    void refreshWorkspace(selectedProjectId);
  }, [refreshWorkspace, selectedProjectId]);

  useEffect(() => {
    if (!selectedProjectId) return;
    try {
      window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, selectedProjectId);
    } catch {
      // The application remains usable when browser storage is unavailable.
    }
  }, [selectedProjectId]);

  const applyIngestedFileResult = useCallback(
    async (
      op: WorkspaceOperationHandle,
      res: { file: UploadedFileRecord; article?: { articleId: string } },
      banner: StatusBannerState
    ) => {
      if (!op.isCurrent()) return;
      const refreshed = await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent() || !refreshed) return;
      setSelectedFileId(res.file.fileId);
      if (res.file.kind === 'idml') {
        setSelectedIdmlFileId(res.file.fileId);
      } else if (res.file.kind === 'pdf') {
        setSelectedPdfFileId(res.file.fileId);
      }
      if (res.article) {
        setSelectedArticleId(res.article.articleId);
      }
      setStatusBanner(banner);
    },
    [refreshWorkspace]
  );

  const handleIngestedFileFailure = useCallback(
    async (op: WorkspaceOperationHandle, errorText: string) => {
      if (!op.isCurrent()) return;
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'error',
        text: errorText,
      });
    },
    [refreshWorkspace]
  );

  const handleUploadFile = async (file: File) => {
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const res = await apiClient.uploadFile(op.session.projectId, file);
      await applyIngestedFileResult(op, res, {
        type: res.file.status === 'unsupported' ? 'info' : 'success',
        text: `"${res.file.originalName}" işlendi (${res.file.status}): ${res.file.statusMessage ?? ''}`,
      });
    } catch (err) {
      await handleIngestedFileFailure(op, `Dosya Reddedildi: ${(err as Error).message}`);
    } finally {
      op.finish();
    }
  };

  const handleLoadFixture = async (fixtureKey: string) => {
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const res = await apiClient.loadSyntheticFixture(op.session.projectId, fixtureKey);
      await applyIngestedFileResult(op, res, {
        type: 'success',
        text: `Sentetik test fikstürü "${fixtureKey}" gerçek sunucu ayrıştırıcısından geçirildi (SHA-256: ${res.file.sha256.slice(0, 10)}…).`,
      });
    } catch (err) {
      await handleIngestedFileFailure(
        op,
        `Beklenen Güvenlik/Yapı Reddi (${fixtureKey}): ${(err as Error).message}`
      );
    } finally {
      op.finish();
    }
  };

  const handleCreateProject = async (e: FormEvent) => {
    e.preventDefault();
    if (!newProjName.trim() || !newPubTitle.trim()) {
      setStatusBanner({
        type: 'error',
        text: 'Yeni proje oluşturmak için Proje Adı ve Dergi/Yayın Adı alanları zorunludur.',
      });
      return;
    }
    const op = sessionController.beginOperation({ trackBusy: true });
    try {
      const res = await apiClient.createProject({
        name: newProjName,
        publicationTitle: newPubTitle,
        issnOrCode: newIssn,
      });
      if (!op.isCurrent()) return;
      setNewProjName('');
      setNewPubTitle('');
      setNewIssn('');
      setShowNewProjectForm(false);
      resetProjectSelectionState();
      activateProjectSession(res.project.projectId);
      setStatusBanner({
        type: 'success',
        text: `"${res.project.name}" oluşturuldu (Örnek veriden bağımsız temiz çalışma alanı).`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'error',
        text: (err as Error).message,
      });
    } finally {
      op.finish();
    }
  };

  return {
    activeNav,
    hasUnsavedIssuePlanChanges,
    setHasUnsavedIssuePlanChanges,
    health,
    projects,
    selectedProjectId,
    activeSnapshot,
    selectedFileId,
    setSelectedFileId,
    selectArchiveFile,
    selectedIdmlFileId,
    setSelectedIdmlFileId,
    selectIdmlFile,
    selectedPdfFileId,
    selectPdfFile,
    selectedArticleId,
    setSelectedArticleId,
    designerSelection,
    setDesignerSelection,
    isBusy,
    statusBanner,
    setStatusBanner,
    sessionController,
    showNewProjectForm,
    setShowNewProjectForm,
    newProjName,
    setNewProjName,
    newPubTitle,
    setNewPubTitle,
    newIssn,
    setNewIssn,
    requestNavigation,
    selectProject,
    openNewProjectPanel,
    refreshWorkspace,
    handleUploadFile,
    handleLoadFixture,
    handleCreateProject,
  };
}
