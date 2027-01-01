import React, { useState } from 'react';
import { AlertTriangle, Plus, X } from 'lucide-react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';

export interface CreateIssuePlanInput {
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
}

export interface IssuePlanCreatePanelProps {
  existingPlans: readonly VersionedIssuePlan[];
  defaultPageBudget: number;
  isSampleProject: boolean;
  hasUnsavedChanges: boolean;
  isBusy: boolean;
  onCreateIssuePlan: (
    payload: CreateIssuePlanInput
  ) => Promise<{ plan: VersionedIssuePlan; warnings: string[] } | null>;
  onClose: () => void;
}

function suggestNextIssueNumber(existingPlans: readonly VersionedIssuePlan[]): string {
  const numericValues = existingPlans
    .map((plan) => Number.parseInt(plan.issueNumber, 10))
    .filter((value) => Number.isFinite(value) && value > 0);
  if (numericValues.length === 0) {
    return String(existingPlans.length + 1);
  }
  return String(Math.max(...numericValues) + 1);
}

export const IssuePlanCreatePanel: React.FC<IssuePlanCreatePanelProps> = ({
  existingPlans,
  defaultPageBudget,
  isSampleProject,
  hasUnsavedChanges,
  isBusy,
  onCreateIssuePlan,
  onClose,
}) => {
  const suggestedNumber = suggestNextIssueNumber(existingPlans);
  const [issueTitle, setIssueTitle] = useState(`Sayı ${suggestedNumber} Planı`);
  const [issueNumber, setIssueNumber] = useState(suggestedNumber);
  const [targetPageBudget, setTargetPageBudget] = useState(
    defaultPageBudget > 0 ? defaultPageBudget : 64
  );
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const isDisabled = isSampleProject || hasUnsavedChanges || isBusy || isSubmitting;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isSampleProject || hasUnsavedChanges) return;

    const trimmedTitle = issueTitle.trim();
    const trimmedNumber = issueNumber.trim();
    if (!trimmedTitle) {
      setErrorMessage('Sayı başlığı zorunludur.');
      return;
    }
    if (!trimmedNumber) {
      setErrorMessage('Sayı numarası zorunludur.');
      return;
    }
    if (!Number.isInteger(targetPageBudget) || targetPageBudget < 4) {
      setErrorMessage('Hedef sayfa bütçesi en az 4 tam sayı olmalıdır.');
      return;
    }

    setErrorMessage(null);
    setIsSubmitting(true);
    try {
      const created = await onCreateIssuePlan({
        issueTitle: trimmedTitle,
        issueNumber: trimmedNumber,
        targetPageBudget,
      });
      if (created) {
        onClose();
      }
    } catch (err) {
      setErrorMessage((err as Error).message);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <section
      aria-labelledby="create-issue-plan-heading"
      className="rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-4 space-y-4"
    >
      <div className="flex items-start justify-between gap-3 border-b border-[#E7E2D8] pb-3">
        <div>
          <h2 id="create-issue-plan-heading" className="text-sm font-semibold text-[#1C1917]">
            Yeni Sayı Planı Oluştur
          </h2>
          <p className="text-xs text-[#57534E] mt-0.5">
            Aynı yayın projesi altında yeni bir sayı planı eklenir; mevcut planlar ve Tasarım DNA&apos;sı soy çizgisi korunur.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Yeni sayı planı panelini kapat"
          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-[#57534E] border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] rounded"
        >
          <X className="w-3.5 h-3.5" />
          <span>Kapat</span>
        </button>
      </div>

      {isSampleProject && (
        <div
          role="note"
          className="p-3 bg-white border border-[#D97706] rounded text-xs text-[#92400E] flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            Örnek proje salt okunurdur; yeni sayı planı oluşturmak için üst çubuktan gerçek bir yayın projesi oluşturun veya seçin.
          </span>
        </div>
      )}

      {!isSampleProject && hasUnsavedChanges && (
        <div
          role="alert"
          className="p-3 bg-white border border-[#D97706] rounded text-xs text-[#92400E] flex items-start gap-2"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>
            Aktif sayı planında kaydedilmemiş taslak değişiklikleri var. Yeni sayı planı oluşturmadan önce taslağı kaydedin veya bırakın.
          </span>
        </div>
      )}

      {errorMessage && (
        <div role="alert" className="p-3 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626]">
          {errorMessage}
        </div>
      )}

      <form onSubmit={(event) => void handleSubmit(event)} className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
        <div className="md:col-span-2">
          <label
            htmlFor="new-issue-plan-title"
            className="block text-[11px] font-semibold uppercase tracking-wider text-[#625C56] mb-1"
          >
            Sayı Başlığı
          </label>
          <input
            id="new-issue-plan-title"
            type="text"
            value={issueTitle}
            disabled={isDisabled}
            onChange={(event) => setIssueTitle(event.target.value)}
            placeholder="Örn: Sayı 2 — Kış Dosyası"
            className="w-full px-3 py-1.5 text-xs bg-white border border-[#D6CEBE] rounded text-[#1C1917] disabled:bg-[#F3EFE6] disabled:text-[#78716C]"
          />
        </div>

        <div>
          <label
            htmlFor="new-issue-plan-number"
            className="block text-[11px] font-semibold uppercase tracking-wider text-[#625C56] mb-1"
          >
            Sayı No
          </label>
          <input
            id="new-issue-plan-number"
            type="text"
            value={issueNumber}
            disabled={isDisabled}
            onChange={(event) => setIssueNumber(event.target.value)}
            placeholder="2"
            className="w-full px-3 py-1.5 text-xs font-mono bg-white border border-[#D6CEBE] rounded text-[#1C1917] disabled:bg-[#F3EFE6] disabled:text-[#78716C]"
          />
        </div>

        <div>
          <label
            htmlFor="new-issue-plan-budget"
            className="block text-[11px] font-semibold uppercase tracking-wider text-[#625C56] mb-1"
          >
            Sayfa Bütçesi
          </label>
          <input
            id="new-issue-plan-budget"
            type="number"
            min={4}
            step={4}
            value={targetPageBudget}
            disabled={isDisabled}
            onChange={(event) => setTargetPageBudget(Number.parseInt(event.target.value, 10) || 64)}
            className="w-full px-3 py-1.5 text-xs font-mono bg-white border border-[#D6CEBE] rounded text-[#1C1917] disabled:bg-[#F3EFE6] disabled:text-[#78716C]"
          />
        </div>

        <div className="md:col-span-4 flex items-center justify-between gap-3 pt-1">
          <span className="text-[11px] font-mono text-[#625C56]">
            Mevcut plan sayısı: {existingPlans.length}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded"
            >
              İptal
            </button>
            <button
              type="submit"
              disabled={isDisabled}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] rounded disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{isSubmitting ? 'Oluşturuluyor…' : 'Sayı Planını Oluştur'}</span>
            </button>
          </div>
        </div>
      </form>
    </section>
  );
};
