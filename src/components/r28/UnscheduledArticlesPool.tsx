import React from 'react';
import { Plus } from 'lucide-react';
import type { ArticleSummary, StructuredArticle } from '../../../packages/contracts/src/index.ts';

export interface UnscheduledArticlesPoolProps {
  unscheduledArticles: readonly (StructuredArticle | ArticleSummary)[];
  onAddArticleToPlan: (article: StructuredArticle | ArticleSummary) => void;
}

export const UnscheduledArticlesPool: React.FC<UnscheduledArticlesPoolProps> = ({
  unscheduledArticles,
  onAddArticleToPlan,
}) => {
  return (
    <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-4 space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
          Plana Eklenebilecek Yazmalar ({unscheduledArticles.length})
        </h3>
        <span className="text-xs text-[#625C56]">
          İçerik Kütüphanesindeki ayrıştırılmış DOCX makaleleri
        </span>
      </div>

      {unscheduledArticles.length === 0 ? (
        <p className="text-xs text-[#625C56]">
          Kütüphanedeki tüm makaleler şu anda sayı planına eklenmiş durumda. Yeni bir DOCX yükleyerek plana dahil edebilirsiniz.
        </p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {unscheduledArticles.map((art) => (
            <div
              key={art.articleId}
              className="p-3 bg-white border border-[#E7E2D8] rounded-md flex items-center justify-between gap-3"
            >
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[#1C1917] truncate">{art.title}</div>
                <div className="text-[11px] text-[#625C56] font-mono tabular-nums">
                  {art.editorialType} · {art.lossAccounting.totalWordsExtracted} kelime
                </div>
              </div>
              <button
                type="button"
                onClick={() => onAddArticleToPlan(art)}
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-[#1C1917] hover:bg-[#292524] rounded whitespace-nowrap shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Plana Ekle</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
