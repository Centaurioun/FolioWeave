import React from 'react';
import { Download, Play, ShieldAlert } from 'lucide-react';
import type {
  IdmlInspectionReport,
  IdmlInspectionReportSummary,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type { HealthResponse, NativeJobSummary } from '../../lib/api.ts';
import { JobProgressPanel } from '../JobProgressPanel.tsx';
import { OperatorStatusAndDiagnosticsPanel } from '../OperatorStatusAndDiagnosticsPanel.tsx';
import { getRenderStatusPresentation } from './qualityIndicators.ts';

export type DurableInspectionResult = {
  jobId: string;
  status: string;
  job?: { jobId: string; state: string; jobVersion: number };
  artifacts: Array<{ kind: string; fileId: string; sha256: string; validationStatus: string }>;
  warnings: string[];
};

export type ProductionOutputResult = {
  jobId: string;
  status: string;
  job?: { jobId: string; state: string; jobVersion: number };
  artifacts: Array<{
    kind: string;
    fileId: string;
    sha256: string;
    validationStatus: string;
    fileName?: string;
  }>;
  warnings: string[];
};

export const ExportProductionPackagePanel: React.FC<{
  isBusy: boolean;
  isGeneratingProduction: boolean;
  plan: VersionedIssuePlan | null;
  sourceFileId?: string;
  productionError: string | null;
  productionResult: ProductionOutputResult | null;
  onGenerateProductionOutput: () => void;
}> = ({
  isBusy,
  isGeneratingProduction,
  plan,
  sourceFileId,
  productionError,
  productionResult,
  onGenerateProductionOutput,
}) => (
  <section
    className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4"
    aria-labelledby="production-package-heading"
  >
    <div>
      <h2 id="production-package-heading" className="text-base font-semibold text-[#1C1917]">
        Kaynak Koruyan Sayı Teslim Paketi
      </h2>
      <p className="mt-1 text-xs text-[#57534E]">
        Özgün IDML/DOCX baytları, sayı planı, sıralı makale içerik defterleri, Story/frame eşleme kaydı, uyarılar ve SHA-256 manifesti. İçerik IDML Story&apos;lerine yazılmaz; paket tasarımcıya inceleme ve yerel InDesign uygulaması için hazırlanır, PDF provası değildir.
      </p>
    </div>
    <button
      type="button"
      disabled={isBusy || isGeneratingProduction || !plan || !sourceFileId}
      onClick={onGenerateProductionOutput}
      className="px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 rounded-md"
    >
      {isGeneratingProduction ? 'Teslim paketi hazırlanıyor…' : 'Yeni Sayı Teslim Paketi Oluştur'}
    </button>
    {productionError && (
      <p role="alert" className="text-xs text-[#DC2626]">
        {productionError}
      </p>
    )}
    {productionResult && (
      <div className="space-y-2 p-3 bg-white border border-[#D6CEBE] rounded-md text-xs">
        <JobProgressPanel
          jobId={productionResult.job?.jobId ?? productionResult.jobId}
          state={
            productionResult.job?.state ??
            (productionResult.status === 'completed' ? 'succeeded' : productionResult.status)
          }
          jobVersion={productionResult.job?.jobVersion}
          warnings={productionResult.warnings}
        />
        {productionResult.artifacts.map((artifact) => (
          <div key={artifact.fileId} className="flex flex-wrap items-center gap-3">
            <a
              className="underline text-[#9A3412]"
              href={`/api/artifacts/${encodeURIComponent(artifact.fileId)}/download`}
            >
              {artifact.fileName ?? 'Üretim paketini indir'}
            </a>
            <code>{artifact.sha256}</code>
            <span>{artifact.validationStatus}</span>
          </div>
        ))}
        {productionResult.warnings.map((warning, index) => (
          <p key={index} className="text-[#92400E]">
            Uyarı: {warning}
          </p>
        ))}
      </div>
    )}
  </section>
);

export const ExportJobHistoryPanel: React.FC<{
  jobHistory: NativeJobSummary[];
  isLoadingJobHistory: boolean;
  jobHistoryError: string | null;
  onRefreshJobHistory: () => void;
}> = ({ jobHistory, isLoadingJobHistory, jobHistoryError, onRefreshJobHistory }) => (
  <section
    className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4"
    aria-labelledby="job-history-heading"
  >
    <div className="flex items-center justify-between gap-3">
      <div>
        <h2 id="job-history-heading" className="text-base font-semibold text-[#1C1917]">
          Kalıcı iş geçmişi
        </h2>
        <p className="text-xs text-[#57534E]">
          Kurtarılan işler ve belirsiz sonuçlar bu listede sayfa yenilemesinden sonra da görünür.
        </p>
      </div>
      <button
        type="button"
        onClick={onRefreshJobHistory}
        disabled={isLoadingJobHistory}
        className="rounded border border-[#D6CEBE] px-3 py-2 text-xs disabled:opacity-50"
      >
        {isLoadingJobHistory ? 'Geçmiş yenileniyor…' : 'İş geçmişini yenile'}
      </button>
    </div>
    {jobHistoryError && <p role="alert">İş geçmişi yüklenemedi: {jobHistoryError}</p>}
    {!jobHistoryError && !isLoadingJobHistory && jobHistory.length === 0 && (
      <p role="status">Bu projede kalıcı iş kaydı yok.</p>
    )}
    <p className="text-xs text-[#625C56]">
      İş geçmişi salt okunurdur. İptal, otomatik yeniden deneme veya sonucu operatörce değiştirme desteklenmiyor; belirsiz sonuçlarda kayıt ve mevcut çıktıları inceleyin.
    </p>
    <div className="space-y-3">
      {jobHistory.map((job) => (
        <article key={job.jobId} className="rounded border border-[#D6CEBE] bg-white p-3 space-y-2">
          <JobProgressPanel
            jobId={job.jobId}
            state={job.state}
            jobVersion={job.jobVersion}
            failureCode={job.failureCode}
          />
          <p className="text-xs text-[#57534E]">
            Oluşturuldu: {new Date(job.createdAt).toLocaleString()} · Güncellendi:{' '}
            {new Date(job.updatedAt).toLocaleString()}
          </p>
          {job.resultArtifactIds.length > 0 ? (
            <ul className="list-disc pl-5 text-xs">
              {job.resultArtifactIds.map((artifactId) => (
                <li key={artifactId}>
                  <a
                    className="underline text-[#9A3412]"
                    href={`/api/artifacts/${encodeURIComponent(artifactId)}/download`}
                  >
                    İş çıktısını indir · {artifactId}
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-[#625C56]">Bu iş kaydında indirilebilir çıktı kimliği yok.</p>
          )}
        </article>
      ))}
    </div>
  </section>
);

export const ExportPhaseAManifestsPanel: React.FC<{
  plan: VersionedIssuePlan | null;
  reportList: Array<IdmlInspectionReport | IdmlInspectionReportSummary>;
  onDownloadReport: (rep: IdmlInspectionReport | IdmlInspectionReportSummary) => void;
}> = ({ plan, reportList, onDownloadReport }) => (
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
          <span>
            Sayı Planını İndir ({plan.planId} · v{plan.version})
          </span>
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
            onClick={() => onDownloadReport(rep)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{rep.fileName} Raporu</span>
          </button>
        ))}
      </div>
    </div>
  </div>
);

export const ExportRendererAdaptersPanel: React.FC<{
  health: HealthResponse | null;
  isBusy: boolean;
  isRunningInspection: boolean;
  visibleRenderError: string | null;
  visibleRenderResult: DurableInspectionResult | null;
  onRunDurableInspection: (adapterId: string) => void;
}> = ({
  health,
  isBusy,
  isRunningInspection,
  visibleRenderError,
  visibleRenderResult,
  onRunDurableInspection,
}) => (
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
          onClick={() => onRunDurableInspection('dry-run-structural-validator')}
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
          onClick={() => onRunDurableInspection('adobe-indesign-uxp-bridge')}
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

    {visibleRenderResult &&
      (() => {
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
              <span className={presentation.statusClassName}>{presentation.badgeLabel}</span>
            </div>
            {presentation.notice && <div className="text-[#92400E]">{presentation.notice}</div>}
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
);
