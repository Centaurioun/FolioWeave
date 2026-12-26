import React from 'react';
import { Info } from 'lucide-react';
import type {
  DesignProfile,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import { recommendArchetypes } from '../../packages/issue-planner/src/index.ts';

// ---------------------------------------------------------------------------
// 03. TASARIM DNA'SI VIEW
// ---------------------------------------------------------------------------

export const DesignDnaView: React.FC<{
  designProfile: DesignProfile;
  articles?: StructuredArticle[];
}> = ({ designProfile, articles = [] }) => {
  const recommendations = articles.map((article) => ({
    article,
    options: recommendArchetypes(article, designProfile.archetypes),
  }));
  return (
    <div className="space-y-8">
      <div className="pb-6 border-b border-[#E7E2D8]">
        <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
          03. Tasarım DNA&apos;sı ve Mizanpaj Arketip Kütüphanesi
        </p>
        <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
          {designProfile.publicationName}
        </h1>
        <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
          Dergi kimliğini oluşturan tipografik sabitler, ızgara (grid) kuralları ve kaynak sayfalara referans veren mizanpaj arketipleri.
        </p>
      </div>

      {/* Evidence boundary */}
      <div className="p-4 bg-[#FEF3C7] border border-[#F59E0B] rounded-md text-xs text-[#92400E] flex items-start gap-3">
        <Info className="w-4 h-4 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <div className="font-semibold">
            Kanıta Dayalı Öneriler · Gerçek Stil Ölçümleri Ayrı Tutulur
          </div>
          {designProfile.isSampleData ? (
            <p>
              Aşağıdaki <code className="font-mono">DesignProfile</code> ve arketipler <strong>örnek şablon verisidir (<code className="font-mono">status: &quot;sample-only&quot;</code>)</strong>. Aşağıdaki öneriler yalnızca görüntülenen makale yapısıyla arketip rol/yuva eşleşmesini sıralar; gerçek projelere aktarılmaz.
            </p>
          ) : (
            <p>
              Bu proje <strong>kullanıcı projesidir (<code className="font-mono">isSampleData: false</code>)</strong>. IDML geometrisi, stil örnekleri ve DOCX blok rolleri kaynak verisine dayanır. Öneri puanı deterministik yapısal sıralamadır; tasarım uyumu, dizgi sığması veya otomatik öğrenilmiş stil olarak yorumlanamaz.
            </p>
          )}
        </div>
      </div>

      <section className="space-y-3" aria-labelledby="article-recommendations-heading">
        <h2 id="article-recommendations-heading" className="text-base font-semibold text-[#1C1917]">
          Makale İçin Arketip Önerileri ({articles.length})
        </h2>
        {articles.length === 0 ? (
          <p className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs text-[#57534E]">
            Öneri oluşturmak için bu projede ayrıştırılmış DOCX makalesi gerekir.
          </p>
        ) : recommendations.map(({ article, options }) => (
          <article key={article.articleId} className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-2">
            <h3 className="font-semibold text-sm text-[#1C1917]">{article.title}</h3>
            {options.length === 0 ? (
              <p className="text-xs text-[#57534E]">Kaynak kanıtı bulunan arketip yok; öneri üretilemedi.</p>
            ) : options.map((option) => (
              <div key={option.archetypeId} className="p-3 bg-white border border-[#E7E2D8] rounded text-xs space-y-1.5">
                <div className="flex items-center justify-between gap-3">
                  <strong className="text-[#1C1917]">{option.label}</strong>
                  <span className="font-mono text-[#9A3412]">Yapısal puan {option.score} · inceleme gerekli</span>
                </div>
                <p className="text-[#57534E]">{option.rationale}</p>
                <p className="text-[#57534E]">{option.evidence.join(' · ')}</p>
                <p className="font-mono text-[11px] text-[#625C56]">
                  Kaynak: {option.sourceEvidence.map((ref) => `${ref.issueId}, s.${ref.pageIndex} (${ref.sourceFileHash.slice(0, 12)}…)`).join(' · ')}
                </p>
              </div>
            ))}
          </article>
        ))}
      </section>

      {/* Global Style Tokens */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4 p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs">
        <div>
          <span className="text-[#625C56] block">Sayfa Boyutu (mm)</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[#1C1917]">
            {designProfile.pageDimensionsMm
              ? `${designProfile.pageDimensionsMm.width} × ${designProfile.pageDimensionsMm.height} mm`
              : 'Henüz ölçülmedi'}
          </span>
        </div>
        <div>
          <span className="text-[#625C56] block">Ana Gövde Puntosu / Satır Aralığı</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[#1C1917]">
            {designProfile.globalTokens.primaryBodySizePt !== null &&
            designProfile.globalTokens.primaryLeadingPt !== null
              ? `${designProfile.globalTokens.primaryBodySizePt} pt / ${designProfile.globalTokens.primaryLeadingPt} pt`
              : 'Henüz ölçülmedi'}
          </span>
        </div>
        <div>
          <span className="text-[#625C56] block">Yazı Tipi Aileleri</span>
          <span className="font-semibold text-[#1C1917]">
            {designProfile.globalTokens.fontFamilies.length > 0
              ? designProfile.globalTokens.fontFamilies.join(' · ')
              : 'Henüz çıkarılmadı'}
          </span>
        </div>
        <div>
          <span className="text-[#625C56] block">Izgara ve Marj Sistemi</span>
          <span className="font-mono text-[#1C1917]">{designProfile.globalTokens.columnGrid}</span>
        </div>
      </div>

      {/* Hard and Soft Rules */}
      <div className="space-y-3">
        <h2 className="text-base font-semibold text-[#1C1917]">
          Tasarım Kuralları (Katı ve Esnek Kısıtlar · {designProfile.rules.length})
        </h2>
        {designProfile.rules.length === 0 ? (
          <div className="p-6 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs text-[#57534E]">
            Bu projede henüz kaynakla desteklenen veya onaylanmış tasarım kuralı yok. İçe aktarılan IDML ve DOCX kanıtı incelemeye hazır olduğunda kurallar kullanıcı incelemesiyle eklenebilir.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {designProfile.rules.map((rule) => (
              <div
                key={rule.ruleId}
                className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-2 text-xs"
              >
                <div className="flex items-center justify-between font-mono tabular-nums text-[#57534E]">
                  <span>
                    {rule.ruleId} · [{rule.status}]
                  </span>
                  <span
                    className={
                      rule.enforcement === 'hard'
                        ? 'text-[#9A3412] font-semibold'
                        : 'text-[#1E3A8A] font-medium'
                    }
                  >
                    {rule.enforcement === 'hard' ? 'KATI KURAL (Hard)' : 'ESNEK KURAL (Soft)'}
                  </span>
                </div>
                <h3 className="text-sm font-semibold text-[#1C1917]">{rule.title}</h3>
                <p className="text-[#44403C] leading-relaxed">{rule.rationale}</p>
                <div className="pt-1 text-[11px] font-mono text-[#625C56]">
                  Kaynak Kanıtı: {rule.sourceReferences.join(' · ')} (Destek: {rule.supportCount})
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Layout Archetypes Catalog */}
      <div className="space-y-3">
        <h2 className="text-base font-semibold text-[#1C1917]">
          Kayıtlı Mizanpaj Arketipleri ({designProfile.archetypes.length})
        </h2>
        {designProfile.archetypes.length === 0 ? (
          <div className="p-6 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs text-[#57534E]">
            Bu projede henüz kaynakla desteklenen mizanpaj arketipi yok. Makaleler sayı planına eklenebilir; arketip seçimi için kaynağı ve kanıtı olan bir aday gerekir.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {designProfile.archetypes.map((arch) => (
              <div
                key={arch.archetypeId}
                className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-2.5 text-xs"
              >
                <div className="flex items-center justify-between font-mono tabular-nums text-[#57534E]">
                  <span>ID: {arch.archetypeId}</span>
                  <span className="text-[#9A3412] font-semibold">
                    Durum: {arch.status} · Rol: {arch.contentRole}
                  </span>
                </div>
                <h3 className="text-base font-serif-editorial font-semibold text-[#1C1917]">
                  {arch.label}
                </h3>
                {arch.description && <p className="text-[#44403C]">{arch.description}</p>}
                <div className="text-[#57534E] font-mono">
                  Beklenen Yuvalar (Slots): <strong>{arch.expectedSlots.join(' · ')}</strong>
                </div>
                <div className="text-[#57534E] font-mono">
                  Katı Kısıtlar: {arch.hardConstraints.join(' · ')}
                </div>
                <div className="pt-1 border-t border-[#E7E2D8] text-[11px] font-mono text-[#625C56]">
                  Kaynak Kanıtı:{' '}
                  {arch.sourceEvidence
                    .map(
                      (ev) =>
                        `${ev.issueId} / Sayfa ${ev.pageIndex} (Hash: ${ev.sourceFileHash})`
                    )
                    .join(' · ')}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
