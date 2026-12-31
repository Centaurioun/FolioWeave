import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { ProjectRecord } from '../../../packages/contracts/src/r14/project-files-and-ai.ts';
import type { api, HealthResponse, WorkspaceSnapshot } from '../../lib/api.ts';
import {
  ACTIVE_PROJECT_STORAGE_KEY,
  type StatusBannerState,
} from './workbenchMetadata.ts';
import {
  readStoredProjectId,
  resolvePreferredProjectId,
  workspaceSnapshotForProject,
} from './workspaceSelection.ts';
import {
  createWorkspaceSessionController,
  type WorkspaceSessionController,
  type WorkspaceSessionToken,
} from './workspaceSessionController.ts';

export interface UseProjectLoaderOptions {
  apiClient: typeof api;
  setStatusBanner: Dispatch<SetStateAction<StatusBannerState | null>>;
  onResetProjectState: () => void;
  onResetSelectionOnly: () => void;
  onSnapshotLoaded: (snapshot: WorkspaceSnapshot) => void;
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
  setStatusBanner,
  onResetProjectState,
  onResetSelectionOnly,
  onSnapshotLoaded,
}: UseProjectLoaderOptions) {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(readStoredProjectId);
  const [snapshot, setSnapshot] = useState<WorkspaceSnapshot | null>(null);
  const activeSnapshot = workspaceSnapshotForProject(snapshot, selectedProjectId);
  const [isBusy, setIsBusy] = useState<boolean>(false);

  const sessionControllerRef = useRef<WorkspaceSessionController | null>(null);
  const snapshotRequestRef = useRef<AbortController | null>(null);
  if (sessionControllerRef.current === null) {
    sessionControllerRef.current = createWorkspaceSessionController(selectedProjectId, setIsBusy);
  }
  const sessionController = sessionControllerRef.current;

  const activateProjectSession = useCallback(
    (nextProjectId: string) => {
      snapshotRequestRef.current?.abort();
      snapshotRequestRef.current = null;
      sessionController.activateProject(nextProjectId);
      setSnapshot(null);
      onResetProjectState();
      setSelectedProjectId(nextProjectId);
    },
    [onResetProjectState, sessionController]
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
          setSnapshot(null);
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
          setSnapshot(null);
          onResetSelectionOnly();
          activateProjectSession(projList.projects[0]?.projectId ?? '');
          return false;
        }

        const snap = await apiClient.getProjectSnapshot(projectId, requestController.signal);
        if (!refresh.isCurrent()) return false;
        setSnapshot(snap);
        onSnapshotLoaded(snap);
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
      onResetSelectionOnly,
      onSnapshotLoaded,
      sessionController,
      setStatusBanner,
    ]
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

  return {
    health,
    projects,
    selectedProjectId,
    activeSnapshot,
    isBusy,
    sessionController,
    activateProjectSession,
    refreshWorkspace,
  };
}
