import React from 'react';
import { Sparkles } from 'lucide-react';
import type {
  AIArticleProposal,
  AISuggestionJob,
  AISuggestionJobMode,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';

interface LayoutAISuggestionNoticeProps {
  targetArticle?: StructuredArticle;
  targetJob?: AISuggestionJob;
  targetProposal?: AIArticleProposal;
  aiAvailable: boolean;
  onRequestAISuggestion: (articleId: string, mode?: AISuggestionJobMode) => Promise<void>;
  onCancelAISuggestion?: (articleId: string) => Promise<void>;
}

export const LayoutAISuggestionNotice: React.FC<LayoutAISuggestionNoticeProps> = ({
  targetArticle,
  targetJob,
  targetProposal,
  aiAvailable,
  onRequestAISuggestion,
  onCancelAISuggestion,
}) => {
  const isRunning = targetJob?.state === 'queued' || targetJob?.state === 'running';
  const isNoMatch = Boolean(
    targetProposal &&
      (targetProposal.matchStatus === 'no-match' || targetProposal.recommendedArchetypeIds.length === 0)
  );

  return (
    <div className="p-3.5 bg-white border border-[#E7E2D8] rounded-md space-y-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[#1C1917] flex items-center gap-1.5">
          <Sparkles className="w-3.5 h-3.5 text-[#9A3412]" />
          <span>Yapay Zekâ Mizanpaj Eşleştirme</span>
        </span>
        <span className="font-mono text-[11px] text-[#625C56]">
          {aiAvailable ? 'AI Hazır' : 'Çevrimdışı Deterministik'}
        </span>
      </div>
      <p className="text-[#57534E]">
        Yapay zekâ kaynak metni asla yeniden yazmaz; yalnızca yapısal özet üzerinden kayıtlı arketip adaylarını sıralar.
      </p>
      {targetArticle && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isRunning}
              onClick={() => void onRequestAISuggestion(targetArticle.articleId, aiAvailable ? 'gemini' : 'offline')}
              className="min-w-0 flex-1 px-3 py-1.5 text-left text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] disabled:opacity-50 rounded transition-colors whitespace-normal break-words"
            >
              {isRunning
                ? `Öneri işi çalışıyor (${targetJob.stage})...`
                : aiAvailable
                  ? `"${targetArticle.title.slice(0, 32)}..." İçin AI Önerisi İste`
                  : `"${targetArticle.title.slice(0, 32)}..." İçin Yerel Deterministik Öneri Al`}
            </button>
            {isRunning && onCancelAISuggestion && (
              <button
                type="button"
                onClick={() => void onCancelAISuggestion(targetArticle.articleId)}
                className="px-2.5 py-1.5 text-xs font-medium text-[#9A3412] border border-[#D6CEBE] bg-[#FBF9F5] hover:bg-[#F3EFE6] rounded whitespace-nowrap"
              >
                İptal Et
              </button>
            )}
          </div>
          {targetProposal && (
            isNoMatch ? (
              <div className="p-2.5 bg-[#FBF9F5] border border-[#D6CEBE] rounded space-y-1 text-[11px] text-[#44403C]">
                <div className="font-mono font-semibold text-[#1C1917]">
                  Eşleşme belirsiz (no-match) · {targetProposal.source ?? 'gemini'}
                </div>
                <p>{targetProposal.rationale}</p>
              </div>
            ) : (
              <div className="p-2.5 bg-[#F3EFE6] border border-[#D6CEBE] rounded space-y-1 text-[11px] text-[#292524]">
                <div className="font-mono font-semibold text-[#1C1917]">
                  Kaynak: {targetProposal.source ?? 'gemini'} · Güven: {(targetProposal.confidence * 100).toFixed(0)}%
                </div>
                <div className="font-mono text-[#57534E]">
                  Adaylar: {targetProposal.recommendedArchetypeIds.join(', ')}
                </div>
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
};
