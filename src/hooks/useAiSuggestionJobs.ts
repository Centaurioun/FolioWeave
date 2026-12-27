import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AIArticleProposal,
  AISuggestionJob,
  AISuggestionJobMode,
} from '../../packages/contracts/src/index.ts';
import type { api, HealthResponse } from '../lib/api.ts';

interface StatusBannerMessage {
  type: 'info' | 'error' | 'success';
  text: string;
}

interface SuggestionSessionOperation {
  session: { projectId: string };
  isCurrent: () => boolean;
  finish: () => void;
}

interface SuggestionSessionController {
  beginOperation: (options?: { trackBusy?: boolean }) => SuggestionSessionOperation;
}

interface UseAiSuggestionJobsParams {
  apiClient: typeof api;
  selectedProjectId: string;
  health: HealthResponse | null;
  sessionController: SuggestionSessionController;
  setStatusBanner: (banner: StatusBannerMessage | null) => void;
}

interface PollerEntry {
  controller: AbortController;
  timerId: ReturnType<typeof setTimeout> | null;
  jobId?: string;
  projectId: string;
}

export function useAiSuggestionJobs({
  apiClient,
  selectedProjectId,
  health,
  sessionController,
  setStatusBanner,
}: UseAiSuggestionJobsParams) {
  const [aiProposals, setAiProposals] = useState<Record<string, AIArticleProposal>>({});
  const [aiJobsByArticleId, setAiJobsByArticleId] = useState<Record<string, AISuggestionJob>>({});
  const aiJobPollersRef = useRef<Map<string, PollerEntry>>(new Map());

  const abortAiJobPoller = useCallback(
    (articleId: string, cancelOnServer: boolean) => {
      const entry = aiJobPollersRef.current.get(articleId);
      if (!entry) return;
      aiJobPollersRef.current.delete(articleId);
      if (entry.timerId !== null) {
        clearTimeout(entry.timerId);
      }
      entry.controller.abort();
      if (cancelOnServer && entry.jobId) {
        void apiClient.cancelAISuggestionJob(entry.jobId, entry.projectId).catch(() => undefined);
      }
    },
    [apiClient],
  );

  const abortAllAiJobPollers = useCallback(
    (cancelOnServer: boolean) => {
      for (const articleId of Array.from(aiJobPollersRef.current.keys())) {
        abortAiJobPoller(articleId, cancelOnServer);
      }
    },
    [abortAiJobPoller],
  );

  useEffect(
    () => () => {
      abortAllAiJobPollers(true);
    },
    [abortAllAiJobPollers],
  );

  const resetAiSuggestions = useCallback(() => {
    abortAllAiJobPollers(true);
    setAiProposals({});
    setAiJobsByArticleId({});
  }, [abortAllAiJobPollers]);

  const applyCompletedAISuggestionJob = useCallback(
    (articleId: string, job: AISuggestionJob) => {
      setAiJobsByArticleId((prev) => ({ ...prev, [articleId]: job }));
      if (job.proposal) {
        setAiProposals((prev) => ({
          ...prev,
          [articleId]: job.proposal!,
        }));
      }
      if (job.state === 'completed') {
        const isNoMatch =
          job.proposal?.matchStatus === 'no-match' || (job.proposal?.recommendedArchetypeIds.length ?? 0) === 0;
        setStatusBanner({
          type: isNoMatch ? 'info' : 'success',
          text: isNoMatch
            ? `Gemini (${health?.aiProvider.configuredModel ?? 'yapay zekâ'}) güvenilir bir arketip eşleşmesi bulamadı; tasarımcı incelemesi gerekir.`
            : `Gemini (${health?.aiProvider.configuredModel ?? 'yapay zekâ'}) makale için mizanpaj arketipi önerisini üretti.`,
        });
      } else if (job.state === 'completed-fallback') {
        setStatusBanner({
          type: 'info',
          text:
            job.fallbackReason === 'timeout'
              ? 'Gemini zaman aşımına uğradı; yerel deterministik arketip sıralaması (deterministic-offline) uygulandı.'
              : 'Yerel deterministik arketip önerisi (deterministic-offline) ağ çağrısı yapılmadan oluşturuldu.',
        });
      } else if (job.state === 'cancelled') {
        setStatusBanner({
          type: 'info',
          text: 'Yapay zekâ öneri işi iptal edildi.',
        });
      } else if (job.state === 'failed') {
        setStatusBanner({
          type: 'info',
          text: 'Yapay zekâ öneri işi tamamlanamadı. Yerel deterministik öneri ile devam edebilirsiniz.',
        });
      }
    },
    [health?.aiProvider.configuredModel, setStatusBanner],
  );

  const handleCancelAISuggestion = useCallback(
    async (articleId: string) => {
      const existingEntry = aiJobPollersRef.current.get(articleId);
      const currentJob = aiJobsByArticleId[articleId];
      const jobId = existingEntry?.jobId ?? currentJob?.jobId;
      const projectId = existingEntry?.projectId ?? currentJob?.projectId ?? selectedProjectId;

      abortAiJobPoller(articleId, false);
      if (!jobId || !projectId) return;

      try {
        const res = await apiClient.cancelAISuggestionJob(jobId, projectId);
        applyCompletedAISuggestionJob(articleId, res.job);
      } catch {
        setStatusBanner({
          type: 'info',
          text: 'Öneri işi iptal edildi.',
        });
      }
    },
    [abortAiJobPoller, aiJobsByArticleId, apiClient, applyCompletedAISuggestionJob, selectedProjectId, setStatusBanner],
  );

  const handleRequestAISuggestion = async (
    articleId: string,
    requestedMode?: AISuggestionJobMode,
  ) => {
    const op = sessionController.beginOperation({ trackBusy: false });
    const targetProjectId = op.session.projectId;
    abortAiJobPoller(articleId, true);

    const controller = new AbortController();
    const pollerEntry: PollerEntry = {
      controller,
      timerId: null,
      projectId: targetProjectId,
    };
    aiJobPollersRef.current.set(articleId, pollerEntry);

    setStatusBanner(null);
    const effectiveMode: AISuggestionJobMode = requestedMode ?? (health?.aiProvider.available ? 'gemini' : 'offline');

    try {
      let grant: string | undefined;
      if (effectiveMode === 'gemini') {
        const consent = await apiClient.consentToAISuggestion(
          {
            projectId: targetProjectId,
            articleId,
          },
          controller.signal,
        );
        if (!op.isCurrent() || controller.signal.aborted) return;
        grant = consent.grant;
      }

      const { job: initialJob } = await apiClient.createAISuggestionJob(
        {
          projectId: targetProjectId,
          articleId,
          mode: effectiveMode,
          ...(grant ? { grant } : {}),
          allowFallback: true,
        },
        controller.signal,
      );
      if (!op.isCurrent() || controller.signal.aborted) return;

      pollerEntry.jobId = initialJob.jobId;
      const isTerminal = (state: AISuggestionJob['state']) =>
        state === 'completed' ||
        state === 'completed-fallback' ||
        state === 'cancelled' ||
        state === 'failed';

      if (isTerminal(initialJob.state)) {
        aiJobPollersRef.current.delete(articleId);
        applyCompletedAISuggestionJob(articleId, initialJob);
        return;
      }

      setAiJobsByArticleId((prev) => ({ ...prev, [articleId]: initialJob }));

      const poll = async () => {
        if (!op.isCurrent() || controller.signal.aborted) return;
        try {
          const { job } = await apiClient.getAISuggestionJob(
            initialJob.jobId,
            targetProjectId,
            controller.signal,
          );
          if (!op.isCurrent() || controller.signal.aborted) return;

          if (isTerminal(job.state)) {
            aiJobPollersRef.current.delete(articleId);
            applyCompletedAISuggestionJob(articleId, job);
            return;
          }

          setAiJobsByArticleId((prev) => ({ ...prev, [articleId]: job }));
          pollerEntry.timerId = setTimeout(() => {
            void poll();
          }, 250);
        } catch (pollErr) {
          if (!op.isCurrent() || controller.signal.aborted) return;
          aiJobPollersRef.current.delete(articleId);
          setStatusBanner({
            type: 'info',
            text: (pollErr as Error).message,
          });
        }
      };

      pollerEntry.timerId = setTimeout(() => {
        void poll();
      }, 250);
    } catch (err) {
      aiJobPollersRef.current.delete(articleId);
      if (!op.isCurrent() || controller.signal.aborted) return;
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

  return {
    aiProposals,
    aiJobsByArticleId,
    resetAiSuggestions,
    handleRequestAISuggestion,
    handleCancelAISuggestion,
  };
}
