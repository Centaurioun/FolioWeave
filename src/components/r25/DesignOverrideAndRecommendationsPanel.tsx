import React from 'react';
import type {
  DesignProfile,
  ProvenanceRichLayoutArchetype,
  StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import type { ArchetypeRecommendation } from '../../../packages/issue-planner/src/index.ts';
import type {
  EditorialOverrideTraceDto,
  ProjectDesignDnaSummaryDto,
} from '../../lib/api.ts';

export interface ArticleArchetypeRecommendationGroup {
  article: StructuredArticle;
  options: ArchetypeRecommendation[];
}

export interface DesignOverrideAndRecommendationsPanelProps {
  designProfile: DesignProfile;
  designDna?: ProjectDesignDnaSummaryDto;
  articles: StructuredArticle[];
  selectedEraId: string;
  canMutateSelectedEra: boolean;
  approvedSameEraArchetypes: readonly ProvenanceRichLayoutArchetype[];
  overrideTraces: readonly EditorialOverrideTraceDto[];
  selectedArticleId: string;
  selectedOverrideArchetypeId: string;
  overrideReason: string;
  overrideFeedback: string | null;
  overrideError: string | null;
  recommendations: readonly ArticleArchetypeRecommendationGroup[];
  onSelectArticleId: (articleId: string) => void;
  onSelectOverrideArchetypeId: (archetypeId: string) => void;
  onOverrideReasonChange: (reason: string) => void;
  onOverrideSubmit: (event: React.FormEvent) => Promise<void>;
}

export const DesignOverrideAndRecommendationsPanel: React.FC<
  DesignOverrideAndRecommendationsPanelProps
> = ({
  designProfile,
  designDna,
  articles,
  selectedEraId,
  canMutateSelectedEra,
  approvedSameEraArchetypes,
  overrideTraces,
  selectedArticleId,
  selectedOverrideArchetypeId,
  overrideReason,
  overrideFeedback,
  overrideError,
  recommendations,
  onSelectArticleId,
  onSelectOverrideArchetypeId,
  onOverrideReasonChange,
  onOverrideSubmit,
}) => (
  <section
    aria-labelledby="arketip-onerileri-baslik"
    className="bg-white border border-[#E7E2D8] rounded-lg p-6 space-y-5"
  >
    <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#E7E2D8]">
      <div>
        <h2
          id="arketip-onerileri-baslik"
          className="text-lg font-serif-editorial font-semibold text-[#1C1917]"
        >
          Makale İçin Arketip Önerileri
        </h2>
        <p className="text-xs text-[#57534E] mt-0.5">
          Editoryal Değişiklik Kaydı — Seçili makale şablonu için aynı dönemden alternatif mizanpaj önerisi
        </p>
      </div>
      <span className="font-mono text-[11px] text-[#57534E]">
        {designDna
          ? designDna.chainVerification.valid
            ? `Proje kayıt zinciri doğrulandı (${designDna.chainVerification.count})`
            : 'Proje kayıt zinciri doğrulanamadı'
          : 'Açık Kayıt'}
      </span>
    </div>

    {/* Inline Editorial Override Form */}
    {!designProfile.isSampleData && (
      <form onSubmit={onOverrideSubmit} className="space-y-3">
        {articles.length > 0 && (
          <div>
            <label
              htmlFor="override-article-select"
              className="block text-xs font-medium text-[#1C1917] mb-1"
            >
              Hedef Makale
            </label>
            <select
              id="override-article-select"
              value={selectedArticleId}
              onChange={(e) => onSelectArticleId(e.target.value)}
              className="w-full sm:w-auto min-w-[260px] bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
            >
              {articles.map((article) => (
                <option key={article.articleId} value={article.articleId}>
                  {article.title}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
          <div className="lg:col-span-4">
            <label
              htmlFor="replacement-archetype"
              className="block text-xs font-medium text-[#1C1917] mb-1"
            >
              Yerine Önerilen Arketip
            </label>
            <select
              id="replacement-archetype"
              value={selectedOverrideArchetypeId}
              onChange={(e) => onSelectOverrideArchetypeId(e.target.value)}
              disabled={approvedSameEraArchetypes.length === 0 || !canMutateSelectedEra}
              className="w-full bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs text-[#1C1917] disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
            >
              {approvedSameEraArchetypes.length === 0 ? (
                <option value="">Önce aynı dönemden bir arketip onaylayın</option>
              ) : (
                approvedSameEraArchetypes.map((arch) => (
                  <option key={arch.archetypeId} value={arch.archetypeId}>
                    {arch.label}
                  </option>
                ))
              )}
            </select>
          </div>
          <div className="lg:col-span-6">
            <label
              htmlFor="editorial-rationale"
              className="block text-xs font-medium text-[#1C1917] mb-1"
            >
              Editoryal Gerekçe
            </label>
            <input
              id="editorial-rationale"
              type="text"
              value={overrideReason}
              onChange={(e) => onOverrideReasonChange(e.target.value)}
              placeholder="Örn: Mimari çizimlerin tam genişlikte okunabilmesi için sütun birleştirme"
              className="w-full bg-white border border-[#E7E2D8] rounded-md px-3 py-2 text-xs text-[#1C1917] placeholder:text-[#78716C] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
            />
          </div>
          <div className="lg:col-span-2">
            <button
              type="submit"
              disabled={!canMutateSelectedEra || approvedSameEraArchetypes.length === 0}
              className="w-full bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-medium px-4 py-2 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
            >
              Değişikliği Kaydet
            </button>
          </div>
        </div>

        {overrideFeedback && (
          <p role="status" className="text-xs text-[#00696A] font-medium">
            {overrideFeedback}
          </p>
        )}
        {overrideError && (
          <p role="alert" className="text-xs text-[#991B1B] font-medium">
            {overrideError}
          </p>
        )}
      </form>
    )}

    {designDna && (
      <EraOverrideHistory traces={overrideTraces} selectedEraId={selectedEraId} />
    )}

    {/* Article Structural Recommendations */}
    <div className="space-y-2 pt-3 border-t border-[#E7E2D8]">
      <h3 className="text-xs font-semibold text-[#1C1917]">
        Makale Bazlı Yapısal Sıralama ({articles.length})
      </h3>
      {articles.length === 0 ? (
        <p className="p-3 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs text-[#57534E]">
          Öneri oluşturmak için bu projede ayrıştırılmış DOCX makalesi gerekir.
        </p>
      ) : !designProfile.isSampleData && approvedSameEraArchetypes.length === 0 ? (
        <p className="p-3 bg-[#FFF7ED] border border-[#FDBA74] rounded-md text-xs text-[#7C2D12]">
          Seçili dönem (<code className="font-mono">{selectedEraId}</code>) için henüz onaylanmış arketip
          bulunmuyor. Makale önerilerinin sıralanabilmesi için yukarıdaki listeden bu döneme ait en az bir
          arketipi onaylayın.
        </p>
      ) : (
        recommendations.map(({ article, options }) => (
          <article
            key={article.articleId}
            className="p-3 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-2"
          >
            <h4 className="font-semibold text-xs text-[#1C1917]">{article.title}</h4>
            {options.length === 0 ? (
              <p className="text-xs text-[#57534E]">
                Kaynak kanıtı bulunan arketip yok; öneri üretilemedi.
              </p>
            ) : (
              options.map((option) => (
                <div
                  key={option.archetypeId}
                  className="p-2.5 bg-white border border-[#E7E2D8] rounded text-xs space-y-1"
                >
                  <div className="flex items-center justify-between gap-3">
                    <strong className="text-[#1C1917]">{option.label}</strong>
                    <span className="font-mono text-[#9A3412]">
                      Yapısal puan {option.score} · inceleme gerekli
                    </span>
                  </div>
                  <p className="text-[#57534E]">{option.rationale}</p>
                  <details className="font-mono text-[11px] text-[#625C56]">
                    <summary>Kaynak ayrıntıları</summary>{' '}
                    {option.sourceEvidence
                      .map((ref) => `${ref.issueId}, s.${ref.pageIndex} (${ref.sourceFileHash.slice(0, 12)}…)`)
                      .join(' · ')}
                  </details>
                </div>
              ))
            )}
          </article>
        ))
      )}
    </div>
  </section>
);

const EraOverrideHistory = React.memo(function EraOverrideHistory({
  traces,
  selectedEraId,
}: {
  traces: readonly EditorialOverrideTraceDto[];
  selectedEraId: string;
}) {
  const visibleTraces = traces.filter(
    (trace) => trace.targetDesignEraId === selectedEraId && trace.selectedDesignEraId === selectedEraId,
  );
  if (!visibleTraces.length) return null;
  return (
    <div className="space-y-2 pt-3 border-t border-[#E7E2D8]">
      <h3 className="text-xs font-semibold text-[#1C1917]">
        Seçili dönemdeki değişiklikler ({visibleTraces.length})
      </h3>
      <div className="space-y-2">
        {visibleTraces.map((trace) => (
          <div
            key={trace.traceId}
            className="p-3 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2"
          >
            <div className="space-y-0.5">
              <div className="font-medium text-[#1C1917]">
                Seçilen Arketip: <code className="font-mono">{trace.selectedArchetypeId}</code>{' '}
                <span className="text-[#57534E]">({trace.selectedDesignEraId})</span>
              </div>
              <p className="text-[#57534E]">{trace.reason}</p>
            </div>
            <details className="text-[11px] text-[#625C56] shrink-0">
              <summary>Kayıt ayrıntıları</summary>
              <code className="break-all">{trace.auditSha256}</code>
            </details>
          </div>
        ))}
      </div>
    </div>
  );
});
