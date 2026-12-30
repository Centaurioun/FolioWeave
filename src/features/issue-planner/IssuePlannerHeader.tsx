import React from 'react';
import { Download, RotateCcw, Save, Sparkles } from 'lucide-react';

interface IssuePlannerHeaderProps {
  planId: string;
  planVersion: number;
  issueTitle: string;
  hasPreviewHandler: boolean;
  hasUnsavedPlanChanges: boolean;
  showJsonModal: boolean;
  isBusy: boolean;
  isSaving: boolean;
  isPreviewing: boolean;
  externalPlanChanged: boolean;
  hasSectionValidationErrors: boolean;
  onPreviewOptimization: () => void;
  onReloadCurrentPlan: () => void;
  onToggleJsonModal: () => void;
  onSave: () => void;
}

export const IssuePlannerHeader: React.FC<IssuePlannerHeaderProps> = ({
  planId,
  planVersion,
  issueTitle,
  hasPreviewHandler,
  hasUnsavedPlanChanges,
  showJsonModal,
  isBusy,
  isSaving,
  isPreviewing,
  externalPlanChanged,
  hasSectionValidationErrors,
  onPreviewOptimization,
  onReloadCurrentPlan,
  onToggleJsonModal,
  onSave,
}) => {
  const actionsLocked = isBusy || isSaving;
  const previewDisabled = actionsLocked || isPreviewing || externalPlanChanged;
  const saveDisabled = actionsLocked || externalPlanChanged || hasSectionValidationErrors;

  return (
    <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 pb-6 border-b border-[#E7E2D8]">
      <div>
        <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
          05. Sayı Planlayıcı ve Şema Doğrulamalı İçindekiler Akışı
        </p>
        <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
          {issueTitle}
        </h1>
        <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
          Makale sıralaması, mizanpaj arketipi adayları ve sezgisel sayfa aralığı tahminleri (
          <code className="font-mono text-xs">heuristic-unmeasured</code>). Yetim öykülere (
          <code className="font-mono text-xs">uc29</code> vb.) yapılan bağlantılar şema doğrulayıcı tarafından reddedilir.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3 shrink-0">
        {hasPreviewHandler && (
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
            disabled={actionsLocked}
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
    </div>
  );
};
