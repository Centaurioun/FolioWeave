import React from 'react';
import type { IssuePlanArticleItem, VersionedIssuePlan } from '../../packages/contracts/src/index.ts';

interface IssuePlanJsonPreviewProps {
  plan: VersionedIssuePlan;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  articles: IssuePlanArticleItem[];
}

export const IssuePlanJsonPreview: React.FC<IssuePlanJsonPreviewProps> = ({
  plan,
  issueTitle,
  issueNumber,
  targetPageBudget,
  articles,
}) => (
  <div className="p-4 bg-[#1C1917] text-[#F7F4EE] rounded-md overflow-x-auto">
    <div className="flex items-center justify-between text-xs text-[#A8A29E] mb-2 font-mono">
      <span>VersionedIssuePlan (schemaVersion: {plan.schemaVersion})</span>
      <span>expectedVersion: {plan.version}</span>
    </div>
    <pre className="text-xs font-mono tabular-nums leading-relaxed">
      {JSON.stringify({ ...plan, issueTitle, issueNumber, targetPageBudget, articles }, null, 2)}
    </pre>
  </div>
);
