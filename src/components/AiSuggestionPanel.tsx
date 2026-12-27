import React from 'react';
import { Sparkles } from 'lucide-react';
import type { AIArticleProposal, StructuredArticle } from '../../packages/contracts/src/index.ts';

interface AiSuggestionPanelProps {
  targetArticle?: StructuredArticle;
  targetProposal?: AIArticleProposal;
  isTargetLoading: boolean;
  targetError?: string;
  aiAvailable: boolean;
  onRequestAISuggestion: (articleId: string) => Promise<void>;
  onRequestOfflineSuggestion?: (articleId: string, fallbackReason?: string) => Promise<void>;
  onCancelAISuggestion?: (articleId: string) => void;
  onReviewArchetypes?: () => void;
}

export const AiSuggestionPanel: React.FC<AiSuggestionPanelProps> = ({
  targetArticle,
  targetProposal,
  isTargetLoading,
  targetError,
  aiAvailable,
  onRequestAISuggestion,
  onRequestOfflineSuggestion,
  onCancelAISuggestion,
  onReviewArchetypes,
}) => (
  <div className="p-3.5 bg-white border border-[#E7E2D8] rounded-md space-y-2.5 text-xs">
    <div className="flex items-center justify-between gap-2">
      <span className="font-semibold text-[#1C1917] flex items-center gap-1.5">
        <Sparkles className="w-3.5 h-3.5 text-[#9A3412]" />
        <span>
          {aiAvailable ? 'Yapay Zekâ Mizanpaj Eşleştirme' : 'Yerel Deterministik Eşleştirme'}
        </span>
      </span>
      <span className="font-mono text-[11px] text-[#625C56]">
        {aiAvailable ? 'Gemini Hazır' : 'Yerel Deterministik'}
      </span>
    </div>
    <p className="text-[#57534E]">
      {aiAvailable
        ? 'Yapay zekâ kaynak metni asla yeniden yazmaz; yalnızca açık onay ile yapısal özet üzerinden kayıtlı arketip adaylarını sıralar.'
        : 'GEMINI_API_KEY tanımlı değil; yerel deterministik sıralama hiçbir dış ağ çağrısı veya onay istemeden çalışır.'}
    </p>
    {targetArticle && (
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={isTargetLoading}
          onClick={() => void onRequestAISuggestion(targetArticle.articleId)}
          className="min-w-0 flex-1 px-3 py-1.5 text-left text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] disabled:opacity-60 rounded transition-colors whitespace-normal break-words"
        >
          {isTargetLoading
            ? 'Öneri hazırlanıyor…'
            : aiAvailable
              ? `"${targetArticle.title.slice(0, 32)}..." İçin Gemini Önerisi İste`
              : `"${targetArticle.title.slice(0, 32)}..." İçin Yerel Deterministik Öneri`}
        </button>
        {isTargetLoading && onCancelAISuggestion && (
          <button
            type="button"
            onClick={() => onCancelAISuggestion(targetArticle.articleId)}
            className="px-2.5 py-1.5 text-xs font-medium text-[#9A3412] bg-white border border-[#D6CEBE] hover:bg-[#F5F1E8] rounded transition-colors whitespace-nowrap shrink-0"
          >
            İptal Et
          </button>
        )}
      </div>
    )}

    {targetArticle && targetError && (
      <div className="p-2.5 bg-[#FBF9F5] border border-[#D6CEBE] rounded space-y-2">
        <p className="text-[#44403C]">{targetError}</p>
        {onRequestOfflineSuggestion && (
          <button
            type="button"
            disabled={isTargetLoading}
            onClick={() =>
              void onRequestOfflineSuggestion(
                targetArticle.articleId,
                'Gemini isteği başarısız oldu veya zaman aşımına uğradı',
              )
            }
            className="px-2.5 py-1 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors"
          >
            Yerel Deterministik Öneri Kullan
          </button>
        )}
      </div>
    )}

    {targetProposal && (
      targetProposal.matchStatus === 'no-match' ? (
        <div
          role="status"
          className="p-3 bg-[#F5F2EB] border border-[#D6CEBE] rounded space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <strong className="font-mono text-[#1C1917]">
              Belirsiz Eşleşme — Uygun Arketip Bulunamadı
            </strong>
            <span className="px-1.5 py-0.5 rounded bg-white border border-[#D6CEBE] font-mono text-[11px] text-[#44403C]">
              {targetProposal.source === 'gemini' ? 'Gemini' : 'Yerel Deterministik'}
            </span>
          </div>
          <p className="text-[#292524]">{targetProposal.rationale}</p>
          <button
            type="button"
            onClick={() => onReviewArchetypes?.()}
            className="px-2.5 py-1 text-xs font-medium text-[#1C1917] bg-white border border-[#D6CEBE] hover:bg-[#EBE6DF] rounded transition-colors"
          >
            Arketipleri Manuel İncele
          </button>
        </div>
      ) : (
        <div className="p-3 bg-[#F3EFE6] border border-[#D6CEBE] rounded space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1.5 font-mono">
            <span className="px-1.5 py-0.5 rounded bg-white border border-[#D6CEBE] text-[11px] text-[#44403C]">
              {targetProposal.source === 'gemini' ? 'Gemini' : 'Yerel Deterministik'}
            </span>
            <span className="text-[#1C1917]">
              {(targetProposal.confidence * 100).toFixed(0)}%
            </span>
          </div>
          <p className="text-[#292524]">{targetProposal.rationale}</p>
          <div className="font-mono text-[#57534E]">
            Adaylar: <strong>{targetProposal.recommendedArchetypeIds.join(', ')}</strong>
          </div>
        </div>
      )
    )}
  </div>
);
