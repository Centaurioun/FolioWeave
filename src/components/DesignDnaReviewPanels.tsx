import React from 'react';
import type { ProjectDesignDnaSummaryDto } from '../lib/api.ts';
import type {
  DesignProfile,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { ArchetypeRecommendation } from '../../packages/issue-planner/src/index.ts';

export function formatReviewBadge(status: string): { label: string; className: string } {
  if (status === 'approved' || status === 'verified') {
    return {
      label: 'Onaylandı',
      className: 'bg-[#E6F4F1] text-[#004F51] border border-[#99D5CF]',
    };
  }
  if (status === 'rejected') {
    return {
      label: 'Reddedildi',
      className: 'bg-[#FEE2E2] text-[#991B1B] border border-[#FCA5A5]',
    };
  }
  if (status === 'sample-only' || status === 'sample') {
    return {
      label: 'Örnek Veri',
      className: 'bg-[#F5EFE6] text-[#57534E] border border-[#E7E2D8]',
    };
  }
  return {
    label: 'İnceleme Bekliyor',
    className: 'bg-[#FFEDD5] text-[#9A3412] border border-[#FDBA74]',
  };
}

export interface DesignDnaRuleReviewPayload {
  decision: 'approved' | 'rejected';
  actorId: string;
  reason: string;
  expectedEraId?: string;
  expectedStateVersion: number;
}

export const DesignDnaRulesSection: React.FC<{
  designProfile: DesignProfile;
  designDna?: ProjectDesignDnaSummaryDto;
  selectedEraId: string;
  canMutateSelectedEra: boolean;
  onReviewRule?: (ruleId: string, payload: DesignDnaRuleReviewPayload) => Promise<void> | void;
}> = ({ designProfile, designDna, selectedEraId, canMutateSelectedEra, onReviewRule }) => {
  const richRulesById = new Map((designDna?.rules ?? []).map((r) => [r.ruleId, r]));

  return (
    <section aria-labelledby="tasarim-kurallari-baslik" className="space-y-3">
      <div className="flex items-center justify-between">
        <h2
          id="tasarim-kurallari-baslik"
          className="text-lg font-serif-editorial font-semibold text-[#1C1917]"
        >
          Tasarım Kuralları
        </h2>
        <span className="font-mono text-xs text-[#57534E] tabular-nums">
          {designProfile.rules.length} kural listeleniyor
        </span>
      </div>
      {designProfile.rules.length === 0 ? (
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-lg text-xs text-[#57534E]">
          Bu projede henüz kaynakla desteklenen veya onaylanmış tasarım kuralı yok. İçe aktarılan IDML
          kaynağı hazır olduğunda üstteki <strong>Tasarım DNA&apos;sını Çıkar</strong> eylemiyle aday
          kuralları üretebilirsiniz.
        </div>
      ) : (
        <div className="space-y-3">
          {designProfile.rules.map((rule) => {
            const richRule = richRulesById.get(rule.ruleId);
            const badge = formatReviewBadge(richRule?.provenance.reviewLifecycleStatus ?? rule.status);
            const canReviewThisRule =
              canMutateSelectedEra &&
              Boolean(onReviewRule) &&
              Boolean(richRule) &&
              Boolean(designDna) &&
              richRule?.designEraId === selectedEraId;
            return (
              <div
                key={rule.ruleId}
                className="bg-white border border-[#E7E2D8] rounded-lg px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="space-y-1 min-w-0">
                  <h3 className="text-base font-serif-editorial font-semibold text-[#1C1917]">
                    {rule.title}
                  </h3>
                  <p className="text-xs text-[#57534E]">{rule.rationale}</p>
                  <div className="font-mono text-[11px] text-[#625C56] tabular-nums">
                    {rule.sourceReferences.join(' · ')} · Destek: {rule.supportCount} ·{' '}
                    {rule.enforcement === 'hard' ? 'Katı' : 'Esnek'} · kalibre edilmemiş
                  </div>
                  {richRule?.provenance.reviewedBy && (
                    <div className="font-mono text-[11px] text-[#57534E]">
                      İnceleyen: {richRule.provenance.reviewedBy}
                      {richRule.provenance.reviewNote ? ` · ${richRule.provenance.reviewNote}` : ''}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  <span className={`font-medium text-[11px] px-2.5 py-1 rounded ${badge.className}`}>
                    {badge.label}
                  </span>
                  {!designProfile.isSampleData && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!canReviewThisRule}
                        onClick={() =>
                          designDna &&
                          richRule &&
                          onReviewRule?.(rule.ruleId, {
                            decision: 'approved',
                            actorId: 'editor-workbench',
                            reason: 'Editör tarafından yerel inceleme ile onaylandı.',
                            expectedEraId: richRule.designEraId,
                            expectedStateVersion: designDna.stateVersion,
                          })
                        }
                        className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#1C1917] text-xs font-medium px-3 py-1.5 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                      >
                        Onayla
                      </button>
                      <button
                        type="button"
                        disabled={!canReviewThisRule}
                        onClick={() =>
                          designDna &&
                          richRule &&
                          onReviewRule?.(rule.ruleId, {
                            decision: 'rejected',
                            actorId: 'editor-workbench',
                            reason: 'Editör tarafından yerel inceleme ile reddedildi.',
                            expectedEraId: richRule.designEraId,
                            expectedStateVersion: designDna.stateVersion,
                          })
                        }
                        className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#57534E] text-xs font-medium px-3 py-1.5 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                      >
                        Reddet
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

export const DesignDnaArchetypesSection: React.FC<{
  designProfile: DesignProfile;
  designDna?: ProjectDesignDnaSummaryDto;
  selectedEraId: string;
  canMutateSelectedEra: boolean;
  onReviewArchetype?: (archetypeId: string, payload: DesignDnaRuleReviewPayload) => Promise<void> | void;
}> = ({ designProfile, designDna, selectedEraId, canMutateSelectedEra, onReviewArchetype }) => {
  const richArchetypesById = new Map((designDna?.archetypes ?? []).map((a) => [a.archetypeId, a]));

  return (
    <section aria-labelledby="arketip-listesi-baslik" className="space-y-3">
      <div className="flex items-center justify-between">
        <h2
          id="arketip-listesi-baslik"
          className="text-lg font-serif-editorial font-semibold text-[#1C1917]"
        >
          Kayıtlı Mizanpaj Arketipleri
        </h2>
        <span className="font-mono text-xs text-[#57534E] tabular-nums">
          {designProfile.archetypes.length} arketip tanımlı
        </span>
      </div>
      {designProfile.archetypes.length === 0 ? (
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-lg text-xs text-[#57534E]">
          Bu projede henüz kaynakla desteklenen mizanpaj arketipi yok. Geçerli bir{' '}
          <code className="font-mono">.idml</code> arşivi içe aktarıp çıkarım çalıştırdığınızda
          adaylar burada listelenir.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {designProfile.archetypes.map((arch) => {
            const richArch = richArchetypesById.get(arch.archetypeId);
            const lifecycle = richArch?.provenance.reviewLifecycleStatus ?? arch.status;
            const badge = formatReviewBadge(lifecycle);
            const isApproved = lifecycle === 'approved';
            const canReviewThisArch =
              canMutateSelectedEra &&
              Boolean(onReviewArchetype) &&
              Boolean(richArch) &&
              Boolean(designDna) &&
              richArch?.designEraId === selectedEraId;
            const primaryEv = arch.sourceEvidence[0];
            return (
              <div
                key={arch.archetypeId}
                className="bg-white border border-[#E7E2D8] rounded-lg p-5 flex flex-col justify-between gap-4"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="text-base font-serif-editorial font-semibold text-[#1C1917]">
                      {arch.label}
                    </h3>
                    <span
                      className={`font-medium text-[11px] px-2.5 py-0.5 rounded shrink-0 ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                  </div>
                  <p className="text-xs text-[#57534E]">
                    {arch.description || `Rol: ${arch.contentRole} · Yuvalar: ${arch.expectedSlots.join(', ')}`}
                  </p>
                  <div className="font-mono text-[11px] text-[#625C56]">
                    Yuvalar: {arch.expectedSlots.join(' · ')}
                  </div>
                  {!isApproved && !designProfile.isSampleData && (
                    <p className="text-[11px] text-[#9A3412]">
                      Onaylanmamış adaylar katı kısıt eşleşmesine (<code className="font-mono">evaluateHardConstraints</code>) dahil edilmez.
                    </p>
                  )}
                  {richArch?.provenance.reviewedBy && (
                    <div className="font-mono text-[11px] text-[#57534E]">
                      İnceleyen: {richArch.provenance.reviewedBy}
                      {richArch.provenance.reviewNote ? ` · ${richArch.provenance.reviewNote}` : ''}
                    </div>
                  )}
                </div>
                <div className="pt-3 border-t border-[#E7E2D8] flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-[#625C56] tabular-nums">
                    {primaryEv
                      ? `${primaryEv.issueId}, s.${primaryEv.pageIndex} · #${primaryEv.sourceFileHash.slice(0, 8)}`
                      : arch.archetypeId}
                  </span>
                  {!designProfile.isSampleData && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!canReviewThisArch}
                        onClick={() =>
                          designDna &&
                          richArch &&
                          onReviewArchetype?.(arch.archetypeId, {
                            decision: 'approved',
                            actorId: 'editor-workbench',
                            reason: 'Editör tarafından yerel inceleme ile onaylandı.',
                            expectedEraId: richArch.designEraId,
                            expectedStateVersion: designDna.stateVersion,
                          })
                        }
                        className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#1C1917] text-[11px] font-medium px-2.5 py-1 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                      >
                        Onayla
                      </button>
                      <button
                        type="button"
                        disabled={!canReviewThisArch}
                        onClick={() =>
                          designDna &&
                          richArch &&
                          onReviewArchetype?.(arch.archetypeId, {
                            decision: 'rejected',
                            actorId: 'editor-workbench',
                            reason: 'Editör tarafından yerel inceleme ile reddedildi.',
                            expectedEraId: richArch.designEraId,
                            expectedStateVersion: designDna.stateVersion,
                          })
                        }
                        className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#57534E] text-[11px] font-medium px-2.5 py-1 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                      >
                        Reddet
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};

export const DesignDnaOverrideAndRecommendationsSection: React.FC<{
  designProfile: DesignProfile;
  designDna?: ProjectDesignDnaSummaryDto;
  articles: StructuredArticle[];
  selectedEraId: string;
  canMutateSelectedEra: boolean;
  approvedSameEraArchetypes: ProjectDesignDnaSummaryDto['archetypes'];
  selectedArticleId: string;
  onSelectArticleId: (articleId: string) => void;
  selectedOverrideArchetypeId: string;
  onSelectOverrideArchetypeId: (archetypeId: string) => void;
  overrideReason: string;
  onOverrideReasonChange: (reason: string) => void;
  overrideFeedback: string | null;
  overrideError: string | null;
  onOverrideSubmit: (event: React.FormEvent) => void;
  recommendations: Array<{
    article: StructuredArticle;
    options: ArchetypeRecommendation[];
  }>;
}> = ({
  designProfile,
  designDna,
  articles,
  selectedEraId,
  canMutateSelectedEra,
  approvedSameEraArchetypes,
  selectedArticleId,
  onSelectArticleId,
  selectedOverrideArchetypeId,
  onSelectOverrideArchetypeId,
  overrideReason,
  onOverrideReasonChange,
  overrideFeedback,
  overrideError,
  onOverrideSubmit,
  recommendations,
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
            ? `Açık Kayıt · Zincir Doğrulandı (${designDna.chainVerification.count})`
            : 'Zincir Doğrulama Hatası'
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

    {/* Override Trace Audit History */}
    {designDna && designDna.overrideTraces.length > 0 && (
      <div className="space-y-2 pt-3 border-t border-[#E7E2D8]">
        <h3 className="text-xs font-semibold text-[#1C1917]">
          Editoryal Değişiklik İzleri (Hash Zinciri · {designDna.overrideTraces.length})
        </h3>
        <div className="space-y-2">
          {designDna.overrideTraces.map((trace) => (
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
              <div className="font-mono text-[11px] text-[#625C56] tabular-nums shrink-0">
                #{trace.auditSha256.slice(0, 12)} · mutatesHistoricalVectors: false
              </div>
            </div>
          ))}
        </div>
      </div>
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
                  <p className="font-mono text-[11px] text-[#625C56]">
                    Kaynak:{' '}
                    {option.sourceEvidence
                      .map((ref) => `${ref.issueId}, s.${ref.pageIndex} (${ref.sourceFileHash.slice(0, 12)}…)`)
                      .join(' · ')}
                  </p>
                </div>
              ))
            )}
          </article>
        ))
      )}
    </div>
  </section>
);
