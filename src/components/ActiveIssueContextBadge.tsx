import React from 'react';
import { ArrowRightLeft, BookOpen } from 'lucide-react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';

export interface ActiveIssueContextBadgeProps {
  plan: VersionedIssuePlan | null;
  totalPlans: number;
  onOpenIssuePlanner: () => void;
}

export const ActiveIssueContextBadge: React.FC<ActiveIssueContextBadgeProps> = ({
  plan,
  totalPlans,
  onOpenIssuePlanner,
}) => {
  return (
    <div
      role="region"
      aria-label="Aktif Sayı Planı Bağlamı"
      className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-2.5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
        <span className="inline-flex items-center gap-1.5 font-semibold text-[#625C56] uppercase tracking-wider text-[11px]">
          <BookOpen className="w-3.5 h-3.5 text-[#9A3412]" aria-hidden="true" />
          <span>Aktif Sayı:</span>
        </span>
        {plan ? (
          <>
            <span className="font-mono font-semibold text-[#9A3412]">
              Sayı #{plan.issueNumber}
            </span>
            <span className="font-semibold text-[#1C1917] truncate">
              {plan.issueTitle}
            </span>
            <span className="font-mono text-[11px] text-[#57534E] tabular-nums">
              (v{plan.version} · {plan.articles.length} makale
              {totalPlans > 1 ? ` · ${totalPlans} plan kayıtlı` : ''})
            </span>
          </>
        ) : (
          <span className="text-[#57534E]">Bu projede seçili sayı planı yok</span>
        )}
      </div>

      <button
        type="button"
        onClick={onOpenIssuePlanner}
        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium text-[#1C1917] bg-white border border-[#D6CEBE] hover:bg-[#F3EFE6] rounded transition-colors whitespace-nowrap shrink-0"
      >
        <ArrowRightLeft className="w-3 h-3 text-[#9A3412]" aria-hidden="true" />
        <span>Sayı Planlayıcıda Değiştir</span>
      </button>
    </div>
  );
};
