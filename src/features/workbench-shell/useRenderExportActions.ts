import { useCallback, useState } from 'react';
import type {
  AIArticleProposal,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type { api, HealthResponse } from '../../lib/api.ts';
import type {
  StatusBannerState,
  WorkspaceSessionController,
} from './workbench-helpers.ts';

export interface UseRenderExportActionsParams {
  apiClient: typeof api;
  health: HealthResponse | null;
  selectedProjectId: string;
  activeIssuePlan: VersionedIssuePlan | null;
  sessionController: WorkspaceSessionController;
  setStatusBanner: (banner: StatusBannerState | null) => void;
}

export function useRenderExportActions({
  apiClient,
  health,
  selectedProjectId,
  activeIssuePlan,
  sessionController,
  setStatusBanner,
}: UseRenderExportActionsParams) {
  const [aiProposals, setAiProposals] = useState<Record<string, AIArticleProposal>>({});

  const clearAiProposals = useCallback(() => {
    setAiProposals({});
  }, []);

  const handleRequestAISuggestion = async (articleId: string) => {
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const { grant } = await apiClient.consentToAISuggestion({
        projectId: op.session.projectId,
        articleId,
      });
      if (!op.isCurrent()) return;
      const res = await apiClient.suggestArticleWithAI({
        projectId: op.session.projectId,
        articleId,
        grant,
      });
      if (!op.isCurrent()) return;
      setAiProposals((prev) => ({
        ...prev,
        [articleId]: res.proposal,
      }));
      setStatusBanner({
        type: 'success',
        text: `Gemini (${health?.aiProvider.configuredModel}) makale için mizanpaj arketipi önerisini üretti.`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      if ((err as Error).message === 'AI_CONSENT_CANCELLED') {
        setStatusBanner({
          type: 'info',
          text: 'Gemini isteği iptal edildi; hiçbir makale verisi gönderilmedi.',
        });
        return;
      }
      setStatusBanner({
        type: 'info',
        text: (err as Error).message,
      });
    } finally {
      op.finish();
    }
  };

  const runRenderJob = (adapterId: string, sourceFileId: string, idempotencyKey: string) =>
    apiClient.runRenderJob({
      adapterId,
      projectId: selectedProjectId,
      issuePlanId: activeIssuePlan?.planId ?? 'plan-demo-01',
      sourceFileId,
      idempotencyKey,
    });

  const generateProductionOutput = (layoutFileId: string, idempotencyKey: string) => {
    if (!activeIssuePlan) {
      return Promise.reject(new Error('Aktif sayı planı bulunamadı.'));
    }
    return apiClient.generateProductionOutput({
      projectId: selectedProjectId,
      planId: activeIssuePlan.planId,
      layoutFileId,
      idempotencyKey,
    });
  };

  const loadJobHistory = async (projectId: string) =>
    (await apiClient.listRenderJobs(projectId)).jobs;

  return {
    aiProposals,
    clearAiProposals,
    handleRequestAISuggestion,
    runRenderJob,
    generateProductionOutput,
    loadJobHistory,
  };
}
