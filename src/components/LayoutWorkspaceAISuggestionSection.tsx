import React, { useEffect, useMemo, useState } from 'react';
import { Sparkles } from 'lucide-react';
import type {
  AIArticleProposal,
  LayoutArchetype,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import {
  AISuggestionPanel,
  type AIConsentDraftState,
  type AIErrorState,
  type AINoMatchState,
} from './AISuggestionPanel.tsx';

export interface LayoutWorkspaceAISuggestionSectionProps {
  projectId: string;
  articles: StructuredArticle[];
  archetypes: LayoutArchetype[];
  supportedArticleId?: string;
  selectedArticleId?: string | null;
  onSelectArticle?: (articleId: string) => void;
  onRequestAISuggestion: (articleId: string) => Promise<void>;
  aiProposalsByArticleId: Record<string, AIArticleProposal>;
  aiNoMatchByArticleId: Record<string, AINoMatchState>;
  aiErrorByArticleId: Record<string, AIErrorState>;
  aiConsentDraft: AIConsentDraftState | null;
  onCancelAIConsent: () => void;
  onConfirmAIConsent: (articleId: string) => Promise<void>;
  onAcceptAIProposal: (articleId: string, archetypeId: string) => void;
  onDismissAIProposal: (articleId: string) => void;
  onOpenManualReview: () => void;
  aiAvailable: boolean;
  isBusy: boolean;
}

export const LayoutWorkspaceAISuggestionSection: React.FC<LayoutWorkspaceAISuggestionSectionProps> = ({
  projectId,
  articles,
  archetypes,
  supportedArticleId,
  selectedArticleId = null,
  onSelectArticle,
  onRequestAISuggestion,
  aiProposalsByArticleId,
  aiNoMatchByArticleId,
  aiErrorByArticleId,
  aiConsentDraft,
  onCancelAIConsent,
  onConfirmAIConsent,
  onAcceptAIProposal,
  onDismissAIProposal,
  onOpenManualReview,
  aiAvailable,
  isBusy,
}) => {
  const [localAiArticleId, setLocalAiArticleId] = useState<string>('');

  useEffect(() => {
    setLocalAiArticleId('');
  }, [projectId]);

  const activeAiArticle = useMemo(() => {
    const preferredId = localAiArticleId || supportedArticleId || selectedArticleId || '';
    return articles.find((candidate) => candidate.articleId === preferredId) ?? articles[0] ?? null;
  }, [articles, localAiArticleId, selectedArticleId, supportedArticleId]);

  return (
    <div className="p-3.5 bg-white border border-[#E7E2D8] rounded-md space-y-2.5 text-xs">
      <div className="flex items-center justify-between">
        <span className="font-semibold text-[#1C1917] flex items-center gap-1.5">
          <Sparkles className="w-3.5 h-3.5 text-[#9A3412]" />
          <span>Yapay Zekâ Mizanpaj Eşleştirme</span>
        </span>
        <span className="font-mono text-[11px] text-[#625C56]">
          {aiAvailable ? 'AI Hazır' : 'Anahtar Yok'}
        </span>
      </div>
      <p className="text-[#57534E]">
        Yapay zekâ kaynak metni asla yeniden yazmaz; yalnızca yapısal özet üzerinden kayıtlı arketip adaylarını sıralar.
      </p>
      {articles.length > 1 && activeAiArticle && (
        <label className="block space-y-1 text-[11px] text-[#57534E]">
          <span>Hedef Makale</span>
          <select
            aria-label="Yapay zekâ önerisi için hedef makale"
            value={activeAiArticle.articleId}
            onChange={(event) => {
              const nextId = event.target.value;
              setLocalAiArticleId(nextId);
              onSelectArticle?.(nextId);
            }}
            className="w-full min-w-0 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1.5 text-xs text-[#1C1917]"
          >
            {articles.map((art) => (
              <option key={art.articleId} value={art.articleId}>
                {art.title}
              </option>
            ))}
          </select>
        </label>
      )}
      {activeAiArticle && (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void onRequestAISuggestion(activeAiArticle.articleId)}
          className="min-w-0 w-full px-3 py-1.5 text-left text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors whitespace-normal break-words"
        >
          &quot;{activeAiArticle.title.slice(0, 48)}{activeAiArticle.title.length > 48 ? '...' : ''}&quot; İçin AI Önerisi İste
        </button>
      )}
      {activeAiArticle && (
        <AISuggestionPanel
          article={activeAiArticle}
          archetypes={archetypes}
          consentDraft={aiConsentDraft}
          proposal={aiProposalsByArticleId[activeAiArticle.articleId]}
          noMatch={aiNoMatchByArticleId[activeAiArticle.articleId]}
          errorState={aiErrorByArticleId[activeAiArticle.articleId]}
          isBusy={isBusy}
          onCancelConsent={onCancelAIConsent}
          onConfirmConsent={onConfirmAIConsent}
          onAcceptProposal={onAcceptAIProposal}
          onDismissProposal={onDismissAIProposal}
          onOpenManualReview={onOpenManualReview}
          compact
        />
      )}
    </div>
  );
};
