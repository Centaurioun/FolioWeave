import type { IdmlInspectionReport, IdmlInspectionReportSummary } from '../../packages/contracts/src/index.ts';

export async function downloadIdmlInspectionReportJson(params: {
  report: IdmlInspectionReport | IdmlInspectionReportSummary;
  onDownloadIdmlReport?: (fileId: string) => Promise<IdmlInspectionReport | null>;
  isStillCurrent: () => boolean;
}): Promise<void> {
  const { report, onDownloadIdmlReport, isStillCurrent } = params;
  const fullReport =
    'spreads' in report
      ? report
      : onDownloadIdmlReport
      ? await onDownloadIdmlReport(report.fileId)
      : report;
  if (!fullReport || !isStillCurrent()) return;
  const blob = new Blob([JSON.stringify(fullReport, null, 2)], {
    type: 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `idml-inspection-${fullReport.fileName}-${fullReport.sha256.slice(0, 8)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}
