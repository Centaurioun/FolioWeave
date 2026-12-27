import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import type { AIArticleProposal } from '../../packages/contracts/src/index.ts';
import {
  api,
  AISuggestionApiError,
  type AIDisclosureResponse,
  type HealthResponse,
} from '../lib/api.ts';
import type {
  AIConsentDraftState,
  AIErrorState,
  AINoMatchState,
} from '../components/AISuggestionPanel.tsx';
import type {
  NavSectionId,
  StatusBannerState,
  WorkspaceSessionController,
} from './useFolioWeaveWorkbench.ts';

export interface PendingIssuePlanArchetypeDraft {
  articleId: string;
  archetypeId: string;
}

export function useWorkbenchAISuggestions(params: {
  apiClient: typeof api;
  sessionController: WorkspaceSessionController;
  health: HealthResponse | null;
  setStatusBanner: Dispatch<SetStateAction<StatusBannerState | null>>;
  setActiveNav: Dispatch<SetStateAction<NavSectionId>>;
  requestNavigation: (destination: NavSectionId) => boolean;
}) {
  const {
    apiClient,
    sessionController,
    health,
    setStatusBanner,
    setActiveNav,
    requestNavigation,
  } = params;

  const [aiProposals, setAiProposals] = useState<Record<string, AIArticleProposal>>({});
  const [aiNoMatchByArticleId, setAiNoMatchByArticleId] = useState<Record<string, AINoMatchState>>({});
  const [aiErrorByArticleId, setAiErrorByArticleId] = useState<Record<string, AIErrorState>>({});
  const [aiConsentDraft, setAiConsentDraft] = useState<AIConsentDraftState | null>(null);
  const [cachedDisclosure, setCachedDisclosure] = useState<AIDisclosureResponse | null>(null);
  const [pendingIssuePlanArchetypeDrafts, setPendingIssuePlanArchetypeDrafts] = useState<PendingIssuePlanArchetypeDraft[]>([]);

  const resetAISuggestionState = useCallback(() => {
    setAiConsentDraft(null);
    setAiProposals({});
    setAiNoMatchByArticleId({});
    setAiErrorByArticleId({});
    setPendingIssuePlanArchetypeDrafts([]);
  }, []);

  const handleRequestAISuggestion = async (articleId: string) => {
    const op = sessionController.beginOperation({ trackBusy: false });
    setStatusBanner(null);
    setAiErrorByArticleId((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    if (cachedDisclosure) {
      setAiConsentDraft({
        articleId,
        disclosure: cachedDisclosure,
        isLoadingDisclosure: false,
        disclosureError: null,
      });
      op.finish();
      return;
    }
    setAiConsentDraft({
      articleId,
      disclosure: null,
      isLoadingDisclosure: true,
      disclosureError: null,
    });
    try {
      const disclosure = await apiClient.getAIDisclosure();
      setCachedDisclosure(disclosure);
      if (!op.isCurrent()) return;
      setAiConsentDraft((current) =>
        current && current.articleId === articleId
          ? {
              articleId,
              disclosure,
              isLoadingDisclosure: false,
              disclosureError: null,
            }
          : current
      );
    } catch {
      if (!op.isCurrent()) return;
      setAiConsentDraft((current) =>
        current && current.articleId === articleId
          ? {
              articleId,
              disclosure: null,
              isLoadingDisclosure: false,
              disclosureError: 'Sunucu gizlilik bildirimi yüklenemedi. Lütfen tekrar deneyin.',
            }
          : current
      );
    } finally {
      op.finish();
    }
  };

  const handleCancelAIConsent = useCallback(() => {
    setAiConsentDraft(null);
    setStatusBanner({
      type: 'info',
      text: 'Gemini isteği iptal edildi; hiçbir makale verisi gönderilmedi.',
    });
  }, [setStatusBanner]);

  const handleConfirmAIConsent = async (articleId: string) => {
    const disclosureVersion =
      aiConsentDraft?.disclosure?.disclosureVersion ??
      cachedDisclosure?.disclosureVersion ??
      'gemini-minimized-v1';
    const op = sessionController.beginOperation({ trackBusy: true });
    setStatusBanner(null);
    setAiErrorByArticleId((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    try {
      const { grant } = await apiClient.consentToAISuggestion({
        projectId: op.session.projectId,
        articleId,
        disclosureVersion,
      });
      if (!op.isCurrent()) return;
      const res = await apiClient.suggestArticleWithAI({
        projectId: op.session.projectId,
        articleId,
        grant,
      });
      if (!op.isCurrent()) return;
      setAiConsentDraft(null);
      if (res.outcome === 'no-match') {
        setAiProposals((prev) => {
          if (!(articleId in prev)) return prev;
          const next = { ...prev };
          delete next[articleId];
          return next;
        });
        setAiNoMatchByArticleId((prev) => ({
          ...prev,
          [articleId]: {
            articleId,
            code: 'AI_NO_MATCH',
            message: res.message,
          },
        }));
        setStatusBanner({
          type: 'info',
          text: res.message,
        });
        return;
      }
      setAiNoMatchByArticleId((prev) => {
        if (!(articleId in prev)) return prev;
        const next = { ...prev };
        delete next[articleId];
        return next;
      });
      setAiProposals((prev) => ({
        ...prev,
        [articleId]: res.proposal,
      }));
      setStatusBanner({
        type: 'success',
        text: `Gemini (${health?.aiProvider.configuredModel ?? 'yapay zekâ'}) makale için mizanpaj arketipi önerisini üretti. Onaylayıp taslağa aktarabilir veya reddedebilirsiniz.`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      setAiConsentDraft(null);
      const code = err instanceof AISuggestionApiError ? err.code : 'AI_PROVIDER_REQUEST_FAILED';
      const message = (err as Error).message || 'Yapay zekâ isteği tamamlanamadı.';
      setAiErrorByArticleId((prev) => ({
        ...prev,
        [articleId]: { code, message },
      }));
      setStatusBanner({
        type: 'info',
        text: message,
      });
    } finally {
      op.finish();
    }
  };

  const handleDismissAIProposal = useCallback((articleId: string) => {
    setAiProposals((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    setAiNoMatchByArticleId((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    setAiErrorByArticleId((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    setStatusBanner({
      type: 'info',
      text: 'Yapay zekâ önerisi oturum durumundan kaldırıldı.',
    });
  }, [setStatusBanner]);

  const handleAcceptAIProposal = useCallback(
    (articleId: string, archetypeId: string) => {
      setPendingIssuePlanArchetypeDrafts((prev) => [
        ...prev.filter((item) => item.articleId !== articleId),
        { articleId, archetypeId },
      ]);
      setAiProposals((prev) => {
        if (!(articleId in prev)) return prev;
        const next = { ...prev };
        delete next[articleId];
        return next;
      });
      setAiConsentDraft(null);
      setActiveNav('sayi-planlayici');
      setStatusBanner({
        type: 'success',
        text: `Arketip (${archetypeId}) Sayı Planlayıcı taslağına aktarıldı. Değişikliği kalıcı kılmak için planı kaydedin.`,
      });
    },
    [setActiveNav, setStatusBanner]
  );

  const handleConsumePendingAIProposalDrafts = useCallback(() => {
    setPendingIssuePlanArchetypeDrafts([]);
  }, []);

  const handleOpenManualReview = useCallback(() => {
    requestNavigation('sayi-planlayici');
  }, [requestNavigation]);

  return {
    aiProposals,
    aiNoMatchByArticleId,
    aiErrorByArticleId,
    aiConsentDraft,
    pendingIssuePlanArchetypeDrafts,
    resetAISuggestionState,
    handleRequestAISuggestion,
    handleCancelAIConsent,
    handleConfirmAIConsent,
    handleAcceptAIProposal,
    handleDismissAIProposal,
    handleConsumePendingAIProposalDrafts,
    handleOpenManualReview,
  };
}
