import React, { useEffect, useRef, useState } from 'react';
import type {
  IdmlInspectionReport,
  IdmlInspectionReportSummary,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import type { HealthResponse, NativeJobSummary } from '../../lib/api.ts';
import { downloadIdmlInspectionReportJson } from '../../lib/export-report-download.ts';
import {
  ExportJobHistoryPanel,
  ExportPhaseAManifestsPanel,
  ExportProductionPackagePanel,
  ExportRendererAdaptersPanel,
  type DurableInspectionResult,
  type ProductionOutputResult,
} from './ExportDetailPanels.tsx';

export interface ExportViewProps {
  projectId: string;
  plan: VersionedIssuePlan | null;
  idmlReports: Record<string, IdmlInspectionReport | IdmlInspectionReportSummary>;
  files: UploadedFileRecord[];
  health?: HealthResponse | null;
  onRunRenderJob: (
    adapterId: string,
    sourceFileId: string,
    idempotencyKey: string,
  ) => Promise<DurableInspectionResult>;
  onGenerateProductionOutput: (
    sourceFileId: string,
    idempotencyKey: string,
  ) => Promise<ProductionOutputResult>;
  onLoadJobHistory: (projectId: string) => Promise<NativeJobSummary[]>;
  onDownloadIdmlReport?: (fileId: string) => Promise<IdmlInspectionReport | null>;
  isBusy: boolean;
}

export const ExportView: React.FC<ExportViewProps> = ({
  projectId,
  plan,
  idmlReports,
  files,
  health = null,
  onRunRenderJob,
  onGenerateProductionOutput,
  onLoadJobHistory,
  onDownloadIdmlReport,
  isBusy,
}) => {
  const [renderResult, setRenderResult] = useState<{
    projectId: string;
    result: DurableInspectionResult;
  } | null>(null);
  const [renderError, setRenderError] = useState<{
    projectId: string;
    message: string;
  } | null>(null);
  const [runningInspectionProjectId, setRunningInspectionProjectId] = useState<string | null>(null);
  const [productionResult, setProductionResult] = useState<ProductionOutputResult | null>(null);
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
  const sourceFileId =
    plan?.articles.find((article) => article.targetIssueFileId)?.targetIssueFileId ??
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

  const handleDownloadReport = async (rep: IdmlInspectionReport | IdmlInspectionReportSummary) => {
    const operationEpoch = projectEpochRef.current;
    await downloadIdmlInspectionReportJson({
      report: rep,
      onDownloadIdmlReport,
      isStillCurrent: () => operationEpoch === projectEpochRef.current,
    });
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

      <ExportProductionPackagePanel
        isBusy={isBusy}
        isGeneratingProduction={isGeneratingProduction}
        plan={plan}
        sourceFileId={sourceFileId}
        productionError={productionError}
        productionResult={productionResult}
        onGenerateProductionOutput={() => void handleGenerateProductionOutput()}
      />

      <ExportJobHistoryPanel
        jobHistory={jobHistory}
        isLoadingJobHistory={isLoadingJobHistory}
        jobHistoryError={jobHistoryError}
        onRefreshJobHistory={() => void refreshJobHistory()}
      />

      <ExportPhaseAManifestsPanel
        plan={plan}
        reportList={reportList}
        onDownloadReport={handleDownloadReport}
      />

      <ExportRendererAdaptersPanel
        health={health}
        isBusy={isBusy}
        isRunningInspection={isRunningInspection}
        visibleRenderError={visibleRenderError}
        visibleRenderResult={visibleRenderResult}
        onRunDurableInspection={(adapterId) => void handleRunDurableInspection(adapterId)}
      />
    </div>
  );
};
