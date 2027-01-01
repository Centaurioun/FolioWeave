import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, History, RefreshCw } from 'lucide-react';
import type { IssuePlanTransitionAuditRecord } from '../../packages/contracts/src/index.ts';

export interface IssuePlanTransitionAuditPanelProps {
  planId: string;
  planVersion: number;
  onLoadTransitions: (planId: string) => Promise<IssuePlanTransitionAuditRecord[] | null>;
  initialExpanded?: boolean;
  initialRecords?: readonly IssuePlanTransitionAuditRecord[];
}

export function formatTransitionTypeLabel(
  transitionType: IssuePlanTransitionAuditRecord['transitionType']
): string {
  return transitionType === 'remove-section'
    ? 'Kalıcı Bölüm Kaldırma'
    : 'Makale Üyeliği Yeniden Atama';
}

export function formatAuditTimestamp(isoString: string): string {
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) {
    return isoString;
  }
  return parsed.toLocaleString('tr-TR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export const IssuePlanTransitionAuditPanel: React.FC<IssuePlanTransitionAuditPanelProps> = ({
  planId,
  planVersion,
  onLoadTransitions,
  initialExpanded = false,
  initialRecords,
}) => {
  const [isExpanded, setIsExpanded] = useState(initialExpanded);
  const [records, setRecords] = useState<readonly IssuePlanTransitionAuditRecord[]>(
    initialRecords ?? []
  );
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const loadHistory = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const next = await onLoadTransitions(planId);
      if (seq !== requestSeqRef.current || next === null) return;
      setRecords(next);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setErrorMessage((err as Error).message);
    } finally {
      if (seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, [onLoadTransitions, planId]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory, planId, planVersion]);

  return (
    <section
      aria-labelledby="issue-transition-audit-heading"
      className="rounded-md border border-[#E7E2D8] bg-[#FBF9F5] overflow-hidden"
    >
      <div className="px-4 py-3 bg-[#F3EFE6] border-b border-[#E7E2D8] flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setIsExpanded((value) => !value)}
          aria-expanded={isExpanded}
          aria-controls="issue-transition-audit-body"
          className="inline-flex items-center gap-2 text-left text-xs font-semibold uppercase tracking-wider text-[#1C1917] hover:text-[#9A3412]"
        >
          <History className="w-3.5 h-3.5 text-[#9A3412]" />
          <span id="issue-transition-audit-heading">
            Bölüm Geçiş Denetim Geçmişi ({records.length})
          </span>
          {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>

        <div className="flex items-center gap-2 text-[11px] font-mono text-[#625C56]">
          <span>
            {planId} · v{planVersion}
          </span>
          <button
            type="button"
            disabled={isLoading}
            onClick={() => void loadHistory()}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-sans font-medium text-[#1C1917] bg-white border border-[#D6CEBE] hover:bg-[#FBF9F5] rounded disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${isLoading ? 'animate-spin' : ''}`} />
            <span>{isLoading ? 'Yükleniyor…' : 'Yenile'}</span>
          </button>
        </div>
      </div>

      {isExpanded && (
        <div id="issue-transition-audit-body" className="p-4 space-y-3 bg-white">
          <p className="text-xs text-[#57534E]">
            Salt-okunur denetim kayıtları (<code className="font-mono text-[11px]">GET /api/issue-plans/{planId}/transitions</code>). Kalıcı bölüm kaldırma ve makale üyeliği aktarım gerekçeleri sürüm farkıyla birlikte listelenir.
          </p>

          {errorMessage && (
            <div role="alert" className="p-3 bg-[#FFFBEB] border border-[#DC2626] rounded text-xs text-[#DC2626]">
              Geçiş geçmişi yüklenemedi: {errorMessage}
            </div>
          )}

          {!errorMessage && isLoading && records.length === 0 && (
            <p role="status" className="text-xs text-[#57534E]">
              Denetim kayıtları yükleniyor…
            </p>
          )}

          {!errorMessage && !isLoading && records.length === 0 && (
            <div className="p-3 rounded border border-dashed border-[#D6CEBE] bg-[#FBF9F5] text-xs text-[#57534E]">
              Bu sayı planı için kayıtlı incelemeli bölüm geçişi bulunmuyor.
            </div>
          )}

          {records.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#E7E2D8] text-[#57534E] bg-[#FBF9F5]">
                    <th className="py-2 px-3 font-semibold">Kayıt / Sürüm</th>
                    <th className="py-2 px-3 font-semibold">Geçiş Türü</th>
                    <th className="py-2 px-3 font-semibold">Etkilenen Bölümler</th>
                    <th className="py-2 px-3 font-semibold">Gerekçe</th>
                    <th className="py-2 px-3 font-semibold text-right">Zaman Damgası</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E7E2D8]">
                  {records.map((record) => (
                    <tr key={record.transitionId} className="hover:bg-[#FBF9F5] align-top">
                      <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                        <div className="font-semibold text-[#1C1917]">{record.transitionId}</div>
                        <div className="text-[11px] text-[#9A3412]">
                          v{record.priorVersion} → v{record.nextVersion}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="font-medium text-[#1C1917]">
                          {formatTransitionTypeLabel(record.transitionType)}
                        </div>
                        <div className="font-mono text-[11px] text-[#625C56]">
                          {record.transitionType}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-[#44403C]">
                        {record.affectedSectionIds.join(', ')}
                      </td>
                      <td className="py-2.5 px-3 text-[#1C1917] max-w-md">{record.reason}</td>
                      <td className="py-2.5 px-3 font-mono tabular-nums text-[11px] text-[#57534E] text-right whitespace-nowrap">
                        {formatAuditTimestamp(record.recordedAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
