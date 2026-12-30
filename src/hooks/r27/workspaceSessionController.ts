export interface WorkspaceSessionToken {
  readonly sessionId: number;
  readonly projectId: string;
}

export interface WorkspaceOperationHandle {
  readonly operationId: number;
  readonly session: WorkspaceSessionToken;
  readonly isCurrent: () => boolean;
  readonly finish: () => void;
}

export interface WorkspaceRefreshHandle {
  readonly refreshId: number;
  readonly session: WorkspaceSessionToken;
  readonly isCurrent: () => boolean;
  readonly finish: () => void;
}

export interface WorkspaceSessionController {
  readonly getCurrentSession: () => WorkspaceSessionToken;
  readonly isSessionCurrent: (session: WorkspaceSessionToken) => boolean;
  readonly isBusy: () => boolean;
  readonly activateProject: (projectId: string) => WorkspaceSessionToken;
  readonly beginOperation: (options?: {
    trackBusy?: boolean;
    session?: WorkspaceSessionToken;
  }) => WorkspaceOperationHandle;
  readonly beginSnapshotRefresh: (
    projectId: string,
    options?: {
      trackBusy?: boolean;
      boundSession?: WorkspaceSessionToken;
    }
  ) => WorkspaceRefreshHandle | null;
}

export function createWorkspaceSessionController(
  initialProjectId = '',
  onBusyChange?: (isBusy: boolean) => void
): WorkspaceSessionController {
  let currentSession: WorkspaceSessionToken = {
    sessionId: 1,
    projectId: initialProjectId,
  };
  let nextOperationId = 0;
  let latestRefreshId = 0;
  const activeBusyOps = new Set<number>();

  const notifyBusy = () => {
    onBusyChange?.(activeBusyOps.size > 0);
  };

  const isSessionCurrent = (session: WorkspaceSessionToken): boolean =>
    session.sessionId === currentSession.sessionId &&
    session.projectId === currentSession.projectId;

  const activateProject = (projectId: string): WorkspaceSessionToken => {
    const wasBusy = activeBusyOps.size > 0;
    currentSession = {
      sessionId: currentSession.sessionId + 1,
      projectId,
    };
    activeBusyOps.clear();
    if (wasBusy) {
      notifyBusy();
    }
    return currentSession;
  };

  const beginOperation = (options?: {
    trackBusy?: boolean;
    session?: WorkspaceSessionToken;
  }): WorkspaceOperationHandle => {
    const session = options?.session ?? currentSession;
    const trackBusy = options?.trackBusy ?? false;
    const operationId = ++nextOperationId;
    let finished = false;

    if (trackBusy && isSessionCurrent(session)) {
      activeBusyOps.add(operationId);
      notifyBusy();
    }

    return {
      operationId,
      session,
      isCurrent: () => isSessionCurrent(session),
      finish: () => {
        if (finished) return;
        finished = true;
        if (!trackBusy) return;
        if (activeBusyOps.delete(operationId) && isSessionCurrent(session)) {
          notifyBusy();
        }
      },
    };
  };

  const beginSnapshotRefresh = (
    projectId: string,
    options?: {
      trackBusy?: boolean;
      boundSession?: WorkspaceSessionToken;
    }
  ): WorkspaceRefreshHandle | null => {
    const session = options?.boundSession ?? currentSession;
    if (!isSessionCurrent(session) || session.projectId !== projectId) {
      return null;
    }
    const refreshId = ++nextOperationId;
    latestRefreshId = refreshId;
    const trackBusy = options?.trackBusy ?? Boolean(projectId);
    let finished = false;

    if (trackBusy) {
      activeBusyOps.add(refreshId);
      notifyBusy();
    }

    return {
      refreshId,
      session,
      isCurrent: () => isSessionCurrent(session) && latestRefreshId === refreshId,
      finish: () => {
        if (finished) return;
        finished = true;
        if (!trackBusy) return;
        if (activeBusyOps.delete(refreshId) && isSessionCurrent(session)) {
          notifyBusy();
        }
      },
    };
  };

  return {
    getCurrentSession: () => currentSession,
    isSessionCurrent,
    isBusy: () => activeBusyOps.size > 0,
    activateProject,
    beginOperation,
    beginSnapshotRefresh,
  };
}
