import React, { useEffect, useRef, useState } from 'react';
import {
  Download,
  Play,
  ShieldAlert,
} from 'lucide-react';
import { JobProgressPanel } from './JobProgressPanel.tsx';
import { OperatorStatusAndDiagnosticsPanel } from './OperatorStatusAndDiagnosticsPanel.tsx';
import type { HealthResponse, NativeJobSummary } from '../lib/api.ts';
import type {
  IdmlInspectionReport,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';

// ---------------------------------------------------------------------------
// 08. DIŞA AKTARIM (EXPORTS & RENDER ADAPTERS) VIEW
// ---------------------------------------------------------------------------

export interface RenderStatusPresentation {
  panelState: string;
  statusClassName: string;
  badgeLabel: string;
  isVisuallyVerified: boolean;
  isNativeAppVerified: boolean;
  notice: string | null;
}

export function getRenderStatusPresentation(
  status: string,
  jobState?: string,
): RenderStatusPresentation {
  if (status === 'visually-verified') {
    return {
      panelState: jobState ?? 'succeeded',
      statusClassName: 'text-[#137A3B] font-semibold',
      badgeLabel: status,
      isVisuallyVerified: true,
      isNativeAppVerified: false,
      notice: null,
    };
  }
  if (status === 'native-app-verified') {
    return {
      panelState: jobState ?? 'succeeded',
      statusClassName: 'text-[#137A3B] font-semibold',
      badgeLabel: status,
      isVisuallyVerified: false,
      isNativeAppVerified: true,
      notice: null,
    };
  }
  if (status === 'structurally-validated') {
    return {
      panelState: jobState && jobState !== 'succeeded' ? jobState : 'structurally-validated',
      statusClassName: 'text-[#B45309] font-semibold',
      badgeLabel: `${status} (Yerel InDesign doğrulaması yapılmadı)`,
      isVisuallyVerified: false,
      isNativeAppVerified: false,
      notice: 'Yapısal ön doğrulama tamamlandı; yerel Adobe InDesign doğrulaması henüz yapılmadı.',
    };
  }
  if (status === 'failed') {
    return {
      panelState: jobState ?? 'failed',
      statusClassName: 'text-[#DC2626] font-semibold',
      badgeLabel: status,
      isVisuallyVerified: false,
      isNativeAppVerified: false,
      notice: null,
    };
  }
  return {
    panelState: jobState ?? status,
    statusClassName: 'text-[#B45309] font-semibold',
    badgeLabel: status,
    isVisuallyVerified: false,
    isNativeAppVerified: false,
    notice: null,
  };
}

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
  health?: HealthResponse | null;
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
}> = ({ projectId, plan, idmlReports, files, health = null, onRunRenderJob, onGenerateProductionOutput, onLoadJobHistory, isBusy }) => {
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
            <OperatorStatusAndDiagnosticsPanel health={health} mode="compact" />
          </div>
        </div>

        {visibleRenderError && (
          <p role="alert" className="text-xs text-[#DC2626]">
            {visibleRenderError}
          </p>
        )}

        {visibleRenderResult && (() => {
          const presentation = getRenderStatusPresentation(
            visibleRenderResult.status,
            visibleRenderResult.job?.state,
          );
          return (
            <div className="p-4 bg-[#F3EFE6] border border-[#D6CEBE] rounded font-mono text-xs space-y-1.5">
              <JobProgressPanel
                jobId={visibleRenderResult.job?.jobId ?? visibleRenderResult.jobId}
                state={presentation.panelState}
                jobVersion={visibleRenderResult.job?.jobVersion}
                warnings={visibleRenderResult.warnings}
              />
              <div>
                <strong>İş Kimliği (jobId):</strong> {visibleRenderResult.jobId} ·{' '}
                <strong>Durum (RenderStatus):</strong>{' '}
                <span className={presentation.statusClassName}>
                  {presentation.badgeLabel}
                </span>
              </div>
              {presentation.notice && (
                <div className="text-[#92400E]">
                  {presentation.notice}
                </div>
              )}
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
          );
        })()}
      </div>
    </div>
  );
};
