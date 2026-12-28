import React, { useState } from 'react';
import { Plus } from 'lucide-react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';

interface IssuePlanCreatePanelProps {
  nextIssueNumber: string;
  defaultTitlePrefix: string;
  defaultTargetPageBudget: number;
  isBusy: boolean;
  isSampleProject: boolean;
  hasUnsavedPlanChanges: boolean;
  onCreateIssuePlan: (input: {
    issueTitle: string;
    issueNumber: string;
    targetPageBudget: number;
    activate: boolean;
  }) => Promise<VersionedIssuePlan>;
  onClose: () => void;
}

export const IssuePlanCreatePanel: React.FC<IssuePlanCreatePanelProps> = ({
  nextIssueNumber,
  defaultTitlePrefix,
  defaultTargetPageBudget,
  isBusy,
  isSampleProject,
  hasUnsavedPlanChanges,
  onCreateIssuePlan,
  onClose,
}) => {
  const [issueNumber, setIssueNumber] = useState(nextIssueNumber);
  const [issueTitle, setIssueTitle] = useState(
    `${defaultTitlePrefix} — Sayı ${nextIssueNumber}`
  );
  const [targetPageBudget, setTargetPageBudget] = useState(defaultTargetPageBudget);
  const [activate, setActivate] = useState(!hasUnsavedPlanChanges);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedTitle = issueTitle.trim();
    const trimmedNumber = issueNumber.trim();
    if (!trimmedTitle || !trimmedNumber) {
      setError('Sayı başlığı ve sayı numarası zorunludur.');
      return;
    }
    if (!Number.isInteger(targetPageBudget) || targetPageBudget <= 0) {
      setError('Hedef sayfa bütçesi pozitif bir tam sayı olmalıdır.');
      return;
    }
    if (activate && hasUnsavedPlanChanges) {
      setError('Kaydedilmemiş taslak değişiklikleri varken yeni planı hemen aktifleştiremezsiniz. Önce mevcut taslağı kaydedin veya "Oluşturulduğunda aktif sayı yap" seçeneğini kapatın.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onCreateIssuePlan({
        issueTitle: trimmedTitle,
        issueNumber: trimmedNumber,
        targetPageBudget,
        activate,
      });
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      aria-label="Yeni Sayı Planı Oluştur"
      className="p-5 bg-[#FBF9F5] border border-[#D6CEBE] rounded-md space-y-4"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-serif-editorial font-semibold text-[#1C1917]">
            Yeni Sayı Planı Oluştur
          </h2>
          <p className="text-xs text-[#57534E] mt-0.5">
            Aynı yayın projesi içinde yeni bir sayı planı başlatın; etkinleştirildiğinde sunucuda kalıcı olarak kaydedilir.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="px-2.5 py-1 text-xs font-medium text-[#57534E] hover:text-[#1C1917] bg-white border border-[#D6CEBE] rounded-md"
        >
          Kapat
        </button>
      </div>

      {isSampleProject ? (
        <div role="status" className="p-3 bg-white border border-[#D97706] rounded text-xs text-[#92400E]">
          Örnek proje salt okunurdur. Yeni sayı planı oluşturmak için temiz bir yayın projesi seçin veya oluşturun.
        </div>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <label className="md:col-span-2 block text-xs font-medium text-[#57534E]">
              Sayı Başlığı
              <input
                type="text"
                value={issueTitle}
                onChange={(e) => setIssueTitle(e.target.value)}
                required
                className="mt-1 w-full px-2.5 py-1.5 text-xs text-[#1C1917] bg-white border border-[#D6CEBE] rounded-md focus:outline-none focus:border-[#9A3412]"
              />
            </label>
            <label className="block text-xs font-medium text-[#57534E]">
              Sayı No
              <input
                type="text"
                value={issueNumber}
                onChange={(e) => setIssueNumber(e.target.value)}
                required
                className="mt-1 w-full px-2.5 py-1.5 text-xs font-mono text-[#1C1917] bg-white border border-[#D6CEBE] rounded-md focus:outline-none focus:border-[#9A3412]"
              />
            </label>
            <label className="block text-xs font-medium text-[#57534E]">
              Hedef Sayfa Bütçesi
              <input
                type="number"
                min={4}
                step={2}
                value={targetPageBudget}
                onChange={(e) => setTargetPageBudget(Number.parseInt(e.target.value, 10) || 48)}
                required
                className="mt-1 w-full px-2.5 py-1.5 text-xs font-mono text-[#1C1917] bg-white border border-[#D6CEBE] rounded-md focus:outline-none focus:border-[#9A3412]"
              />
            </label>
          </div>

          <label className="flex items-center gap-2 text-xs text-[#1C1917]">
            <input
              type="checkbox"
              checked={activate}
              onChange={(e) => setActivate(e.target.checked)}
              className="accent-[#9A3412]"
            />
            <span>Oluşturulduğunda bu planı projenin aktif sayı planı yap</span>
          </label>

          {error && (
            <div role="alert" className="p-2.5 bg-white border border-[#DC2626] rounded text-xs text-[#DC2626]">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded-md"
            >
              İptal
            </button>
            <button
              type="submit"
              disabled={isBusy || submitting}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-[#1C1917] hover:bg-[#292524] rounded-md disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{submitting ? 'Oluşturuluyor…' : 'Sayı Planı Oluştur'}</span>
            </button>
          </div>
        </form>
      )}
    </section>
  );
};
