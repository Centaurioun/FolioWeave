import React from 'react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';

interface SidebarIssuePlanSwitcherProps {
  issuePlans: readonly VersionedIssuePlan[];
  activeIssuePlan: VersionedIssuePlan | null;
  onSelectIssuePlan: (planId: string) => boolean;
}

export const SidebarIssuePlanSwitcher: React.FC<SidebarIssuePlanSwitcherProps> = ({
  issuePlans,
  activeIssuePlan,
  onSelectIssuePlan,
}) => {
  if (issuePlans.length === 0) {
    return null;
  }

  return (
    <div className="space-y-1.5 pt-2 border-t border-[#E7E2D8]">
      <div className="flex items-center justify-between gap-2">
        <label
          htmlFor="active-issue-plan-select"
          className="block text-[11px] font-semibold uppercase tracking-wider text-[#625C56]"
        >
          Aktif Sayı Planı
        </label>
        <span className="text-[10px] font-mono text-[#625C56]">
          {issuePlans.length} plan
        </span>
      </div>
      <select
        id="active-issue-plan-select"
        value={activeIssuePlan?.planId ?? ''}
        onChange={(e) => {
          onSelectIssuePlan(e.target.value);
        }}
        className="w-full px-2.5 py-2 text-xs font-medium bg-white border border-[#D6CEBE] rounded-md text-[#1C1917] focus:outline-none focus:border-[#9A3412]"
      >
        {issuePlans.map((plan) => (
          <option key={plan.planId} value={plan.planId}>
            Sayı {plan.issueNumber} — {plan.issueTitle} (v{plan.version})
          </option>
        ))}
      </select>
      {activeIssuePlan && (
        <p
          className="text-[11px] font-mono text-[#625C56] truncate"
          title={activeIssuePlan.planId}
        >
          {activeIssuePlan.planId} · v{activeIssuePlan.version}
        </p>
      )}
    </div>
  );
};
