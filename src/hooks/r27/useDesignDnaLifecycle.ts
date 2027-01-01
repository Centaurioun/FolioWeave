import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { DesignProfile } from '../../../packages/contracts/src/index.ts';
import {
  ApiHttpError,
  type api,
  type ProjectDesignDnaSummaryDto,
  type WorkspaceSnapshot,
} from '../../lib/api.ts';
import {
  hasRevisionGap,
  patchStoreWithDesignDna,
  type NormalizedProjectStore,
} from '../../lib/workspace-store.ts';
import type { StatusBannerState } from './workbenchMetadata.ts';
import { runDesignDnaEraMutation } from '../designDnaEraActions.ts';
import type {
  WorkspaceSessionController,
  WorkspaceSessionToken,
} from './workspaceSessionController.ts';
import type { ReloadSlicesOptions } from './useProjectLoader.ts';

export interface ViewedDesignDnaState {
  projectId: string;
  eraId: string;
  designProfile: DesignProfile;
  designDna: ProjectDesignDnaSummaryDto | null;
}

function matchesViewedEra(
  viewedState: ViewedDesignDnaState | null,
  selectedProjectId: string,
  effectiveEraId: string,
): viewedState is ViewedDesignDnaState {
  if (!viewedState) return false;
  if (viewedState.projectId !== selectedProjectId) return false;
  return viewedState.eraId === effectiveEraId;
}

function isEraSynced(
  designDna: ProjectDesignDnaSummaryDto | null | undefined,
  effectiveEraId: string,
): boolean {
  if (!designDna) return true;
  return designDna.activeEraId === effectiveEraId;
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
  if (matchesViewedEra(params.viewedState, params.selectedProjectId, effectiveEraId)) {
    return {
      effectiveEraId,
      designProfile: params.viewedState.designProfile,
      designDna: params.viewedState.designDna ?? snapshot.designDna,
      matchesSelectedEra: isEraSynced(params.viewedState.designDna, effectiveEraId),
    };
  }
  return {
    effectiveEraId,
    designProfile: snapshot.designProfile,
    designDna: snapshot.designDna,
    matchesSelectedEra: isEraSynced(snapshot.designDna, effectiveEraId),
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

interface DesignDnaReviewPayload {
  decision: 'approved' | 'rejected';
  actorId: string;
  reason: string;
  expectedEraId?: string;
  expectedStateVersion: number;
}

interface DesignDnaOverridePayload {
  articleId?: string;
  targetDesignEraId: string;
  selectedDesignEraId: string;
  selectedArchetypeId: string;
  actorId: string;
  reason: string;
  overrideKind?: 're-rank-selection' | 'manual-replacement' | 'reject-recommendation';
  expectedStateVersion: number;
}

export interface UseDesignDnaLifecycleOptions {
  apiClient: typeof api;
  sessionController: WorkspaceSessionController;
  selectedProjectId: string;
  activeSnapshot: WorkspaceSnapshot | null;
  projectStoreRef: MutableRefObject<NormalizedProjectStore | null>;
  setProjectStore: Dispatch<SetStateAction<NormalizedProjectStore | null>>;
  refreshOverview: (
    projectId: string,
    boundSession?: WorkspaceSessionToken,
    reloadSlices?: ReloadSlicesOptions
  ) => Promise<boolean>;
  setStatusBanner: Dispatch<SetStateAction<StatusBannerState | null>>;
}

function isStaleEraRequest(params: {
  requestSeq: number;
  currentSeq: number;
  aborted: boolean;
  sessionCurrent: boolean;
}): boolean {
  if (params.requestSeq !== params.currentSeq) return true;
  if (params.aborted) return true;
  return !params.sessionCurrent;
}

function resolveTargetEraId(
  preferredEraId: string | undefined,
  selectedEraId: string,
  fallbackEraId: string,
): string {
  const preferred = preferredEraId?.trim();
  if (preferred) return preferred;
  const selected = selectedEraId.trim();
  if (selected) return selected;
  return fallbackEraId;
}

function reportDesignDnaActionError(
  err: unknown,
  setDesignDnaActionError: Dispatch<SetStateAction<string | null>>,
  setStatusBanner: Dispatch<SetStateAction<StatusBannerState | null>>,
): void {
  const message = (err as Error).message;
  setDesignDnaActionError(message);
  setStatusBanner({ type: 'error', text: message });
}

interface EraFetchContext {
  apiClient: typeof api;
  sessionController: WorkspaceSessionController;
  requestRef: MutableRefObject<AbortController | null>;
  requestSeqRef: MutableRefObject<number>;
  setViewedDesignDnaState: Dispatch<SetStateAction<ViewedDesignDnaState | null>>;
  setIsLoadingDesignEra: Dispatch<SetStateAction<boolean>>;
  setDesignEraError: Dispatch<SetStateAction<string | null>>;
}

async function fetchDesignDnaEraSnapshot(
  ctx: EraFetchContext,
  projectId: string,
  trimmedEraId: string,
  session: WorkspaceSessionToken,
): Promise<boolean> {
  ctx.requestRef.current?.abort();
  const controller = new AbortController();
  ctx.requestRef.current = controller;
  const requestSeq = ++ctx.requestSeqRef.current;

  ctx.setIsLoadingDesignEra(true);
  ctx.setDesignEraError(null);
  try {
    const res = await ctx.apiClient.getDesignDna(projectId, trimmedEraId, controller.signal);
    const stale = isStaleEraRequest({
      requestSeq,
      currentSeq: ctx.requestSeqRef.current,
      aborted: controller.signal.aborted,
      sessionCurrent: ctx.sessionController.isSessionCurrent(session),
    });
    if (stale) return false;
    ctx.setViewedDesignDnaState({
      projectId,
      eraId: trimmedEraId,
      designProfile: res.designProfile,
      designDna: res.designDna,
    });
    ctx.setDesignEraError(null);
    return true;
  } catch (err) {
    const stale = isStaleEraRequest({
      requestSeq,
      currentSeq: ctx.requestSeqRef.current,
      aborted: controller.signal.aborted,
      sessionCurrent: ctx.sessionController.isSessionCurrent(session),
    });
    if (stale) return false;
    ctx.setDesignEraError((err as Error).message);
    return false;
  } finally {
    if (ctx.requestRef.current === controller) ctx.requestRef.current = null;
    if (requestSeq === ctx.requestSeqRef.current) ctx.setIsLoadingDesignEra(false);
  }
}

function useDesignDnaEraState() {
  const [selectedDesignEraId, setSelectedDesignEraId] = useState<string>('');
  const [viewedDesignDnaState, setViewedDesignDnaState] = useState<ViewedDesignDnaState | null>(null);
  const [isLoadingDesignEra, setIsLoadingDesignEra] = useState<boolean>(false);
  const [designEraError, setDesignEraError] = useState<string | null>(null);
  const [designDnaActionError, setDesignDnaActionError] = useState<string | null>(null);
  const designDnaRequestRef = useRef<AbortController | null>(null);
  const designDnaRequestSeqRef = useRef<number>(0);
  const selectedDesignEraIdRef = useRef<string>('');

  useEffect(() => {
    return () => {
      designDnaRequestRef.current?.abort();
      designDnaRequestRef.current = null;
    };
  }, []);

  const setActiveEraSelection = useCallback((eraId: string) => {
    selectedDesignEraIdRef.current = eraId;
    setSelectedDesignEraId(eraId);
  }, []);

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

  return {
    selectedDesignEraId,
    selectedDesignEraIdRef,
    viewedDesignDnaState,
    setViewedDesignDnaState,
    isLoadingDesignEra,
    setIsLoadingDesignEra,
    designEraError,
    setDesignEraError,
    designDnaActionError,
    setDesignDnaActionError,
    designDnaRequestRef,
    designDnaRequestSeqRef,
    setActiveEraSelection,
    resetDesignDnaState,
  };
}

type DesignDnaEraState = ReturnType<typeof useDesignDnaEraState>;

interface DesignDnaEraActionOptions {
  apiClient: typeof api;
  sessionController: WorkspaceSessionController;
  selectedProjectId: string;
  activeSnapshot: WorkspaceSnapshot | null;
  state: DesignDnaEraState;
}

function useLoadDesignDnaEra(options: DesignDnaEraActionOptions) {
  const { apiClient, sessionController, state } = options;
  return useCallback(
    async (
      projectId: string,
      eraId: string,
      boundSession?: WorkspaceSessionToken,
    ): Promise<boolean> => {
      const trimmedEraId = eraId.trim();
      if (!projectId || !trimmedEraId) return false;
      const session = boundSession ?? sessionController.getCurrentSession();
      if (!sessionController.isSessionCurrent(session) || session.projectId !== projectId) return false;
      return fetchDesignDnaEraSnapshot(
        {
          apiClient,
          sessionController,
          requestRef: state.designDnaRequestRef,
          requestSeqRef: state.designDnaRequestSeqRef,
          setViewedDesignDnaState: state.setViewedDesignDnaState,
          setIsLoadingDesignEra: state.setIsLoadingDesignEra,
          setDesignEraError: state.setDesignEraError,
        },
        projectId,
        trimmedEraId,
        session,
      );
    },
    [apiClient, sessionController, state],
  );
}

function clearSampleEraState(state: DesignDnaEraState): void {
  state.designDnaRequestRef.current?.abort();
  state.designDnaRequestRef.current = null;
  state.setViewedDesignDnaState(null);
  state.setIsLoadingDesignEra(false);
}

function applyDesignEraSelection(
  state: DesignDnaEraState,
  trimmedEraId: string,
  isSampleProfile: boolean,
): boolean {
  state.setActiveEraSelection(trimmedEraId);
  state.setDesignEraError(null);
  state.setDesignDnaActionError(null);
  if (isSampleProfile) {
    clearSampleEraState(state);
    return false;
  }
  return true;
}

function readSnapshotEraFlags(activeSnapshot: WorkspaceSnapshot | null) {
  return {
    isSampleProfile: Boolean(activeSnapshot?.designProfile.isSampleData),
    snapshotEraId: activeSnapshot?.designDna?.activeEraId ?? '',
  };
}

function useDesignDnaEraActions(options: DesignDnaEraActionOptions) {
  const { selectedProjectId, activeSnapshot, state } = options;
  const loadDesignDnaEra = useLoadDesignDnaEra(options);
  const { isSampleProfile, snapshotEraId } = readSnapshotEraFlags(activeSnapshot);

  const selectDesignEra = useCallback(
    (eraId: string) => {
      const trimmedEraId = eraId.trim();
      if (!selectedProjectId || !trimmedEraId) return;
      if (applyDesignEraSelection(state, trimmedEraId, isSampleProfile)) {
        void loadDesignDnaEra(selectedProjectId, trimmedEraId);
      }
    },
    [isSampleProfile, loadDesignDnaEra, selectedProjectId, state],
  );

  const retryDesignEraLoad = useCallback(() => {
    if (!selectedProjectId) return;
    const targetEraId = resolveTargetEraId(
      state.selectedDesignEraIdRef.current,
      snapshotEraId,
      'era-2026-default',
    );
    void loadDesignDnaEra(selectedProjectId, targetEraId);
  }, [loadDesignDnaEra, selectedProjectId, snapshotEraId, state]);

  return { loadDesignDnaEra, selectDesignEra, retryDesignEraLoad };
}

interface ReviewMutationContext {
  apiClient: typeof api;
  sessionController: WorkspaceSessionController;
  selectedProjectId: string;
  projectStoreRef: MutableRefObject<NormalizedProjectStore | null>;
  setProjectStore: Dispatch<SetStateAction<NormalizedProjectStore | null>>;
  refreshOverview: (
    projectId: string,
    boundSession?: WorkspaceSessionToken,
    reloadSlices?: ReloadSlicesOptions
  ) => Promise<boolean>;
  setStatusBanner: Dispatch<SetStateAction<StatusBannerState | null>>;
  state: DesignDnaEraState;
  loadDesignDnaEra: (projectId: string, eraId: string, boundSession?: WorkspaceSessionToken) => Promise<boolean>;
}

function isDesignDnaConflictError(err: unknown): boolean {
  return (
    (err instanceof ApiHttpError && err.status === 409) ||
    (err instanceof Error && err.message.includes('DESIGN_DNA_VERSION_CONFLICT'))
  );
}

async function runDesignDnaReviewAction(
  ctx: ReviewMutationContext,
  executeReview: (
    projectId: string,
  ) => Promise<{ designProfile: DesignProfile; designDna: ProjectDesignDnaSummaryDto; projectRevision?: number }>,
  expectedEraId: string | undefined,
  successText: string,
): Promise<void> {
  if (!ctx.selectedProjectId) return;
  const op = ctx.sessionController.beginOperation({ trackBusy: true });
  ctx.setStatusBanner(null);
  ctx.state.setDesignDnaActionError(null);
  try {
    const previousRevision = ctx.projectStoreRef.current?.projectRevision ?? 0;
    const res = await executeReview(op.session.projectId);
    if (!op.isCurrent()) return;
    const targetEraId = resolveTargetEraId(
      expectedEraId,
      ctx.state.selectedDesignEraIdRef.current,
      res.designDna.activeEraId,
    );
    ctx.state.setActiveEraSelection(targetEraId);
    ctx.state.setViewedDesignDnaState({
      projectId: op.session.projectId,
      eraId: targetEraId,
      designProfile: res.designProfile,
      designDna: res.designDna,
    });
    if (targetEraId === res.designDna.activeEraId) {
      ctx.setProjectStore((prev) =>
        prev && prev.projectId === op.session.projectId
          ? patchStoreWithDesignDna(prev, res)
          : prev,
      );
    }
    if (targetEraId !== res.designDna.activeEraId || hasRevisionGap(previousRevision, res.projectRevision)) {
      await ctx.refreshOverview(op.session.projectId, op.session);
    }
    if (!op.isCurrent()) return;
    await ctx.loadDesignDnaEra(op.session.projectId, targetEraId, op.session);
    if (!op.isCurrent()) return;
    ctx.setStatusBanner({ type: 'success', text: successText });
  } catch (err) {
    if (!op.isCurrent()) return;
    if (isDesignDnaConflictError(err)) {
      await ctx.refreshOverview(op.session.projectId, op.session);
    }
    reportDesignDnaActionError(err, ctx.state.setDesignDnaActionError, ctx.setStatusBanner);
  } finally {
    op.finish();
  }
}

async function runExtractDesignDnaAction(
  ctx: ReviewMutationContext,
  options?: { eraId?: string; eraLabel?: string },
): Promise<boolean> {
  if (!ctx.selectedProjectId) return false;
  const op = ctx.sessionController.beginOperation({ trackBusy: true });
  ctx.setStatusBanner(null);
  ctx.state.setDesignEraError(null);
  ctx.state.setDesignDnaActionError(null);
  try {
    const previousRevision = ctx.projectStoreRef.current?.projectRevision ?? 0;
    const res = await ctx.apiClient.extractDesignDna(op.session.projectId, options ?? {});
    if (!op.isCurrent()) return false;
    const nextEraId = res.designDna.activeEraId;
    ctx.state.setActiveEraSelection(nextEraId);
    ctx.state.setViewedDesignDnaState({
      projectId: op.session.projectId,
      eraId: nextEraId,
      designProfile: res.designProfile,
      designDna: res.designDna,
    });
    ctx.setProjectStore((prev) =>
      prev && prev.projectId === op.session.projectId
        ? patchStoreWithDesignDna(prev, res)
        : prev,
    );
    if (hasRevisionGap(previousRevision, res.projectRevision)) {
      await ctx.refreshOverview(op.session.projectId, op.session);
    }
    if (!op.isCurrent()) return false;
    ctx.setStatusBanner({
      type: 'success',
      text: `Tasarım DNA'sı çıkarıldı (${res.designDna.rules.length} kural · ${res.designDna.archetypes.length} arketip · dönem: ${res.designDna.activeEraId}).`,
    });
    return true;
  } catch (err) {
    if (!op.isCurrent()) return false;
    if (err instanceof ApiHttpError && err.status === 409) {
      await ctx.refreshOverview(op.session.projectId, op.session);
    }
    reportDesignDnaActionError(err, ctx.state.setDesignDnaActionError, ctx.setStatusBanner);
    return false;
  } finally {
    op.finish();
  }
}

async function runRecordDesignDnaOverrideAction(
  ctx: ReviewMutationContext,
  payload: DesignDnaOverridePayload,
) {
  if (!ctx.selectedProjectId) return;
  const op = ctx.sessionController.beginOperation({ trackBusy: true });
  ctx.setStatusBanner(null);
  ctx.state.setDesignDnaActionError(null);
  try {
    const previousRevision = ctx.projectStoreRef.current?.projectRevision ?? 0;
    const res = await ctx.apiClient.recordDesignDnaOverride(op.session.projectId, payload);
    if (!op.isCurrent()) return res;
    const targetEraId = resolveTargetEraId(
      payload.targetDesignEraId,
      ctx.state.selectedDesignEraIdRef.current,
      res.designDna.activeEraId,
    );
    ctx.state.setActiveEraSelection(targetEraId);
    if (targetEraId === res.designDna.activeEraId) {
      ctx.setProjectStore((prev) =>
        prev && prev.projectId === op.session.projectId
          ? patchStoreWithDesignDna(prev, {
              designDna: res.designDna,
              projectRevision: res.projectRevision,
            })
          : prev,
      );
    }
    if (targetEraId !== res.designDna.activeEraId || hasRevisionGap(previousRevision, res.projectRevision)) {
      await ctx.refreshOverview(op.session.projectId, op.session);
    }
    if (!op.isCurrent()) return res;
    await ctx.loadDesignDnaEra(op.session.projectId, targetEraId, op.session);
    if (!op.isCurrent()) return res;
    ctx.setStatusBanner({
      type: 'success',
      text: `Editoryal değişiklik kaydı oluşturuldu (#${res.trace.auditSha256.slice(0, 10)} · zincir: ${res.chainVerification.valid ? 'doğrulandı' : 'hatalı'}).`,
    });
    return res;
  } catch (err) {
    if (op.isCurrent()) {
      if (isDesignDnaConflictError(err)) {
        await ctx.refreshOverview(op.session.projectId, op.session);
      }
      reportDesignDnaActionError(err, ctx.state.setDesignDnaActionError, ctx.setStatusBanner);
    }
    throw err;
  } finally {
    op.finish();
  }
}

export function useDesignDnaLifecycle(options: UseDesignDnaLifecycleOptions) {
  const {
    apiClient,
    sessionController,
    selectedProjectId,
    activeSnapshot,
    projectStoreRef,
    setProjectStore,
    refreshOverview,
    setStatusBanner,
  } = options;
  const state = useDesignDnaEraState();
  const eraActions = useDesignDnaEraActions({
    apiClient,
    sessionController,
    selectedProjectId,
    activeSnapshot,
    state,
  });
  const mutationCtx: ReviewMutationContext = {
    apiClient,
    sessionController,
    selectedProjectId,
    projectStoreRef,
    setProjectStore,
    refreshOverview,
    setStatusBanner,
    state,
    loadDesignDnaEra: eraActions.loadDesignDnaEra,
  };
  const resolvedDesignDna = resolveViewedDesignDna({
    snapshot: activeSnapshot,
    selectedProjectId,
    selectedDesignEraId: state.selectedDesignEraId,
    viewedState: state.viewedDesignDnaState,
  });

  const handleSelectDesignEra = async (payload: {
    eraId: string;
    expectedStateVersion: number;
  }): Promise<void> => {
    await runDesignDnaEraMutation({
      selectedProjectId,
      beginOperation: () => sessionController.beginOperation({ trackBusy: true }),
      selectedDesignEraIdRef: state.selectedDesignEraIdRef,
      setSelectedDesignEraId: state.setActiveEraSelection,
      setViewedDesignDnaState: state.setViewedDesignDnaState,
      setStatusBanner,
      setDesignEraError: state.setDesignEraError,
      setDesignDnaActionError: state.setDesignDnaActionError,
      refreshWorkspace: refreshOverview,
      runRequest: (projectId) => apiClient.setActiveDesignEra(projectId, payload),
      formatSuccessMessage: (res) =>
        `Aktif tasarım dönemi "${res.designDna.activeEraId}" olarak güncellendi (${res.designDna.rules.length} kural · ${res.designDna.archetypes.length} arketip).`,
    });
  };
  return {
    resetDesignDnaState: state.resetDesignDnaState,
    selectedDesignEraId: resolvedDesignDna.effectiveEraId,
    viewedDesignProfile: resolvedDesignDna.designProfile,
    viewedDesignDna: resolvedDesignDna.designDna,
    isViewedDesignEraSynced: resolvedDesignDna.matchesSelectedEra,
    isLoadingDesignEra: state.isLoadingDesignEra,
    designEraError: state.designEraError,
    designDnaActionError: state.designDnaActionError,
    selectDesignEra: eraActions.selectDesignEra,
    retryDesignEraLoad: eraActions.retryDesignEraLoad,
    clearDesignDnaActionError: () => state.setDesignDnaActionError(null),
    handleExtractDesignDna: (opts?: { eraId?: string; eraLabel?: string }) =>
      runExtractDesignDnaAction(mutationCtx, opts),
    handleSelectDesignEra,
    handleReviewDesignDnaRule: (ruleId: string, payload: DesignDnaReviewPayload) =>
      runDesignDnaReviewAction(
        mutationCtx,
        (projectId) => apiClient.reviewDesignDnaRule(projectId, ruleId, payload),
        payload.expectedEraId,
        payload.decision === 'approved'
          ? `Tasarım kuralı (${ruleId}) onaylandı.`
          : `Tasarım kuralı (${ruleId}) reddedildi.`,
      ),
    handleReviewDesignDnaArchetype: (archetypeId: string, payload: DesignDnaReviewPayload) =>
      runDesignDnaReviewAction(
        mutationCtx,
        (projectId) => apiClient.reviewDesignDnaArchetype(projectId, archetypeId, payload),
        payload.expectedEraId,
        payload.decision === 'approved'
          ? `Mizanpaj arketipi (${archetypeId}) onaylandı.`
          : `Mizanpaj arketipi (${archetypeId}) reddedildi.`,
      ),
    handleRecordDesignDnaOverride: (payload: DesignDnaOverridePayload) =>
      runRecordDesignDnaOverrideAction(mutationCtx, payload),
  };
}
