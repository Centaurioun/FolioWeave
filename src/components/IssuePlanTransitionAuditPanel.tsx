import React from 'react';
import { History } from 'lucide-react';
import type { IssuePlanTransitionAuditRecord } from '../../packages/contracts/src/index.ts';

interface IssuePlanTransitionAuditPanelProps {
  planId: string;
  transitions: readonly IssuePlanTransitionAuditRecord[];
}

function formatTransitionType(type: IssuePlanTransitionAuditRecord['transitionType']): string {
  switch (type) {
    case 'remove-section':
      return 'Bölüm kaldırma';
    case 'reassign-membership':
      return 'Üyelik yeniden atama';
    default:
      return type;
  }
}

export const IssuePlanTransitionAuditPanel: React.FC<IssuePlanTransitionAuditPanelProps> = ({
  planId,
  transitions,
}) => {
  return (
    <section
      aria-label="İncelemeli Bölüm Geçişi Denetim Geçmişi"
      className="bg-white border border-[#E7E2D8] rounded-md overflow-hidden"
    >
      <div className="px-5 py-3.5 bg-[#FBF9F5] border-b border-[#E7E2D8] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <History className="w-4 h-4 text-[#625C56]" />
          <h2 className="text-sm font-serif-editorial font-semibold text-[#1C1917]">
            İncelemeli Bölüm Geçişi Denetim Geçmişi
          </h2>
        </div>
        <span className="text-[11px] font-mono text-[#625C56]">
          Plan: {planId} · {transitions.length} kayıt
        </span>
      </div>

      {transitions.length === 0 ? (
        <div className="p-5 text-xs text-[#625C56]">
          Bu sayı planı için henüz kaydedilmiş incelemeli bölüm geçişi bulunmuyor.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#E7E2D8] bg-[#FBF9F5] text-[11px] uppercase tracking-wider text-[#625C56]">
                <th className="py-2.5 px-4 font-semibold">Kayıt Kimliği</th>
                <th className="py-2.5 px-4 font-semibold">Geçiş Türü</th>
                <th className="py-2.5 px-4 font-semibold">Sürüm</th>
                <th className="py-2.5 px-4 font-semibold">Etkilenen Bölümler</th>
                <th className="py-2.5 px-4 font-semibold">Gerekçe</th>
                <th className="py-2.5 px-4 font-semibold">Zaman Damgası</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E7E2D8]">
              {transitions.map((record) => (
                <tr key={record.transitionId} className="hover:bg-[#FBF9F5]/60">
                  <td className="py-2.5 px-4 font-mono text-[11px] text-[#1C1917] whitespace-nowrap">
                    {record.transitionId}
                  </td>
                  <td className="py-2.5 px-4 text-[#1C1917] whitespace-nowrap">
                    {formatTransitionType(record.transitionType)}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-[11px] text-[#57534E] whitespace-nowrap">
                    v{record.priorVersion} → v{record.nextVersion}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-[11px] text-[#57534E]">
                    {record.affectedSectionIds.join(', ')}
                  </td>
                  <td className="py-2.5 px-4 text-[#1C1917] max-w-md">
                    {record.reason}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-[11px] text-[#625C56] whitespace-nowrap">
                    {record.recordedAt}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};
