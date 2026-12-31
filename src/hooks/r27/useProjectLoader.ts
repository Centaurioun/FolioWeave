import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { ProjectRecord, UploadedFileRecord } from '../../../packages/contracts/src/index.ts';
import type { api, HealthResponse, WorkspaceSnapshot } from '../../lib/api.ts';
import {
  DEFAULT_CLIENT_PAGE_LIMIT,
  applyOverviewToProjectStore,
  createNormalizedProjectStoreFromOverview,
  hydrateArticleDetail,
  hydrateIdmlReportDetail,
  mergeArticlesPage,
  mergeCompositionsPage,
  mergeFilesPage,
  mergeIdmlReportsPage,
  mergeIssuePlansPage,
  projectStoreToWorkspaceSnapshot,
  type NormalizedProjectStore,
} from '../../lib/workspace-store.ts';
import {
  ACTIVE_PROJECT_STORAGE_KEY,
  type NavSectionId,
  type StatusBannerState,
} from './workbenchMetadata.ts';
import { readStoredProjectId, resolvePreferredProjectId } from './workspaceSelection.ts';
import {
  createWorkspaceSessionController,
  type WorkspaceSessionController,
  type WorkspaceSessionToken,
} from './workspaceSessionController.ts';

export interface ReloadSlicesOptions {
  files?: boolean;
  articles?: boolean;
  idmlReports?: boolean;
  issuePlans?: boolean;
  compositions?: boolean;
}

export interface UseProjectLoaderOptions {
  apiClient: typeof api;
  activeNav: NavSectionId;
  selectedFileId: string | null;
  selectedIdmlFileId: string;
  selectedArticleId: string | null;
  setStatusBanner: Dispatch<SetStateAction<StatusBannerState | null>>;
  onResetProjectState: () => void;
  onResetSelectionOnly: () => void;
  onFilesLoaded: (files: readonly UploadedFileRecord[]) => void;
  onArticleIdsLoaded: (articleIds: readonly string[]) => void;
  onSnapshotReconciled: (snapshot: WorkspaceSnapshot | null) => void;
}

function readPreferredProjectIdFromStorage(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function useProjectLoader({
  apiClient,
  activeNav,
  selectedFileId,
  selectedIdmlFileId,
  selectedArticleId,
  setStatusBanner,
  onResetProjectState,
  onResetSelectionOnly,
  onFilesLoaded,
  onArticleIdsLoaded,
  onSnapshotReconciled,
}: UseProjectLoaderOptions) {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(readStoredProjectId);
  const [projectStore, setProjectStore] = useState<NormalizedProjectStore | null>(null);
  const activeProjectStore =
    projectStore?.projectId === selectedProjectId ? projectStore : null;
  const activeSnapshot = useMemo(
    () => projectStoreToWorkspaceSnapshot(activeProjectStore),
    [activeProjectStore]
  );
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [isLoadingMoreFiles, setIsLoadingMoreFiles] = useState(false);
  const [isLoadingMoreArticles, setIsLoadingMoreArticles] = useState(false);
  const [isLoadingMoreIdmlReports, setIsLoadingMoreIdmlReports] = useState(false);
  const [hydratingArticleId, setHydratingArticleId] = useState<string | null>(null);
  const [hydratingIdmlFileId, setHydratingIdmlFileId] = useState<string | null>(null);

  const sessionControllerRef = useRef<WorkspaceSessionController | null>(null);
  const snapshotRequestRef = useRef<AbortController | null>(null);
  const projectStoreRef = useRef<NormalizedProjectStore | null>(null);
  const activeNavRef = useRef<NavSectionId>(activeNav);
  projectStoreRef.current = activeProjectStore;
  activeNavRef.current = activeNav;
  if (sessionControllerRef.current === null) {
    sessionControllerRef.current = createWorkspaceSessionController(selectedProjectId, setIsBusy);
  }
  const sessionController = sessionControllerRef.current;

  const activateProjectSession = useCallback(
    (nextProjectId: string) => {
      snapshotRequestRef.current?.abort();
      snapshotRequestRef.current = null;
      sessionController.activateProject(nextProjectId);
      setProjectStore(null);
      setHydratingArticleId(null);
      setHydratingIdmlFileId(null);
      onResetProjectState();
      setSelectedProjectId(nextProjectId);
    },
    [onResetProjectState, sessionController]
  );

  const loadSectionSlices = useCallback(
    async (
      projectId: string,
      section: NavSectionId,
      storeSnapshot: NormalizedProjectStore,
      isCurrent: () => boolean,
      signal?: AbortSignal,
      forceReload?: ReloadSlicesOptions,
      options?: { deferCommit?: boolean }
    ): Promise<NormalizedProjectStore> => {
      const needFiles =
        Boolean(forceReload?.files) ||
        (!storeSnapshot.filesPage.loaded &&
          (section === 'kontrol-merkezi' ||
            section === 'dergi-arsivi' ||
            section === 'mizanpaj-calisma-alani' ||
            section === 'disa-aktarim'));
      const needIssuePlans =
        Boolean(forceReload?.issuePlans) ||
        (!storeSnapshot.issuePlansPage.loaded &&
          (section === 'kontrol-merkezi' ||
            section === 'sayi-planlayici' ||
            section === 'mizanpaj-calisma-alani' ||
            section === 'kalite-kontrol' ||
            section === 'disa-aktarim'));
      const needCompositions =
        Boolean(forceReload?.compositions) ||
        (!storeSnapshot.issueCompositionsPage.loaded && section === 'mizanpaj-calisma-alani');
      const needFullArticles =
        section === 'kalite-kontrol' || section === 'mizanpaj-calisma-alani';
      const needArticles =
        Boolean(forceReload?.articles) ||
        (needFullArticles
          ? !storeSnapshot.articlesFullLoaded
          : !storeSnapshot.articlesPage.loaded &&
            (section === 'tasarim-dnasi' ||
              section === 'icerik-kutuphanesi' ||
              section === 'sayi-planlayici'));
      const needFullIdmlReports =
        section === 'sayi-planlayici' ||
        section === 'kalite-kontrol' ||
        section === 'mizanpaj-calisma-alani';
      const needIdmlReports =
        Boolean(forceReload?.idmlReports) ||
        (needFullIdmlReports
          ? !storeSnapshot.idmlReportsFullLoaded
          : !storeSnapshot.idmlReportsPage.loaded &&
            (section === 'dergi-arsivi' || section === 'disa-aktarim'));

      const reducers: Array<(s: NormalizedProjectStore) => NormalizedProjectStore> = [];
      let loadedFiles: UploadedFileRecord[] | undefined;
      let loadedArticleIds: string[] | undefined;
      const tasks: Array<Promise<void>> = [];

      if (needFiles) {
        tasks.push(
          apiClient
            .listProjectFiles(projectId, { limit: DEFAULT_CLIENT_PAGE_LIMIT, signal })
            .then((page) => {
              if (!isCurrent()) return;
              loadedFiles = page.items;
              reducers.push((prev) => mergeFilesPage(prev, page, 'replace'));
            })
        );
      }

      if (needIssuePlans) {
        tasks.push(
          apiClient
            .listProjectIssuePlans(projectId, { limit: DEFAULT_CLIENT_PAGE_LIMIT, signal })
            .then((page) => {
              if (!isCurrent()) return;
              reducers.push((prev) => mergeIssuePlansPage(prev, page, 'replace'));
            })
        );
      }

      if (needCompositions) {
        tasks.push(
          apiClient
            .listProjectCompositions(projectId, { limit: DEFAULT_CLIENT_PAGE_LIMIT, signal })
            .then((page) => {
              if (!isCurrent()) return;
              reducers.push((prev) => mergeCompositionsPage(prev, page, 'replace'));
            })
        );
      }

      if (needArticles) {
        const fields: 'summary' | 'full' = needFullArticles ? 'full' : 'summary';
        tasks.push(
          apiClient
            .listProjectArticles(projectId, { limit: DEFAULT_CLIENT_PAGE_LIMIT, fields, signal })
            .then((page) => {
              if (!isCurrent()) return;
              loadedArticleIds = page.items.map((article) => article.articleId);
              reducers.push((prev) => mergeArticlesPage(prev, page, 'replace', fields));
            })
        );
      }

      if (needIdmlReports) {
        const fields: 'summary' | 'full' = needFullIdmlReports ? 'full' : 'summary';
        tasks.push(
          apiClient
            .listProjectIdmlReports(projectId, { limit: DEFAULT_CLIENT_PAGE_LIMIT, fields, signal })
            .then((page) => {
              if (!isCurrent()) return;
              reducers.push((prev) => mergeIdmlReportsPage(prev, page, 'replace', fields));
            })
        );
      }

      if (tasks.length === 0) {
        return storeSnapshot;
      }

      await Promise.all(tasks);
      if (!isCurrent()) {
        return storeSnapshot;
      }

      const applyAll = (base: NormalizedProjectStore): NormalizedProjectStore =>
        reducers.reduce((acc, reducer) => reducer(acc), base);

      const nextStore = applyAll(storeSnapshot);
      if (!options?.deferCommit) {
        setProjectStore((prev) =>
          prev && prev.projectId === projectId ? applyAll(prev) : prev
        );
      }
      if (loadedFiles) {
        onFilesLoaded(loadedFiles);
      }
      if (loadedArticleIds) {
        onArticleIdsLoaded(loadedArticleIds);
      }
      return nextStore;
    },
    [apiClient, onArticleIdsLoaded, onFilesLoaded]
  );

  const refreshOverview = useCallback(
    async (
      projectId: string,
      boundSession?: WorkspaceSessionToken,
      reloadSlices?: ReloadSlicesOptions
    ): Promise<boolean> => {
      if (!projectId) return false;
      const session = boundSession ?? sessionController.getCurrentSession();
      if (!sessionController.isSessionCurrent(session) || session.projectId !== projectId) {
        return false;
      }
      try {
        const overview = await apiClient.getProjectOverview(projectId);
        if (!sessionController.isSessionCurrent(session)) return false;
        const nextStore = applyOverviewToProjectStore(projectStoreRef.current, overview);
        setProjectStore(nextStore);
        if (reloadSlices) {
          await loadSectionSlices(
            projectId,
            activeNavRef.current,
            nextStore,
            () => sessionController.isSessionCurrent(session),
            undefined,
            reloadSlices
          );
        }
        return true;
      } catch (err) {
        if (!sessionController.isSessionCurrent(session)) return false;
        setStatusBanner({ type: 'error', text: (err as Error).message });
        return false;
      }
    },
    [apiClient, loadSectionSlices, sessionController, setStatusBanner]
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

      try {
        const [healthData, projList] = await Promise.all([
          apiClient.getHealth(requestController.signal),
          apiClient.listProjects(requestController.signal),
        ]);
        if (!refresh.isCurrent()) return false;
        setHealth(healthData);
        setProjects(projList.projects);

        if (!projectId) {
          setProjectStore(null);
          onResetSelectionOnly();
          const preferred = readPreferredProjectIdFromStorage();
          const resolvedProjectId = resolvePreferredProjectId(
            projList.projects,
            sessionController.getCurrentSession().projectId,
            preferred
          );
          if (resolvedProjectId !== sessionController.getCurrentSession().projectId) {
            activateProjectSession(resolvedProjectId);
          }
          return true;
        }

        if (!projList.projects.some((project) => project.projectId === projectId)) {
          setProjectStore(null);
          onResetSelectionOnly();
          activateProjectSession(projList.projects[0]?.projectId ?? '');
          return false;
        }

        const overview = await apiClient.getProjectOverview(projectId, requestController.signal);
        if (!refresh.isCurrent()) return false;
        const freshStore = createNormalizedProjectStoreFromOverview(overview);
        const hydratedStore = await loadSectionSlices(
          projectId,
          activeNavRef.current,
          freshStore,
          () => refresh.isCurrent(),
          requestController.signal,
          undefined,
          { deferCommit: true }
        );
        if (!refresh.isCurrent()) return false;
        setProjectStore(hydratedStore);
        onSnapshotReconciled(projectStoreToWorkspaceSnapshot(hydratedStore));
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
    [
      activateProjectSession,
      apiClient,
      loadSectionSlices,
      onResetSelectionOnly,
      onSnapshotReconciled,
      sessionController,
      setStatusBanner,
    ]
  );

  useEffect(() => {
    void refreshWorkspace(selectedProjectId);
  }, [refreshWorkspace, selectedProjectId]);

  useEffect(() => {
    if (!activeProjectStore || !selectedProjectId) return;
    const session = sessionController.getCurrentSession();
    const controller = new AbortController();
    void loadSectionSlices(
      selectedProjectId,
      activeNav,
      activeProjectStore,
      () => sessionController.isSessionCurrent(session),
      controller.signal
    ).catch((err) => {
      if (controller.signal.aborted || !sessionController.isSessionCurrent(session)) return;
      setStatusBanner({ type: 'error', text: (err as Error).message });
    });
    return () => {
      controller.abort();
    };
  }, [
    activeNav,
    activeProjectStore?.projectId,
    loadSectionSlices,
    selectedProjectId,
    sessionController,
    setStatusBanner,
  ]);

  const isSelectedArticleHydrated = Boolean(
    activeProjectStore && selectedArticleId && activeProjectStore.articlesById[selectedArticleId]
  );

  // Lazy article detail hydration when viewing a selected article
  useEffect(() => {
    if (!activeProjectStore || !selectedArticleId || isSelectedArticleHydrated) return;
    if (
      activeNav !== 'icerik-kutuphanesi' &&
      activeNav !== 'mizanpaj-calisma-alani' &&
      activeNav !== 'sayi-planlayici'
    ) {
      return;
    }
    const projectId = activeProjectStore.projectId;
    const session = sessionController.getCurrentSession();
    const controller = new AbortController();
    setHydratingArticleId(selectedArticleId);
    void apiClient
      .getProjectArticle(projectId, selectedArticleId, controller.signal)
      .then((res) => {
        if (!sessionController.isSessionCurrent(session) || !res?.article) return;
        setProjectStore((prev) =>
          prev && prev.projectId === projectId
            ? hydrateArticleDetail(prev, res.article, res.projectRevision)
            : prev
        );
      })
      .catch((err) => {
        if (controller.signal.aborted || !sessionController.isSessionCurrent(session)) return;
        setStatusBanner({ type: 'error', text: (err as Error).message });
      })
      .finally(() => {
        if (sessionController.isSessionCurrent(session)) {
          setHydratingArticleId((current) => (current === selectedArticleId ? null : current));
        }
      });
    return () => {
      controller.abort();
    };
  }, [
    activeNav,
    activeProjectStore?.projectId,
    isSelectedArticleHydrated,
    apiClient,
    selectedArticleId,
    sessionController,
    setStatusBanner,
  ]);

  const candidateIdmlFileId =
    activeNav === 'mizanpaj-calisma-alani' ? selectedIdmlFileId : selectedFileId;
  const candidateIdmlFileRecord =
    activeProjectStore && candidateIdmlFileId
      ? activeProjectStore.filesById[candidateIdmlFileId]
      : undefined;
  const isCandidateIdmlInspectable = Boolean(
    candidateIdmlFileRecord &&
      candidateIdmlFileRecord.kind === 'idml' &&
      candidateIdmlFileRecord.status !== 'rejected'
  );
  const isCandidateIdmlReportHydrated = Boolean(
    activeProjectStore &&
      candidateIdmlFileId &&
      activeProjectStore.idmlReportsById[candidateIdmlFileId]
  );

  // Lazy IDML report detail hydration when inspecting an IDML file
  useEffect(() => {
    if (!activeProjectStore) return;
    if (activeNav !== 'dergi-arsivi' && activeNav !== 'mizanpaj-calisma-alani') return;
    if (!candidateIdmlFileId || !isCandidateIdmlInspectable || isCandidateIdmlReportHydrated) return;

    const projectId = activeProjectStore.projectId;
    const session = sessionController.getCurrentSession();
    const controller = new AbortController();
    setHydratingIdmlFileId(candidateIdmlFileId);
    void apiClient
      .getProjectIdmlReport(projectId, candidateIdmlFileId, controller.signal)
      .then((res) => {
        if (!sessionController.isSessionCurrent(session) || !res?.idmlReport) return;
        setProjectStore((prev) =>
          prev && prev.projectId === projectId
            ? hydrateIdmlReportDetail(prev, res.idmlReport, res.projectRevision)
            : prev
        );
      })
      .catch((err) => {
        if (controller.signal.aborted || !sessionController.isSessionCurrent(session)) return;
        setStatusBanner({ type: 'error', text: (err as Error).message });
      })
      .finally(() => {
        if (sessionController.isSessionCurrent(session)) {
          setHydratingIdmlFileId((current) => (current === candidateIdmlFileId ? null : current));
        }
      });
    return () => {
      controller.abort();
    };
  }, [
    activeNav,
    activeProjectStore?.projectId,
    candidateIdmlFileId,
    isCandidateIdmlInspectable,
    isCandidateIdmlReportHydrated,
    apiClient,
    sessionController,
    setStatusBanner,
  ]);

  const loadMoreFiles = useCallback(async () => {
    const store = projectStoreRef.current;
    if (!store || !store.filesPage.hasMore || !store.filesPage.nextCursor || isLoadingMoreFiles) {
      return;
    }
    const session = sessionController.getCurrentSession();
    setIsLoadingMoreFiles(true);
    try {
      const page = await apiClient.listProjectFiles(store.projectId, {
        limit: DEFAULT_CLIENT_PAGE_LIMIT,
        cursor: store.filesPage.nextCursor,
      });
      if (!sessionController.isSessionCurrent(session)) return;
      setProjectStore((prev) =>
        prev && prev.projectId === store.projectId ? mergeFilesPage(prev, page, 'append') : prev
      );
    } catch (err) {
      if (sessionController.isSessionCurrent(session)) {
        setStatusBanner({ type: 'error', text: (err as Error).message });
      }
    } finally {
      if (sessionController.isSessionCurrent(session)) {
        setIsLoadingMoreFiles(false);
      }
    }
  }, [apiClient, isLoadingMoreFiles, sessionController, setStatusBanner]);

  const loadMoreArticles = useCallback(async () => {
    const store = projectStoreRef.current;
    if (
      !store ||
      !store.articlesPage.hasMore ||
      !store.articlesPage.nextCursor ||
      isLoadingMoreArticles
    ) {
      return;
    }
    const session = sessionController.getCurrentSession();
    setIsLoadingMoreArticles(true);
    try {
      const fields = store.articlesFullLoaded ? 'full' : 'summary';
      const page = await apiClient.listProjectArticles(store.projectId, {
        limit: DEFAULT_CLIENT_PAGE_LIMIT,
        cursor: store.articlesPage.nextCursor,
        fields,
      });
      if (!sessionController.isSessionCurrent(session)) return;
      setProjectStore((prev) =>
        prev && prev.projectId === store.projectId
          ? mergeArticlesPage(prev, page, 'append', fields)
          : prev
      );
    } catch (err) {
      if (sessionController.isSessionCurrent(session)) {
        setStatusBanner({ type: 'error', text: (err as Error).message });
      }
    } finally {
      if (sessionController.isSessionCurrent(session)) {
        setIsLoadingMoreArticles(false);
      }
    }
  }, [apiClient, isLoadingMoreArticles, sessionController, setStatusBanner]);

  const loadMoreIdmlReports = useCallback(async () => {
    const store = projectStoreRef.current;
    if (
      !store ||
      !store.idmlReportsPage.hasMore ||
      !store.idmlReportsPage.nextCursor ||
      isLoadingMoreIdmlReports
    ) {
      return;
    }
    const session = sessionController.getCurrentSession();
    setIsLoadingMoreIdmlReports(true);
    try {
      const fields = store.idmlReportsFullLoaded ? 'full' : 'summary';
      const page = await apiClient.listProjectIdmlReports(store.projectId, {
        limit: DEFAULT_CLIENT_PAGE_LIMIT,
        cursor: store.idmlReportsPage.nextCursor,
        fields,
      });
      if (!sessionController.isSessionCurrent(session)) return;
      setProjectStore((prev) =>
        prev && prev.projectId === store.projectId
          ? mergeIdmlReportsPage(prev, page, 'append', fields)
          : prev
      );
    } catch (err) {
      if (sessionController.isSessionCurrent(session)) {
        setStatusBanner({ type: 'error', text: (err as Error).message });
      }
    } finally {
      if (sessionController.isSessionCurrent(session)) {
        setIsLoadingMoreIdmlReports(false);
      }
    }
  }, [apiClient, isLoadingMoreIdmlReports, sessionController, setStatusBanner]);

  useEffect(() => {
    if (!selectedProjectId) return;
    try {
      window.localStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, selectedProjectId);
    } catch {
      // The application remains usable when browser storage is unavailable.
    }
  }, [selectedProjectId]);

  return {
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
  };
}
