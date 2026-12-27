import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesignProfile } from '../../packages/contracts/src/index.ts';
import {
  api,
  type ProjectDesignDnaSummaryDto,
  type WorkspaceSnapshot,
} from '../lib/api.ts';
import type { StatusBannerState } from './workbenchNavigation.ts';
import type {
  WorkspaceSessionController,
  WorkspaceSessionToken,
} from './workbenchSessionController.ts';

export interface ViewedDesignDnaState {
  projectId: string;
  eraId: string;
  designProfile: DesignProfile;
  designDna: ProjectDesignDnaSummaryDto | null;
}

export function resolveViewedDesignDna(params: {
  snapshot: WorkspaceSnapshot | null;
  selectedProjectId: string;
  selectedDesignEraId: string;
  viewedState: ViewedDesignDnaState | null;
}): {
  effectiveEraId: string;
  designProfile: DesignProfile | null;
  designDna: ProjectDesignDnaSummaryDto | undefined;
  matchesSelectedEra: boolean;
} {
  const { snapshot } = params;
  if (!snapshot) {
    return {
      effectiveEraId: params.selectedDesignEraId.trim() || 'era-2026-default',
      designProfile: null,
      designDna: undefined,
      matchesSelectedEra: false,
    };
  }
  const snapshotEraId = snapshot.designDna?.activeEraId ?? 'era-2026-default';
  const effectiveEraId = params.selectedDesignEraId.trim() || snapshotEraId;
  if (
    params.viewedState &&
    params.viewedState.projectId === params.selectedProjectId &&
    params.viewedState.eraId === effectiveEraId
  ) {
    return {
      effectiveEraId,
      designProfile: params.viewedState.designProfile,
      designDna: params.viewedState.designDna ?? snapshot.designDna,
      matchesSelectedEra:
        !params.viewedState.designDna ||
        params.viewedState.designDna.activeEraId === effectiveEraId,
    };
  }
  return {
    effectiveEraId,
    designProfile: snapshot.designProfile,
    designDna: snapshot.designDna,
    matchesSelectedEra: !snapshot.designDna || snapshot.designDna.activeEraId === effectiveEraId,
  };
}

export function validateNewDesignEraInput(input: {
  eraId: string;
  eraLabel: string;
}):
  | { valid: true; eraId: string; eraLabel: string }
  | { valid: false; error: string } {
  const eraId = input.eraId.trim();
  const eraLabel = input.eraLabel.trim();
  if (!eraId) {
    return { valid: false, error: 'Lütfen geçerli bir dönem kimliği (eraId) girin.' };
  }
  if (eraId.length > 80) {
    return { valid: false, error: 'Dönem kimliği en fazla 80 karakter olabilir.' };
  }
  if (!eraLabel) {
    return { valid: false, error: 'Lütfen dönem için açıklayıcı bir etiket girin.' };
  }
  if (eraLabel.length > 120) {
    return { valid: false, error: 'Dönem etiketi en fazla 120 karakter olabilir.' };
  }
  return { valid: true, eraId, eraLabel };
}

export function useWorkbenchDesignDna(params: {
  apiClient: typeof api;
  selectedProjectId: string;
  activeSnapshot: WorkspaceSnapshot | null;
  sessionController: WorkspaceSessionController;
  refreshWorkspace: (
    projectId: string,
    boundSession?: WorkspaceSessionToken
  ) => Promise<boolean | void>;
  setStatusBanner: (banner: StatusBannerState | null) => void;
}) {
  const {
    apiClient,
    selectedProjectId,
    activeSnapshot,
    sessionController,
    refreshWorkspace,
    setStatusBanner,
  } = params;

  const [selectedDesignEraId, setSelectedDesignEraId] = useState<string>('');
  const [viewedDesignDnaState, setViewedDesignDnaState] = useState<ViewedDesignDnaState | null>(null);
  const [isLoadingDesignEra, setIsLoadingDesignEra] = useState<boolean>(false);
  const [designEraError, setDesignEraError] = useState<string | null>(null);
  const [designDnaActionError, setDesignDnaActionError] = useState<string | null>(null);

  const designDnaRequestRef = useRef<AbortController | null>(null);
  const designDnaRequestSeqRef = useRef<number>(0);
  const selectedDesignEraIdRef = useRef<string>('');

  const resetDesignDnaState = useCallback(() => {
    designDnaRequestRef.current?.abort();
    designDnaRequestRef.current = null;
    designDnaRequestSeqRef.current += 1;
    selectedDesignEraIdRef.current = '';
    setSelectedDesignEraId('');
    setViewedDesignDnaState(null);
    setIsLoadingDesignEra(false);
    setDesignEraError(null);
    setDesignDnaActionError(null);
  }, []);

  const loadDesignDnaEra = useCallback(
    async (
      projectId: string,
      eraId: string,
      boundSession?: WorkspaceSessionToken
    ): Promise<boolean> => {
      const trimmedEraId = eraId.trim();
      if (!projectId || !trimmedEraId) return false;
      const session = boundSession ?? sessionController.getCurrentSession();
      if (!sessionController.isSessionCurrent(session) || session.projectId !== projectId) {
        return false;
      }

      designDnaRequestRef.current?.abort();
      const controller = new AbortController();
      designDnaRequestRef.current = controller;
      const requestSeq = ++designDnaRequestSeqRef.current;

      setIsLoadingDesignEra(true);
      setDesignEraError(null);
      try {
        const res = await apiClient.getDesignDna(projectId, trimmedEraId, controller.signal);
        if (
          requestSeq !== designDnaRequestSeqRef.current ||
          controller.signal.aborted ||
          !sessionController.isSessionCurrent(session)
        ) {
          return false;
        }
        setViewedDesignDnaState({
          projectId,
          eraId: trimmedEraId,
          designProfile: res.designProfile,
          designDna: res.designDna,
        });
        setDesignEraError(null);
        return true;
      } catch (err) {
        if (
          requestSeq !== designDnaRequestSeqRef.current ||
          controller.signal.aborted ||
          !sessionController.isSessionCurrent(session)
        ) {
          return false;
        }
        setDesignEraError((err as Error).message);
        return false;
      } finally {
        if (designDnaRequestRef.current === controller) {
          designDnaRequestRef.current = null;
        }
        if (requestSeq === designDnaRequestSeqRef.current) {
          setIsLoadingDesignEra(false);
        }
      }
    },
    [apiClient, sessionController]
  );

  useEffect(() => {
    return () => {
      designDnaRequestRef.current?.abort();
      designDnaRequestRef.current = null;
    };
  }, []);

  const selectDesignEra = useCallback(
    (eraId: string) => {
      const trimmedEraId = eraId.trim();
      if (!selectedProjectId || !trimmedEraId) return;
      selectedDesignEraIdRef.current = trimmedEraId;
      setSelectedDesignEraId(trimmedEraId);
      setDesignEraError(null);
      setDesignDnaActionError(null);
      if (activeSnapshot?.designProfile.isSampleData) {
        designDnaRequestRef.current?.abort();
        designDnaRequestRef.current = null;
        setViewedDesignDnaState(null);
        setIsLoadingDesignEra(false);
        return;
      }
      void loadDesignDnaEra(selectedProjectId, trimmedEraId);
    },
    [activeSnapshot?.designProfile.isSampleData, loadDesignDnaEra, selectedProjectId]
  );

  const retryDesignEraLoad = useCallback(() => {
    if (!selectedProjectId) return;
    const targetEraId =
      selectedDesignEraIdRef.current.trim() ||
      activeSnapshot?.designDna?.activeEraId ||
      'era-2026-default';
    void loadDesignDnaEra(selectedProjectId, targetEraId);
  }, [activeSnapshot?.designDna?.activeEraId, loadDesignDnaEra, selectedProjectId]);

  const resolvedDesignDna = resolveViewedDesignDna({
    snapshot: activeSnapshot,
    selectedProjectId,
    selectedDesignEraId,
    viewedState: viewedDesignDnaState,
  });

  const handleExtractDesignDna = async (options?: {
    eraId?: string;
    eraLabel?: string;
  }): Promise<boolean> => {
    if (!selectedProjectId) return false;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    setDesignEraError(null);
    setDesignDnaActionError(null);
    try {
      const res = await apiClient.extractDesignDna(op.session.projectId, options ?? {});
      if (!op.isCurrent()) return false;
      const nextEraId = res.designDna.activeEraId;
      selectedDesignEraIdRef.current = nextEraId;
      setSelectedDesignEraId(nextEraId);
      setViewedDesignDnaState({
        projectId: op.session.projectId,
        eraId: nextEraId,
        designProfile: res.designProfile,
        designDna: res.designDna,
      });
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return false;
      setStatusBanner({
        type: 'success',
        text: `Tasarım DNA'sı çıkarıldı (${res.designDna.rules.length} kural · ${res.designDna.archetypes.length} arketip · dönem: ${res.designDna.activeEraId}).`,
      });
      return true;
    } catch (err) {
      if (!op.isCurrent()) return false;
      const message = (err as Error).message;
      setDesignDnaActionError(message);
      setStatusBanner({
        type: 'error',
        text: message,
      });
      return false;
    } finally {
      op.finish();
    }
  };

  const handleReviewDesignDnaRule = async (
    ruleId: string,
    payload: {
      decision: 'approved' | 'rejected';
      actorId: string;
      reason: string;
      expectedEraId?: string;
      expectedStateVersion: number;
    }
  ) => {
    if (!selectedProjectId) return;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    setDesignDnaActionError(null);
    try {
      const res = await apiClient.reviewDesignDnaRule(op.session.projectId, ruleId, payload);
      if (!op.isCurrent()) return;
      const targetEraId =
        payload.expectedEraId?.trim() ||
        selectedDesignEraIdRef.current.trim() ||
        res.designDna.activeEraId;
      selectedDesignEraIdRef.current = targetEraId;
      setSelectedDesignEraId(targetEraId);
      setViewedDesignDnaState({
        projectId: op.session.projectId,
        eraId: targetEraId,
        designProfile: res.designProfile,
        designDna: res.designDna,
      });
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return;
      await loadDesignDnaEra(op.session.projectId, targetEraId, op.session);
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'success',
        text:
          payload.decision === 'approved'
            ? `Tasarım kuralı (${ruleId}) onaylandı.`
            : `Tasarım kuralı (${ruleId}) reddedildi.`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      const message = (err as Error).message;
      setDesignDnaActionError(message);
      setStatusBanner({
        type: 'error',
        text: message,
      });
    } finally {
      op.finish();
    }
  };

  const handleReviewDesignDnaArchetype = async (
    archetypeId: string,
    payload: {
      decision: 'approved' | 'rejected';
      actorId: string;
      reason: string;
      expectedEraId?: string;
      expectedStateVersion: number;
    }
  ) => {
    if (!selectedProjectId) return;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    setDesignDnaActionError(null);
    try {
      const res = await apiClient.reviewDesignDnaArchetype(op.session.projectId, archetypeId, payload);
      if (!op.isCurrent()) return;
      const targetEraId =
        payload.expectedEraId?.trim() ||
        selectedDesignEraIdRef.current.trim() ||
        res.designDna.activeEraId;
      selectedDesignEraIdRef.current = targetEraId;
      setSelectedDesignEraId(targetEraId);
      setViewedDesignDnaState({
        projectId: op.session.projectId,
        eraId: targetEraId,
        designProfile: res.designProfile,
        designDna: res.designDna,
      });
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return;
      await loadDesignDnaEra(op.session.projectId, targetEraId, op.session);
      if (!op.isCurrent()) return;
      setStatusBanner({
        type: 'success',
        text:
          payload.decision === 'approved'
            ? `Mizanpaj arketipi (${archetypeId}) onaylandı.`
            : `Mizanpaj arketipi (${archetypeId}) reddedildi.`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      const message = (err as Error).message;
      setDesignDnaActionError(message);
      setStatusBanner({
        type: 'error',
        text: message,
      });
    } finally {
      op.finish();
    }
  };

  const handleRecordDesignDnaOverride = async (payload: {
    articleId?: string;
    targetDesignEraId: string;
    selectedDesignEraId: string;
    selectedArchetypeId: string;
    actorId: string;
    reason: string;
    overrideKind?: 're-rank-selection' | 'manual-replacement' | 'reject-recommendation';
    expectedStateVersion: number;
  }) => {
    if (!selectedProjectId) return;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    setDesignDnaActionError(null);
    try {
      const res = await apiClient.recordDesignDnaOverride(op.session.projectId, payload);
      if (!op.isCurrent()) return res;
      const targetEraId =
        payload.targetDesignEraId.trim() ||
        selectedDesignEraIdRef.current.trim() ||
        res.designDna.activeEraId;
      selectedDesignEraIdRef.current = targetEraId;
      setSelectedDesignEraId(targetEraId);
      await refreshWorkspace(op.session.projectId, op.session);
      if (!op.isCurrent()) return res;
      await loadDesignDnaEra(op.session.projectId, targetEraId, op.session);
      if (!op.isCurrent()) return res;
      setStatusBanner({
        type: 'success',
        text: `Editoryal değişiklik kaydı oluşturuldu (#${res.trace.auditSha256.slice(0, 10)} · zincir: ${res.chainVerification.valid ? 'doğrulandı' : 'hatalı'}).`,
      });
      return res;
    } catch (err) {
      if (op.isCurrent()) {
        const message = (err as Error).message;
        setDesignDnaActionError(message);
        setStatusBanner({
          type: 'error',
          text: message,
        });
      }
      throw err;
    } finally {
      op.finish();
    }
  };

  return {
    resetDesignDnaState,
    selectedDesignEraId: resolvedDesignDna.effectiveEraId,
    viewedDesignProfile: resolvedDesignDna.designProfile,
    viewedDesignDna: resolvedDesignDna.designDna,
    isViewedDesignEraSynced: resolvedDesignDna.matchesSelectedEra,
    isLoadingDesignEra,
    designEraError,
    designDnaActionError,
    selectDesignEra,
    retryDesignEraLoad,
    clearDesignDnaActionError: () => setDesignDnaActionError(null),
    handleExtractDesignDna,
    handleReviewDesignDnaRule,
    handleReviewDesignDnaArchetype,
    handleRecordDesignDnaOverride,
  };
}
