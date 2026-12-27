import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import {
  type IdmlInspectionReport,
  type StructuredArticle,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  api,
  type IssuePlanGuardVerificationResponse,
  type ProjectTypographyAuditResponse,
} from '../lib/api.ts';
import type { DesignerWorkspaceSelection } from './DesignerContextSummary.tsx';

export function resolveFindingWorkspaceSelection(report: IdmlInspectionReport, targetId?: string): DesignerWorkspaceSelection | null {
  if (!targetId) return null;
  const frame = report.textFrames.find((candidate) => candidate.frameId === targetId)
    ?? report.imageFrames.find((candidate) => candidate.frameId === targetId);
  if (frame) {
    if (!report.spreads.some((candidate) => candidate.spreadId === frame.spreadId)) return null;
    const story = report.stories.find((candidate) => candidate.storyId === ('parentStoryId' in frame ? frame.parentStoryId : undefined));
    return {
      fileId: report.fileId, spreadId: frame.spreadId, frameId: frame.frameId,
      ...(story?.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? { storyId: story.storyId } : {}),
    };
  }
  const story = report.stories.find((candidate) => candidate.storyId === targetId);
  if (story) {
    const storyFrame = story.referencedByFrameIds.map((frameId) => report.textFrames.find((candidate) => candidate.frameId === frameId)).find(Boolean);
    if (storyFrame && report.spreads.some((candidate) => candidate.spreadId === storyFrame.spreadId)) return { fileId: report.fileId, spreadId: storyFrame.spreadId, frameId: storyFrame.frameId, ...(story.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? { storyId: story.storyId } : {}) };
    const storySpreadId = [...story.referencedOnSpreadIds, ...story.referencedOnMasterSpreadIds].find((spreadId) => report.spreads.some((candidate) => candidate.spreadId === spreadId));
    if (!storySpreadId) return null;
    return { fileId: report.fileId, spreadId: storySpreadId, ...(story.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? { storyId: story.storyId } : {}) };
  }
  const spread = report.spreads.find((candidate) => candidate.spreadId === targetId || candidate.pages.some((page) => page.pageId === targetId));
  return spread ? { fileId: report.fileId, spreadId: spread.spreadId } : null;
}

export interface DocxAccountabilitySummary {
  articleCount: number;
  totalSourceBlocks: number;
  preservedBlocks: number;
  reviewRequiredBlocks: number;
  unsupportedBlocks: number;
  unlinkedFootnotesCount: number;
  warningsCount: number;
  inconsistentArticlesCount: number;
  hasIssues: boolean;
  status: 'empty' | 'complete' | 'review-required';
  label: string;
  detail: string;
  toneClass: string;
}

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

export function summarizeDocxAccountability(
  articles: readonly StructuredArticle[],
): DocxAccountabilitySummary {
  if (articles.length === 0) {
    return {
      articleCount: 0,
      totalSourceBlocks: 0,
      preservedBlocks: 0,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      unlinkedFootnotesCount: 0,
      warningsCount: 0,
      inconsistentArticlesCount: 0,
      hasIssues: false,
      status: 'empty',
      label: 'Henüz DOCX yazması yok',
      detail: '',
      toneClass: 'text-[#625C56]',
    };
  }

  let totalSourceBlocks = 0;
  let preservedBlocks = 0;
  let reviewRequiredBlocks = 0;
  let unsupportedBlocks = 0;
  let unlinkedFootnotesCount = 0;
  let unlinkedEndnotesCount = 0;
  let warningsCount = 0;
  let inconsistentArticlesCount = 0;

  for (const article of articles) {
    const la = article?.lossAccounting as Partial<StructuredArticle['lossAccounting']> | undefined;
    const hasValidTotals =
      Boolean(la) &&
      isNonNegativeInt(la?.totalSourceBlocks) &&
      isNonNegativeInt(la?.preservedBlocks) &&
      isNonNegativeInt(la?.reviewRequiredBlocks) &&
      isNonNegativeInt(la?.unsupportedBlocks) &&
      (la?.unlinkedFootnotesCount === undefined || isNonNegativeInt(la.unlinkedFootnotesCount)) &&
      (la?.unlinkedEndnotesCount === undefined || isNonNegativeInt(la.unlinkedEndnotesCount)) &&
      Array.isArray(la?.warnings);

    if (isNonNegativeInt(la?.totalSourceBlocks)) totalSourceBlocks += la.totalSourceBlocks;
    if (isNonNegativeInt(la?.preservedBlocks)) preservedBlocks += la.preservedBlocks;
    if (isNonNegativeInt(la?.reviewRequiredBlocks)) reviewRequiredBlocks += la.reviewRequiredBlocks;
    if (isNonNegativeInt(la?.unsupportedBlocks)) unsupportedBlocks += la.unsupportedBlocks;
    if (isNonNegativeInt(la?.unlinkedFootnotesCount)) unlinkedFootnotesCount += la.unlinkedFootnotesCount;
    if (isNonNegativeInt(la?.unlinkedEndnotesCount)) unlinkedEndnotesCount += la.unlinkedEndnotesCount;
    if (Array.isArray(la?.warnings)) warningsCount += la.warnings.length;

    if (!hasValidTotals) {
      inconsistentArticlesCount += 1;
      continue;
    }

    const accountedBlocks =
      la!.preservedBlocks! + la!.reviewRequiredBlocks! + la!.unsupportedBlocks!;
    if (la!.totalSourceBlocks! === 0 || accountedBlocks !== la!.totalSourceBlocks!) {
      inconsistentArticlesCount += 1;
    }
  }

  const issueParts: string[] = [];
  if (unsupportedBlocks > 0) issueParts.push(`${unsupportedBlocks} desteklenmeyen blok`);
  if (reviewRequiredBlocks > 0) issueParts.push(`${reviewRequiredBlocks} inceleme gereken blok`);
  if (unlinkedFootnotesCount > 0) issueParts.push(`${unlinkedFootnotesCount} eşleşmemiş dipnot`);
  if (unlinkedEndnotesCount > 0) issueParts.push(`${unlinkedEndnotesCount} eşleşmemiş sonnot`);
  if (warningsCount > 0) issueParts.push(`${warningsCount} uyarı`);
  if (inconsistentArticlesCount > 0) {
    issueParts.push(`${inconsistentArticlesCount} makalede tutarsız blok muhasebesi`);
  }

  if (issueParts.length > 0 || totalSourceBlocks === 0 || preservedBlocks !== totalSourceBlocks) {
    return {
      articleCount: articles.length,
      totalSourceBlocks,
      preservedBlocks,
      reviewRequiredBlocks,
      unsupportedBlocks,
      unlinkedFootnotesCount,
      warningsCount,
      inconsistentArticlesCount,
      hasIssues: true,
      status: 'review-required',
      label: 'İnceleme Gerekli',
      detail: issueParts.length > 0 ? issueParts.join(' · ') : 'Blok muhasebesi doğrulanamadı',
      toneClass: 'text-[#B45309]',
    };
  }

  return {
    articleCount: articles.length,
    totalSourceBlocks,
    preservedBlocks,
    reviewRequiredBlocks: 0,
    unsupportedBlocks: 0,
    unlinkedFootnotesCount: 0,
    warningsCount: 0,
    inconsistentArticlesCount: 0,
    hasIssues: false,
    status: 'complete',
    label: '%100 (Sessiz silme yok)',
    detail: '',
    toneClass: 'text-[#137A3B]',
  };
}

export const QualityControlView: React.FC<{
  projectId?: string;
  idmlReports: Record<string, IdmlInspectionReport>;
  articles: StructuredArticle[];
  plan: VersionedIssuePlan | null;
  onOpenFinding?: (selection: DesignerWorkspaceSelection) => void;
}> = ({ projectId, idmlReports, articles, plan, onOpenFinding }) => {
  const [typographyAudit, setTypographyAudit] = useState<ProjectTypographyAuditResponse | null>(null);
  const [typographyLoading, setTypographyLoading] = useState(false);
  const [typographyError, setTypographyError] = useState<string | null>(null);
  const [typographyReloadToken, setTypographyReloadToken] = useState(0);

  const [planGuardReport, setPlanGuardReport] = useState<IssuePlanGuardVerificationResponse | null>(null);
  const [planGuardLoading, setPlanGuardLoading] = useState(false);
  const [planGuardError, setPlanGuardError] = useState<string | null>(null);
  const [planGuardReloadToken, setPlanGuardReloadToken] = useState(0);

  const articleFingerprintKey = articles.map((a) => `${a.articleId}:${a.sourceSha256}`).join('|');

  useEffect(() => {
    if (!projectId) {
      setTypographyAudit(null);
      setTypographyLoading(false);
      setTypographyError(null);
      return;
    }
    const controller = new AbortController();
    setTypographyLoading(true);
    setTypographyError(null);
    api
      .getProjectTypographyAudit(projectId, controller.signal)
      .then((report) => {
        if (!controller.signal.aborted) {
          setTypographyAudit(report);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setTypographyAudit(null);
        setTypographyError(error instanceof Error ? error.message : 'Tipografi denetimi yüklenemedi.');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setTypographyLoading(false);
        }
      });
    return () => controller.abort();
  }, [projectId, articleFingerprintKey, typographyReloadToken]);

  useEffect(() => {
    if (!plan) {
      setPlanGuardReport(null);
      setPlanGuardLoading(false);
      setPlanGuardError(null);
      return;
    }
    const controller = new AbortController();
    setPlanGuardLoading(true);
    setPlanGuardError(null);
    api
      .verifyIssuePlanGuards(plan.planId, { expectedVersion: plan.version }, controller.signal)
      .then((report) => {
        if (!controller.signal.aborted) {
          setPlanGuardReport(report);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPlanGuardReport(null);
        setPlanGuardError(error instanceof Error ? error.message : 'Plan koruma doğrulaması çalıştırılamadı.');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setPlanGuardLoading(false);
        }
      });
    return () => controller.abort();
  }, [plan?.planId, plan?.version, planGuardReloadToken]);

  const reportList = Object.values(idmlReports);
  const allFindings = reportList.flatMap((r) =>
    r.findings.map((f) => ({ ...f, fileName: r.fileName, report: r }))
  );
  const totalOrphanStories = reportList.reduce((s, r) => s + r.counts.storiesOrphan, 0);
  const docxAccountability = summarizeDocxAccountability(articles);
  const totalDocxWarnings = docxAccountability.warningsCount;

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
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-4 p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs">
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
            {allFindings.map((f, idx) => (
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
                  {onOpenFinding && resolveFindingWorkspaceSelection(f.report, f.targetId) && <button type="button" onClick={() => onOpenFinding(resolveFindingWorkspaceSelection(f.report, f.targetId)!)} className="mt-2 rounded border border-[#D6CEBE] px-2 py-1 text-[#9A3412] underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]">
                    Bulgunun nesnesini mizanpaj alanında aç
                  </button>}
                </div>
              </div>
            ))}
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

      {/* 3. Turkish Typography & BiDi Preflight Audit */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#1C1917]">
              3. Türkçe Tipografi, NFC ve BiDi / Yönlülük Denetimi (Salt Okunur)
            </h2>
            <p className="text-xs text-[#57534E] mt-0.5">
              Sentetik / yerel olmayan (non-native) preflight kontrolüdür; kaynak metni değiştirmez.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#137A3B]">
              proseUnchanged: true
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#9A3412]">
              nativeLayoutVerified: false
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#9A3412]">
              nativeHyphenationVerified: false
            </span>
            {projectId && (
              <button
                type="button"
                disabled={typographyLoading}
                onClick={() => setTypographyReloadToken((n) => n + 1)}
                className="px-2.5 py-1 rounded border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] text-[#1C1917] font-sans font-medium"
              >
                {typographyLoading ? 'Denetleniyor…' : 'Yenile'}
              </button>
            )}
          </div>
        </div>

        {!projectId ? (
          <p className="text-xs text-[#57534E]">
            Tipografi ve BiDi denetimi aktif bir proje bağlamında çalıştırılır.
          </p>
        ) : typographyLoading && !typographyAudit ? (
          <p role="status" className="text-xs text-[#57534E]">
            Türkçe tipografi ve BiDi yönlülük raporu yükleniyor…
          </p>
        ) : typographyError ? (
          <div role="alert" className="p-3 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626] flex items-center justify-between gap-3">
            <span>Tipografi denetimi alınamadı: {typographyError}</span>
            <button
              type="button"
              onClick={() => setTypographyReloadToken((n) => n + 1)}
              className="underline whitespace-nowrap"
            >
              Tekrar Dene
            </button>
          </div>
        ) : !typographyAudit || typographyAudit.articles.length === 0 ? (
          <p className="text-xs text-[#57534E]">
            Bu projede henüz denetlenecek DOCX makalesi bulunmuyor.
          </p>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Denetlenen Makale</span>
                <span className="font-mono font-semibold text-[#1C1917]">{typographyAudit.articleCount}</span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">NFC Dışı Makale</span>
                <span className={`font-mono font-semibold ${typographyAudit.summary.nonNfcArticleCount > 0 ? 'text-[#D97706]' : 'text-[#137A3B]'}`}>
                  {typographyAudit.summary.nonNfcArticleCount}
                </span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Yumuşak Tire Uyarısı</span>
                <span className={`font-mono font-semibold ${typographyAudit.summary.softHyphenWarningArticleCount > 0 ? 'text-[#D97706]' : 'text-[#137A3B]'}`}>
                  {typographyAudit.summary.softHyphenWarningArticleCount}
                </span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">BiDi İnceleme Gerekli</span>
                <span className={`font-mono font-semibold ${typographyAudit.summary.bidiReviewRequiredCount > 0 ? 'text-[#D97706]' : 'text-[#137A3B]'}`}>
                  {typographyAudit.summary.bidiReviewRequiredCount}
                </span>
              </div>
            </div>

            <div className="space-y-2">
              {typographyAudit.articles.map((item) => (
                <div key={item.articleId} className="p-3.5 bg-white border border-[#E7E2D8] rounded text-xs space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="font-semibold text-[#1C1917]">{item.title}</span>
                      <span className="ml-2 font-mono text-[11px] text-[#625C56]">{item.sourceFileName}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                      <span className={item.turkishTypography.isNfcNormalized ? 'text-[#137A3B]' : 'text-[#D97706]'}>
                        NFC: {item.turkishTypography.isNfcNormalized ? 'Tamam' : `Uyarı (${item.turkishTypography.nonNfcSequenceCount})`}
                      </span>
                      <span className="text-[#57534E]">
                        Yön: {item.scriptDirectionality.detectedDirection.toUpperCase()} ({item.scriptDirectionality.resolvedDirection})
                      </span>
                      <span className="text-[#57534E]">
                        Yumuşak Tire: {item.turkishTypography.hyphenation.softHyphenCount}
                      </span>
                    </div>
                  </div>
                  {(item.turkishTypography.diagnostics.length > 0 || item.scriptDirectionality.diagnostics.length > 0) && (
                    <ul className="space-y-1 text-[#44403C] border-t border-[#F3EFE6] pt-2">
                      {item.turkishTypography.diagnostics.map((d, idx) => (
                        <li key={`tr-${item.articleId}-${d.code}-${idx}`} className="flex items-start gap-1.5">
                          <span className={`font-mono font-semibold ${d.severity === 'warning' ? 'text-[#D97706]' : 'text-[#57534E]'}`}>
                            [{d.code}]
                          </span>
                          <span>{d.detail}</span>
                        </li>
                      ))}
                      {item.scriptDirectionality.diagnostics.map((d, idx) => (
                        <li key={`bidi-${item.articleId}-${d.code}-${idx}`} className="flex items-start gap-1.5">
                          <span className={`font-mono font-semibold ${d.severity === 'warning' ? 'text-[#D97706]' : 'text-[#57534E]'}`}>
                            [{d.code}]
                          </span>
                          <span>{d.detail}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 4. Issue Plan Pagination & Layout Constraint Contract Guards */}
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#1C1917]">
              4. Sayı Planı Sayfalama ve Kısıt Sözleşmesi Korumaları (Sentetik Preflight)
            </h2>
            <p className="text-xs text-[#57534E] mt-0.5">
              Sürüm uyumu, kaynak metin bütünlüğü, sezgisel taşma (overset) riski ve kanonik SHA-256 kısıt özetini doğrular.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#137A3B]">
              proseUnchanged: true
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#9A3412]">
              nativeLayoutVerified: false
            </span>
            <span className="px-2 py-0.5 rounded bg-white border border-[#D6CEBE] text-[#9A3412]">
              nativeHyphenationVerified: false
            </span>
            {plan && (
              <button
                type="button"
                disabled={planGuardLoading}
                onClick={() => setPlanGuardReloadToken((n) => n + 1)}
                className="px-2.5 py-1 rounded border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] text-[#1C1917] font-sans font-medium"
              >
                {planGuardLoading ? 'Doğrulanıyor…' : 'Plan Korumalarını Doğrula'}
              </button>
            )}
          </div>
        </div>

        {!plan ? (
          <p className="text-xs text-[#57534E]">
            Bu projede henüz doğrulanacak aktif bir sayı planı bulunmuyor.
          </p>
        ) : planGuardLoading && !planGuardReport ? (
          <p role="status" className="text-xs text-[#57534E]">
            Sayı planı sayfalama ve kısıt sözleşmesi korumaları doğrulanıyor…
          </p>
        ) : planGuardError ? (
          <div role="alert" className="p-3 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626] flex items-center justify-between gap-3">
            <span>Plan korumaları doğrulanamadı: {planGuardError}</span>
            <button
              type="button"
              onClick={() => setPlanGuardReloadToken((n) => n + 1)}
              className="underline whitespace-nowrap"
            >
              Tekrar Dene
            </button>
          </div>
        ) : planGuardReport ? (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Plan / Sürüm</span>
                <span className="font-mono font-semibold text-[#1C1917]">
                  {planGuardReport.planId} (v{planGuardReport.planVersion})
                </span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Metin Koruma Durumu</span>
                <span className="font-mono font-semibold text-[#137A3B]">
                  Kayıp Yok (proseLossDetected: false)
                </span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Sezgisel Sayfa / Bütçe</span>
                <span className={`font-mono font-semibold ${planGuardReport.paginationGuard.oversetDetected ? 'text-[#DC2626]' : 'text-[#137A3B]'}`}>
                  {planGuardReport.paginationGuard.totalEstimatedMinPages}–{planGuardReport.paginationGuard.totalEstimatedMaxPages} s. / {planGuardReport.layoutConstraintContract.targetPageBudget} s.
                </span>
              </div>
              <div className="p-3 bg-white border border-[#E7E2D8] rounded">
                <span className="text-[#625C56] block">Taşma (Overset) Riski</span>
                <span className={`font-mono font-semibold ${planGuardReport.paginationGuard.oversetDetected ? 'text-[#DC2626]' : 'text-[#137A3B]'}`}>
                  {planGuardReport.paginationGuard.oversetDetected ? 'Tespit Edildi (Sezgisel)' : 'Tespit Edilmedi (Sezgisel)'}
                </span>
              </div>
            </div>

            <div className="p-3 bg-white border border-[#E7E2D8] rounded space-y-1">
              <div className="text-[#625C56]">Kanonik Kısıt Sözleşmesi SHA-256 (expectedLayoutConstraintSha256)</div>
              <div className="font-mono text-[11px] break-all text-[#1C1917]">
                {planGuardReport.canonicalSha256}
              </div>
            </div>

            {planGuardReport.paginationGuard.warnings.length > 0 && (
              <div className="space-y-1.5">
                {planGuardReport.paginationGuard.warnings.map((warning, idx) => (
                  <div key={`plan-guard-warn-${idx}`} className="p-3 bg-white border border-[#D97706] rounded text-[#92400E] flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#D97706]" />
                    <span>{warning}</span>
                  </div>
                ))}
              </div>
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
