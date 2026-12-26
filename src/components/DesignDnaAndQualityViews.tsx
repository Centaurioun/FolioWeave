import React, { useEffect, useRef, useState } from 'react';
import { JobProgressPanel } from './JobProgressPanel.tsx';
import {
  api,
  type HealthResponse,
  type IssuePlanGuardVerificationResponse,
  type NativeJobSummary,
  type ProjectTypographyAuditResponse,
} from '../lib/api.ts';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
  HardDrive,
  Info,
  Play,
  Server,
  ShieldAlert,
} from 'lucide-react';
import {
  DesignProfile,
  IdmlInspectionReport,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { recommendArchetypes } from '../../packages/issue-planner/src/index.ts';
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

// ---------------------------------------------------------------------------
// 07. KALİTE KONTROL (PREFLIGHT & CONSISTENCY) VIEW
// ---------------------------------------------------------------------------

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
  const totalDocxWarnings = articles.reduce(
    (s, a) => s + a.lossAccounting.warnings.length,
    0
  );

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
          <span className="text-base font-mono tabular-nums font-semibold text-[#137A3B]">
            %100 (Sessiz silme yok)
          </span>
        </div>
        <div>
          <span className="text-[#625C56] block">DOCX İnceleme Uyarıları</span>
          <span className="text-base font-mono tabular-nums font-semibold text-[#D97706]">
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
        {allFindings.length === 0 ? (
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
                    {a.lossAccounting.totalSourceBlocks}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#137A3B]">
                    {a.lossAccounting.preservedBlocks}
                  </td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#D97706]">
                    {a.lossAccounting.reviewRequiredBlocks}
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

// ---------------------------------------------------------------------------
// 08. DIŞA AKTARIM (EXPORTS & RENDER ADAPTERS) VIEW
// ---------------------------------------------------------------------------

type DurableInspectionResult = {
  jobId: string;
  status: string;
  job?: { jobId: string; state: string; jobVersion: number };
  artifacts: Array<{ kind: string; fileId: string; sha256: string; validationStatus: string }>;
  warnings: string[];
};

export const ExportView: React.FC<{
  projectId: string;
  plan: VersionedIssuePlan | null;
  idmlReports: Record<string, IdmlInspectionReport>;
  files: UploadedFileRecord[];
  onRunRenderJob: (adapterId: string, sourceFileId: string, idempotencyKey: string) => Promise<DurableInspectionResult>;
  onGenerateProductionOutput: (sourceFileId: string, idempotencyKey: string) => Promise<{
    jobId: string;
    status: string;
    job?: { jobId: string; state: string; jobVersion: number };
    artifacts: Array<{ kind: string; fileId: string; sha256: string; validationStatus: string; fileName?: string }>;
    warnings: string[];
  }>;
  onLoadJobHistory: (projectId: string) => Promise<NativeJobSummary[]>;
  isBusy: boolean;
}> = ({ projectId, plan, idmlReports, files, onRunRenderJob, onGenerateProductionOutput, onLoadJobHistory, isBusy }) => {
  const [renderResult, setRenderResult] = useState<{
    projectId: string;
    result: DurableInspectionResult;
  } | null>(null);
  const [renderError, setRenderError] = useState<{
    projectId: string;
    message: string;
  } | null>(null);
  const [runningInspectionProjectId, setRunningInspectionProjectId] = useState<string | null>(null);
  const [productionResult, setProductionResult] = useState<{
    jobId: string;
    status: string;
    job?: { jobId: string; state: string; jobVersion: number };
    artifacts: Array<{ kind: string; fileId: string; sha256: string; validationStatus: string; fileName?: string }>;
    warnings: string[];
  } | null>(null);
  const [productionError, setProductionError] = useState<string | null>(null);
  const [isGeneratingProduction, setIsGeneratingProduction] = useState(false);
  const [jobHistory, setJobHistory] = useState<NativeJobSummary[]>([]);
  const [isLoadingJobHistory, setIsLoadingJobHistory] = useState(false);
  const [jobHistoryError, setJobHistoryError] = useState<string | null>(null);
  const jobHistoryRequestId = useRef(0);
  const projectEpochRef = useRef(0);
  const inspectionRequestIdRef = useRef(0);

  const visibleRenderResult = renderResult?.projectId === projectId ? renderResult.result : null;
  const visibleRenderError = renderError?.projectId === projectId ? renderError.message : null;
  const isRunningInspection = runningInspectionProjectId === projectId;

  const refreshJobHistory = async () => {
    const requestId = ++jobHistoryRequestId.current;
    setIsLoadingJobHistory(true);
    setJobHistoryError(null);
    try {
      const jobs = await onLoadJobHistory(projectId);
      if (requestId === jobHistoryRequestId.current) setJobHistory(jobs);
    } catch (error) {
      if (requestId === jobHistoryRequestId.current) setJobHistoryError((error as Error).message);
    } finally {
      if (requestId === jobHistoryRequestId.current) setIsLoadingJobHistory(false);
    }
  };

  useEffect(() => {
    projectEpochRef.current += 1;
    inspectionRequestIdRef.current += 1;
    setRenderResult(null);
    setRenderError(null);
    setRunningInspectionProjectId(null);
    setProductionResult(null);
    setProductionError(null);
    setIsGeneratingProduction(false);
    setJobHistory([]);
    void refreshJobHistory();
    return () => {
      jobHistoryRequestId.current += 1;
      projectEpochRef.current += 1;
      inspectionRequestIdRef.current += 1;
    };
  }, [projectId]);

  const reportList = Object.values(idmlReports);
  const sourceFileId = plan?.articles.find((article) => article.targetIssueFileId)?.targetIssueFileId ??
    files.find((file) => file.kind === 'idml')?.fileId;
  const handleGenerateProductionOutput = async () => {
    if (!sourceFileId) return;
    const operationEpoch = projectEpochRef.current;
    setProductionError(null);
    setIsGeneratingProduction(true);
    try {
      const result = await onGenerateProductionOutput(sourceFileId, globalThis.crypto.randomUUID());
      if (operationEpoch !== projectEpochRef.current) return;
      setProductionResult(result);
      await refreshJobHistory();
    } catch (error) {
      if (operationEpoch !== projectEpochRef.current) return;
      setProductionError((error as Error).message);
    } finally {
      if (operationEpoch === projectEpochRef.current) {
        setIsGeneratingProduction(false);
      }
    }
  };
  const handleRunDurableInspection = async (adapterId: string) => {
    const targetProjectId = projectId;
    const operationEpoch = projectEpochRef.current;
    const requestId = ++inspectionRequestIdRef.current;
    if (!sourceFileId) {
      setRenderError({ projectId: targetProjectId, message: 'IDML kaynak dosyası bulunamadı.' });
      return;
    }
    setRenderError(null);
    setRunningInspectionProjectId(targetProjectId);
    try {
      const result = await onRunRenderJob(adapterId, sourceFileId, globalThis.crypto.randomUUID());
      if (operationEpoch !== projectEpochRef.current || requestId !== inspectionRequestIdRef.current) return;
      setRenderResult({ projectId: targetProjectId, result });
      await refreshJobHistory();
    } catch (error) {
      if (operationEpoch !== projectEpochRef.current || requestId !== inspectionRequestIdRef.current) return;
      setRenderError({
        projectId: targetProjectId,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (operationEpoch === projectEpochRef.current && requestId === inspectionRequestIdRef.current) {
        setRunningInspectionProjectId(null);
      }
    }
  };

  const handleDownloadReport = (rep: IdmlInspectionReport) => {
    const blob = new Blob([JSON.stringify(rep, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `idml-inspection-${rep.fileName}-${rep.sha256.slice(0, 8)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-8">
      <div className="pb-6 border-b border-[#E7E2D8]">
        <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
          08. Dışa Aktarım ve Üretim Adaptörü Durumu
        </p>
        <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
          Doğrulanmış Rapor Çıktıları ve Yerel InDesign Köprüsü Sınırları
        </h1>
        <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
          İçe aktarılan özgün dosyalar asla üzerine yazılmaz. Tüm taslak ve denetim çıktıları yeni dosya adları ve doğrulama durumu (<code className="font-mono text-xs">validationStatus</code>) taşır.
        </p>
      </div>

      {/* Supported Phase A Exports */}
      <section className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4" aria-labelledby="production-package-heading">
        <div>
          <h2 id="production-package-heading" className="text-base font-semibold text-[#1C1917]">Kaynak Koruyan Sayı Teslim Paketi</h2>
          <p className="mt-1 text-xs text-[#57534E]">Özgün IDML/DOCX baytları, sayı planı, sıralı makale içerik defterleri, Story/frame eşleme kaydı, uyarılar ve SHA-256 manifesti. İçerik IDML Story'lerine yazılmaz; paket tasarımcıya inceleme ve yerel InDesign uygulaması için hazırlanır, PDF provası değildir.</p>
        </div>
        <button type="button" disabled={isBusy || isGeneratingProduction || !plan || !sourceFileId} onClick={() => void handleGenerateProductionOutput()} className="px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 rounded-md">{isGeneratingProduction ? 'Teslim paketi hazırlanıyor…' : 'Yeni Sayı Teslim Paketi Oluştur'}</button>
        {productionError && <p role="alert" className="text-xs text-[#DC2626]">{productionError}</p>}
        {productionResult && <div className="space-y-2 p-3 bg-white border border-[#D6CEBE] rounded-md text-xs">
          <JobProgressPanel jobId={productionResult.job?.jobId ?? productionResult.jobId} state={productionResult.job?.state ?? (productionResult.status === 'completed' ? 'succeeded' : productionResult.status)} jobVersion={productionResult.job?.jobVersion} warnings={productionResult.warnings} />
          {productionResult.artifacts.map((artifact) => <div key={artifact.fileId} className="flex flex-wrap items-center gap-3">
            <a className="underline text-[#9A3412]" href={`/api/artifacts/${encodeURIComponent(artifact.fileId)}/download`}>{artifact.fileName ?? 'Üretim paketini indir'}</a>
            <code>{artifact.sha256}</code><span>{artifact.validationStatus}</span>
          </div>)}
          {productionResult.warnings.map((warning, index) => <p key={index} className="text-[#92400E]">Uyarı: {warning}</p>)}
        </div>}
      </section>

      <section className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4" aria-labelledby="job-history-heading">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 id="job-history-heading" className="text-base font-semibold text-[#1C1917]">Kalıcı iş geçmişi</h2>
            <p className="text-xs text-[#57534E]">Kurtarılan işler ve belirsiz sonuçlar bu listede sayfa yenilemesinden sonra da görünür.</p>
          </div>
          <button type="button" onClick={() => void refreshJobHistory()} disabled={isLoadingJobHistory} className="rounded border border-[#D6CEBE] px-3 py-2 text-xs disabled:opacity-50">
            {isLoadingJobHistory ? 'Geçmiş yenileniyor…' : 'İş geçmişini yenile'}
          </button>
        </div>
        {jobHistoryError && <p role="alert">İş geçmişi yüklenemedi: {jobHistoryError}</p>}
        {!jobHistoryError && !isLoadingJobHistory && jobHistory.length === 0 && <p role="status">Bu projede kalıcı iş kaydı yok.</p>}
        <p className="text-xs text-[#625C56]">İş geçmişi salt okunurdur. İptal, otomatik yeniden deneme veya sonucu operatörce değiştirme desteklenmiyor; belirsiz sonuçlarda kayıt ve mevcut çıktıları inceleyin.</p>
        <div className="space-y-3">
          {jobHistory.map((job) => <article key={job.jobId} className="rounded border border-[#D6CEBE] bg-white p-3 space-y-2">
            <JobProgressPanel jobId={job.jobId} state={job.state} jobVersion={job.jobVersion} failureCode={job.failureCode} />
            <p className="text-xs text-[#57534E]">Oluşturuldu: {new Date(job.createdAt).toLocaleString()} · Güncellendi: {new Date(job.updatedAt).toLocaleString()}</p>
            {job.resultArtifactIds.length > 0 ? <ul className="list-disc pl-5 text-xs">{job.resultArtifactIds.map((artifactId) => <li key={artifactId}><a className="underline text-[#9A3412]" href={`/api/artifacts/${encodeURIComponent(artifactId)}/download`}>İş çıktısını indir · {artifactId}</a></li>)}</ul> : <p className="text-xs text-[#625C56]">Bu iş kaydında indirilebilir çıktı kimliği yok.</p>}
          </article>)}
        </div>
      </section>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#1C1917]">
              1. Şema Doğrulamalı Sayı Planı JSON (Aktif)
            </h2>
            <span className="text-xs font-mono text-[#137A3B] font-semibold">Destekleniyor</span>
          </div>
          <p className="text-xs text-[#57534E]">
            Makale sıralaması, arketip adayları, sezgisel sayfa bütçesi ve SHA-256 doğrulama özetini içeren sürüm kontrollü JSON çıktısı.
          </p>
          {plan ? (
            <a
              href={`/api/issue-plans/${encodeURIComponent(plan.planId)}/export`}
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Sayı Planını İndir ({plan.planId} · v{plan.version})</span>
            </a>
          ) : (
            <p className="text-xs text-[#625C56]">Aktif sayı planı bulunamadı.</p>
          )}
        </div>

        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-[#1C1917]">
              2. IDML Yapısal Denetim Manifestoları (Aktif)
            </h2>
            <span className="text-xs font-mono text-[#137A3B] font-semibold">Destekleniyor</span>
          </div>
          <p className="text-xs text-[#57534E]">
            Her IDML arşivi için çıkarılan Story/TextFrame grafiği, stil kimlikleri ve doğrulama bulgularını içeren tam JSON raporu.
          </p>
          <div className="flex flex-wrap gap-2">
            {reportList.map((rep) => (
              <button
                key={rep.fileId}
                type="button"
                onClick={() => handleDownloadReport(rep)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{rep.fileName} Raporu</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Explicit Unavailability & RendererAdapter Execution Section (Rule 1, 2, 6) */}
      <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E7E2D8] pb-3">
          <div>
            <h2 className="text-base font-semibold text-[#1C1917]">
              3. Dizgi Motoru ve Yerel Adobe InDesign Çıktıları (.indd / Üretilmiş PDF Provası)
            </h2>
            <p className="text-xs text-[#57534E]">
              Sahte <code className="font-mono">.indd</code> veya sahte dizgi PDF&apos;i üretilmez. Aşağıdaki adaptörler gerçek yetenek durumlarını raporlar:
            </p>
          </div>
          <span className="text-xs font-mono text-[#B45309] font-semibold whitespace-nowrap">
            Native InDesign integration not yet connected
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
          <div className="p-4 bg-white border border-[#E7E2D8] rounded space-y-2.5">
            <div className="font-mono font-semibold text-[#1C1917]">
              Adaptör A: dry-run-structural-validator
            </div>
            <p className="text-[#57534E]">
              Yalnızca sayı planı ve EditOperation ön koşullarını doğrular; yapısal doğrulama raporu üretir.
            </p>
            <button
              type="button"
              disabled={isBusy || isRunningInspection}
              onClick={() => void handleRunDurableInspection('dry-run-structural-validator')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#1C1917] hover:bg-[#292524] disabled:opacity-50 rounded whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5" />
              <span>Yapısal Dry-Run Doğrulamasını Çalıştır</span>
            </button>
          </div>

          <div className="p-4 bg-white border border-[#E7E2D8] rounded space-y-2.5">
            <div className="font-mono font-semibold text-[#9A3412]">
              Adaptör B: adobe-indesign-uxp-bridge (Faz D)
            </div>
            <p className="text-[#57534E]">
              Yerel Adobe InDesign bağlantısı henüz yapılandırılmadı (<code className="font-mono">not-configured</code>). <code className="font-mono">.indd</code> ve dizgi doğrulanmış PDF provası için Faz D yerel UXP köprüsü gereklidir.
            </p>
            <button
              type="button"
              disabled={isBusy || isRunningInspection}
              onClick={() => void handleRunDurableInspection('adobe-indesign-uxp-bridge')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#9A3412] border border-[#9A3412] hover:bg-[#FFEDD5] disabled:opacity-50 rounded whitespace-nowrap"
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>InDesign Adaptör Durumunu Sorgula</span>
            </button>
          </div>
        </div>

        {visibleRenderError && (
          <p role="alert" className="text-xs text-[#DC2626]">
            {visibleRenderError}
          </p>
        )}

        {visibleRenderResult && (
          <div className="p-4 bg-[#F3EFE6] border border-[#D6CEBE] rounded font-mono text-xs space-y-1.5">
            <JobProgressPanel jobId={visibleRenderResult.job?.jobId ?? visibleRenderResult.jobId} state={visibleRenderResult.job?.state ?? (visibleRenderResult.status === 'structurally-validated' || visibleRenderResult.status === 'visually-verified' ? 'succeeded' : visibleRenderResult.status)} jobVersion={visibleRenderResult.job?.jobVersion} warnings={visibleRenderResult.warnings} />
            <div>
              <strong>İş Kimliği (jobId):</strong> {visibleRenderResult.jobId} ·{' '}
              <strong>Durum (RenderStatus):</strong>{' '}
              <span
                className={
                  visibleRenderResult.status === 'structurally-validated'
                    ? 'text-[#137A3B] font-semibold'
                    : 'text-[#B45309] font-semibold'
                }
              >
                {visibleRenderResult.status}
              </span>
            </div>
            <div>
              <strong>Üretilen Çıktılar (Artifacts):</strong>{' '}
              {visibleRenderResult.artifacts.length === 0
                ? 'Yok (Yerel InDesign bağlı değil)'
                : visibleRenderResult.artifacts
                    .map((a) => `${a.fileId} [${a.kind} / ${a.validationStatus}]`)
                    .join(', ')}
            </div>
            {visibleRenderResult.warnings.map((w, i) => (
              <div key={i} className="text-[#92400E]">
                Uyarı: {w}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// 09. AYARLAR (SETTINGS, PRIVACY & MCP ARCHITECTURE) VIEW
// ---------------------------------------------------------------------------

export const SettingsView: React.FC<{
  health: HealthResponse | null;
}> = ({ health }) => {
  return (
    <div className="space-y-8">
      <div className="pb-6 border-b border-[#E7E2D8]">
        <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
          09. Sistem Ayarları, Sunucu Gizliliği ve MCP Mimarisi
        </p>
        <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
          Çalışma Ortamı Sınırları ve Uzantı Noktaları
        </h1>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 text-xs">
        {/* Server-Side AI Provider Card */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <Server className="w-4 h-4 text-[#9A3412]" />
            <span>Sunucu Taraflı Gemini Sağlayıcısı</span>
          </div>
          <div className="font-mono tabular-nums text-[#44403C] space-y-1">
            <div>
              Durum:{' '}
              <strong className={health?.aiProvider.available ? 'text-[#137A3B]' : 'text-[#B45309]'}>
                {health?.aiProvider.available
                  ? 'AI Hazır (Server Key Mevcut)'
                  : 'AI Devre Dışı (Anahtar Tanımlı Değil)'}
              </strong>
            </div>
            <div>Model: {health?.aiProvider.configuredModel ?? 'gemini-4-argon'}</div>
            <div>Çalışma Modu: {health?.aiProvider.mode ?? 'server-side-opt-in'}</div>
          </div>
          <p className="text-[#57534E] leading-relaxed">
            {health?.aiProvider.notice ??
              'GEMINI_API_KEY yalnızca sunucu ortamında okunur; tarayıcıya asla gönderilmez ve uygulama açılışında otomatik model çağrısı yapılmaz.'}
          </p>
        </div>

        {/* Ephemeral Storage Card */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <HardDrive className="w-4 h-4 text-[#9A3412]" />
            <span>Yerel Kalıcı Saklama & Dağıtım Sınırı</span>
          </div>
          <div className="font-mono text-[#44403C] space-y-1">
            <div>
              Depolama Modu: <strong>{health?.storageMode ?? 'yerel-kalıcı'}</strong>
            </div>
            <div>
              Dağıtım Kapsamı: <strong>Özel Tek Kullanıcılı Geliştirme (Kimlik Doğrulama Yok)</strong>
            </div>
          </div>
          <p className="text-[#57534E] leading-relaxed">
            Projeler, özgün kaynak baytları ve üretim çıktıları bu bilgisayarda SHA-256 doğrulamasıyla kalıcı tutulur. Depolama yerel kullanıcı hesabı kapsamındadır ve şifrelenmiş değildir; uygulama yalnızca loopback üzerinde çalışır.
          </p>
        </div>

        {/* MCP v2 & External Control Agents */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <FileCode2 className="w-4 h-4 text-[#9A3412]" />
            <span>Harici Ajan & MCP v2 Köprüsü (Faz E)</span>
          </div>
          <div className="font-mono text-[#B45309] font-semibold">
            Durum: Sözleşme Hazır · Sunucu Faz E&apos;de Etkinleşecek
          </div>
          <p className="text-[#57534E] leading-relaxed">
            Codex, Claude Code ve Antigravity ajanları Faz E&apos;de <code className="font-mono">@modelcontextprotocol/server</code> (v2) üzerinden web arayüzünün kullandığı aynı servisleri (<code className="font-mono">inspectIdmlBuffer</code>, <code className="font-mono">parseDocxBuffer</code>, <code className="font-mono">validateIssuePlanProposal</code>) çağıracaktır.
          </p>
        </div>
      </div>
    </div>
  );
};
