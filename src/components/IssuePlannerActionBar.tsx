import React from 'react';
import { Download, Plus, RotateCcw, Save, Sparkles } from 'lucide-react';

interface IssuePlannerActionBarProps {
  planId: string;
  planVersion: number;
  canCreateIssuePlan: boolean;
  showCreateIssuePanel: boolean;
  onToggleCreateIssuePanel: () => void;
  canPreviewOptimization: boolean;
  isPreviewing: boolean;
  isBusy: boolean;
  isSaving: boolean;
  externalPlanChanged: boolean;
  hasSectionValidationErrors: boolean;
  onPreviewOptimization: () => void;
  hasUnsavedPlanChanges: boolean;
  onReloadCurrentPlan: () => void;
  showJsonModal: boolean;
  onToggleJsonModal: () => void;
  onSave: () => void;
}

function getActionDisabledFlags(
  isBusy: boolean,
  isSaving: boolean,
  isPreviewing: boolean,
  externalPlanChanged: boolean,
  hasSectionValidationErrors: boolean
) {
  const locked = isBusy || isSaving;
  return {
    previewDisabled: locked || isPreviewing || externalPlanChanged,
    discardDisabled: locked,
    saveDisabled: locked || externalPlanChanged || hasSectionValidationErrors,
  };
}

export const IssuePlannerActionBar: React.FC<IssuePlannerActionBarProps> = ({
  planId,
  planVersion,
  canCreateIssuePlan,
  showCreateIssuePanel,
  onToggleCreateIssuePanel,
  canPreviewOptimization,
  isPreviewing,
  isBusy,
  isSaving,
  externalPlanChanged,
  hasSectionValidationErrors,
  onPreviewOptimization,
  hasUnsavedPlanChanges,
  onReloadCurrentPlan,
  showJsonModal,
  onToggleJsonModal,
  onSave,
}) => {
  const { previewDisabled, discardDisabled, saveDisabled } = getActionDisabledFlags(
    isBusy,
    isSaving,
    isPreviewing,
    externalPlanChanged,
    hasSectionValidationErrors
  );
  return (
    <div className="flex flex-wrap items-center gap-2.5 lg:justify-end">
      {canCreateIssuePlan && (
        <button
          type="button"
          onClick={onToggleCreateIssuePanel}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1C1917] border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] rounded-md transition-colors whitespace-nowrap shrink-0"
        >
          <Plus className="w-3.5 h-3.5 text-[#9A3412]" />
          <span>{showCreateIssuePanel ? 'Yeni Plan Formunu Gizle' : 'Yeni Sayı Planı'}</span>
        </button>
      )}
      {canPreviewOptimization && (
        <button
          type="button"
          disabled={previewDisabled}
          onClick={onPreviewOptimization}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1C1917] border border-[#D6CEBE] bg-[#FBF9F5] hover:bg-[#F3EFE6] rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
        >
          <Sparkles className="w-3.5 h-3.5 text-[#9A3412]" />
          <span>{isPreviewing ? 'Önizleniyor…' : 'Bütçe ve Yerleşim Önizle'}</span>
        </button>
      )}

      {hasUnsavedPlanChanges && (
        <button
          type="button"
          disabled={discardDisabled}
          onClick={onReloadCurrentPlan}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#7C2D12] border border-[#D97706] bg-white hover:bg-[#FFFBEB] rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span>Taslağı bırak</span>
        </button>
      )}

      <button
        type="button"
        onClick={onToggleJsonModal}
        className="px-3.5 py-2 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded-md transition-colors whitespace-nowrap shrink-0"
      >
        {showJsonModal ? 'JSON Önizlemesini Gizle' : 'Şema JSON Önizle'}
      </button>

      <a
        href={`/api/issue-plans/${encodeURIComponent(planId)}/export`}
        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1C1917] border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] rounded-md transition-colors whitespace-nowrap shrink-0"
      >
        <Download className="w-3.5 h-3.5" />
        <span>Plan JSON Dışa Aktar</span>
      </a>

      <button
        type="button"
        disabled={saveDisabled}
        onClick={onSave}
        className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded-md transition-colors whitespace-nowrap shrink-0"
      >
        <Save className="w-3.5 h-3.5" />
        <span>Doğrula ve Kaydet (v{planVersion})</span>
      </button>
    </div>
  );
};
