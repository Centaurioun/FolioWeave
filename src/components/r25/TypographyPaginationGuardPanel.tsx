import React from 'react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import type {
  StructuredArticle,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type { ArticleTypographyDirectionAudit } from '../../lib/api.ts';

interface TypographyPaginationGuardPanelProps {
  articles: StructuredArticle[];
  articleTypographyAudits?: Record<string, ArticleTypographyDirectionAudit>;
  plan: VersionedIssuePlan | null;
}

function countTypographyWarnings(
  articles: StructuredArticle[],
  audits: Record<string, ArticleTypographyDirectionAudit>,
): number {
  return articles.reduce((sum, article) => {
    const audit = audits[article.articleId];
    if (!audit) return sum;
    const trWarnings = audit.turkishTypography.diagnostics.filter((d) => d.severity === 'warning').length;
    const bidiWarnings = audit.scriptDirectionality.diagnostics.filter((d) => d.severity === 'warning').length;
    return sum + trWarnings + bidiWarnings;
  }, 0);
}

const ArticleTypographyCard: React.FC<{
  article: StructuredArticle;
  audit: ArticleTypographyDirectionAudit | undefined;
}> = ({ article, audit }) => {
  const trDiagnostics = audit?.turkishTypography.diagnostics ?? [];
  const bidiDiagnostics = audit?.scriptDirectionality.diagnostics ?? [];
  const allArticleDiagnostics = [
    ...trDiagnostics.map((d) => ({ ...d, group: 'Türkçe Tipografi' as const })),
    ...bidiDiagnostics.map((d) => ({ ...d, group: 'BiDi / Betik' as const })),
  ];

  return (
    <div className="p-3.5 bg-white border border-[#E7E2D8] rounded text-xs space-y-2">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="font-semibold text-[#1C1917]">{article.title}</div>
        {audit ? (
          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
            <span
              className={`px-2 py-0.5 rounded border ${
                audit.turkishTypography.isNfcNormalized
                  ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#166534]'
                  : 'bg-[#FFFBEB] border-[#FDE68A] text-[#B45309]'
              }`}
            >
              {audit.turkishTypography.isNfcNormalized
                ? 'NFC Uygun'
                : `NFC Dışı (${audit.turkishTypography.nonNfcSequenceCount})`}
            </span>
            <span
              className={`px-2 py-0.5 rounded border ${
                audit.scriptDirectionality.reviewRequired
                  ? 'bg-[#FFFBEB] border-[#FDE68A] text-[#B45309]'
                  : 'bg-[#F5F5F4] border-[#E7E2D8] text-[#44403C]'
              }`}
            >
              Yön: {audit.scriptDirectionality.resolvedDirection.toUpperCase()}
              {audit.scriptDirectionality.reviewRequired ? ' (İnceleme Gerekli)' : ''}
            </span>
            <span className="px-2 py-0.5 rounded bg-[#F5F5F4] border border-[#E7E2D8] text-[#57534E]">
              Yumuşak Tire: {audit.turkishTypography.hyphenation.softHyphenCount}
            </span>
          </div>
        ) : (
          <span className="text-[#625C56] font-mono text-[11px]">Denetim verisi yok</span>
        )}
      </div>

      {allArticleDiagnostics.length === 0 ? (
        <p className="text-[#137A3B] flex items-center gap-1.5">
          <CheckCircle2 className="w-3.5 h-3.5" />
          Türkçe NFC, yumuşak tire veya BiDi yönlülük uyarısı tespit edilmedi.
        </p>
      ) : (
        <div className="space-y-1.5">
          {allArticleDiagnostics.map((diag, idx) => (
            <div
              key={`${article.articleId}-${diag.code}-${idx}`}
              className="p-2 rounded bg-[#FBF9F5] border border-[#E7E2D8] flex items-start gap-2"
            >
              {diag.severity === 'warning' ? (
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#D97706]" />
              ) : (
                <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#625C56]" />
              )}
              <div className="min-w-0">
                <span className="font-mono font-semibold text-[#1C1917]">
                  [{diag.group}] {diag.code}
                </span>
                <p className="text-[#44403C] mt-0.5">{diag.detail}</p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const PlanPaginationGuardCard: React.FC<{ plan: VersionedIssuePlan | null }> = ({ plan }) => {
  const planTotalMinPages = plan
    ? plan.articles.reduce((sum, item) => sum + item.estimatedPages.min, 0)
    : 0;
  const planTotalMaxPages = plan
    ? plan.articles.reduce((sum, item) => sum + item.estimatedPages.max, 0)
    : 0;
  const planOversetDetected = plan ? planTotalMinPages > plan.targetPageBudget : false;
  const planPossibleOverset = plan
    ? !planOversetDetected && planTotalMaxPages > plan.targetPageBudget
    : false;

  return (
    <div className="p-3.5 bg-white border border-[#E7E2D8] rounded text-xs space-y-1.5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="font-semibold text-[#1C1917]">
          Sayfalama ve Taşma (Overset) Koruması {plan ? `— ${plan.issueTitle} (v${plan.version})` : ''}
        </div>
        <span className="font-mono text-[11px] text-[#57534E]">
          heuristic-unmeasured · nativeLayoutVerified: false
        </span>
      </div>
      {!plan ? (
        <p className="text-[#57534E]">Aktif sayı planı seçilmedi.</p>
      ) : (
        <div className="space-y-1.5">
          <div className="font-mono tabular-nums text-[#44403C]">
            Tahmini Sayfa Aralığı: <strong>{planTotalMinPages}–{planTotalMaxPages} s.</strong> · Hedef Sayı Bütçesi: <strong>{plan.targetPageBudget} s.</strong> · Makale Sayısı: <strong>{plan.articles.length}</strong>
          </div>
          {planOversetDetected ? (
            <p className="text-[#B45309] flex items-center gap-1.5 font-medium">
              <AlertTriangle className="w-4 h-4 shrink-0 text-[#D97706]" />
              TASMA_RISKI: Sezgisel en düşük sayfa toplamı ({planTotalMinPages} s.), hedef sayı bütçesini ({plan.targetPageBudget} s.) aşıyor.
            </p>
          ) : planPossibleOverset ? (
            <p className="text-[#B45309] flex items-center gap-1.5">
              <AlertTriangle className="w-4 h-4 shrink-0 text-[#D97706]" />
              OLASI_TASMA_RISKI: Sezgisel üst sayfa tahmini ({planTotalMaxPages} s.), hedef sayı bütçesini ({plan.targetPageBudget} s.) aşabilir.
            </p>
          ) : (
            <p className="text-[#137A3B] flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              Sezgisel sayfa tahmini hedef bütçe içinde (yerel InDesign taşma ölçümü değildir).
            </p>
          )}
        </div>
      )}
    </div>
  );
};

export const TypographyPaginationGuardPanel: React.FC<TypographyPaginationGuardPanelProps> = ({
  articles,
  articleTypographyAudits = {},
  plan,
}) => {
  const typographyWarningCount = countTypographyWarnings(articles, articleTypographyAudits);

  return (
    <div
      data-testid="qc-typography-bidi-pagination-panel"
      className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-4"
    >
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-[#1C1917]">
            3. Türkçe Tipografi, BiDi Yönlülük ve Sayfalama Korumaları ({typographyWarningCount} uyarı)
          </h2>
          <p className="text-xs text-[#57534E] mt-0.5">
            Salt okunur sunucu denetimi: kaynak metin değiştirilmez (<code className="font-mono">proseUnchanged: true</code>). Yerel Adobe InDesign tireleme ve mizanpaj doğrulaması değildir.
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5 text-[11px] font-mono shrink-0">
          <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#57534E]">
            nativeHyphenationVerified: false
          </span>
          <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#57534E]">
            nativeLayoutVerified: false
          </span>
        </div>
      </div>

      {articles.length === 0 ? (
        <p className="text-xs text-[#57534E]">Henüz incelenecek DOCX makalesi yüklenmedi.</p>
      ) : (
        <div className="space-y-3">
          {articles.map((article) => (
            <ArticleTypographyCard
              key={`typo-${article.articleId}`}
              article={article}
              audit={articleTypographyAudits[article.articleId]}
            />
          ))}
        </div>
      )}

      <PlanPaginationGuardCard plan={plan} />
    </div>
  );
};
