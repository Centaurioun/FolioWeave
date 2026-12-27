import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import type { PersistedAIProposalAuditRecord } from '../../packages/contracts/src/index.ts';
import {
  api,
  ApiRequestError,
  type HealthResponse,
  type WorkspaceSnapshot,
} from '../lib/api.ts';
import type { ActiveAIConsentState } from '../components/AIProposalPanel.tsx';
import type { NavSectionId, StatusBannerState, WorkspaceSessionController, WorkspaceSessionToken } from './useFolioWeaveWorkbench.ts';

export interface StagedAIProposalForPlanner {
  proposalId: string;
  articleId: string;
  archetypeId: string;
}

export interface UseAIProposalWorkbenchParams {
  apiClient: typeof api;
  selectedProjectId: string;
  activeSnapshot: WorkspaceSnapshot | null;
  health: HealthResponse | null;
  sessionController: WorkspaceSessionController;
  setSnapshot: Dispatch<SetStateAction<WorkspaceSnapshot | null>>;
  setStatusBanner: Dispatch<SetStateAction<StatusBannerState | null>>;
  refreshWorkspace: (projectId: string, session?: WorkspaceSessionToken) => Promise<unknown>;
  requestNavigation: (destination: NavSectionId) => boolean;
}

export function useAIProposalWorkbench({
  apiClient,
  selectedProjectId,
  activeSnapshot,
  health,
  sessionController,
  setSnapshot,
  setStatusBanner,
  refreshWorkspace,
  requestNavigation,
}: UseAIProposalWorkbenchParams) {
  const [activeAIConsent, setActiveAIConsent] = useState<ActiveAIConsentState | null>(null);
  const [aiNoMatchByArticleId, setAiNoMatchByArticleId] = useState<Record<string, string>>({});
  const [stagedAIProposal, setStagedAIProposal] = useState<StagedAIProposalForPlanner | null>(null);

  const aiProposalAuditLog: PersistedAIProposalAuditRecord[] =
    activeSnapshot?.aiProposalAuditLog ?? [];

  const resetAIProposalState = useCallback(() => {
    setActiveAIConsent(null);
    setAiNoMatchByArticleId({});
    setStagedAIProposal(null);
  }, []);

  const handleStartAIConsent = async (articleId: string) => {
    if (!selectedProjectId) return;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const preview = await apiClient.getAIPayloadPreview({
        projectId: op.session.projectId,
        articleId,
      });
      if (!op.isCurrent()) return;
      const article = activeSnapshot?.articles.find(
        (candidate) => candidate.articleId === articleId
      );
      setActiveAIConsent({
        articleId,
        articleTitle: article?.title ?? articleId,
        preview,
      });
      setAiNoMatchByArticleId((prev) => {
        if (!(articleId in prev)) return prev;
        const copy = { ...prev };
        delete copy[articleId];
        return copy;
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

  const handleCancelAIConsent = () => {
    setActiveAIConsent(null);
    setStatusBanner({
      type: 'info',
      text: 'Gemini isteği iptal edildi; hiçbir makale verisi gönderilmedi.',
    });
  };

  const handleConfirmAIConsent = async () => {
    if (!activeAIConsent || !selectedProjectId) return;
    const { articleId, preview } = activeAIConsent;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const { grant } = await apiClient.issueAIConsent({
        projectId: op.session.projectId,
        articleId,
        disclosureVersion: preview.disclosure.disclosureVersion,
      });
      if (!op.isCurrent()) return;
      const res = await apiClient.suggestArticleWithAI({
        projectId: op.session.projectId,
        articleId,
        grant,
      });
      if (!op.isCurrent()) return;
      setActiveAIConsent(null);
      if (res.aiProposalAuditLog) {
        setSnapshot((prev) =>
          prev && prev.project.projectId === op.session.projectId
            ? { ...prev, aiProposalAuditLog: res.aiProposalAuditLog }
            : prev
        );
      } else {
        await refreshWorkspace(op.session.projectId, op.session);
      }
      if (!op.isCurrent()) return;
      setAiNoMatchByArticleId((prev) => {
        if (!(articleId in prev)) return prev;
        const copy = { ...prev };
        delete copy[articleId];
        return copy;
      });
      setStatusBanner({
        type: 'success',
        text: `Gemini (${health?.aiProvider.configuredModel ?? 'sunucu'}) makale için mizanpaj arketipi önerisini üretti ve projects-v1 yerel günlüğüne kaydetti.`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      setActiveAIConsent(null);
      if (err instanceof ApiRequestError && err.code === 'AI_NO_MATCH') {
        setAiNoMatchByArticleId((prev) => ({
          ...prev,
          [articleId]: err.message,
        }));
        setStatusBanner({
          type: 'info',
          text: err.message,
        });
        return;
      }
      setStatusBanner({
        type: 'error',
        text: (err as Error).message,
      });
    } finally {
      op.finish();
    }
  };

  const handleAcceptAIProposal = async (proposalId: string, archetypeId: string) => {
    if (!selectedProjectId) return;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const res = await apiClient.recordAIProposalDecision(proposalId, {
        projectId: op.session.projectId,
        decision: 'accepted',
        appliedArchetypeId: archetypeId,
      });
      if (!op.isCurrent()) return;
      setSnapshot((prev) =>
        prev && prev.project.projectId === op.session.projectId
          ? { ...prev, aiProposalAuditLog: res.aiProposalAuditLog }
          : prev
      );
      setStagedAIProposal({
        proposalId: res.record.proposalId,
        articleId: res.record.articleId,
        archetypeId,
      });
      requestNavigation('sayi-planlayici');
      setStatusBanner({
        type: 'success',
        text: `AI önerisi (${archetypeId}) yerel denetim günlüğüne kabul edildi ve Sayı Planlayıcı taslağına aktarıldı. Kalıcı kayıt için planı kaydetmeyi unutmayın.`,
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

  const handleDismissAIProposal = async (proposalId: string) => {
    if (!selectedProjectId) return;
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    try {
      const res = await apiClient.recordAIProposalDecision(proposalId, {
        projectId: op.session.projectId,
        decision: 'dismissed',
      });
      if (!op.isCurrent()) return;
      setSnapshot((prev) =>
        prev && prev.project.projectId === op.session.projectId
          ? { ...prev, aiProposalAuditLog: res.aiProposalAuditLog }
          : prev
      );
      setStatusBanner({
        type: 'info',
        text: 'AI önerisi reddedildi ve karar projects-v1 yerel günlüğüne kaydedildi.',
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
    aiProposalAuditLog,
    activeAIConsent,
    aiNoMatchByArticleId,
    stagedAIProposal,
    clearStagedAIProposal: () => setStagedAIProposal(null),
    resetAIProposalState,
    handleStartAIConsent,
    handleConfirmAIConsent,
    handleCancelAIConsent,
    handleAcceptAIProposal,
    handleDismissAIProposal,
  };
}
