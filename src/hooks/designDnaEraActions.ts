import type { MutableRefObject } from 'react';
import type { DesignProfile } from '../../packages/contracts/src/index.ts';
import type { ProjectDesignDnaSummaryDto } from '../lib/api.ts';

export interface DesignDnaEraMutationResult {
  designProfile: DesignProfile;
  designDna: ProjectDesignDnaSummaryDto;
}

export interface DesignDnaEraMutationDeps<TSession extends { projectId: string }> {
  selectedProjectId: string | null;
  beginOperation: () => {
    session: TSession;
    isCurrent: () => boolean;
    finish: () => void;
  };
  selectedDesignEraIdRef: MutableRefObject<string>;
  setSelectedDesignEraId: (eraId: string) => void;
  setViewedDesignDnaState: (state: {
    projectId: string;
    eraId: string;
    designProfile: DesignProfile;
    designDna: ProjectDesignDnaSummaryDto;
  }) => void;
  setStatusBanner: (banner: { type: 'success' | 'error' | 'info'; text: string } | null) => void;
  setDesignEraError: (error: string | null) => void;
  setDesignDnaActionError: (error: string | null) => void;
  refreshWorkspace: (projectId: string, session: TSession) => Promise<unknown>;
  runRequest: (projectId: string) => Promise<DesignDnaEraMutationResult>;
  formatSuccessMessage: (result: DesignDnaEraMutationResult) => string;
}

export async function runDesignDnaEraMutation<TSession extends { projectId: string }>(
  deps: DesignDnaEraMutationDeps<TSession>
): Promise<boolean> {
  if (!deps.selectedProjectId) return false;
  const op = deps.beginOperation();
  deps.setStatusBanner(null);
  deps.setDesignEraError(null);
  deps.setDesignDnaActionError(null);
  try {
    const res = await deps.runRequest(op.session.projectId);
    if (!op.isCurrent()) return false;
    const nextEraId = res.designDna.activeEraId;
    deps.selectedDesignEraIdRef.current = nextEraId;
    deps.setSelectedDesignEraId(nextEraId);
    deps.setViewedDesignDnaState({
      projectId: op.session.projectId,
      eraId: nextEraId,
      designProfile: res.designProfile,
      designDna: res.designDna,
    });
    await deps.refreshWorkspace(op.session.projectId, op.session);
    if (!op.isCurrent()) return false;
    deps.setStatusBanner({
      type: 'success',
      text: deps.formatSuccessMessage(res),
    });
    return true;
  } catch (err) {
    if (!op.isCurrent()) return false;
    const message = (err as Error).message;
    deps.setDesignDnaActionError(message);
    deps.setStatusBanner({
      type: 'error',
      text: message,
    });
    return false;
  } finally {
    op.finish();
  }
}
