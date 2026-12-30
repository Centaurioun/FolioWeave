import React, { useMemo } from 'react';
import { AlertTriangle, CheckCircle2, Info, ShieldAlert } from 'lucide-react';
import type {
  IdmlInspectionReport,
  StructuredArticle,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import {
  auditTurkishTypography,
  detectUnicodeScriptsAndDirection,
} from '../../../packages/issue-planner/src/index.ts';
import {
  guardPaginationPlanProposal,
  type PaginationGuardResult,
  type SourceProseSnapshot,
} from '../../../packages/story-flow/src/index.ts';
import type { DesignerWorkspaceSelection } from '../DesignerContextSummary.tsx';
import {
  isNonNegativeInt,
  resolveFindingWorkspaceSelection,
  summarizeDocxAccountability,
} from './qualityIndicators.ts';

export interface QualityControlViewProps {
  idmlReports: Record<string, IdmlInspectionReport>;
  articles: StructuredArticle[];
  plan: VersionedIssuePlan | null;
  onOpenFinding?: (selection: DesignerWorkspaceSelection) => void;
}

export const QualityControlView: React.FC<QualityControlViewProps> = ({
  idmlReports,
  articles,
  plan,
  onOpenFinding,
}) => {
  const reportList = Object.values(idmlReports);
  const allFindings = reportList.flatMap((r) =>
    r.findings.map((f) => ({ ...f, fileName: r.fileName, report: r })),
  );
  const totalOrphanStories = reportList.reduce((s, r) => s + r.counts.storiesOrphan, 0);
  const docxAccountability = summarizeDocxAccountability(articles);
  const totalDocxWarnings = docxAccountability.warningsCount;

  // Memoized read-only browser preflight audits over loaded articles (proseUnchanged: true, non-native)
  const articlePreflightAudits = useMemo(
    () =>
      articles.map((article) => {
        const combinedText = article.segments.map((segment) => segment.text).join('\n');
        const typography = auditTurkishTypography(combinedText);
        const directionality = detectUnicodeScriptsAndDirection(combinedText);
        return {
          articleId: article.articleId,
          title: article.title,
          typography,
          directionality,
        };
      }),
    [articles],
  );

  const totalTypographyWarnings = useMemo(
    () =>
      articlePreflightAudits.reduce(
        (sum, entry) =>
          sum + entry.typography.diagnostics.filter((d) => d.severity === 'warning').length,
        0,
      ),
    [articlePreflightAudits],
  );

  const bidiReviewArticleCount = useMemo(
    () => articlePreflightAudits.filter((entry) => entry.directionality.reviewRequired).length,
    [articlePreflightAudits],
  );

  // Memoized deterministic pagination & overset guard over current plan and loaded articles
  const paginationPreflight = useMemo<{
    result: PaginationGuardResult | null;
    error: string | null;
  }>(() => {
    if (!plan) return { result: null, error: null };
    const articlesById = new Map(articles.map((article) => [article.articleId, article]));
    const sourceProse: SourceProseSnapshot[] = [];
    for (const item of plan.articles) {
      const article = articlesById.get(item.articleId);
      if (!article) continue;
      sourceProse.push({
        articleId: article.articleId,
        blockIds: article.segments.map((segment) => segment.sourceBlockId),
        wordCount: article.lossAccounting.totalWordsExtracted,
      });
    }
    try {
      const result = guardPaginationPlanProposal({
        plan,
        expectedVersion: plan.version,
        sourceProse,
        proposedProse: sourceProse,
      });
      return { result, error: null };
    } catch (err) {
      return { result: null, error: (err as Error).message };
    }
  }, [plan, articles]);

  return (
    <div className="space-y-8">
      <div className="pb-6 border-b border-[#E7E2D8]">
        <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
          07. Kalite Kontrol ve Kaynak Bütünlüğü Denetimi
        </p>
        <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
          Yapısal Tutarlılık, Kayıp Muhasebesi ve Baskı Öncesi (Preflight) Özeti
        </h1>
      </div>

      {/* Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4 p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs">
        <div>
          <span className="text-[#625C56] block">IDML Yapısal Bulgular</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[#1C1917]">
            {allFindings.length} bulgu ({totalOrphanStories} yetim öykü)
          </span>
        </div>
        <div>
          <span className="text-[#625C56] block">DOCX Metin Hesap Verebilirliği</span>
          <span className={`text-base font-mono tabular-nums font-semibold ${docxAccountability.toneClass}`}>
            {docxAccountability.label}
          </span>
          {docxAccountability.detail && (
            <span className="block mt-0.5 text-[11px] font-mono tabular-nums text-[#92400E]">
              {docxAccountability.detail}
            </span>
          )}
        </div>
        <div>
          <span className="text-[#625C56] block">DOCX İnceleme Uyarıları</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[var(--color-warning-text)]">
            {totalDocxWarnings} uyarı
          </span>
        </div>
        <div>
          <span className="text-[#625C56] block">Tipografi / BiDi (Sentetik)</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[#1C1917]">
            {totalTypographyWarnings} uyarı · {bidiReviewArticleCount} BiDi inceleme
          </span>
        </div>
        <div>
          <span className="text-[#625C56] block">Yerel InDesign Preflight</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[#625C56]">
            Bağlı Değil (Faz D)
          </span>
        </div>
      </div>

      {/* IDML Findings List */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-3">
        <h2 className="text-base font-semibold text-[#1C1917]">
          1. IDML Yapısal ve Referans Bulguları ({allFindings.length})
        </h2>
        {reportList.length === 0 ? (
          <p className="text-xs text-[#57534E] flex items-center gap-1.5">
            <Info className="w-4 h-4 shrink-0" aria-hidden="true" />
            Henüz gerçek IDML sayısı içe aktarılmadı (No real IDML issue imported).
          </p>
        ) : allFindings.length === 0 ? (
          <p className="text-xs text-[#137A3B] flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4" />
            Tüm IDML paketleri hatasız doğrulandı.
          </p>
        ) : (
          <div className="space-y-2">
            {allFindings.map((f, idx) => {
              const selection = onOpenFinding
                ? resolveFindingWorkspaceSelection(f.report, f.targetId)
                : null;
              return (
                <div
                  key={`${f.fileName}-${f.findingId}-${idx}`}
                  className="p-3 bg-white border border-[#E7E2D8] rounded text-xs flex items-start gap-2.5"
                >
                  <AlertTriangle
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      f.severity === 'error' ? 'text-[#DC2626]' : 'text-[#D97706]'
                    }`}
                  />
                  <div className="min-w-0">
                    <div className="font-mono font-semibold text-[#1C1917]">
                      {f.fileName} · [{f.severity.toUpperCase()}] {f.code}
                    </div>
                    <p className="text-[#44403C] mt-0.5">{f.message}</p>
                    {onOpenFinding && selection && (
                      <button
                        type="button"
                        onClick={() => onOpenFinding(selection)}
                        className="mt-2 rounded border border-[#D6CEBE] px-2 py-1 text-[#9A3412] underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
                      >
                        Bulgunun nesnesini mizanpaj alanında aç
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* DOCX Loss Accounting Audit */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-3">
        <h2 className="text-base font-semibold text-[#1C1917]">
          2. DOCX Kaynak Bütünlüğü ve Kayıp Muhasebesi ({articles.length} Makale)
        </h2>
        <div className="overflow-x-auto border border-[#E7E2D8] rounded">
          <table className="w-full text-left border-collapse text-xs bg-white">
            <thead>
              <tr className="bg-[#F3EFE6] border-b border-[#E7E2D8] text-[#57534E]">
                <th className="py-2.5 px-3 font-semibold">Makale</th>
                <th className="py-2.5 px-3 font-semibold">SHA-256</th>
                <th className="py-2.5 px-3 font-semibold text-right">Toplam Blok</th>
                <th className="py-2.5 px-3 font-semibold text-right">Korunan</th>
                <th className="py-2.5 px-3 font-semibold text-right">İnceleme Gerektiren</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E7E2D8]">
              {articles.map((a) => (
                <tr key={a.articleId}>
                  <td className="py-2.5 px-3 font-medium text-[#1C1917]">{a.title}</td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-[#57534E]">
                    {a.sourceSha256.slice(0, 14)}…
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right">
                    {isNonNegativeInt(a.lossAccounting?.totalSourceBlocks)
                      ? a.lossAccounting.totalSourceBlocks
                      : '—'}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#137A3B]">
                    {isNonNegativeInt(a.lossAccounting?.preservedBlocks)
                      ? a.lossAccounting.preservedBlocks
                      : '—'}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[var(--color-warning-text)]">
                    {isNonNegativeInt(a.lossAccounting?.reviewRequiredBlocks)
                      ? a.lossAccounting.reviewRequiredBlocks
                      : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Turkish Typography & BiDi Preflight (Synthetic / Non-Native) */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-[#1C1917]">
            3. Türkçe Tipografi, NFC ve BiDi Yönelme Ön Denetimi ({articlePreflightAudits.length} Makale)
          </h2>
          <span className="inline-flex items-center px-2 py-0.5 rounded bg-[#F3EFE6] border border-[#D6CEBE] text-[11px] font-mono text-[#57534E]">
            Yerel Olmayan Sentetik Ön Denetim · nativeHyphenationVerified: false · proseUnchanged: true
          </span>
        </div>
        {articlePreflightAudits.length === 0 ? (
          <p className="text-xs text-[#625C56]">
            Denetlenecek yüklü makale bulunmuyor.
          </p>
        ) : (
          <div className="space-y-3">
            {articlePreflightAudits.map(({ articleId, title, typography, directionality }) => {
              const warningCount =
                typography.diagnostics.filter((d) => d.severity === 'warning').length +
                directionality.diagnostics.filter((d) => d.severity === 'warning').length;
              return (
                <div
                  key={articleId}
                  className="p-3 bg-white border border-[#E7E2D8] rounded text-xs space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-semibold text-[#1C1917]">{title}</div>
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                      <span className={typography.isNfcNormalized ? 'text-[#137A3B]' : 'text-[#DC2626]'}>
                        NFC: {typography.isNfcNormalized ? 'Tamam' : `Bozuk (${typography.nonNfcSequenceCount})`}
                      </span>
                      <span className="text-[#57534E]">
                        Yumuşak Tire: {typography.hyphenation.softHyphenCount}
                      </span>
                      <span className={directionality.reviewRequired ? 'text-[#D97706]' : 'text-[#137A3B]'}>
                        Yön/BiDi: {directionality.detectedDirection.toUpperCase()} → {directionality.resolvedDirection.toUpperCase()}
                        {directionality.reviewRequired ? ' (İnceleme Gerekli)' : ''}
                      </span>
                      <span className="text-[#625C56]">
                        SHA-256: {typography.sourceSha256.slice(0, 12)}…
                      </span>
                    </div>
                  </div>
                  {warningCount === 0 && directionality.diagnostics.length === 0 && typography.diagnostics.length === 0 ? (
                    <p className="text-[#137A3B] flex items-center gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Türkçe NFC, yumuşak tire ve yönelme ön denetiminde uyarı tespit edilmedi (sentetik kontrol).
                    </p>
                  ) : (
                    <ul className="space-y-1">
                      {typography.diagnostics.map((d, idx) => (
                        <li
                          key={`tr-${articleId}-${d.code}-${idx}`}
                          className={`flex items-start gap-1.5 ${
                            d.severity === 'warning' ? 'text-[#B45309]' : 'text-[#57534E]'
                          }`}
                        >
                          {d.severity === 'warning' ? (
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#D97706]" />
                          ) : (
                            <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#625C56]" />
                          )}
                          <span>
                            <span className="font-mono font-semibold">[{d.code}]</span> {d.detail}
                          </span>
                        </li>
                      ))}
                      {directionality.diagnostics.map((d, idx) => (
                        <li
                          key={`bidi-${articleId}-${d.code}-${idx}`}
                          className={`flex items-start gap-1.5 ${
                            d.severity === 'warning' ? 'text-[#B45309]' : 'text-[#57534E]'
                          }`}
                        >
                          {d.severity === 'warning' ? (
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#D97706]" />
                          ) : (
                            <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#625C56]" />
                          )}
                          <span>
                            <span className="font-mono font-semibold">[{d.code}]</span> {d.detail}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Pagination & Overset Preflight Guard (Synthetic / Non-Native) */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-[#1C1917]">
            4. Sayfalama Bütçesi ve Taşma (Overset) Ön Denetimi
          </h2>
          <span className="inline-flex items-center px-2 py-0.5 rounded bg-[#F3EFE6] border border-[#D6CEBE] text-[11px] font-mono text-[#57534E]">
            Yerel Olmayan Sentetik Ön Denetim · nativeLayoutVerified: false
          </span>
        </div>
        {!plan ? (
          <p className="text-xs text-[#625C56]">
            Aktif sayı planı bulunmadığı için sayfalama taşma ön denetimi çalıştırılmadı.
          </p>
        ) : paginationPreflight.error ? (
          <div className="p-3 bg-white border border-[#FCA5A5] rounded text-xs text-[#B91C1C] flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold">Sayfalama Koruma Hatası (Sentetik Ön Denetim)</div>
              <p className="mt-0.5 font-mono">{paginationPreflight.error}</p>
            </div>
          </div>
        ) : paginationPreflight.result ? (
          <div className="p-3 bg-white border border-[#E7E2D8] rounded text-xs space-y-2">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono">
              <div>
                <span className="text-[#625C56] block font-sans">Plan Sürümü</span>
                <span className="font-semibold text-[#1C1917]">v{paginationPreflight.result.planVersion}</span>
              </div>
              <div>
                <span className="text-[#625C56] block font-sans">Hedef Sayfa Bütçesi</span>
                <span className="font-semibold text-[#1C1917]">{plan.targetPageBudget} s.</span>
              </div>
              <div>
                <span className="text-[#625C56] block font-sans">Sezgisel Sayfa Aralığı</span>
                <span className="font-semibold text-[#1C1917]">
                  {paginationPreflight.result.totalEstimatedMinPages}–{paginationPreflight.result.totalEstimatedMaxPages} s.
                </span>
              </div>
              <div>
                <span className="text-[#625C56] block font-sans">Taşma (Overset) Riski</span>
                <span
                  className={`font-semibold ${
                    paginationPreflight.result.oversetDetected ? 'text-[#DC2626]' : 'text-[#137A3B]'
                  }`}
                >
                  {paginationPreflight.result.oversetDetected ? 'TAŞMA TESPİT EDİLDİ' : 'Bütçe İçinde'}
                </span>
              </div>
            </div>
            {paginationPreflight.result.warnings.length > 0 ? (
              <ul className="space-y-1 pt-1 border-t border-[#E7E2D8]">
                {paginationPreflight.result.warnings.map((warning, idx) => (
                  <li key={`overset-${idx}`} className="flex items-start gap-1.5 text-[#B45309]">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#D97706]" />
                    <span>{warning}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[#137A3B] flex items-center gap-1.5 pt-1 border-t border-[#E7E2D8]">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Sezgisel sayfa tahmini hedef bütçe içinde; sessiz metin kaybı yok (proseLossDetected: false).
              </p>
            )}
          </div>
        ) : null}
      </div>

      {/* Native InDesign Preflight Notice */}
      <div className="p-4 bg-white border border-[#E7E2D8] rounded-md text-xs text-[#57534E] space-y-1">
        <div className="font-semibold text-[#1C1917]">
          5. Yerel Baskı Öncesi Kontrol (DPI, CMYK Renk Profilleri ve Metin Taşması / Overset)
        </div>
        <p>
          Gerçek satır sonu taşma (overset text) ölçümü, efektif görsel DPI kontrolü ve lisanslı font doğrulaması yalnızca yerel Adobe InDesign UXP adaptörü (Faz D) bağlandığında kesinleşir. Tarayıcı içinden sahte &quot;Baskıya Hazır (Press Ready)&quot; onayı verilmez.
        </p>
      </div>
    </div>
  );
};
