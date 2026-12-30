import React from 'react';
import type {
  IssuePlanArticleItem,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';

interface IssuePlanMetadataBarProps {
  plan: VersionedIssuePlan;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  items: IssuePlanArticleItem[];
  totalEstimatedPages: { min: number; max: number };
  showJsonModal: boolean;
  onIssueTitleChange: (value: string) => void;
  onIssueNumberChange: (value: string) => void;
  onTargetPageBudgetChange: (value: number) => void;
}

export const IssuePlanMetadataBar: React.FC<IssuePlanMetadataBarProps> = ({
  plan,
  issueTitle,
  issueNumber,
  targetPageBudget,
  items,
  totalEstimatedPages,
  showJsonModal,
  onIssueTitleChange,
  onIssueNumberChange,
  onTargetPageBudgetChange,
}) => (
  <>
    <div className="grid grid-cols-1 md:grid-cols-4 gap-4 p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
      <div>
        <label htmlFor="issue-title-input" className="block text-xs font-medium text-[#57534E] mb-1">
          Sayı Başlığı
        </label>
        <input
          id="issue-title-input"
          type="text"
          value={issueTitle}
          onChange={(e) => onIssueTitleChange(e.target.value)}
          className="w-full px-3 py-1.5 text-xs bg-white border border-[#D6CEBE] rounded-md text-[#1C1917]"
        />
      </div>
      <div>
        <label htmlFor="issue-number-input" className="block text-xs font-medium text-[#57534E] mb-1">
          Sayı Numarası
        </label>
        <input
          id="issue-number-input"
          type="text"
          value={issueNumber}
          onChange={(e) => onIssueNumberChange(e.target.value)}
          className="w-full px-3 py-1.5 text-xs font-mono tabular-nums bg-white border border-[#D6CEBE] rounded-md text-[#1C1917]"
        />
      </div>
      <div>
        <label htmlFor="page-budget-input" className="block text-xs font-medium text-[#57534E] mb-1">
          Hedef Forma / Sayfa Bütçesi
        </label>
        <input
          id="page-budget-input"
          type="number"
          min={8}
          max={320}
          step={4}
          value={targetPageBudget}
          onChange={(e) => onTargetPageBudgetChange(Number(e.target.value))}
          className="w-full px-3 py-1.5 text-xs font-mono tabular-nums bg-white border border-[#D6CEBE] rounded-md text-[#1C1917]"
        />
      </div>
      <div className="flex flex-col justify-center pl-2 border-l border-[#E7E2D8]">
        <span className="text-xs text-[#625C56]">Sezgisel Sayfa Tahmini (Ölçülmemiş)</span>
        <span className="text-base font-mono tabular-nums font-semibold text-[#1C1917]">
          {totalEstimatedPages.min} – {totalEstimatedPages.max} sayfa / {targetPageBudget} s.
        </span>
        <span className="text-[11px] text-[#625C56] font-mono">
          Sürüm: v{plan.version} · Native Doğrulama: Hayır
        </span>
      </div>
    </div>

    {showJsonModal && (
      <div className="p-4 bg-[#1C1917] text-[#F7F4EE] rounded-md overflow-x-auto">
        <div className="flex items-center justify-between text-xs text-[#A8A29E] mb-2 font-mono">
          <span>VersionedIssuePlan (schemaVersion: {plan.schemaVersion})</span>
          <span>expectedVersion: {plan.version}</span>
        </div>
        <pre className="text-xs font-mono tabular-nums leading-relaxed">
          {JSON.stringify(
            {
              ...plan,
              issueTitle,
              issueNumber,
              targetPageBudget,
              articles: items,
            },
            null,
            2
          )}
        </pre>
      </div>
    )}
  </>
);
