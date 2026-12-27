import { useCallback, useRef, useState } from 'react';
import type { AIArticleProposal } from '../../packages/contracts/src/index.ts';
import type { api, HealthResponse } from '../lib/api.ts';

interface StatusBannerMessage {
  type: 'success' | 'error' | 'info';
  text: string;
}

interface WorkspaceOperationHandle {
  session: { projectId: string };
  isCurrent: () => boolean;
  finish: () => void;
}

interface WorkspaceOperationStarter {
  beginOperation: (options?: { trackBusy?: boolean }) => WorkspaceOperationHandle;
}

export function useAiArticleSuggestions(params: {
  apiClient: typeof api;
  health: HealthResponse | null;
  sessionController: WorkspaceOperationStarter;
  setStatusBanner: (banner: StatusBannerMessage | null) => void;
}) {
  const { apiClient, health, sessionController, setStatusBanner } = params;
  const [aiProposals, setAiProposals] = useState<Record<string, AIArticleProposal>>({});
  const [aiLoadingByArticleId, setAiLoadingByArticleId] = useState<Record<string, boolean>>({});
  const [aiErrorByArticleId, setAiErrorByArticleId] = useState<Record<string, string>>({});
  const aiAbortControllersRef = useRef<Map<string, AbortController>>(new Map());

  const resetAiSuggestions = useCallback(() => {
    for (const controller of aiAbortControllersRef.current.values()) {
      controller.abort();
    }
    aiAbortControllersRef.current.clear();
    setAiProposals({});
    setAiLoadingByArticleId({});
    setAiErrorByArticleId({});
  }, []);

  const handleCancelAISuggestion = useCallback((articleId: string) => {
    const controller = aiAbortControllersRef.current.get(articleId);
    if (controller) {
      controller.abort();
      aiAbortControllersRef.current.delete(articleId);
    }
    setAiLoadingByArticleId((prev) => {
      if (!prev[articleId]) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
  }, []);

  const handleRequestOfflineSuggestion = async (articleId: string, fallbackReason?: string) => {
    const op = sessionController.beginOperation({ trackBusy: false });
    aiAbortControllersRef.current.get(articleId)?.abort();
    const controller = new AbortController();
    aiAbortControllersRef.current.set(articleId, controller);
    setAiLoadingByArticleId((prev) => ({ ...prev, [articleId]: true }));
    setAiErrorByArticleId((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    setStatusBanner(null);

    try {
      const res = await apiClient.suggestArticleOffline(
        {
          projectId: op.session.projectId,
          articleId,
          ...(fallbackReason ? { fallbackReason } : {}),
        },
        { signal: controller.signal },
      );
      if (!op.isCurrent()) return;
      setAiProposals((prev) => ({
        ...prev,
        [articleId]: res.proposal,
      }));
      setStatusBanner({
        type: res.proposal.matchStatus === 'matched' ? 'success' : 'info',
        text:
          res.proposal.matchStatus === 'matched'
            ? 'Yerel deterministik sıralama makale için mizanpaj arketipi adaylarını üretti (dış ağ çağrısı yapılmadı).'
            : 'Yerel deterministik inceleme uygun bir arketip eşleşmesi bulamadı; tasarımcı incelemesi gerekir.',
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      const code = (err as Error).message;
      if (code === 'AI_REQUEST_CANCELLED') {
        setStatusBanner({
          type: 'info',
          text: 'Yerel deterministik öneri isteği iptal edildi.',
        });
        return;
      }
      const message =
        code === 'AI_REQUEST_TIMEOUT'
          ? 'Yerel deterministik öneri isteği zaman aşımına uğradı.'
          : code;
      setAiErrorByArticleId((prev) => ({ ...prev, [articleId]: message }));
      setStatusBanner({
        type: 'info',
        text: message,
      });
    } finally {
      if (aiAbortControllersRef.current.get(articleId) === controller) {
        aiAbortControllersRef.current.delete(articleId);
      }
      setAiLoadingByArticleId((prev) => {
        if (!prev[articleId]) return prev;
        const next = { ...prev };
        delete next[articleId];
        return next;
      });
      op.finish();
    }
  };

  const handleRequestAISuggestion = async (articleId: string) => {
    if (!health?.aiProvider.available) {
      await handleRequestOfflineSuggestion(articleId, 'GEMINI_API_KEY yapılandırılmamış');
      return;
    }

    const op = sessionController.beginOperation({ trackBusy: false });
    aiAbortControllersRef.current.get(articleId)?.abort();
    const controller = new AbortController();
    aiAbortControllersRef.current.set(articleId, controller);
    setAiLoadingByArticleId((prev) => ({ ...prev, [articleId]: true }));
    setAiErrorByArticleId((prev) => {
      if (!(articleId in prev)) return prev;
      const next = { ...prev };
      delete next[articleId];
      return next;
    });
    setStatusBanner(null);

    try {
      const { grant } = await apiClient.consentToAISuggestion({
        projectId: op.session.projectId,
        articleId,
      });
      if (!op.isCurrent() || controller.signal.aborted) return;
      const res = await apiClient.suggestArticleWithAI(
        {
          projectId: op.session.projectId,
          articleId,
          grant,
        },
        { signal: controller.signal },
      );
      if (!op.isCurrent()) return;
      setAiProposals((prev) => ({
        ...prev,
        [articleId]: res.proposal,
      }));
      setStatusBanner({
        type: res.proposal.matchStatus === 'matched' ? 'success' : 'info',
        text:
          res.proposal.matchStatus === 'matched'
            ? `Gemini (${health?.aiProvider.configuredModel}) makale için mizanpaj arketipi önerisini üretti.`
            : `Gemini (${health?.aiProvider.configuredModel}) uygun bir arketip eşleşmesi bulamadı; tasarımcı incelemesi gerekir.`,
      });
    } catch (err) {
      if (!op.isCurrent()) return;
      const code = (err as Error).message;
      if (code === 'AI_CONSENT_CANCELLED') {
        setStatusBanner({
          type: 'info',
          text: 'Gemini isteği iptal edildi; hiçbir makale verisi gönderilmedi.',
        });
        return;
      }
      if (code === 'AI_REQUEST_CANCELLED') {
        setStatusBanner({
          type: 'info',
          text: 'Gemini öneri isteği iptal edildi.',
        });
        return;
      }
      const message =
        code === 'AI_REQUEST_TIMEOUT'
          ? 'Gemini isteği zaman aşımına uğradı. İsterseniz tek tıkla yerel deterministik öneriyi kullanabilirsiniz.'
          : code === 'AI_PROVIDER_UNAVAILABLE'
            ? 'Gemini sağlayıcısı kullanılamıyor. İsterseniz yerel deterministik öneriyi kullanabilirsiniz.'
            : 'Gemini isteği tamamlanamadı. İsterseniz tek tıkla yerel deterministik öneriyi kullanabilirsiniz.';
      setAiErrorByArticleId((prev) => ({ ...prev, [articleId]: message }));
      setStatusBanner({
        type: 'info',
        text: message,
      });
    } finally {
      if (aiAbortControllersRef.current.get(articleId) === controller) {
        aiAbortControllersRef.current.delete(articleId);
      }
      setAiLoadingByArticleId((prev) => {
        if (!prev[articleId]) return prev;
        const next = { ...prev };
        delete next[articleId];
        return next;
      });
      op.finish();
    }
  };

  return {
    aiProposals,
    aiLoadingByArticleId,
    aiErrorByArticleId,
    resetAiSuggestions,
    handleRequestAISuggestion,
    handleRequestOfflineSuggestion,
    handleCancelAISuggestion,
  };
}
