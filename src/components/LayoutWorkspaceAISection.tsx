import React, { useMemo } from 'react';
import { Sparkles } from 'lucide-react';
import type {
  PersistedAIProposalAuditRecord,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import { AIProposalPanel, type ActiveAIConsentState } from './AIProposalPanel.tsx';

export interface LayoutWorkspaceAISectionProps {
  articles: StructuredArticle[];
  selectedArticleId?: string | null;
  supportedArticleId?: string | null;
  onSelectArticle?: (articleId: string) => void;
  onStartAIConsent: (articleId: string) => Promise<void>;
  onConfirmAIConsent: () => Promise<void>;
  onCancelAIConsent: () => void;
  onAcceptAIProposal: (proposalId: string, archetypeId: string) => Promise<void>;
  onDismissAIProposal: (proposalId: string) => Promise<void>;
  aiProposalAuditLog: PersistedAIProposalAuditRecord[];
  activeAIConsent: ActiveAIConsentState | null;
  aiNoMatchByArticleId: Record<string, string>;
  aiAvailable: boolean;
  isBusy: boolean;
}

export const LayoutWorkspaceAISection: React.FC<LayoutWorkspaceAISectionProps> = ({
  articles,
  selectedArticleId,
  supportedArticleId,
  onSelectArticle,
  onStartAIConsent,
  onConfirmAIConsent,
  onCancelAIConsent,
  onAcceptAIProposal,
  onDismissAIProposal,
  aiProposalAuditLog,
  activeAIConsent,
  aiNoMatchByArticleId,
  aiAvailable,
  isBusy,
}) => {
  const activeAIArticle = useMemo(() => {
    const preferredId = supportedArticleId ?? selectedArticleId ?? null;
    if (preferredId) {
      const matched = articles.find((candidate) => candidate.articleId === preferredId);
      if (matched) return matched;
    }
    return articles[0] ?? null;
  }, [articles, selectedArticleId, supportedArticleId]);

  return (
    <div className="p-3.5 bg-white border border-[#E7E2D8] rounded-md space-y-3 text-xs">
      <div className="flex items-center justify-between gap-2">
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
      {articles.length > 0 && activeAIArticle && (
        <div className="space-y-2">
          <label className="block text-[11px] font-medium text-[#57534E]">
            Hedef Makale ({supportedArticleId === activeAIArticle.articleId ? 'Aktif Seçimle Eşleşti' : 'Seçili Yazma'})
            <select
              aria-label="Yapay zekâ önerisi için hedef makale"
              value={activeAIArticle.articleId}
              onChange={(e) => onSelectArticle?.(e.target.value)}
              className="mt-1 w-full rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs text-[#1C1917]"
            >
              {articles.map((art) => (
                <option key={art.articleId} value={art.articleId}>
                  {art.title} ({art.articleId})
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void onStartAIConsent(activeAIArticle.articleId)}
            className="min-w-0 w-full px-3 py-1.5 text-left text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors whitespace-normal break-words"
          >
            &quot;{activeAIArticle.title.slice(0, 40)}{activeAIArticle.title.length > 40 ? '...' : ''}&quot; İçin AI Önerisi İste
          </button>
          <AIProposalPanel
            article={activeAIArticle}
            records={aiProposalAuditLog}
            activeConsent={activeAIConsent}
            noMatchMessage={aiNoMatchByArticleId[activeAIArticle.articleId] ?? null}
            aiAvailable={aiAvailable}
            isBusy={isBusy}
            compact
            onStartConsent={onStartAIConsent}
            onConfirmConsent={onConfirmAIConsent}
            onCancelConsent={onCancelAIConsent}
            onAcceptProposal={onAcceptAIProposal}
            onDismissProposal={onDismissAIProposal}
          />
        </div>
      )}
    </div>
  );
};
