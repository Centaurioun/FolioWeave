import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  History,
  RefreshCw,
} from 'lucide-react';
import type {
  IssuePlanTransitionAuditRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';

export interface IssuePlanTransitionTimelineProps {
  plan: VersionedIssuePlan;
  onLoadTransitions: (planId: string) => Promise<{ transitions: IssuePlanTransitionAuditRecord[] }>;
}

const TRANSITION_TYPE_LABELS: Record<IssuePlanTransitionAuditRecord['transitionType'], string> = {
  'remove-section': 'Bölüm Kaldırma (İncelemeli)',
  'reassign-membership': 'Üyelik Yeniden Atama (İncelemeli)',
};

export function serializeTransitionAuditJson(
  transitions: readonly IssuePlanTransitionAuditRecord[]
): string {
  return JSON.stringify(transitions, null, 2);
}

export const IssuePlanTransitionTimeline: React.FC<IssuePlanTransitionTimelineProps> = ({
  plan,
  onLoadTransitions,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [transitions, setTransitions] = useState<IssuePlanTransitionAuditRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string>('');

  const currentKey = `${plan.planId}@${plan.version}`;

  const fetchTransitions = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const res = await onLoadTransitions(plan.planId);
      setTransitions(res.transitions);
      setLoadedKey(currentKey);
    } catch (error) {
      setLoadError((error as Error).message);
    } finally {
      setIsLoading(false);
    }
  }, [currentKey, onLoadTransitions, plan.planId]);

  useEffect(() => {
    setTransitions([]);
    setLoadError(null);
    setLoadedKey('');
  }, [plan.planId]);

  useEffect(() => {
    if (!isOpen) return;
    if (loadedKey === currentKey) return;
    void fetchTransitions();
  }, [currentKey, fetchTransitions, isOpen, loadedKey]);

  const handleDownloadJson = () => {
    const json = serializeTransitionAuditJson(transitions);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `issue-plan-${plan.planId}-transitions.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <section
      aria-label="Bölüm Geçişi Denetim Zaman Çizelgesi"
      className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          aria-expanded={isOpen}
          onClick={() => setIsOpen((prev) => !prev)}
          className="inline-flex items-center gap-2 text-xs font-semibold text-[#1C1917] hover:text-[#9A3412] transition-colors"
        >
          <History className="w-4 h-4 text-[#9A3412]" aria-hidden="true" />
          <span>
            Bölüm Geçişi Denetim Zaman Çizelgesi ({plan.planId} · v{plan.version})
          </span>
          {isOpen ? (
            <ChevronUp className="w-3.5 h-3.5 text-[#57534E]" aria-hidden="true" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5 text-[#57534E]" aria-hidden="true" />
          )}
        </button>

        <div className="flex items-center gap-2">
          {isOpen && (
            <>
              <button
                type="button"
                disabled={isLoading}
                onClick={() => void fetchTransitions()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-[#1C1917] border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] rounded transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${isLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>Yenile</span>
              </button>
              <button
                type="button"
                disabled={isLoading}
                onClick={handleDownloadJson}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-[#1C1917] border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] rounded transition-colors disabled:opacity-50"
              >
                <Download className="w-3 h-3 text-[#9A3412]" aria-hidden="true" />
                <span>Denetim Kaydını JSON İndir</span>
              </button>
            </>
          )}
        </div>
      </div>

      {isOpen && (
        <div className="space-y-2.5 pt-2 border-t border-[#E7E2D8]">
          {isLoading ? (
            <p role="status" className="text-xs text-[#57534E]">
              Denetim kayıtları yükleniyor…
            </p>
          ) : loadError ? (
            <div role="alert" className="p-2.5 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626] flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>Denetim kayıtları okunamadı: {loadError}</span>
            </div>
          ) : transitions.length === 0 ? (
            <p className="text-xs text-[#57534E]">
              Bu sayı planı için kayıtlı incelemeli bölüm geçişi bulunmuyor.
            </p>
          ) : (
            <ol className="space-y-2">
              {transitions.map((record) => (
                <li
                  key={record.transitionId}
                  className="p-3 bg-white border border-[#E7E2D8] rounded text-xs space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-[#1C1917]">
                      {TRANSITION_TYPE_LABELS[record.transitionType]}
                    </span>
                    <span className="font-mono text-[11px] text-[#625C56] tabular-nums">
                      v{record.priorVersion} → v{record.nextVersion} · {record.recordedAt}
                    </span>
                  </div>
                  <p className="text-[#44403C]">{record.reason}</p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-[#625C56]">
                    <span>Kayıt: {record.transitionId}</span>
                    <span>Etkilenen bölümler: {record.affectedSectionIds.join(', ')}</span>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </section>
  );
};
